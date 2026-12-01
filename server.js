// CodeNest — real-time collaborative code editor server.
// - Express serves the web app (and Monaco editor files from node_modules, so it works offline on a LAN).
// - Socket.IO carries Yjs CRDT updates, so concurrent edits from many people merge without conflicts.
// - Each room's document is saved to ./data so code survives a server restart.
// - Optional Claude-powered deep review runs on the server and is broadcast to everyone in the room.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const Y = require('yjs');
const { reviewCode, aiAvailability } = require('./ai');
const { runCode, runnerInfo, RUN_TIMEOUT_MS } = require('./runner');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const app = express();
app.use(express.static(path.join(__dirname, 'public')));
app.use('/vs', express.static(path.join(__dirname, 'node_modules', 'monaco-editor', 'min', 'vs')));
app.get('/health', (_req, res) => res.json({ ok: true }));

const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 5e6 });

const LANGUAGES = new Set(['cpp', 'c', 'java', 'python', 'javascript', 'typescript']);
const COLORS = ['#f97316', '#22c55e', '#3b82f6', '#e11d48', '#a855f7', '#14b8a6', '#eab308', '#ec4899'];
const STARTER = {
  cpp: '#include <iostream>\nusing namespace std;\n\nint main() {\n    cout << "Hello, CodeNest!" << endl;\n    return 0;\n}\n',
};

/** @type {Map<string, Room>} */
const rooms = new Map();

function safeRoomId(raw) {
  const id = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 40);
  return id || 'lobby';
}

function safeName(raw) {
  const name = String(raw || '').replace(/[^\p{L}\p{N} _.-]/gu, '').trim().slice(0, 24);
  return name || 'Guest';
}

function hashText(text) {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 12);
}

function getRoom(id) {
  let room = rooms.get(id);
  if (room) return room;

  const doc = new Y.Doc();
  const binFile = path.join(DATA_DIR, `${id}.bin`);
  const metaFile = path.join(DATA_DIR, `${id}.json`);
  let meta = { language: 'cpp', aiAuto: true };
  try {
    Y.applyUpdate(doc, new Uint8Array(fs.readFileSync(binFile)));
    meta = { ...meta, ...JSON.parse(fs.readFileSync(metaFile, 'utf8')) };
  } catch {
    doc.getText('code').insert(0, STARTER.cpp);
  }

  room = {
    id,
    doc,
    language: LANGUAGES.has(meta.language) ? meta.language : 'cpp',
    aiAuto: meta.aiAuto !== false,
    users: new Map(), // socket.id -> { id, name, color }
    saveTimer: null,
    reviewTimer: null,
    reviewing: false,
    lastReviewedHash: null,
    lastReviewAt: 0,
    lastIssues: null,
  };
  rooms.set(id, room);
  return room;
}

function scheduleSave(room) {
  clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => {
    try {
      fs.writeFileSync(path.join(DATA_DIR, `${room.id}.bin`), Buffer.from(Y.encodeStateAsUpdate(room.doc)));
      fs.writeFileSync(path.join(DATA_DIR, `${room.id}.json`), JSON.stringify({ language: room.language, aiAuto: room.aiAuto }));
    } catch (err) {
      console.error(`[save] room ${room.id}:`, err.message);
    }
  }, 1000);
}

// ---------- AI review (Claude) ----------
const REVIEW_IDLE_MS = 3000; // wait for typing to pause
const REVIEW_MIN_GAP_MS = 8000; // don't review the same room more often than this

function scheduleReview(room, { now = false } = {}) {
  clearTimeout(room.reviewTimer);
  if (!now && !room.aiAuto) return;
  const sinceLast = Date.now() - room.lastReviewAt;
  const delay = now ? 0 : Math.max(REVIEW_IDLE_MS, REVIEW_MIN_GAP_MS - sinceLast);
  room.reviewTimer = setTimeout(() => runReview(room, now), delay);
}

async function runReview(room, forced) {
  const availability = aiAvailability();
  if (!availability.enabled) {
    if (forced) io.to(room.id).emit('ai-status', { state: 'off', message: availability.reason });
    return;
  }
  if (room.reviewing) return scheduleReview(room, { now: forced });

  const code = room.doc.getText('code').toString();
  const hash = hashText(room.language + code);
  if (!forced && hash === room.lastReviewedHash) return;
  if (!code.trim()) {
    room.lastIssues = { hash, issues: [] };
    io.to(room.id).emit('ai-issues', room.lastIssues);
    return;
  }

  room.reviewing = true;
  room.lastReviewAt = Date.now();
  io.to(room.id).emit('ai-status', { state: 'reviewing', message: 'Claude is reviewing the code…' });
  try {
    const issues = await reviewCode(code, room.language);
    room.lastReviewedHash = hash;
    room.lastIssues = { hash, issues };
    io.to(room.id).emit('ai-issues', room.lastIssues);
    io.to(room.id).emit('ai-status', {
      state: 'done',
      message: issues.length ? `Claude found ${issues.length} issue${issues.length > 1 ? 's' : ''}` : 'Claude found no issues',
    });
  } catch (err) {
    console.error('[ai] review failed:', err.message);
    const now = aiAvailability();
    io.to(room.id).emit('ai-status', { state: now.enabled ? 'error' : 'off', message: now.enabled ? `AI review failed: ${err.message}` : now.reason });
  } finally {
    room.reviewing = false;
    // If someone typed while we were reviewing, review again.
    const latest = hashText(room.language + room.doc.getText('code').toString());
    if (latest !== room.lastReviewedHash) scheduleReview(room);
  }
}

