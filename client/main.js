// CodeNest browser client: Monaco editor + Yjs real-time sync + AI helper underlines.
// Monaco is loaded globally (window.monaco) by index.html before this bundle runs.
import * as Y from 'yjs';
import { io } from 'socket.io-client';
import QRCode from 'qrcode';
import { checkCode, LANG_LABEL } from './checker.js';

const monaco = window.monaco;
const $ = (sel) => document.querySelector(sel);

const CHECKER_OWNER = 'codenest-checker';
const CLAUDE_OWNER = 'codenest-claude';
const EXT = { cpp: 'cpp', c: 'c', java: 'java', python: 'py', javascript: 'js', typescript: 'ts' };

// ---------- Room + name ----------
const params = new URLSearchParams(location.search);
let roomId = params.get('room');
if (!roomId) {
  roomId = Math.random().toString(36).slice(2, 8);
  params.set('room', roomId);
  history.replaceState(null, '', `${location.pathname}?${params}`);
}

function readStored(key) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function writeStored(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage unavailable */ }
}

function askName() {
  return new Promise((resolve) => {
    const stored = readStored('codenest-name');
    const modal = $('#name-modal');
    const input = $('#name-input');
    input.value = stored || '';
    $('#modal-room').textContent = roomId;
    modal.hidden = false;
    input.focus();
    $('#name-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const name = input.value.trim() || 'Guest';
      writeStored('codenest-name', name);
      modal.hidden = true;
      resolve(name);
    }, { once: true });
  });
}

// ---------- Editor ----------
const ydoc = new Y.Doc();
const ytext = ydoc.getText('code');
const model = monaco.editor.createModel('', 'cpp', monaco.Uri.parse(`file:///main.cpp`));
// Always use \n line endings. On Windows Monaco would default to \r\n, which makes character offsets
// differ between people on different operating systems and corrupts the shared document.
model.setEOL(monaco.editor.EndOfLineSequence.LF);
const editor = monaco.editor.create($('#editor'), {
  model,
  theme: 'vs-dark',
  automaticLayout: true,
  fontSize: 15,
  fontFamily: "'JetBrains Mono', Consolas, 'Courier New', monospace",
  fontLigatures: true,
  smoothScrolling: true,
  renderLineHighlight: 'all',
  lightbulb: { enabled: true },
  tabSize: 4,
  readOnly: true, // until the room has loaded
});

// ---------- Phone layout ----------
const phoneQuery = window.matchMedia('(max-width: 800px)');
const isPhone = () => phoneQuery.matches;
function applyEditorSizeOptions() {
  const phone = isPhone();
  editor.updateOptions({
    fontSize: phone ? 14 : 15,
    minimap: { enabled: !phone },
    lineNumbersMinChars: phone ? 2 : 5,
    lineDecorationsWidth: phone ? 10 : 10,
    folding: !phone,
    glyphMargin: !phone,
    wordWrap: phone ? 'on' : 'off',
    scrollBeyondLastLine: !phone,
  });
}
applyEditorSizeOptions();
phoneQuery.addEventListener('change', applyEditorSizeOptions);

