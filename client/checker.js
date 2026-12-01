// Instant, offline "AI helper": finds misspelled keywords / library names, missing colons and
// semicolons, wrong capitalisation and unbalanced brackets. Runs in every browser on each edit.
// Each issue: { line, startCol, endCol, message, severity, replacement|null, fixLabel? } (1-based columns, endCol exclusive)

const C_KEYWORDS = 'auto break case char const continue default do double else enum extern float for goto if inline int long register restrict return short signed sizeof static struct switch typedef union unsigned void volatile while include define ifdef ifndef endif pragma main printf scanf puts gets fgets malloc calloc realloc free sizeof strlen strcpy strcmp strcat memset memcpy fopen fclose fprintf fscanf NULL EOF stdio stdlib string math time stdbool true false bool';
const CPP_EXTRA = 'alignas alignof and asm bitand bitor catch class compl constexpr consteval constinit const_cast decltype delete dynamic_cast explicit export friend mutable namespace new noexcept nullptr operator or private protected public reinterpret_cast static_assert static_cast template this throw try typeid typename using virtual wchar_t override final std cout cin cerr endl getline vector string map set unordered_map unordered_set pair queue stack deque list array iostream fstream sstream iomanip algorithm cmath cstdlib cstdio cstring climits numeric iterator functional memory utility bits stdc push_back pop_back emplace_back size begin end sort reverse find insert erase make_pair first second length substr swap max min abs sqrt pow';
const JAVA_KEYWORDS = 'abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for goto if implements import instanceof int interface long native new package private protected public return short static strictfp super switch synchronized this throw throws transient try void volatile while var record true false null String System Scanner Integer Double Math ArrayList HashMap List Map Arrays Object Exception println print printf nextInt nextLine next length equals main args';
const PY_KEYWORDS = 'False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield print input range len int str float list dict set tuple bool open enumerate zip sorted append extend items keys values split join strip format isinstance self __init__ __name__ __main__ super Exception ValueError TypeError KeyError IndexError math random sys';
const JS_KEYWORDS = 'await break case catch class const continue debugger default delete do else export extends false finally for function if import in instanceof let new null return super switch this throw true try typeof undefined var void while with yield async of static get set console log error warn document window getElementById querySelector addEventListener length push pop map filter reduce forEach JSON parse stringify Math Promise then require module exports fetch setTimeout interface type implements readonly private public protected number string boolean any unknown never enum';

const VOCAB = {
  c: C_KEYWORDS,
  cpp: `${C_KEYWORDS} ${CPP_EXTRA}`,
  java: JAVA_KEYWORDS,
  python: PY_KEYWORDS,
  javascript: JS_KEYWORDS,
  typescript: JS_KEYWORDS,
};
const VOCAB_SETS = Object.fromEntries(Object.entries(VOCAB).map(([k, v]) => [k, new Set(v.split(/\s+/))]));

// Words written with the wrong capitalisation / from another language.
const CASE_FIXES = {
  python: { true: 'True', false: 'False', null: 'None', none: 'None', elseif: 'elif', 'else if': 'elif' },
  java: { system: 'System', string: 'String', scanner: 'Scanner', Void: 'void', Int: 'int', Boolean_: 'boolean' },
  javascript: { True: 'true', False: 'false', None: 'null', Null: 'null', Function: null },
  typescript: { True: 'true', False: 'false', None: 'null', Null: 'null' },
  c: { True: 'true', False: 'false', Null: 'NULL', null: 'NULL' },
  cpp: { True: 'true', False: 'false', Null: 'nullptr', null: 'nullptr', Cout: 'cout', Cin: 'cin' },
};

const DECL_WORDS = 'int|float|double|char|bool|boolean|auto|void|string|String|long|short|unsigned|let|const|var|def|class|struct|function|enum|interface|type|namespace|byte';
const DECL_RE = new RegExp(`\\b(?:${DECL_WORDS})\\b[\\s*&<>,\\w:]*?\\b([A-Za-z_]\\w*)\\s*(?=[=;,(\\[)\\]:{]|$)`, 'gm');

/** Optimal-string-alignment distance (Levenshtein + adjacent transposition). */
function editDistance(a, b, limit) {
  if (Math.abs(a.length - b.length) > limit) return limit + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > limit) return limit + 1;
  }
  return d[a.length][b.length];
}

function isTransposition(a, b) {
  if (a.length !== b.length) return false;
  const diff = [];
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) diff.push(i);
  return diff.length === 2 && diff[1] === diff[0] + 1 && a[diff[0]] === b[diff[1]] && a[diff[1]] === b[diff[0]];
}

/**
 * Replace comments and string contents with spaces (keeping offsets and newlines) so checks only see code.
 * Quote characters themselves are kept.
 */
