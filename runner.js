// Compiles and runs code on the server, then returns the output.
// Each run happens in its own temporary folder, with a time limit and an output limit.
// On Linux (e.g. the Docker image used for hosting) memory and file-size limits are applied too.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const IS_WIN = process.platform === 'win32';
const COMPILE_TIMEOUT_MS = 20000;
const RUN_TIMEOUT_MS = Number(process.env.CODENEST_RUN_TIMEOUT_MS) || 5000;
const MAX_OUTPUT = 64 * 1024; // characters kept from stdout/stderr
const MAX_CONCURRENT = Number(process.env.CODENEST_MAX_RUNS) || 3;
const MEMORY_LIMIT_KB = 262144; // 256 MB (Linux only)

function findCommand(candidates, versionArg = '--version', expect = /./) {
  for (const cmd of candidates) {
    try {
      const r = spawnSync(cmd, [versionArg], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      if (r.status === 0 && expect.test(`${r.stdout}${r.stderr}`)) return cmd;
    } catch { /* not installed */ }
  }
  return null;
}

const TOOLS = {
  gpp: findCommand(['g++']),
  gcc: findCommand(['gcc']),
  python: findCommand(IS_WIN ? ['python', 'py'] : ['python3', 'python'], '--version', /Python 3/),
  javac: findCommand(['javac'], '-version'),
  java: findCommand(['java'], '-version'),
  node: process.execPath,
};

function javaClassName(code) {
  const m = code.match(/public\s+(?:final\s+|abstract\s+)*class\s+([A-Za-z_$][\w$]*)/) || code.match(/\bclass\s+([A-Za-z_$][\w$]*)/);
  return m ? m[1] : 'Main';
}

const NATIVE = '<native-binary>'; // replaced with the compiled program's full path at run time

/** Build the compile/run plan for a language. Returns { file, compile?, run, missing? } */
function plan(language, code) {
  switch (language) {
    case 'cpp':
      return {
        file: 'main.cpp',
        compile: TOOLS.gpp && [TOOLS.gpp, ['-std=c++14', '-O2', '-Wall', 'main.cpp', '-o', 'main']],
        run: [NATIVE, []],
        missing: !TOOLS.gpp && 'g++ (C++ compiler)',
      };
    case 'c':
      return {
        file: 'main.c',
        compile: TOOLS.gcc && [TOOLS.gcc, ['-std=c11', '-O2', '-Wall', 'main.c', '-o', 'main', '-lm']],
        run: [NATIVE, []],
        missing: !TOOLS.gcc && 'gcc (C compiler)',
      };
    case 'java': {
      const cls = javaClassName(code);
      return {
        file: `${cls}.java`,
        compile: TOOLS.javac && [TOOLS.javac, ['-encoding', 'UTF-8', `${cls}.java`]],
        run: [TOOLS.java, ['-Xmx128m', '-Xss8m', '-cp', '.', cls]],
        missing: (!TOOLS.javac || !TOOLS.java) && 'Java JDK (javac/java)',
        java: true,
      };
    }
    case 'python':
      return { file: 'main.py', run: [TOOLS.python, ['-u', 'main.py']], missing: !TOOLS.python && 'Python 3' };
    case 'javascript':
      return { file: 'main.js', run: [TOOLS.node, ['main.js']] };
    case 'typescript':
      return { file: 'main.ts', transpile: true, run: [TOOLS.node, ['main.js']] };
    default:
      return { missing: `a runner for "${language}"` };
  }
}

/** Run one process with stdin, a timeout and capped output. */
function execute(cmd, args, { cwd, stdin = '', timeoutMs, limitMemory = true }) {
  return new Promise((resolve) => {
    let command = cmd;
    let commandArgs = args;
    if (!IS_WIN) {
      // ulimit: virtual memory (skipped for the JVM, which reserves a lot up front), max file size 10 MB.
      const limits = `${limitMemory ? `ulimit -v ${MEMORY_LIMIT_KB}; ` : ''}ulimit -f 10240; exec "$0" "$@"`;
      command = 'sh';
      commandArgs = ['-c', limits, cmd, ...args];
    }

    const started = Date.now();
    const child = spawn(command, commandArgs, { cwd, windowsHide: true, env: { ...process.env, PYTHONIOENCODING: 'utf-8' } });
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;

    const take = (current, chunk) => {
      if (current.length >= MAX_OUTPUT) {
        truncated = true;
        child.kill('SIGKILL');
        return current;
      }
      const next = current + chunk.toString('utf8');
      if (next.length > MAX_OUTPUT) truncated = true;
      return next.slice(0, MAX_OUTPUT);
    };
    child.stdout.on('data', (c) => { stdout = take(stdout, c); });
    child.stderr.on('data', (c) => { stderr = take(stderr, c); });

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: `${stderr}${err.message}\n`, timedOut, truncated, timeMs: Date.now() - started });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ exitCode: code === null ? -1 : code, signal, stdout, stderr, timedOut, truncated, timeMs: Date.now() - started });
    });

    child.stdin.on('error', () => { /* program exited without reading input */ });
    child.stdin.end(stdin);
  });
}