let currentView = 'code';
function setView(view) {
  currentView = view;
  document.body.classList.remove('view-code', 'view-output', 'view-helper');
  document.body.classList.add(`view-${view}`);
  document.querySelectorAll('.mobile-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.view === view));
  if (view === 'output') $('#output-dot').hidden = true;
  if (view === 'code') requestAnimationFrame(() => editor.layout());
}
document.querySelectorAll('.mobile-tabs button').forEach((b) => b.addEventListener('click', () => setView(b.dataset.view)));

// Monaco <-> Yjs binding
let applyingRemote = false;
model.onDidChangeContent((e) => {
  if (applyingRemote) return;
  ydoc.transact(() => {
    const changes = [...e.changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
    for (const c of changes) {
      if (c.rangeLength) ytext.delete(c.rangeOffset, c.rangeLength);
      if (c.text) ytext.insert(c.rangeOffset, c.text);
    }
  }, 'local');
});

ytext.observe((event, tr) => {
  if (tr.origin === 'local') return;
  const edits = [];
  let index = 0;
  for (const op of event.delta) {
    if (op.retain) index += op.retain;
    else if (op.delete) {
      const start = model.getPositionAt(index);
      const end = model.getPositionAt(index + op.delete);
      edits.push({ range: new monaco.Range(start.lineNumber, start.column, end.lineNumber, end.column), text: '' });
      index += op.delete;
    } else if (op.insert) {
      const pos = model.getPositionAt(index);
      const prev = edits[edits.length - 1];
      if (prev && prev.range.endLineNumber === pos.lineNumber && prev.range.endColumn === pos.column) prev.text += op.insert;
      else edits.push({ range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), text: op.insert });
    }
  }
  if (!edits.length) return;
  applyingRemote = true;
  try {
    model.applyEdits(edits);
  } finally {
    applyingRemote = false;
  }
});

// Per-user undo/redo: only undoes *your* edits, never other people's.
const undoManager = new Y.UndoManager(ytext, { trackedOrigins: new Set(['local']), captureTimeout: 400 });
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyZ, () => undoManager.undo());
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyZ, () => undoManager.redo());
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyY, () => undoManager.redo());

// ---------- Socket ----------
const socket = io({ transports: ['websocket', 'polling'] });
let self = null;
let joined = false;
let currentLanguage = 'cpp';
const users = new Map();

ydoc.on('update', (update, origin) => {
  if (origin === 'remote' || !joined) return;
  socket.emit('y-update', update);
});

socket.on('connect', () => setConnection('connected'));
socket.on('disconnect', () => setConnection('offline'));
socket.io.on('reconnect_attempt', () => setConnection('reconnecting'));

function setConnection(state) {
  const el = $('#conn');
  el.dataset.state = state;
  el.textContent = state === 'connected' ? 'Live' : state === 'offline' ? 'Offline' : 'Reconnecting…';
  if (state === 'connected' && self) socket.emit('join', { room: roomId, name: self.name }); // rejoin after a drop
}

socket.on('init', (data) => {
  self = data.self;
  Y.applyUpdate(ydoc, new Uint8Array(data.update), 'remote');
  if (joined) {
    // Reconnected: push anything typed while offline (CRDT merge makes this safe).
    socket.emit('y-update', Y.encodeStateAsUpdate(ydoc));
  }
  joined = true;
  editor.updateOptions({ readOnly: false });
  users.clear();
  data.users.forEach((u) => users.set(u.id, u));
  renderUsers();
  setLanguage(data.language, false);
  setAiAuto(data.aiAuto);
  setAiAvailability(data.ai);
  if (data.lastIssues) applyClaudeIssues(data.lastIssues.issues);
  sendCursor();
  $('#room-name').textContent = data.roomId;
  runnerLanguages = data.runner?.languages || {};
  runInProgress = false; // a run that was in progress before a reconnect is not reported again
  $('#run').classList.remove('busy');
  updateRunButton();
  if (document.activeElement !== $('#stdin')) $('#stdin').value = data.stdin || '';
  if (data.lastRun && !$('#output').textContent) showRunResult(data.lastRun, true);
});

socket.on('y-update', (update) => Y.applyUpdate(ydoc, new Uint8Array(update), 'remote'));

socket.on('user-joined', (u) => {
  users.set(u.id, u);
  renderUsers();
  toast(`${u.name} joined`);
  sendCursor();
});
socket.on('user-left', ({ id }) => {
  const u = users.get(id);
  users.delete(id);
  removeCursor(id);
  renderUsers();
  if (u) toast(`${u.name} left`);
});

socket.on('language', ({ language, by }) => {
  setLanguage(language, false);
  if (by && by !== self?.name) toast(`${by} switched the language to ${LANG_LABEL[language]}`);
});