function maskCode(code, language) {
  const out = code.split('');
  const py = language === 'python';
  let i = 0;
  const blank = (from, to) => {
    for (let k = from; k < to; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  while (i < code.length) {
    const ch = code[i];
    const next = code[i + 1];
    if (!py && ch === '/' && next === '/') {
      const end = code.indexOf('\n', i);
      blank(i, end === -1 ? code.length : end);
      i = end === -1 ? code.length : end;
    } else if (!py && ch === '/' && next === '*') {
      const end = code.indexOf('*/', i + 2);
      const stop = end === -1 ? code.length : end + 2;
      blank(i, stop);
      i = stop;
    } else if (py && ch === '#') {
      const end = code.indexOf('\n', i);
      blank(i, end === -1 ? code.length : end);
      i = end === -1 ? code.length : end;
    } else if (py && (code.startsWith('"""', i) || code.startsWith("'''", i))) {
      const q = code.slice(i, i + 3);
      const end = code.indexOf(q, i + 3);
      const stop = end === -1 ? code.length : end + 3;
      blank(i + 3, Math.max(i + 3, stop - 3));
      i = stop;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      let j = i + 1;
      while (j < code.length && code[j] !== ch && (code[j] !== '\n' || ch === '`')) {
        if (code[j] === '\\') j++;
        j++;
      }
      blank(i + 1, Math.min(j, code.length));
      i = j + 1;
    } else {
      i++;
    }
  }
  return out.join('');
}

function findDeclared(masked) {
  const declared = new Set();
  let m;
  DECL_RE.lastIndex = 0;
  while ((m = DECL_RE.exec(masked))) declared.add(m[1]);
  // function parameters / for-loop variables in python: def f(a, b) / for x in
  for (const pm of masked.matchAll(/\bfor\s+([A-Za-z_]\w*)\s+in\b/g)) declared.add(pm[1]);
  for (const pm of masked.matchAll(/\bdef\s+\w+\s*\(([^)]*)\)/g)) {
    pm[1].split(',').forEach((p) => {
      const n = p.trim().split(/[=:\s]/)[0];
      if (n) declared.add(n);
    });
  }
  return declared;
}

function checkSpelling(masked, language, issues) {
  const vocab = VOCAB_SETS[language];
  if (!vocab) return;
  const vocabList = [...vocab];
  const vocabLower = new Map(vocabList.map((w) => [w.toLowerCase(), w]));
  const declared = findDeclared(masked);
  const counts = new Map();
  for (const m of masked.matchAll(/[A-Za-z_]\w*/g)) counts.set(m[0], (counts.get(m[0]) || 0) + 1);
  const caseFixes = CASE_FIXES[language] || {};
  const cache = new Map();

  const lines = masked.split('\n');
  lines.forEach((line, li) => {
    for (const m of line.matchAll(/[A-Za-z_]\w*/g)) {
      const word = m[0];
      const startCol = m.index + 1;
      const endCol = startCol + word.length;
      // Skip member access like obj.foo (except well-known names) and numbers-with-suffix.
      if (vocab.has(word) || declared.has(word)) continue;

      if (Object.prototype.hasOwnProperty.call(caseFixes, word) && caseFixes[word]) {
        issues.push({
          line: li + 1, startCol, endCol, severity: 'error', source: 'checker',
          message: `\`${word}\` is not valid in ${LANG_LABEL[language]} — use \`${caseFixes[word]}\`.`,
          replacement: caseFixes[word],
        });
        continue;
      }

      if (word.length < 3 || (counts.get(word) || 0) >= 3 || /^[A-Z0-9_]+$/.test(word)) continue;

      let suggestion = cache.get(word);
      if (suggestion === undefined) {
        suggestion = null;
        const lower = vocabLower.get(word.toLowerCase());
        if (lower && lower !== word && language !== 'cpp' && language !== 'c') {
          suggestion = lower; // wrong capitalisation, e.g. Print -> print
        } else {
          const limit = word.length <= 7 ? 1 : 2;
          let best = Infinity;
          for (const cand of vocabList) {
            if (cand.length < 3) continue;
            const dist = editDistance(word, cand, limit);
            if (dist > limit) continue;
            // Short words: only accept swapped letters (avoids cnt -> int, num -> enum).
            if (word.length <= 4 && !isTransposition(word, cand)) continue;
            // Words differing only by a trailing "s" are usually intentional (item/items).
            if (word === `${cand}s` || cand === `${word}s`) continue;
            if (dist < best) {
              best = dist;
              suggestion = cand;
            }
          }
        }
        cache.set(word, suggestion);
      }
      if (suggestion) {
        issues.push({
          line: li + 1, startCol, endCol, severity: 'warning', source: 'checker',
          message: `\`${word}\` looks misspelled — did you mean \`${suggestion}\`?`,
          replacement: suggestion,
        });
      }
    }
  });
}

function checkBrackets(masked, issues) {
  const pairs = { ')': '(', ']': '[', '}': '{' };
  const opener = { '(': ')', '[': ']', '{': '}' };
  const stack = [];
  let line = 1;
  let col = 1;
  for (const ch of masked) {
    if (ch === '\n') {
      line++;
      col = 1;
      continue;
    }
    if (opener[ch]) stack.push({ ch, line, col });
    else if (pairs[ch]) {
      const top = stack[stack.length - 1];
      if (top && top.ch === pairs[ch]) stack.pop();
      else {
        issues.push({
          line, startCol: col, endCol: col + 1, severity: 'error', source: 'checker',
          message: top ? `\`${ch}\` does not match the \`${top.ch}\` opened on line ${top.line}.` : `Unexpected \`${ch}\` — there is no matching \`${pairs[ch]}\`.`,
          replacement: null,
        });
        if (top && Object.values(pairs).includes(top.ch) && stack.some((s) => s.ch === pairs[ch])) {
          while (stack.length && stack[stack.length - 1].ch !== pairs[ch]) stack.pop();
          stack.pop();
        }
      }
    }
    col++;
  }
  for (const open of stack.slice(-5)) {
    issues.push({
      line: open.line, startCol: open.col, endCol: open.col + 1, severity: 'error', source: 'checker',
      message: `\`${open.ch}\` is never closed — add a matching \`${opener[open.ch]}\`.`,
      replacement: null,
    });
  }
}

function checkPythonColons(masked, original, issues) {
  const lines = masked.split('\n');
  let depth = 0;
  lines.forEach((line, li) => {
    const trimmed = line.trim();
    const startDepth = depth;
    for (const ch of line) {
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
    }
    if (startDepth > 0 || depth > 0 || !trimmed || trimmed.endsWith('\\')) return;
    if (/^(if|elif|else|for|while|def|class|try|except|finally|with|async\s+def|async\s+for|async\s+with)\b/.test(trimmed) && !trimmed.endsWith(':')) {
      // lambda / one-liners like "if x: y" already contain a colon at top level
      if (/^(if|elif|while|for|with|except)\b.*:\s*\S/.test(trimmed) || /^(else|try|finally)\s*:/.test(trimmed)) return;
      const codeEnd = line.replace(/\s+$/, '').length;
      const lastChar = original.split('\n')[li][codeEnd - 1];
      issues.push({
        line: li + 1, startCol: codeEnd, endCol: codeEnd + 1, severity: 'error', source: 'checker',
        message: `Missing \`:\` at the end of this \`${trimmed.split(/\W/)[0]}\` line.`,
        replacement: `${lastChar}:`,
        fixLabel: 'Add `:`',
      });
    }
  });
}

function checkSemicolons(masked, original, language, issues) {
  const lines = masked.split('\n');
  const origLines = original.split('\n');
  let depth = 0;
  const callStatement = /^[A-Za-z_][\w.]*(::\w+)*\s*\(.*\)$/; // e.g. foo(1) / obj.run() / std::sort(...)
  const startsStatementBase = language === 'java'
    ? /^(return\b|int\s|float\s|double\s|char\s|boolean\s|long\s|String\s|var\s|System\.|break$|continue$|[A-Za-z_]\w*(\[\w*\])?\s*([+\-*/%]?=|\+\+|--))/
    : /^(return\b|int\s|float\s|double\s|char\s|bool\s|long\s|auto\s|string\s|std::|cout\b|cin\b|cerr\b|printf\s*\(|scanf\s*\(|puts\s*\(|break$|continue$|[A-Za-z_]\w*(\[\w*\])?\s*([+\-*/%]?=|\+\+|--))/;
  const startsStatement = { test: (t) => startsStatementBase.test(t) || (callStatement.test(t) && !/^(if|for|while|switch|catch)\b/.test(t)) };
  lines.forEach((line, li) => {
    const trimmed = line.trim();
    const startDepth = depth;
    for (const ch of line) {
      if (ch === '(' || ch === '[') depth++;
      else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);
    }
    if (startDepth > 0 || depth > 0 || !trimmed || trimmed.startsWith('#')) return;
    if (!startsStatement.test(trimmed)) return;
    if (/[;{},:(\\]$/.test(trimmed) || /^(for|if|while|switch|else|do)\b/.test(trimmed)) return;
    if (/(<<|>>|[+\-*/%&|=,?]|&&|\|\|)$/.test(trimmed)) return; // statement continues on the next line
    const next = (lines.slice(li + 1).find((l) => l.trim()) || '').trim();
    if (/^(<<|>>|\.|\+|-|\*|\/|\?|:|&&|\|\||=|\{)/.test(next)) return; // continued, or a function body follows
    const codeEnd = line.replace(/\s+$/, '').length;
    const lastChar = origLines[li][codeEnd - 1];
    issues.push({
      line: li + 1, startCol: codeEnd, endCol: codeEnd + 1, severity: 'error', source: 'checker',
      message: 'Missing `;` at the end of this statement.',
      replacement: `${lastChar};`,
      fixLabel: 'Add `;`',
    });
  });
}

const LANG_LABEL = { cpp: 'C++', c: 'C', java: 'Java', python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript' };

export function checkCode(code, language) {
  const issues = [];
  if (code.length > 200000) return issues;
  const masked = maskCode(code, language);
  checkSpelling(masked, language, issues);
  checkBrackets(masked, issues);
  if (language === 'python') checkPythonColons(masked, code, issues);
  if (language === 'c' || language === 'cpp' || language === 'java') checkSemicolons(masked, code, language, issues);
  return issues;
}

export { LANG_LABEL };
