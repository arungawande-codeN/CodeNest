// Claude-powered code review. Returns a list of issues that the editor underlines.
// Credentials are read by the SDK from the environment (ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN,
// or an `ant auth login` profile). Without credentials the app still works — only this deep review is off.

const fs = require('fs');
const os = require('os');
const path = require('path');
const AnthropicModule = require('@anthropic-ai/sdk');

const Anthropic = AnthropicModule.default || AnthropicModule;
const MODEL = process.env.CODENEST_MODEL || 'claude-opus-5-5';
const MAX_CODE_CHARS = 60000;

let client = null;
let disabledReason = null;

function hasCredentials() {
  if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN || process.env.ANTHROPIC_PROFILE) return true;
  if (process.env.ANTHROPIC_FEDERATION_RULE_ID) return true;
  const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'anthropic');
  return fs.existsSync(configDir);
}

function aiAvailability() {
  if (process.env.CODENEST_AI === 'off') return { enabled: false, reason: 'Claude review is turned off (CODENEST_AI=off)' };
  if (disabledReason) return { enabled: false, reason: disabledReason };
  if (!hasCredentials()) {
    return { enabled: false, reason: 'Claude review is off: set ANTHROPIC_API_KEY on the server to turn it on' };
  }
  return { enabled: true, model: MODEL };
}

function getClient() {
  if (!client) client = new Anthropic();
  return client;
}

const SYSTEM_PROMPT = `You are the AI helper inside a collaborative code editor used by students and developers.
Review the code for real mistakes: misspelled keywords or library names, syntax errors, wrong API names, type errors,
logic bugs that will clearly misbehave, and missing pieces (semicolons, colons, brackets, return values).
Do not report style preferences, naming opinions, or missing comments.

For each issue:
- "line" is the 1-based line number shown in the left margin of the code.
- "snippet" is the exact, shortest piece of text on that line that is wrong, copied character for character
  (it must appear on that line). Use the whole trimmed line only if no smaller piece fits.
- "replacement" is the corrected text that should replace "snippet". Use an empty string if there is no simple text fix.
- "message" is one short, friendly sentence a beginner understands, e.g. "\`pritn\` is misspelled — did you mean \`print\`?".
- "severity" is "error" for code that will not compile/run or is clearly wrong, "warning" for likely bugs, "info" for minor hints.

Report at most 25 issues, most important first. If the code is fine, return an empty list.`;

const ISSUE_SCHEMA = {
  type: 'object',
  properties: {
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          line: { type: 'integer' },
          snippet: { type: 'string' },
          replacement: { type: 'string' },
          message: { type: 'string' },
          severity: { type: 'string', enum: ['error', 'warning', 'info'] },
        },
        required: ['line', 'snippet', 'replacement', 'message', 'severity'],
        additionalProperties: false,
      },
    },
  },
  required: ['issues'],
  additionalProperties: false,
};

const LANGUAGE_NAMES = {
  cpp: 'C++', c: 'C', java: 'Java', python: 'Python', javascript: 'JavaScript', typescript: 'TypeScript',
};

async function reviewCode(code, language) {
  if (code.length > MAX_CODE_CHARS) {
    throw new Error(`file is too large for AI review (${code.length} characters, limit ${MAX_CODE_CHARS})`);
  }
  const numbered = code
    .split('\n')
    .map((line, i) => `${String(i + 1).padStart(4)} | ${line}`)
    .join('\n');

  let response;
  try {
    response = await getClient().beta.messages.create({
      model: MODEL,
      max_tokens: 16000,
      // If a safety classifier declines, the API retries on a suitable fallback model automatically.
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: {
        effort: 'low', // fast, inexpensive review on every pause in typing
        format: { type: 'json_schema', schema: ISSUE_SCHEMA },
      },
      system: SYSTEM_PROMPT,
      messages: [
        {
          role: 'user',
          content: `Language: ${LANGUAGE_NAMES[language] || language}\n\nCode (line numbers are in the margin, not part of the code):\n${numbered}`,
        },
      ],
    });
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError) {
      disabledReason = 'Claude review is off: the server\'s Anthropic credentials were rejected';
    } else if (!(err instanceof Anthropic.APIError) && /auth|api key|credential/i.test(err.message)) {
      disabledReason = 'Claude review is off: set ANTHROPIC_API_KEY on the server to turn it on';
    }
    throw err;
  }

  if (response.stop_reason === 'refusal') throw new Error('the model declined to review this code');
  if (response.stop_reason === 'max_tokens') throw new Error('the review was cut off; try a smaller file');

  const text = response.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  const parsed = JSON.parse(text);
  const lines = code.split('\n');
  return (parsed.issues || [])
    .filter((i) => Number.isInteger(i.line) && i.line >= 1 && i.line <= lines.length)
    .slice(0, 25);
}

module.exports = { reviewCode, aiAvailability };