// ---------- Users ----------
function renderUsers() {
  const box = $('#users');
  box.innerHTML = '';
  for (const u of users.values()) {
    const el = document.createElement('span');
    el.className = 'avatar';
    el.style.background = u.color;
    el.textContent = u.name.slice(0, 1).toUpperCase();
    el.title = u.id === self?.id ? `${u.name} (you)` : u.name;
    if (u.id === self?.id) el.classList.add('me');
    box.appendChild(el);
  }
  $('#user-count').textContent = `${users.size} online`;
}

// ---------- Remote cursors ----------
const cursorDecorations = new Map(); // userId -> decorations collection
const styledUsers = new Set();

function ensureCursorStyle(user) {
  if (styledUsers.has(user.id)) return;
  styledUsers.add(user.id);
  const cls = `rc-${user.id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const label = user.name.replace(/["\\\n]/g, '');
  const style = document.createElement('style');
  style.textContent = `
    .${cls}-caret { border-left: 2px solid ${user.color}; margin-left: -1px; }
    .${cls}-caret::after { content: "${label}"; position: absolute; top: -1.35em; left: -2px; background: ${user.color};
      color: #fff; font: 600 11px/1.5 system-ui, sans-serif; padding: 0 5px; border-radius: 3px 3px 3px 0; white-space: nowrap;
      pointer-events: none; z-index: 10; }
    .${cls}-sel { background: ${user.color}33; }`;
  document.head.appendChild(style);
}

socket.on('cursor', ({ id, selection }) => {
  const user = users.get(id);
  if (!user || !selection) return;
  ensureCursorStyle(user);
  const cls = `rc-${id.replace(/[^a-zA-Z0-9]/g, '')}`;
  const sel = new monaco.Selection(selection.sl, selection.sc, selection.el, selection.ec);
  const pos = sel.getPosition();
  const decorations = [
    { range: new monaco.Range(pos.lineNumber, pos.column, pos.lineNumber, pos.column), options: { beforeContentClassName: `${cls}-caret`, stickiness: 1 } },
  ];
  if (!sel.isEmpty()) decorations.push({ range: sel, options: { className: `${cls}-sel`, stickiness: 1 } });
  let collection = cursorDecorations.get(id);
  if (!collection) {
    collection = editor.createDecorationsCollection();
    cursorDecorations.set(id, collection);
  }
  collection.set(decorations);
});

function removeCursor(id) {
  cursorDecorations.get(id)?.clear();
  cursorDecorations.delete(id);
}

let cursorTimer = null;
function sendCursor() {
  clearTimeout(cursorTimer);
  cursorTimer = setTimeout(() => {
    const s = editor.getSelection();
    if (!s || !joined) return;
    socket.emit('cursor', { selection: { sl: s.selectionStartLineNumber, sc: s.selectionStartColumn, el: s.positionLineNumber, ec: s.positionColumn } });
  }, 40);
}
editor.onDidChangeCursorSelection(sendCursor);

// ---------- Language ----------
const langSelect = $('#language');
langSelect.addEventListener('change', () => setLanguage(langSelect.value, true));

function setLanguage(language, broadcast) {
  currentLanguage = language;
  langSelect.value = language;
  monaco.editor.setModelLanguage(model, language);
  $('#file-name').textContent = `main.${EXT[language]}`;
  if (broadcast) socket.emit('language', language);
  monaco.editor.setModelMarkers(model, COMPILER_OWNER, []);
  updateRunButton();
  runChecker();
}

// ---------- Run code (compiler) ----------
const COMPILER_OWNER = 'codenest-compiler';
let runnerLanguages = {};
let runInProgress = false;

function updateRunButton() {
  const btn = $('#run');
  if (!btn) return;
  const supported = runnerLanguages[currentLanguage] !== false;
  btn.disabled = !joined || runInProgress || !supported;
  btn.title = supported ? 'Run code (Ctrl+Enter)' : `This server cannot run ${LANG_LABEL[currentLanguage]} code`;
}

function runNow() {
  if (!joined || runInProgress) return;
  socket.emit('run', { stdin: $('#stdin').value });
  if (isPhone()) setView('output');
}
$('#run').addEventListener('click', runNow);
editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.Enter, runNow);

let stdinTimer = null;
$('#stdin').addEventListener('input', () => {
  clearTimeout(stdinTimer);
  stdinTimer = setTimeout(() => socket.emit('stdin', $('#stdin').value), 250);
});
socket.on('stdin', (text) => {
  if (document.activeElement !== $('#stdin')) $('#stdin').value = text;
});

function setRunStatus(state, text) {
  const el = $('#run-status');
  el.dataset.state = state;
  el.textContent = text;
}

function appendOutput(text, cls) {
  if (!text) return;
  const span = document.createElement('span');
  if (cls) span.className = cls;
  span.textContent = text;
  $('#output').appendChild(span);
}

socket.on('run-started', ({ by, language }) => {
  runInProgress = true;
  updateRunButton();
  $('#run').classList.add('busy');
  document.body.classList.remove('console-hidden');
  $('#output').textContent = '';
  const needsCompile = ['cpp', 'c', 'java', 'typescript'].includes(language);
  setRunStatus('running', `${by === self?.name ? 'You are' : `${by} is`} ${needsCompile ? 'compiling and running' : 'running'} the ${LANG_LABEL[language]} code…`);
});

function showRunResult(r, fromHistory = false) {
  const out = $('#output');
  out.textContent = '';
  if (fromHistory) appendOutput(`Last run by ${r.by}:\n`, 'meta');
  if (r.phase === 'compile') {
    appendOutput('Compilation failed:\n\n', 'err');
    appendOutput(r.stderr, 'err');
  } else {
    if (r.warnings && /warning/i.test(r.warnings)) appendOutput(`${r.warnings.trim()}\n\n`, 'warn');
    appendOutput(r.stdout);
    if (r.stderr) appendOutput(r.stdout && !r.stdout.endsWith('\n') ? `\n${r.stderr}` : r.stderr, 'err');
    if (!r.stdout && !r.stderr && r.phase === 'run') appendOutput('(The program printed nothing)\n', 'meta');
    if (r.truncated) appendOutput('\n… output was cut off because it was too long.\n', 'meta');
    if (r.timedOut) appendOutput('\n⏱ The program ran too long and was stopped. Check for an infinite loop, or a program waiting for input that was not given.\n', 'err');
  }

  const who = r.by === self?.name ? 'You' : r.by;
  if (r.phase === 'compile') setRunStatus('error', `${who} ran it: compile error`);
  else if (r.phase === 'setup') setRunStatus('error', `${who} ran it: could not run`);
  else if (r.timedOut) setRunStatus('error', `${who} ran it: time limit exceeded`);
  else if (r.exitCode !== 0) setRunStatus('error', `${who} ran it: exited with code ${r.exitCode} · ${r.timeMs} ms`);
  else setRunStatus('ok', `${who} ran it: finished successfully · ${r.timeMs} ms`);

  // Underline the lines the compiler / interpreter complained about.
  const markers = (r.diagnostics || [])
    .filter((d) => d.line >= 1 && d.line <= model.getLineCount())
    .map((d) => {
      const content = model.getLineContent(d.line);
      const col = Math.min(Math.max(1, d.col), content.length + 1);
      const word = model.getWordAtPosition({ lineNumber: d.line, column: col });
      const first = content.search(/\S/) + 1 || 1;
      return {
        startLineNumber: d.line,
        startColumn: word ? word.startColumn : d.col > 1 ? col : first,
        endLineNumber: d.line,
        endColumn: word ? word.endColumn : d.col > 1 ? Math.max(col + 1, content.length + 1) : content.length + 1,
        message: d.message,
        severity: d.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
        source: 'Compiler',
      };
    });
  monaco.editor.setModelMarkers(model, COMPILER_OWNER, markers);
}

socket.on('run-result', (r) => {
  runInProgress = false;
  $('#run').classList.remove('busy');
  updateRunButton();
  showRunResult(r);
  if (isPhone() && currentView !== 'output') $('#output-dot').hidden = false;
});

$('#clear-output').addEventListener('click', () => {
  $('#output').textContent = '';
  setRunStatus('idle', 'Press ▶ Run or Ctrl+Enter to run the code');
  monaco.editor.setModelMarkers(model, COMPILER_OWNER, []);
});
$('#toggle-console').addEventListener('click', () => document.body.classList.toggle('console-hidden'));

// ---------- AI helper: instant keyword checker ----------
// Quick-fix lookup: owner|message -> fix
const fixes = new Map();

const SEVERITY = () => ({
  error: monaco.MarkerSeverity.Error,
  warning: monaco.MarkerSeverity.Warning,
  info: monaco.MarkerSeverity.Info,
});

let checkerTimer = null;
function runChecker() {
  clearTimeout(checkerTimer);
  checkerTimer = setTimeout(() => {
    const issues = checkCode(model.getValue(), currentLanguage);
    for (const key of [...fixes.keys()]) if (key.startsWith(CHECKER_OWNER)) fixes.delete(key);
    const markers = issues.map((i) => {
      const message = i.message;
      if (i.replacement != null) {
        fixes.set(`${CHECKER_OWNER}|${message}`, i.fixLabel
          ? { label: i.fixLabel, append: i.replacement.slice(1) }
          : { label: `Change to \`${i.replacement}\``, text: i.replacement });
      }
      return {
        startLineNumber: i.line, startColumn: i.startCol, endLineNumber: i.line, endColumn: i.endCol,
        message, severity: SEVERITY()[i.severity], source: 'AI Helper',
      };
    });
    monaco.editor.setModelMarkers(model, CHECKER_OWNER, markers);
  }, 250);
}
model.onDidChangeContent(runChecker);