// ---------- Real-time collaboration ----------
io.on('connection', (socket) => {
  let room = null;

  socket.on('join', ({ room: rawRoom, name } = {}) => {
    if (room) return;
    room = getRoom(safeRoomId(rawRoom));
    const used = new Set([...room.users.values()].map((u) => u.color));
    const color = COLORS.find((c) => !used.has(c)) || COLORS[room.users.size % COLORS.length];
    const user = { id: socket.id, name: safeName(name), color };
    room.users.set(socket.id, user);
    socket.join(room.id);

    socket.emit('init', {
      roomId: room.id,
      self: user,
      update: Buffer.from(Y.encodeStateAsUpdate(room.doc)),
      language: room.language,
      aiAuto: room.aiAuto,
      ai: aiAvailability(),
      users: [...room.users.values()],
      lastIssues: room.lastIssues,
      runner: { languages: runnerInfo(), timeoutMs: RUN_TIMEOUT_MS },
      lastRun: room.lastRun || null,
      stdin: room.stdin || '',
    });
    socket.to(room.id).emit('user-joined', user);
    console.log(`[room ${room.id}] ${user.name} joined (${room.users.size} online)`);
  });

  socket.on('y-update', (update) => {
    if (!room) return;
    try {
      Y.applyUpdate(room.doc, new Uint8Array(update), 'client');
    } catch (err) {
      return console.error('[sync] bad update:', err.message);
    }
    socket.to(room.id).emit('y-update', update);
    scheduleSave(room);
    scheduleReview(room);
  });

  socket.on('cursor', (cursor) => {
    if (!room || !cursor) return;
    socket.to(room.id).emit('cursor', { id: socket.id, ...cursor });
  });

  socket.on('language', (language) => {
    if (!room || !LANGUAGES.has(language) || language === room.language) return;
    room.language = language;
    room.lastReviewedHash = null;
    io.to(room.id).emit('language', { language, by: room.users.get(socket.id)?.name });
    scheduleSave(room);
    scheduleReview(room);
  });

  socket.on('ai-auto', (enabled) => {
    if (!room) return;
    room.aiAuto = Boolean(enabled);
    io.to(room.id).emit('ai-auto', { enabled: room.aiAuto, by: room.users.get(socket.id)?.name });
    scheduleSave(room);
    if (room.aiAuto) scheduleReview(room);
  });

  // Run the room's current code. Everyone in the room sees who ran it and the output.
  let running = false;
  socket.on('run', async ({ stdin } = {}) => {
    if (!room || running) return;
    running = true;
    const by = room.users.get(socket.id)?.name || 'Someone';
    const language = room.language;
    const code = room.doc.getText('code').toString();
    io.to(room.id).emit('run-started', { by, language });
    try {
      const result = await runCode(code, language, String(stdin ?? '').slice(0, 100000));
      room.lastRun = { by, language, stdin: String(stdin ?? ''), at: Date.now(), ...result };
      io.to(room.id).emit('run-result', room.lastRun);
    } catch (err) {
      console.error('[run] failed:', err);
      io.to(room.id).emit('run-result', { by, language, ok: false, phase: 'setup', stdout: '', stderr: `Could not run the code: ${err.message}\n`, exitCode: -1, diagnostics: [] });
    } finally {
      running = false;
    }
  });

  socket.on('stdin', (text) => {
    if (!room || typeof text !== 'string') return;
    room.stdin = text.slice(0, 100000);
    socket.to(room.id).emit('stdin', room.stdin);
  });

  socket.on('ai-review-now', () => {
    if (room) scheduleReview(room, { now: true });
  });

  socket.on('disconnect', () => {
    if (!room) return;
    room.users.delete(socket.id);
    socket.to(room.id).emit('user-left', { id: socket.id });
    console.log(`[room ${room.id}] user left (${room.users.size} online)`);
  });
});

server.listen(PORT, '0.0.0.0', () => {
  const lan = Object.values(os.networkInterfaces())
    .flat()
    .filter((i) => i && i.family === 'IPv4' && !i.internal)
    .map((i) => `http://${i.address}:${PORT}`);
  console.log(`\nCodeNest is running:`);
  console.log(`  On this computer:   http://localhost:${PORT}`);
  lan.forEach((u) => console.log(`  On your network:    ${u}`));
  const ai = aiAvailability();
  console.log(`  Claude AI review:   ${ai.enabled ? 'on' : 'off — ' + ai.reason}`);
  console.log(`  (The built-in keyword checker always works, even without Claude.)\n`);
});