/** Turn compiler / interpreter messages into editor underlines. */
function parseDiagnostics(text, language, fileName) {
  const out = [];
  const add = (line, col, severity, message) => {
    if (out.length < 50 && line > 0) out.push({ line, col: col || 1, severity, message: message.trim() });
  };
  if (language === 'cpp' || language === 'c') {
    for (const m of text.matchAll(/^[^\n]*?main\.c(?:pp)?:(\d+):(\d+):\s*(fatal error|error|warning|note):\s*(.*)$/gm)) {
      if (m[3] !== 'note') add(+m[1], +m[2], m[3] === 'warning' ? 'warning' : 'error', m[4]);
    }
  } else if (language === 'java') {
    const re = new RegExp(`^${fileName.replace('.', '\\.')}:(\\d+):\\s*(error|warning):\\s*(.*)$`, 'gm');
    for (const m of text.matchAll(re)) add(+m[1], 1, m[2], m[3]);
  } else if (language === 'python') {
    const lines = [...text.matchAll(/File "main\.py", line (\d+)/g)];
    const last = text.trim().split('\n').pop() || '';
    if (lines.length) add(+lines[lines.length - 1][1], 1, 'error', last);
  } else if (language === 'javascript' || language === 'typescript') {
    const m = text.match(/main\.[jt]s:(\d+)(?::(\d+))?/);
    const last = (text.match(/^\w*Error.*$/m) || [''])[0];
    if (m && last) add(+m[1], m[2] ? +m[2] : 1, 'error', last);
  }
  return out;
}

let active = 0;

/**
 * Compile (if needed) and run code.
 * Resolves to { ok, phase: 'compile'|'run'|'setup', stdout, stderr, exitCode, timedOut, truncated, timeMs, diagnostics }
 */
async function runCode(code, language, stdin = '') {
  if (active >= MAX_CONCURRENT) {
    return { ok: false, phase: 'setup', stdout: '', stderr: 'The server is busy running other programs. Please try again in a moment.\n', exitCode: -1, diagnostics: [] };
  }
  const p = plan(language, code);
  if (p.missing) {
    return { ok: false, phase: 'setup', stdout: '', stderr: `This server cannot run ${language} code: ${p.missing} is not installed.\n`, exitCode: -1, diagnostics: [] };
  }

  active++;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codenest-run-'));
  try {
    fs.writeFileSync(path.join(dir, p.file), code);

    if (p.transpile) {
      try {
        const { transformSync } = require('esbuild');
        const js = transformSync(code, { loader: 'ts', format: 'cjs', sourcefile: 'main.ts' }).code;
        fs.writeFileSync(path.join(dir, 'main.js'), js);
      } catch (err) {
        const text = (err.errors || []).map((e) => `main.ts:${e.location?.line}:${(e.location?.column ?? 0) + 1}: error: ${e.text}`).join('\n') || err.message;
        const diagnostics = (err.errors || []).filter((e) => e.location).map((e) => ({ line: e.location.line, col: e.location.column + 1, severity: 'error', message: e.text }));
        return { ok: false, phase: 'compile', stdout: '', stderr: `${text}\n`, exitCode: 1, diagnostics };
      }
    }

    let compileOutput = '';
    if (p.compile) {
      const c = await execute(p.compile[0], p.compile[1], { cwd: dir, timeoutMs: COMPILE_TIMEOUT_MS, limitMemory: false });
      compileOutput = `${c.stdout}${c.stderr}`;
      const diagnostics = parseDiagnostics(compileOutput, language, p.file);
      if (c.exitCode !== 0 || c.timedOut) {
        return {
          ok: false, phase: 'compile', stdout: '', exitCode: c.exitCode, timeMs: c.timeMs, diagnostics,
          stderr: c.timedOut ? 'Compilation took too long and was stopped.\n' : compileOutput.replace(/\r\n/g, '\n'),
        };
      }
    }

    const runCmd = p.run[0] === NATIVE ? path.join(dir, IS_WIN ? 'main.exe' : 'main') : p.run[0];
    const r = await execute(runCmd, p.run[1], { cwd: dir, stdin, timeoutMs: RUN_TIMEOUT_MS, limitMemory: !p.java });
    const clean = (s) => s.replace(/\r\n/g, '\n').split(dir + path.sep).join('').split(dir).join('');
    const stderr = clean(r.stderr);
    return {
      ok: r.exitCode === 0 && !r.timedOut,
      phase: 'run',
      stdout: clean(r.stdout),
      stderr,
      exitCode: r.exitCode,
      timedOut: r.timedOut,
      truncated: r.truncated,
      timeMs: r.timeMs,
      warnings: compileOutput ? compileOutput.replace(/\r\n/g, '\n') : '',
      diagnostics: [...parseDiagnostics(compileOutput, language, p.file), ...parseDiagnostics(stderr, language, p.file)],
    };
  } finally {
    active--;
    fs.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }, () => {});
  }
}

function runnerInfo() {
  return {
    cpp: Boolean(TOOLS.gpp), c: Boolean(TOOLS.gcc), java: Boolean(TOOLS.javac && TOOLS.java),
    python: Boolean(TOOLS.python), javascript: true, typescript: true,
  };
}

module.exports = { runCode, runnerInfo, RUN_TIMEOUT_MS };