// ---------- AI helper: Claude deep review (runs on the server) ----------
function rangeForIssue(issue) {
  const lineCount = model.getLineCount();
  const candidates = [issue.line, issue.line - 1, issue.line + 1, issue.line - 2, issue.line + 2].filter((l) => l >= 1 && l <= lineCount);
  const snippet = (issue.snippet || '').trim();
  if (snippet) {
    for (const ln of candidates) {
      const idx = model.getLineContent(ln).indexOf(snippet);
      if (idx !== -1) return new monaco.Range(ln, idx + 1, ln, idx + 1 + snippet.length);
    }
  }
  const ln = Math.min(Math.max(1, issue.line), lineCount);
  const content = model.getLineContent(ln);
  const first = content.search(/\S/);
  return new monaco.Range(ln, first === -1 ? 1 : first + 1, ln, content.length + 1);
}

function applyClaudeIssues(issues) {
  for (const key of [...fixes.keys()]) if (key.startsWith(CLAUDE_OWNER)) fixes.delete(key);
  const markers = issues.map((issue) => {
    const range = rangeForIssue(issue);
    const message = issue.message;
    if (issue.replacement && issue.snippet && issue.replacement !== issue.snippet) {
      fixes.set(`${CLAUDE_OWNER}|${message}`, { label: `Claude: change to \`${issue.replacement.slice(0, 40)}\``, text: issue.replacement });
    }
    return { ...range, message, severity: SEVERITY()[issue.severity] || monaco.MarkerSeverity.Warning, source: 'Claude' };
  });
  monaco.editor.setModelMarkers(model, CLAUDE_OWNER, markers);
}

socket.on('ai-issues', ({ issues }) => applyClaudeIssues(issues));
socket.on('ai-status', ({ state, message }) => setAiStatus(state, message));
socket.on('ai-auto', ({ enabled, by }) => {
  setAiAuto(enabled);
  if (by && by !== self?.name) toast(`${by} turned Claude auto-review ${enabled ? 'on' : 'off'}`);
});

let aiEnabled = false;
function setAiAvailability(ai) {
  aiEnabled = ai.enabled;
  $('#ai-review').disabled = !ai.enabled;
  $('#ai-auto').disabled = !ai.enabled;
  setAiStatus(ai.enabled ? 'idle' : 'off', ai.enabled ? 'Claude reviews the code when typing pauses' : ai.reason);
}
function setAiAuto(enabled) {
  $('#ai-auto').checked = enabled;
}
function setAiStatus(state, message) {
  const el = $('#ai-status');
  el.dataset.state = state;
  el.textContent = message;
  if (state === 'off' && aiEnabled) setAiAvailability({ enabled: false, reason: message });
}
$('#ai-auto').addEventListener('change', (e) => socket.emit('ai-auto', e.target.checked));
$('#ai-review').addEventListener('click', () => socket.emit('ai-review-now'));

// ---------- Quick fixes (lightbulb / Ctrl+.) ----------
function fixFor(marker) {
  const owner = marker.source === 'Claude' ? CLAUDE_OWNER : CHECKER_OWNER;
  return fixes.get(`${owner}|${marker.message}`);
}
function fixEdit(marker, fix) {
  const range = new monaco.Range(marker.startLineNumber, marker.startColumn, marker.endLineNumber, marker.endColumn);
  const text = fix.append != null ? model.getValueInRange(range) + fix.append : fix.text;
  return { range, text };
}

for (const language of Object.keys(EXT)) {
  monaco.languages.registerCodeActionProvider(language, {
    provideCodeActions(m, _range, context) {
      if (m !== model) return { actions: [], dispose() {} };
      const actions = [];
      for (const marker of context.markers) {
        const fix = fixFor(marker);
        if (!fix) continue;
        actions.push({
          title: fix.label,
          kind: 'quickfix',
          diagnostics: [marker],
          isPreferred: true,
          edit: { edits: [{ resource: model.uri, textEdit: fixEdit(marker, fix), versionId: undefined }] },
        });
      }
      return { actions, dispose() {} };
    },
  });
}

function applyFix(marker) {
  const fix = fixFor(marker);
  if (!fix) return;
  editor.pushUndoStop();
  editor.executeEdits('ai-fix', [fixEdit(marker, fix)]);
  editor.focus();
}

// ---------- Problems panel ----------
const SEV_NAME = { 8: 'error', 4: 'warning', 2: 'info', 1: 'info' };
function renderProblems() {
  const markers = monaco.editor
    .getModelMarkers({ resource: model.uri })
    .sort((a, b) => a.startLineNumber - b.startLineNumber || a.startColumn - b.startColumn);
  const list = $('#problems');
  list.innerHTML = '';
  const counts = { error: 0, warning: 0, info: 0 };
  for (const m of markers) {
    const sev = SEV_NAME[m.severity] || 'info';
    counts[sev]++;
    const li = document.createElement('li');
    li.className = `problem ${sev}`;
    const head = document.createElement('div');
    head.className = 'problem-head';
    const where = document.createElement('button');
    where.className = 'where';
    where.textContent = `Line ${m.startLineNumber}`;
    where.title = 'Go to this line';
    where.onclick = () => {
      setView('code');
      editor.revealLineInCenter(m.startLineNumber);
      editor.setSelection(new monaco.Range(m.startLineNumber, m.startColumn, m.endLineNumber, m.endColumn));
      editor.focus();
    };
    const src = document.createElement('span');
    src.className = `source ${m.source === 'Claude' ? 'claude' : m.source === 'AI Helper' ? 'helper' : 'monaco'}`;
    src.textContent = m.source || 'Editor';
    head.append(where, src);
    const msg = document.createElement('p');
    msg.innerHTML = escapeHtml(m.message).replace(/`([^`]+)`/g, '<code>$1</code>');
    li.append(head, msg);
    const fix = fixFor(m);
    if (fix) {
      const btn = document.createElement('button');
      btn.className = 'fix';
      btn.innerHTML = `Fix: ${escapeHtml(fix.label.replace(/^Claude: /, '')).replace(/`([^`]+)`/g, '<code>$1</code>')}`;
      btn.onclick = () => applyFix(m);
      li.appendChild(btn);
    }
    list.appendChild(li);
  }
  $('#problem-count').textContent = markers.length ? `${counts.error} errors · ${counts.warning} warnings` : 'No problems';
  $('#problems-empty').hidden = markers.length > 0;
  const badge = $('#helper-badge');
  badge.hidden = markers.length === 0;
  badge.textContent = markers.length > 99 ? '99+' : String(markers.length);
}
monaco.editor.onDidChangeMarkers((uris) => {
  if (uris.some((u) => u.toString() === model.uri.toString())) renderProblems();
});

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---------- Toolbar ----------
// ---------- Invite window: link, copy, share, QR code ----------
function inviteUrl() {
  return `${location.origin}${location.pathname}?room=${encodeURIComponent(roomId)}`;
}

function openInvite() {
  const url = inviteUrl();
  const text = `Join me on CodeNest to code together live: ${url}`;
  $('#invite-room').textContent = roomId;
  $('#invite-link').value = url;
  $('#invite-whatsapp').href = `https://wa.me/?text=${encodeURIComponent(text)}`;
  $('#invite-email').href = `mailto:?subject=${encodeURIComponent('Join my CodeNest room')}&body=${encodeURIComponent(text)}`;
  $('#invite-share').hidden = typeof navigator.share !== 'function';
  QRCode.toCanvas($('#invite-qr'), url, { width: 200, margin: 1 }, () => {});
  $('#invite-modal').hidden = false;
  $('#invite-copy').focus();
}

function closeInvite() {
  $('#invite-modal').hidden = true;
}

async function copyInvite() {
  const input = $('#invite-link');
  let copied = false;
  try {
    await navigator.clipboard.writeText(input.value);
    copied = true;
  } catch {
    // Older / in-app browsers: copy from the selected text field instead.
    input.focus();
    input.select();
    input.setSelectionRange(0, input.value.length);
    try { copied = document.execCommand('copy'); } catch { copied = false; }
  }
  if (copied) {
    $('#invite-copy').textContent = 'Copied ✓';
    setTimeout(() => { $('#invite-copy').textContent = 'Copy'; }, 1800);
    toast('Invite link copied: paste it to your teammates');
  } else {
    input.focus();
    input.select();
    toast('Link selected: press Ctrl+C (or long-press → Copy)');
  }
}

$('#share').addEventListener('click', openInvite);
$('#invite-copy').addEventListener('click', copyInvite);
$('#invite-close').addEventListener('click', closeInvite);
$('#invite-modal').addEventListener('click', (e) => { if (e.target.id === 'invite-modal') closeInvite(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#invite-modal').hidden) closeInvite(); });
$('#invite-link').addEventListener('focus', (e) => e.target.select());
$('#invite-share').addEventListener('click', async () => {
  try {
    await navigator.share({ title: 'Join my CodeNest room', text: 'Code with me live on CodeNest', url: inviteUrl() });
  } catch { /* user cancelled */ }
});
$('#download').addEventListener('click', () => {
  const blob = new Blob([model.getValue()], { type: 'text/plain' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `main.${EXT[currentLanguage]}`;
  a.click();
  URL.revokeObjectURL(a.href);
});
$('#toggle-panel').addEventListener('click', () => document.body.classList.toggle('panel-hidden'));

let toastTimer = null;
function toast(text) {
  const el = $('#toast');
  el.textContent = text;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------- Start ----------
askName().then((name) => {
  self = { name };
  socket.emit('join', { room: roomId, name });
});
renderProblems();
