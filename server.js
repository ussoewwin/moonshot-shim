// moonshot-shim/server.js
//
// Local HTTP proxy that sits between an OpenAI-compatible client and
// Moonshot's Kimi API. Its sole purpose is to satisfy
// Moonshot's "thinking model" validation rule:
//
//   400: thinking is enabled but reasoning_content is missing
//        in assistant tool call message at index N
//
// Moonshot's K2.6 (and other reasoning models) require that *every*
// assistant message in the conversation history that carries `tool_calls`
// also carries a non-empty string `reasoning_content`. Standard OpenAI
// SDK / OpenAI-compatible clients drop that field, so multi-turn tool
// conversations break.
//
// The patcher below walks `messages` and injects `reasoning_content: " "`
// into every offending assistant message. The Moonshot API only checks
// for the field's presence and non-emptiness; the placeholder value is
// accepted.
//
// Everything else (auth header, model id, streaming SSE, /v1/models,
// errors) is forwarded verbatim.
//
// --- Resilience features (added 2026-04-25) ------------------------------
//   * Persistent log file:  ./moonshot-shim.log  (append, rotated at start
//     when previous file > 5 MB)
//   * uncaughtException / unhandledRejection are CAUGHT and logged.
//     The process keeps running. (Previous version exited on EPIPE etc.)
//   * Per-minute summary line (req / err / patched / upstream-status mix).
//   * /healthz endpoint for external liveness checks.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { request } from 'undici';
import { createRequire } from 'node:module';

const PORT = parseInt(process.env.SHIM_PORT || '8787', 10);
const HOST = process.env.SHIM_HOST || '127.0.0.1';
const TARGET = (process.env.SHIM_TARGET || 'https://api.moonshot.ai/v1').replace(/\/+$/, '');
const DEBUG = process.env.SHIM_DEBUG === '1';
const PLACEHOLDER = ' ';
const REASONING_ECHO = (process.env.SHIM_REASONING_ECHO || '1') !== '0';
const REASONING_STORE_MAX = Math.max(1, parseInt(process.env.SHIM_REASONING_STORE_MAX || '5000', 10)); // large default: keep long-session reasoning echoes so the injected prefix stays byte-stable (eviction silently breaks Moonshot's prefix cache)
const reasonStore = new Map();
// Byte-stable serialization of the previous request's `messages`, used to
// detect when the shared history prefix is edited between turns (which
// invalidates Moonshot's implicit prefix cache).
let prevMessagesJson = null;
const UPSTREAM_RETRIES = Math.max(0, parseInt(process.env.SHIM_UPSTREAM_RETRIES || '2', 10));
const RETRY_BASE_MS = Math.max(50, parseInt(process.env.SHIM_RETRY_BASE_MS || '250', 10));
// --- rate-limit (429/503) absorption ---------------------------------------
// Moonshot returns 429 ("The engine is currently overloaded, please try again
// later") when the account's TPM window is exceeded. The shim absorbs these
// with exponential backoff so the client (and OpenClaw's auth-profile
// cooldown) never sees the failure. Retries re-send the byte-identical body,
// so Moonshot's implicit prefix cache still hits.
const RETRY_429_ENABLED = (process.env.SHIM_RETRY_429 || '1') !== '0';
const RETRY_429_BASE_MS = Math.max(1000, parseInt(process.env.SHIM_RETRY429_BASE_MS || '30000', 10));
const RETRY_429_MAX_MS = Math.max(RETRY_429_BASE_MS, parseInt(process.env.SHIM_RETRY429_MAX_MS || '240000', 10));
const RETRY_429_ATTEMPTS = Math.max(1, parseInt(process.env.SHIM_RETRY429_ATTEMPTS || '4', 10));
// --- GLM thinking-mode injection --------------------------------------------
// Z.ai GLM reasoning models only emit reasoning_content when the request body
// carries {"thinking": {"type": "enabled"}} (GLM-5.3-Flash defaults to disabled).
// AUTO mode: inject "enabled" only when TARGET looks like a Z.ai endpoint, so
// Moonshot-forwarding instances are unaffected. SHIM_FORCE_THINKING=enabled /
// disabled forces it for every target; "off" forces thinking=disabled;
// "strip" removes any thinking field entirely (for upstreams that reject it).
const FORCE_THINKING_RAW = (process.env.SHIM_FORCE_THINKING || '').trim().toLowerCase();
const FORCE_THINKING_MODE =
  FORCE_THINKING_RAW === 'enabled' || FORCE_THINKING_RAW === 'disabled' || FORCE_THINKING_RAW === 'off' || FORCE_THINKING_RAW === 'strip'
    ? FORCE_THINKING_RAW
    : (/z\.ai|bigmodel/i.test(TARGET) ? 'enabled' : '');
// Opt-in: strip vendor thinking aliases that some OpenCode Go backends reject.
// Measured 2026-12-20 on the 8800 subq-savant-1.4-free line: the gateway
// answers 400 "enable_thinking: cannot be represented by openai-responses" and
// "reasoning: cannot be represented by openai-responses". Only instances that
// set SHIM_STRIP_THINKING_ALIASES=1 take this path; unset -> traffic untouched.
// Used together with SHIM_FORCE_THINKING=strip (which removes "thinking").
const STRIP_THINKING_ALIASES = (process.env.SHIM_STRIP_THINKING_ALIASES || '').trim() === '1';
const KEEPALIVE_INTERVAL_MS = Math.max(0, parseInt(process.env.SHIM_KEEPALIVE_MS || '10000', 10));
const TCP_KEEPALIVE_MS = Math.max(0, parseInt(process.env.SHIM_TCP_KEEPALIVE_MS || '15000', 10));
const FORCE_MODEL = (process.env.SHIM_FORCE_MODEL || '').trim();
// Z.ai GLM-5.3/FLASH: official minimal-thought mode (reasoning_effort="low" = mild inference).
// Empty when unset -> injection skipped entirely (other instances unaffected).
const SHIM_REASONING_EFFORT = (process.env.SHIM_REASONING_EFFORT || '').trim();
// --- security guard (2026-10-28): default OFF; opt-in via SHIM_GUARD=log per instance.
// Inspects assistant tool_call arguments for no-provenance URLs, fetch-exec shapes,
// and credential-path patterns. Inspection only: traffic is never mutated.
const GUARD_MODE = (process.env.SHIM_GUARD || 'off').trim().toLowerCase();
let guard = null;
let guardLog = null;
let guardAttr = null;
// Per-conversation attribution state, kept across requests. Keyed by the
// conversation key (salted hash, no user content). value = { pin, trig }.
// Bounded: oldest entries evicted past GUARD_SESSION_MAX so a long-lived
// process cannot grow without limit.
const GUARD_SESSION_MAX = 5000;
// Conversation ids per TCP session: reused across requests so a prompt edit
// mid-conversation does not look like a brand-new conversation.
const guardConvIds = new Map();
const guardSessions = new Map();
function guardSessionState(sk) {
  let st = guardSessions.get(sk);
  if (!st) {
    if (guardSessions.size >= GUARD_SESSION_MAX) {
      const oldest = guardSessions.keys().next().value;
      guardSessions.delete(oldest);
    }
    st = { pin: null, trig: null };
    guardSessions.set(sk, st);
  } else {
    guardSessions.delete(sk);
    guardSessions.set(sk, st); // refresh recency
  }
  return st;
}
if (GUARD_MODE === 'log') {
  guard = createRequire(import.meta.url)('./guard.cjs');
  guardAttr = createRequire(import.meta.url)('./guard-attribution.cjs');
  guardLog = guard.makeGuardLogger(path.join(path.dirname(fileURLToPath(import.meta.url)), 'shim-guard.log'), SHIM_SECRET || undefined);
} else if (GUARD_MODE !== 'off') {
  console.error('FATAL: SHIM_GUARD must be off or log (got: ' + GUARD_MODE + ')');
  process.exit(1);
}

// --- Shared Secret (Phase 1) --------------------------------------------
const SHIM_SECRET = process.env.SHIM_SECRET || '';

// --- Public mode (WS-A/WS-B, improvement plan 2026-10-29) -------------------
// Set SHIM_PUBLIC=1 only when the listener is exposed via a tunnel/Funnel.
// In public mode: a client key SHA-256 allow-list is mandatory (fail-closed) and
// the Host header must match SHIM_ALLOWED_HOST. Loopback-only local usage is
// unaffected: SHIM_PUBLIC unset keeps current behavior exactly.
const SHIM_PUBLIC = (process.env.SHIM_PUBLIC || '').trim() === '1';
const SHIM_ALLOWED_KEY_SHA256 = (process.env.SHIM_ALLOWED_KEY_SHA256 || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
const SHIM_ALLOWED_HOST = (process.env.SHIM_ALLOWED_HOST || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean);
if (SHIM_PUBLIC && SHIM_ALLOWED_KEY_SHA256.length === 0) {
  console.error('FATAL: SHIM_PUBLIC=1 requires SHIM_ALLOWED_KEY_SHA256 (fail-closed)');
  process.exit(1);
}
if (SHIM_PUBLIC && SHIM_ALLOWED_HOST.length === 0) {
  console.error('FATAL: SHIM_PUBLIC=1 requires SHIM_ALLOWED_HOST (fail-closed)');
  process.exit(1);
}
// Auth-failure backoff: suppress repeated AUTH FAIL log lines.
let authFailCount = 0;
let lastAuthFailLog = 0;
const AUTH_BACKOFF_MS = 60000;
if (SHIM_SECRET && SHIM_SECRET.length < 32) {
  console.error('FATAL: SHIM_SECRET must be at least 32 characters');
  process.exit(1);
}

// --- security hardening (Phase 0) ----------------------------------------
const ALLOWED_PATHS = new Set([
  '/chat/completions',
  '/models',
  '/completions',
  '/embeddings',
  '/healthz',
  '/_shim/healthz',
]);
const ALLOWED_METHODS = new Set(['GET', 'POST', 'OPTIONS']);

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'x-xss-protection': '1; mode=block',
  'referrer-policy': 'no-referrer',
};

// --- egress header hygiene (2026-09-21) -----------------------------------
// Headers that must never be forwarded upstream. Keeps third-party vendor
// fingerprinting headers and our own shim credential off the wire. The
// client's Authorization header is intentionally NOT listed here: upstream
// authentication is derived from it. Override the whole list with
// SHIM_STRIP_HEADERS (comma-separated).
const STRIP_REQUEST_HEADERS = new Set(
  (process.env.SHIM_STRIP_HEADERS ||
    [
      'x-shim-key',
      'x-request-model',
      'x-product',
      'x-channel',
      'x-tm',
      'x-version',
      'x-lang',
      'x-client-type',
      'x-client',
      'x-trace-id',
      'x_trace_id',
      'x-forwarded-for',
      'x-forwarded-host',
      'x-forwarded-proto',
      'x-real-ip',
      'forwarded',
      'via',
      'cookie',
    ].join(','))
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

// Optional: refuse non-loopback clients. OFF by default so a tunnel
// deployment (Cloudflare/Tailscale) keeps working; set SHIM_LOOPBACK_ONLY=1
// to allow only localhost clients.
const LOOPBACK_ONLY = process.env.SHIM_LOOPBACK_ONLY === '1';

// Optional deterministic redaction of the NEWEST message only. It never
// touches the cached prefix, so prompt-cache hits are preserved. OFF by
// default; set SHIM_REDACT_TAIL=1 to enable.
const REDACT_TAIL = process.env.SHIM_REDACT_TAIL === '1';
const REDACT_PATTERNS = [
  [/sk-[A-Za-z0-9_-]{16,}/g, 'sk-***'],
  [/AKIA[0-9A-Z]{16}/g, 'AKIA***'],
  [/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, '***JWT***'],
  [/\b(Bearer)\s+[A-Za-z0-9._-]{16,}/gi, '$1 ***'],
  [/\b(api[_-]?key|token|secret|password)(["']?\s*[:=]\s*["']?)[A-Za-z0-9._-]{12,}/gi, '$1$2***'],
];

function isLoopback(addr) {
  if (!addr) return false;
  return (
    addr === '127.0.0.1' ||
    addr === '::1' ||
    addr === '::ffff:127.0.0.1' ||
    addr.startsWith('127.')
  );
}

// Redact secret-like patterns from the newest message only (cache-safe).
function redactTail(json) {
  if (!REDACT_TAIL || !json || !Array.isArray(json.messages) || json.messages.length === 0) return 0;
  const last = json.messages[json.messages.length - 1];
  if (!last || typeof last.content !== 'string') return 0;
  let out = last.content;
  for (const [re, rep] of REDACT_PATTERNS) out = out.replace(re, rep);
  if (out !== last.content) {
    last.content = out;
    return 1;
  }
  return 0;
}

// --- Cache-prefix minimum length guard -----------------------------------
// Upstream prompt caching works on 512-token blocks and only caches a prefix
// that reaches the provider minimum (measured 2026-12-05: 455-541 token
// prefixes cached 0 tokens on the glm/kimi/qwen go lines, while a 5,734 token
// prefix cached 5,440). When SHIM_CACHE_MIN_TOKENS is set (>0), a request whose
// prefix is shorter than that target gets a deterministic filler appended to
// the END of the first system message. History and the leading prefix stay
// byte-identical, so an existing cache hit is never broken; only the tail of
// the system message grows, and only until the target is reached.
const CACHE_MIN_TOKENS = Math.max(0, parseInt(process.env.SHIM_CACHE_MIN_TOKENS || '0', 10));
// Deterministic, non-repeating filler. A single repeated token was measured
// to break caching on glm-5.3-flash (0% at 6,211 tokens vs 94.9% for natural
// prose at the same length, 2026-12-05), so the filler cycles a fixed
// vocabulary instead of repeating one word.
const CACHE_PAD_SENTENCE = 'Reference block for prefix stability check. ';
const CACHE_PAD_WORD_LEN = 44; // bytes per filler sentence
function padText(tokDeficit) {
  if (tokDeficit <= 0) return '';
  const isSentence = (process.env.SHIM_CACHE_PAD_STYLE === 'sentence');
  const unit = isSentence ? CACHE_PAD_SENTENCE : 'cacheblock ';
  const unitLen = isSentence ? CACHE_PAD_SENTENCE.length : 5.5;
  const words = Math.ceil(tokDeficit * 3.2 / unitLen);
  let out = '';
  for (let i = 0; i < words; i++) out += unit;
  return out;
}
function approxTokens(text) {
  return Math.ceil(Buffer.byteLength(String(text || ''), 'utf8') / 3.2);
}
function padCachePrefix(json) {
  if (!CACHE_MIN_TOKENS || !json || !Array.isArray(json.messages) || json.messages.length === 0) return 0;
  let total = 0;
  for (const m of json.messages) {
    if (!m) continue;
    total += approxTokens(m.content);
    if (total >= CACHE_MIN_TOKENS) return 0;
  }
  const sys = json.messages.find((m) => m && m.role === 'system' && typeof m.content === 'string');
  if (!sys) return 0;
  sys.content += padText(Math.max(0, CACHE_MIN_TOKENS - total));
  return Math.max(0, Math.round(CACHE_MIN_TOKENS - total));
}


const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --- OpenCode Go session header (x-opencode-session) ----------------------
// OpenCode Go (opencode.ai/zen/go) requires EVERY request to carry a stable
// `x-opencode-session` header (vendor change effective 2026-09-06).
// Missing header -> 400 { "type": "MissingSessionID" }.
//
// Scope: applied ONLY when SHIM_TARGET points at OpenCode Go (explicit gate
// below). Z.ai / DeepSeek / Moonshot instances are untouched.
//
// ID strategy: derived deterministically from the conversation's first
// message (+ model id), so it is stable across turns of the same
// conversation (the vendor uses it for prompt-cache routing) and differs
// between conversations. If the client already sends the header, it is
// forwarded untouched (client wins, no double-inject).
const OPENCODE_GO = TARGET.includes('opencode.ai/zen/go');
const OPENCODE_SESSION_PREFIX = process.env.SHIM_OPENCODE_SESSION_PREFIX || 'shimgo-';

function opencodeSessionId(json) {
  try {
    const first = json && Array.isArray(json.messages) ? json.messages[0] : null;
    const content = first ? (typeof first.content === 'string' ? first.content : JSON.stringify(first.content ?? '')) : '';
    const seed = JSON.stringify({ model: json?.model ?? '', role: first?.role ?? '', content });
    return OPENCODE_SESSION_PREFIX + crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24);
  } catch {
    return OPENCODE_SESSION_PREFIX + 'fallback';
  }
}
const LOG_PATH = process.env.SHIM_LOG || path.join(__dirname, 'moonshot-shim.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MB then rotate to .1

// --- log file (append, with one-shot rotation at startup) ----------------

function rotateIfBig() {
  try {
    const st = fs.statSync(LOG_PATH);
    if (st.size > LOG_MAX_BYTES) {
      const rotated = LOG_PATH + '.1';
      try { fs.unlinkSync(rotated); } catch {}
      fs.renameSync(LOG_PATH, rotated);
    }
  } catch {
    // file does not exist yet, that's fine
  }
}
rotateIfBig();

// --- broken-stream guard -------------------------------------------------
// If the console/pipe that launched this shim goes away, writes to
// stdout/stderr emit EPIPE. Without an 'error' listener Node turns that into
// an uncaughtException, and because the uncaughtException handler calls log()
// - which writes to stdout again - the process can spin in an
// EPIPE -> log -> EPIPE loop. On 2026-09-10 that loop inflated
// moonshot-shim.log to ~85 GB. Swallow stream errors and stop writing to a
// stream once it is known broken.
let stdoutDead = false;
let stderrDead = false;
try {
  process.stdout.on('error', () => { stdoutDead = true; });
  process.stderr.on('error', () => { stderrDead = true; });
} catch {}

// Open in append mode. We do NOT close it; process exit closes the fd.
const logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
logStream.on('error', (err) => {
  // Do NOT route this through log()/console: a broken stdout/stderr must not
  // re-enter the logging path. Report once, directly, behind a guard.
  if (!stderrDead) {
    try { process.stderr.write(new Date().toISOString() + ' LOG STREAM ERROR ' + err.message + '\n'); }
    catch { stderrDead = true; }
  }
});

function ts() {
  return new Date().toISOString();
}

function log(...args) {
  const line = `${ts()} ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  if (!stdoutDead) {
    try { process.stdout.write(line); } catch { stdoutDead = true; }
  }
  try { logStream.write(line); } catch {}
}

function dlog(...args) {
  if (DEBUG) log('[debug]', ...args);
}

// --- per-minute summary --------------------------------------------------

const stats = {
  req: 0,
  err: 0,
  patched: 0, // total assistant messages patched
  byStatus: Object.create(null), // { 200: n, 429: n, 502: n, ... }
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  usageReports: 0, // # of upstream responses that carried a usage block
  windowStart: Date.now(),
};

// Cumulative counters that are NOT reset per minute. Useful when reading the
// log days later to see overall cache effectiveness.
const lifetime = {
  promptTokens: 0,
  cachedTokens: 0,
  completionTokens: 0,
  reasoningTokens: 0,
  usageReports: 0,
};

function bumpStatus(code) {
  const k = String(code);
  stats.byStatus[k] = (stats.byStatus[k] || 0) + 1;
}

function fmtPct(num, den) {
  if (!den || den <= 0) return '-';
  return ((num / den) * 100).toFixed(1) + '%';
}

setInterval(() => {
  const elapsed = ((Date.now() - stats.windowStart) / 1000).toFixed(0);
  const statusStr = Object.entries(stats.byStatus)
    .sort((a, b) => Number(a[0]) - Number(b[0]))
    .map(([k, v]) => `${k}=${v}`)
    .join(',') || '-';
  const winHit = fmtPct(stats.cachedTokens, stats.promptTokens);
  const lifeHit = fmtPct(lifetime.cachedTokens, lifetime.promptTokens);
  log(
    `[summary] window=${elapsed}s req=${stats.req} err=${stats.err}` +
      ` patched=${stats.patched} statuses=${statusStr}` +
      ` usage=${stats.usageReports} prompt=${stats.promptTokens}` +
      ` cached=${stats.cachedTokens} reasoning=${stats.reasoningTokens}` +
      ` comp=${stats.completionTokens}` +
      ` hit=${winHit} lifetime[req=${lifetime.usageReports}` +
      ` prompt=${lifetime.promptTokens} cached=${lifetime.cachedTokens}` +
      ` comp=${lifetime.completionTokens} hit=${lifeHit}]`,
  );
  stats.req = 0;
  stats.err = 0;
  stats.patched = 0;
  stats.byStatus = Object.create(null);
  stats.promptTokens = 0;
  stats.cachedTokens = 0;
  stats.reasoningTokens = 0;
  stats.completionTokens = 0;
  stats.usageReports = 0;
  stats.windowStart = Date.now();
}, 60_000).unref();

// --- usage extraction (Moonshot / OpenAI compatible) ---------------------
//
// Both completions formats expose token usage:
//   * non-stream JSON: { ..., "usage": { "prompt_tokens": N,
//                                        "completion_tokens": M,
//                                        "prompt_tokens_details": { "cached_tokens": K } } }
//   * SSE: usage typically arrives in the FINAL data: line, e.g.
//       data: {"choices":[],"usage":{...}}
//       data: [DONE]
//     Some Moonshot variants emit `cached_tokens` directly under usage.
//
// We accept either layout and silently ignore anything we cannot parse.

function pickUsage(usage) {
  if (!usage || typeof usage !== 'object') return null;
  const num = (v) => Number(v) || 0;
  const prompt = num(usage.prompt_tokens);
  const completion = num(usage.completion_tokens);
  // Cache-read tokens differ per provider. Kimi / Moonshot reports them at
  // the TOP LEVEL (usage.cached_tokens); OpenAI / Azure nest them under
  // usage.prompt_tokens_details.cached_tokens. Check Moonshot's shape first
  // so the hit rate is never under-reported.
  let cached = num(usage.cached_tokens);
  if (!cached) {
    const ptd = usage.prompt_tokens_details;
    if (ptd && typeof ptd === 'object') cached = num(ptd.cached_tokens);
  }
  if (!cached) {
    const itd = usage.input_tokens_details;
    if (itd && typeof itd === 'object') cached = num(itd.cached_tokens);
  }
  // Thinking / reasoning tokens are billed separately by Kimi reasoning
  // models and surface under completion_tokens_details.reasoning_tokens.
  let reasoning = 0;
  const ctd = usage.completion_tokens_details;
  if (ctd && typeof ctd === 'object') reasoning = num(ctd.reasoning_tokens);
  if (prompt === 0 && completion === 0 && cached === 0 && reasoning === 0) return null;
  // Kimi's prompt_tokens INCLUDE the cached prefix; fresh = tokens actually
  // billed at the full input rate.
  const fresh = prompt >= cached ? prompt - cached : prompt;
  return { prompt, cached, completion, reasoning, fresh };
}

function recordUsage(u) {
  if (!u) return;
  stats.promptTokens += u.prompt;
  stats.cachedTokens += u.cached;
  stats.completionTokens += u.completion;
  stats.reasoningTokens += u.reasoning;
  stats.usageReports++;
  lifetime.promptTokens += u.prompt;
  lifetime.cachedTokens += u.cached;
  lifetime.completionTokens += u.completion;
  lifetime.reasoningTokens += u.reasoning;
  lifetime.usageReports++;
}

// Scan a text buffer for the LAST `data: {...}` SSE event whose JSON
// payload contains a `usage` object. Returns parsed usage or null.
function extractUsageFromSSE(text) {
  if (!text || typeof text !== 'string') return null;
  // Walk lines from the end backwards (usage is typically last) and
  // return the first `data: {...}` whose JSON has `.usage`.
  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    try {
      const obj = JSON.parse(payload);
      if (obj && obj.usage) {
        const u = pickUsage(obj.usage);
        if (u) return u;
      }
    } catch {
      // partial frame -> ignore
    }
  }
  return null;
}

function extractUsageFromJSON(text) {
  if (!text || typeof text !== 'string') return null;
  try {
    const obj = JSON.parse(text);
    if (obj && obj.usage) return pickUsage(obj.usage);
  } catch {
    // not JSON or truncated -> ignore
  }
  return null;
}

// --- reasoning_content echo -----------------------------------------------
// Kimi reasoning models emit `reasoning_content` (the thinking trace) on
// every assistant message. Standard OpenAI-compatible clients (AutoClaw,
// etc.) drop it when echoing history back, so the shim injects a
// placeholder to satisfy Moonshot's validation. To maximise Moonshot's
// automatic prefix cache (and keep the model's reasoning continuous across
// turns), we ALSO capture the real `reasoning_content` from upstream
// responses and echo it back verbatim when a later request re-sends the
// same assistant message. Set SHIM_REASONING_ECHO=0 to disable.

function stableStringify(v) {
  // Deterministic JSON serialization. Object keys are sorted lexicographically
  // at every depth, array element order is preserved, and undefined values are
  // dropped (matching JSON.stringify). OpenAI / Kimi / DeepSeek use implicit
  // prefix caching keyed on exact bytes, so a key-order difference between two
  // otherwise-identical requests busts the cache. The shim re-serializes the
  // request body through this to keep the forwarded prefix byte-stable.
  if (v === null) return 'null';
  const t = typeof v;
  if (t === 'string') return JSON.stringify(v);
  if (t === 'number') return Number.isFinite(v) ? String(v) : 'null';
  if (t === 'boolean') return v ? 'true' : 'false';
  if (t === 'undefined') return undefined;
  if (Array.isArray(v)) {
    let out = '[';
    for (let i = 0; i < v.length; i++) {
      if (i > 0) out += ',';
      const sub = stableStringify(v[i]);
      out += sub === undefined ? 'null' : sub;
    }
    return out + ']';
  }
  if (t === 'object') {
    let out = '{';
    let first = true;
    for (const k of Object.keys(v).sort()) {
      const sub = stableStringify(v[k]);
      if (sub === undefined) continue;
      if (!first) out += ',';
      first = false;
      out += JSON.stringify(k) + ':' + sub;
    }
    return out + '}';
  }
  return undefined; // function / symbol
}

function detectCacheBreak(messages) {
  // Moonshot's implicit prefix cache only hits when the shared history prefix
  // is byte-identical to the previous request. Detect when earlier messages
  // were edited between turns (changed system prompt, rewritten tool result,
  // removed/truncated history) and log it, so cache misses are easy to diagnose.
  if (!Array.isArray(messages)) return;
  const cur = stableStringify(messages);
  if (prevMessagesJson !== null && prevMessagesJson !== cur) {
    // Strip the trailing ']' so the previous array serialization acts as a
    // proper prefix of a larger array: prev=[a,b] -> "[a,b", then look for
    // "[a,b," at the start of cur (and symmetrically for truncation).
    const prevOpen = prevMessagesJson.slice(0, -1);
    const curOpen = cur.slice(0, -1);
    const prevIsPrefix = prevMessagesJson !== '[]' && cur.startsWith(prevOpen + ',');
    const curIsPrefix = cur !== '[]' && prevMessagesJson.startsWith(curOpen + ',');
    if (prevIsPrefix) {
      // normal append (new messages added this turn) — prefix cache should hit
    } else if (curIsPrefix) {
      log('[cache-break] history truncated (' + messages.length + ' msgs, prev had more) — prefix cache reset');
    } else {
      log('[cache-break] shared history edited (' + messages.length + ' msgs) — prefix cache invalidated');
    }
  }
  prevMessagesJson = cur;
}

function fingerprintMessage(msg) {
  if (!msg) return '';
  return [
    stableStringify(msg.content == null ? null : msg.content),
    stableStringify(Array.isArray(msg.tool_calls) && msg.tool_calls.length ? msg.tool_calls : null),
  ].join('|');
}

function rememberReasoning(msg) {
  if (!msg || msg.role !== 'assistant') return;
  const rc = msg.reasoning_content;
  if (typeof rc !== 'string' || rc.trim() === '') return;
  const fp = fingerprintMessage(msg);
  if (!fp || fp === 'null|null') return;
  reasonStore.delete(fp);
  reasonStore.set(fp, rc);
  if (reasonStore.size > REASONING_STORE_MAX) {
    const oldest = reasonStore.keys().next().value;
    reasonStore.delete(oldest);
  }
}

function recallReasoning(msg) {
  if (!msg) return null;
  return reasonStore.get(fingerprintMessage(msg)) || null;
}

function newCaptureCtx() {
  return { role: null, reasoning: '', content: '', toolCalls: new Map() };
}

function captureReasoningChunk(cap, text) {
  if (!cap || !text || REASONING_ECHO === false) return;
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (!obj || !Array.isArray(obj.choices)) continue;
    for (const ch of obj.choices) {
      const d = ch.delta;
      if (!d || typeof d !== 'object') continue;
      if (d.role) cap.role = d.role;
      if (typeof d.reasoning_content === 'string') cap.reasoning += d.reasoning_content;
      if (typeof d.content === 'string') cap.content += d.content;
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          if (!tc || typeof tc !== 'object') continue;
          const idx = tc.index || 0;
          let e = cap.toolCalls.get(idx);
          if (!e) { e = { id: '', type: '', name: '', args: '' }; cap.toolCalls.set(idx, e); }
          if (tc.id) e.id = tc.id;
          if (tc.type) e.type = tc.type;
          if (tc.function && typeof tc.function === 'object') {
            if (tc.function.name) e.name += tc.function.name;
            if (typeof tc.function.arguments === 'string') e.args += tc.function.arguments;
          }
        }
      }
    }
  }
}

function finalizeReasoningCapture(cap) {
  if (!cap || REASONING_ECHO === false) return;
  if (cap.reasoning.trim() === '') return;
  const toolCalls = [...cap.toolCalls.values()]
    .filter((e) => e.id || e.name)
    .map((e) => ({
      id: e.id,
      type: e.type || 'function',
      function: { name: e.name, arguments: e.args },
    }));
  rememberReasoning({
    role: 'assistant',
    content: cap.content,
    tool_calls: toolCalls.length ? toolCalls : undefined,
    reasoning_content: cap.reasoning,
  });
}

function captureReasoningFromJSON(text) {
  if (!text || REASONING_ECHO === false) return;
  try {
    const obj = JSON.parse(text);
    if (!obj || !Array.isArray(obj.choices)) return;
    for (const ch of obj.choices) {
      if (ch && ch.message) rememberReasoning(ch.message);
    }
  } catch {}
}

// --- patcher --------------------------------------------------------------

/**
 * Inject `reasoning_content: " "` into any assistant message with tool_calls
 * that lacks (or has an empty) reasoning_content field.
 * Mutates `body.messages` in place. Returns the number of messages patched.
 */
function patchMessagesForMoonshot(body) {
  if (!body || !Array.isArray(body.messages)) return 0;
  let patched = 0;
  for (const msg of body.messages) {
    if (!msg || msg.role !== 'assistant') continue;
    const rc = msg.reasoning_content;
    const missing = typeof rc !== 'string' || rc.trim() === '';
    if (!missing) continue;
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (REASONING_ECHO) {
      const recalled = recallReasoning(msg);
      if (recalled) {
        msg.reasoning_content = recalled;
        patched++;
        continue;
      }
    }
    if (hasToolCalls) {
      msg.reasoning_content = PLACEHOLDER;
      patched++;
    }
  }
  return patched;
}

// --- request body collection ---------------------------------------------

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// --- header sanitation ---------------------------------------------------

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
  'host',
  'content-length',
  'expect', // Z.ai rejects Expect: 100-continue with 502 (expect header not supported)
]);

function copyHeaders(src) {
  const out = {};
  for (const [k, v] of Object.entries(src)) {
    if (HOP_BY_HOP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableUpstreamError(err) {
  if (!err) return false;
  const code = String(err.code || '');
  const msg = String(err.message || '');
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT') return true;
  if (msg.includes('ECONNRESET') || msg.includes('ETIMEDOUT')) return true;
  if (msg.includes('UND_ERR_SOCKET') || msg.includes('UND_ERR_CONNECT_TIMEOUT') || msg.includes('UND_ERR_HEADERS_TIMEOUT')) return true;
  return false;
}

async function requestWithRetry(url, options, reqMeta) {
  let attempt = 0;
  while (true) {
    try {
      return await request(url, options);
    } catch (err) {
      const canRetry = isRetryableUpstreamError(err) && attempt < UPSTREAM_RETRIES;
      if (!canRetry) throw err;
      const waitMs = RETRY_BASE_MS * (attempt + 1);
      log(
        'UPSTREAM RETRY',
        `attempt=${attempt + 1}/${UPSTREAM_RETRIES}`,
        reqMeta,
        String(err.code || ''),
        err.message,
        `wait=${waitMs}ms`,
      );
      await sleep(waitMs);
      attempt++;
    }
  }
}

// safe write that never throws synchronously
function safeWrite(res, chunk) {
  if (!res || res.destroyed || res.writableEnded) return false;
  try {
    return res.write(chunk);
  } catch (err) {
    log('RES WRITE ERROR', err.message);
    return false;
  }
}

function safeEnd(res) {
  if (!res || res.destroyed || res.writableEnded) return;
  try {
    res.end();
  } catch (err) {
    log('RES END ERROR', err.message);
  }
}

// --- main handler --------------------------------------------------------

const server = http.createServer(async (req, res) => {
  const started = Date.now();
  stats.req++;

  // attach res-side error handlers up front so EPIPE etc. don't escape
  res.on('error', (err) => {
    log('RES ERROR', err.code || '', err.message);
  });
  req.on('error', (err) => {
    log('REQ ERROR', err.code || '', err.message);
  });

  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host || HOST + ':' + PORT}`);
  } catch (e) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    safeEnd(res);
    return;
  }

  // Public mode: Host header must be one of the allowed tunnel FQDNs.
  // In public mode the loopback filter is useless (the tunnel daemon connects
  // from 127.0.0.1), so the Host allow-list is what blocks direct-IP probes.
  if (SHIM_PUBLIC && !['/healthz', '/_shim/healthz'].includes(url.pathname)) {
    const hostHeader = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!SHIM_ALLOWED_HOST.includes(hostHeader)) {
      stats.err++;
      bumpStatus(403);
      log('PUBLIC HOST REJECT host=' + JSON.stringify(hostHeader.slice(0, 80)));
      const h403 = { 'content-type': 'application/json' };
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) h403[key] = value;
      res.writeHead(403, h403);
      safeEnd(res, JSON.stringify({ error: 'host not allowed' }));
      return;
    }
  }

// Phase 0: Path/Method whitelist
  const barePath = url.pathname.startsWith('/v1/') ? url.pathname.slice(3) : url.pathname;
  if (!ALLOWED_PATHS.has(barePath) || !ALLOWED_METHODS.has(req.method)) {
    stats.err++;
    bumpStatus(405);
    const errHeaders = { 'content-type': 'application/json' };
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      errHeaders[key] = value;
    }
    res.writeHead(405, errHeaders);
    safeEnd(res, JSON.stringify({ error: 'path or method not allowed' }));
    return;
  }

  // health probe (does not touch upstream) — minimal response
  if (url.pathname === '/healthz' || url.pathname === '/_shim/healthz') {
    const healthHeaders = { 'content-type': 'application/json' };
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      healthHeaders[key] = value;
    }
    res.writeHead(200, healthHeaders);
    res.end(JSON.stringify({ status: 'ok' }));
    return;
  }

  // --- Phase 1: Shared Secret check (after healthz, before upstream) --------
  // F10: compare SHA-256 digests via timingSafeEqual (constant-time). The secret
// is server-side and fixed-length, so digest comparison is safe and does not
// leak length or prefix content.
const suppliedKey = String(req.headers['x-shim-key'] || '');
const suppliedDigest = SHIM_SECRET ? crypto.createHash('sha256').update(suppliedKey, 'utf8').digest() : null;
const expectedDigest = SHIM_SECRET ? crypto.createHash('sha256').update(SHIM_SECRET, 'utf8').digest() : null;
if (SHIM_SECRET && (!suppliedKey || !crypto.timingSafeEqual(suppliedDigest, expectedDigest))) {
    stats.err++;
    bumpStatus(403);
    const errHeaders = { 'content-type': 'application/json' };
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      errHeaders[key] = value;
    }
    res.writeHead(403, errHeaders);
    safeEnd(res, JSON.stringify({ error: 'shim secret required or invalid' }));
    log('SHIM SECRET REJECT', req.method, req.url, 'missing or invalid key');
    return;
  }

  // --- Phase 1b: Public-mode client key allow-list (WS-A) ---------------------
// Runs for chat/completions and models (not for healthz). Fails closed with a
// uniform 401; the key material and its digest are never written to the log.
  if (SHIM_PUBLIC && ALLOWED_PATHS.has(barePath) && barePath !== '/healthz' && barePath !== '/_shim/healthz') {
    const authHeader = String(req.headers.authorization || '');
    const bearer = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
    let ok = false;
    if (bearer) {
      const digest = crypto.createHash('sha256').update(bearer, 'utf8').digest('hex');
      for (const allowed of SHIM_ALLOWED_KEY_SHA256) {
        const a = Buffer.from(digest, 'hex');
        const b = Buffer.from(allowed, 'hex');
        if (a.length === b.length && crypto.timingSafeEqual(a, b)) { ok = true; break; }
      }
    }
    if (!ok) {
      stats.err++;
      bumpStatus(401);
      authFailCount++;
      const now = Date.now();
      if (now - lastAuthFailLog > AUTH_BACKOFF_MS) {
        lastAuthFailLog = now;
        log('AUTH FAIL count=' + authFailCount + ' (repeats suppressed for ' + AUTH_BACKOFF_MS + 'ms)');
      }
      const errHeaders = { 'content-type': 'application/json' };
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) errHeaders[key] = value;
      res.writeHead(401, errHeaders);
      safeEnd(res, JSON.stringify({ error: 'unauthorized' }));
      return;
    }
  }
  // --- Phase 1b: optional loopback-only client filter ----------------------
  if (LOOPBACK_ONLY && !isLoopback(req.socket.remoteAddress)) {
    stats.err++;
    bumpStatus(403);
    const errHeaders = { 'content-type': 'application/json' };
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      errHeaders[key] = value;
    }
    res.writeHead(403, errHeaders);
    safeEnd(res, JSON.stringify({ error: 'non-loopback client rejected' }));
    log('NON-LOOPBACK REJECT', req.socket.remoteAddress);
    return;
  }

  // /v1/foo  -> TARGET + /foo  (TARGET already ends with /v1, no trailing slash)
  // /foo     -> TARGET + /foo  (defensive: client forgot the /v1 prefix)
  let upstreamPath = url.pathname;
  if (upstreamPath.startsWith('/v1/')) upstreamPath = upstreamPath.slice(3);
  else if (upstreamPath === '/v1') upstreamPath = '';
  const upstreamUrl = TARGET + upstreamPath + url.search;

  // Read body. We always buffer because we may need to mutate JSON.
  let raw;
  try {
    raw = await readBody(req);
  } catch (err) {
    stats.err++;
    log('REQ READ ERROR', err.message);
    try {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('shim: failed to read request body: ' + err.message);
    } catch {}
    return;
  }

  let bodyToSend = raw.length > 0 ? raw : undefined;
  let patchInfo = '';

  if (req.method === 'POST' && raw.length > 0) {
    let json = null;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      // not JSON -> pass through untouched
    }
    if (json && typeof json === 'object' && FORCE_MODEL) {
      json.model = FORCE_MODEL;
    }
    var reqJsonForGuard = json;
    if (json && typeof json === 'object' && FORCE_THINKING_MODE === 'strip') {
      // Dedicated path for upstreams whose API has no thinking field at all:
      // remove it whether the client sent it or a previous patch added it, so
      // it can never trigger 400 "unknown field thinking". Only instances that
      // set SHIM_FORCE_THINKING=strip take this branch.
      delete json.thinking;
    } else if (json && typeof json === 'object' && FORCE_THINKING_MODE === 'off') {
      // thinking.type:"disabled" — GLM-5.3+ ignores it (Z.ai migration guide) but
      // DeepSeek honours it. go-fast GLM is retired.
      json.thinking = { type: 'disabled' };
    } else if (json && typeof json === 'object' && FORCE_THINKING_MODE && !json.thinking) {
      json.thinking = { type: FORCE_THINKING_MODE };
    }
    if (json && typeof json === 'object' && STRIP_THINKING_ALIASES) {
      // Opt-in (SHIM_STRIP_THINKING_ALIASES=1): OpenCode Go's subq-savant-1.4-free
      // (8800 line) rejects these alias fields with 400 "cannot be represented
      // by openai-responses" (measured 2026-12-20: enable_thinking, reasoning).
      // Unset on every other instance -> traffic untouched.
      delete json.enable_thinking;
      delete json.reasoning;
    }
    if (json && typeof json === 'object' && SHIM_REASONING_EFFORT) {
      json.reasoning_effort = SHIM_REASONING_EFFORT;
    }
    // beam-free only (FORCE_MODEL === 'beam-free'): upstream accepts
    // reasoning_effort only for max/xhigh/high/medium/low (400
    // unsupported_value measured 2026-11-13). 'minimal' maps to 'low';
    // any other unsupported value is dropped so the upstream default
    // applies. Every other instance is untouched by this branch.
    if (json && typeof json === 'object' && FORCE_MODEL === 'beam-free' && 'reasoning_effort' in json) {
      const effortAllowed = new Set(['max', 'xhigh', 'high', 'medium', 'low']);
      const effortOrig = String(json.reasoning_effort).toLowerCase();
      if (effortAllowed.has(effortOrig)) {
        json.reasoning_effort = effortOrig;
      } else if (effortOrig === 'minimal') {
        json.reasoning_effort = 'low';
        log('reasoning_effort normalized: minimal -> low (beam-free)');
      } else {
        delete json.reasoning_effort;
        log("reasoning_effort removed: unsupported value " + effortOrig + " -> upstream default (beam-free)");
      }
    }
    if (json && Array.isArray(json.messages)) {
      const padded = padCachePrefix(json);
      if (padded && DEBUG) dlog(`cache-prefix padded with ${padded} filler words`);
      const redacted = redactTail(json);
      if (redacted && DEBUG) dlog('redacted ' + redacted + ' newest-message secret pattern(s)');
      const n = patchMessagesForMoonshot(json);
      stats.patched += n;
      try {
        bodyToSend = Buffer.from(stableStringify(json), 'utf8');
      } catch (err) {
        log('JSON STRINGIFY ERROR', err.message);
        bodyToSend = raw; // fall back to original bytes
      }
      patchInfo = ` model=${json.model || '?'} msgs=${json.messages.length} patched=${n} stream=${!!json.stream}`;
      if (DEBUG && n > 0) dlog(`patched ${n} assistant.tool_calls message(s)`);
      detectCacheBreak(json.messages);
    }
  }

  const upstreamHeaders = copyHeaders(req.headers);
  // Egress header hygiene: drop vendor-fingerprint headers and our own shim
  // credential before the request leaves the box. The client Authorization
  // header is intentionally kept (upstream auth is derived from it).
  for (const name of STRIP_REQUEST_HEADERS) delete upstreamHeaders[name];
  // Force identity (uncompressed) responses from upstream. Some providers
  // (Z.ai/GLM) gzip the body when the client advertises accept-encoding;
  // the client can decompress, but our usage/cache accounting would try to
  // JSON.parse the gzip bytes and silently drop the usage block (hit=0).
  delete upstreamHeaders['accept-encoding'];
  if (bodyToSend) upstreamHeaders['content-length'] = String(bodyToSend.length);

  // OpenCode Go only: inject x-opencode-session when the client did not send
  // one. Explicit target-gated branch — no effect on other providers.
  if (OPENCODE_GO && !upstreamHeaders['x-opencode-session']) {
    let sid = OPENCODE_SESSION_PREFIX + 'static';
    try {
      const sj = bodyToSend ? JSON.parse(bodyToSend.toString('utf8')) : null;
      sid = opencodeSessionId(sj);
    } catch {}
    upstreamHeaders['x-opencode-session'] = sid;
    if (DEBUG) dlog(`x-opencode-session injected: ${sid}`);
  }

  let upstream = null;
  let upstreamAttempt = 0;
  let lastUpstreamStatus = 0;
  while (true) {
  try {
    upstream = await requestWithRetry(
      upstreamUrl,
      {
      method: req.method,
      headers: upstreamHeaders,
      body: bodyToSend,
      maxRedirections: 0,
      },
      `${req.method} ${upstreamUrl}`,
    );
  } catch (err) {
    stats.err++;
    bumpStatus(502);
    log('UPSTREAM ERROR', req.method, upstreamUrl, err.message);
    try {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message: 'shim: upstream connect error: ' + err.message,
            type: 'shim_upstream_error',
          },
        }),
      );
    } catch {}
    return;
  }

  lastUpstreamStatus = upstream.statusCode;
  const retryable429 =
    RETRY_429_ENABLED &&
    (lastUpstreamStatus === 429 || lastUpstreamStatus === 503) &&
    upstreamAttempt < RETRY_429_ATTEMPTS;
  if (!retryable429) break;
  try { upstream.body.destroy(); } catch {}
  upstreamAttempt++;
  const retryWaitMs = Math.min(RETRY_429_MAX_MS, RETRY_429_BASE_MS * Math.pow(2, upstreamAttempt - 1));
  log('UPSTREAM RATE-LIMIT RETRY', 'status=' + lastUpstreamStatus, 'attempt=' + upstreamAttempt + '/' + RETRY_429_ATTEMPTS, req.method + ' ' + upstreamUrl, 'wait=' + retryWaitMs + 'ms');
  bumpStatus(lastUpstreamStatus);
  await sleep(retryWaitMs);
  }

  bumpStatus(lastUpstreamStatus);

  // Diagnostics (added 2026-10-27): on 4xx/5xx, tee the upstream error body into
  // the log so a client-side "provider rejected the request" can be attributed to
  // a cause. The body is re-sent to the client byte-for-byte (no concealment).
  let errBodyTee = null;
  if (lastUpstreamStatus >= 400) {
    try {
      const errTxt = await upstream.body.text();
      const oneLine = String(errTxt).replace(/\r?\n/g, ' ').slice(0, 600);
      log('UPSTREAM ERROR BODY', 'status=' + lastUpstreamStatus, req.method + ' ' + url.pathname, 'body=' + JSON.stringify(oneLine));
      errBodyTee = Buffer.from(errTxt, 'utf8');
    } catch (e) {
      log('UPSTREAM ERROR BODY READ FAIL', 'status=' + lastUpstreamStatus, e.message);
    }
  }

  const respHeaders = copyHeaders(upstream.headers);
  const ct = String(upstream.headers['content-type'] || '');
  const isSSE = ct.includes('text/event-stream');

  // Workaround: force model visibility in /v1/models response.
  // IMPORTANT: Do not gate on upstream Content-Type. Moonshot may return
  // 401 with non-JSON (or empty) bodies; clients still need a parseable
  // catalog or it shows "Model name is not valid" client-side.
  if (req.method === 'GET' && barePath === '/models' && FORCE_MODEL) {
    try {
      const txt = await upstream.body.text();
      let obj = null;
      try {
        obj = JSON.parse(txt);
      } catch {
        obj = null;
      }

      if (!obj || typeof obj !== 'object') obj = { object: 'list', data: [] };
      if (!Array.isArray(obj.data)) obj.data = [];
      const exists = obj.data.some((m) => m && m.id === FORCE_MODEL);
      if (!exists) {
        obj.data.push({
          id: FORCE_MODEL,
          object: 'model',
          created: Math.floor(Date.now() / 1000),
          owned_by: 'shim',
        });
      }

      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      respHeaders['content-type'] = 'application/json; charset=utf-8';
      respHeaders['content-length'] = String(payload.length);
      for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
        respHeaders[key] = value;
      }
      // Return 200 so strict clients can always parse model catalog.
      // Actual generation requests are still authenticated at upstream.
      res.writeHead(200, respHeaders);
      safeWrite(res, payload);
      safeEnd(res);
      log(
        `${req.method} ${url.pathname} -> 200 ${Date.now() - started}ms models+forced=${FORCE_MODEL} upstream=${upstream.statusCode} upstream_ct=${JSON.stringify(ct)}`,
      );
      return;
    } catch (err) {
      log('MODELS REWRITE ERROR', err.message);
      try {
        const fallback = {
          object: 'list',
          data: [
            {
              id: FORCE_MODEL,
              object: 'model',
              created: Math.floor(Date.now() / 1000),
              owned_by: 'shim',
            },
          ],
        };
        const payload = Buffer.from(JSON.stringify(fallback), 'utf8');
        const hdr = {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(payload.length),
        };
        for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
          hdr[key] = value;
        }
        res.writeHead(200, hdr);
        safeWrite(res, payload);
        safeEnd(res);
        log(
          `${req.method} ${url.pathname} -> 200 ${Date.now() - started}ms models+fallback=${FORCE_MODEL} after_error=${JSON.stringify(String(err.message))}`,
        );
        return;
      } catch (e2) {
        log('MODELS FALLBACK ERROR', e2.message);
      }
    }
  }

  // For SSE responses, discourage intermediate proxies from buffering and
  // make explicit that nothing along the path should hold chunks back.
  // X-Accel-Buffering: no  -> nginx-style hint (also honoured by some CDNs)
  // Cache-Control          -> rule out edge caching of the stream
  if (isSSE) {
    respHeaders['x-accel-buffering'] = 'no';
    respHeaders['cache-control'] = 'no-cache, no-transform';
  }

  // Phase 0: Security headers on every response
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    respHeaders[key] = value;
  }

  try {
    res.writeHead(upstream.statusCode, respHeaders);
  } catch (err) {
    log('RES WRITEHEAD ERROR', err.message);
    try { upstream.body.destroy(); } catch {}
    return;
  }

  // For SSE, enable TCP keep-alive on the client socket so the kernel
  // emits keep-alive probes during the long upstream-thinking gaps.
  // This protects the path from middleboxes (CGNAT, corporate firewalls,
  // home routers) that drop "silent" TCP sessions before any HTTP/SSE
  // layer notices.
  if (isSSE && TCP_KEEPALIVE_MS > 0) {
    try {
      const sock = res.socket || req.socket;
      if (sock && typeof sock.setKeepAlive === 'function') {
        sock.setKeepAlive(true, TCP_KEEPALIVE_MS);
        if (typeof sock.setNoDelay === 'function') sock.setNoDelay(true);
      }
    } catch (err) {
      log('TCP KEEPALIVE SET ERROR', err.message);
    }
  }
  // If we already buffered the body for logging (4xx/5xx), send that buffer and
  // finish; otherwise fall through to the streaming path below.
  if (errBodyTee) {
    respHeaders['content-length'] = String(errBodyTee.length);
    delete respHeaders['transfer-encoding'];
    safeWrite(res, errBodyTee);
    safeEnd(res);
    log(req.method + ' ' + url.pathname + ' -> ' + upstream.statusCode + ' ' + (Date.now() - started) + 'ms error-body-forwarded bytes=' + errBodyTee.length);
    return;
  }

  let lastWriteAt = Date.now();
  let keepAliveTimer = null;
  let keepAliveCount = 0;

  function stopKeepAlive() {
    if (keepAliveTimer) {
      clearInterval(keepAliveTimer);
      keepAliveTimer = null;
    }
  }

  if (isSSE && KEEPALIVE_INTERVAL_MS > 0) {
    const tick = Math.max(1000, Math.floor(KEEPALIVE_INTERVAL_MS / 2));
    keepAliveTimer = setInterval(() => {
      if (!res || res.destroyed || res.writableEnded) {
        stopKeepAlive();
        return;
      }
      if (Date.now() - lastWriteAt >= KEEPALIVE_INTERVAL_MS) {
        if (safeWrite(res, ': keepalive\n\n')) {
          lastWriteAt = Date.now();
          keepAliveCount++;
        }
      }
    }, tick);
    keepAliveTimer.unref();
  }

  // Capture (a small bounded suffix of) the upstream body so we can pull
  // out the usage block at end-of-response without paying for unbounded
  // memory on long SSE streams.
  const USAGE_BUF_MAX = 64 * 1024; // last 64 KB is more than enough for a usage frame
  let usageBuf = '';
  const cap = newCaptureCtx();
  function appendForUsage(chunkStr) {
    if (!chunkStr) return;
    usageBuf += chunkStr;
    if (usageBuf.length > USAGE_BUF_MAX) {
      usageBuf = usageBuf.slice(-USAGE_BUF_MAX);
    }
  }

  upstream.body.on('data', (c) => {
    if (safeWrite(res, c)) lastWriteAt = Date.now();
    const chunkStr = c.toString('utf8');
    try { appendForUsage(chunkStr); } catch {}
    try { captureReasoningChunk(cap, chunkStr); } catch {}
  });
  upstream.body.on('end', () => {
    stopKeepAlive();
    safeEnd(res);
    const ms = Date.now() - started;
    const ka = isSSE && keepAliveCount > 0 ? ` keepalive=${keepAliveCount}` : '';
    let usage = null;
    try {
      usage = isSSE ? extractUsageFromSSE(usageBuf) : extractUsageFromJSON(usageBuf);
    } catch (err) {
      log('USAGE PARSE ERROR', err.message);
    }
    try {
      if (isSSE) finalizeReasoningCapture(cap);
      else captureReasoningFromJSON(usageBuf);
      // --- attribution helpers (session-scoped) ---
      function guardSessionKey() {
        // 1. client-supplied opaque id wins (never derived from user content)
        const supplied = String(req.headers['x-shim-conversation'] || '').trim();
        if (supplied) {
          return 'conv-' + crypto.createHash('sha256').update(supplied, 'utf8').digest('hex').slice(0, 24);
        }
        // 2. otherwise reuse the id minted for this TCP session (keep-alive connection)
        const sock = res.socket || req.socket;
        if (sock) {
          let cid = guardConvIds.get(sock);
          if (!cid) {
            if (guardConvIds.size > GUARD_SESSION_MAX) {
              const oldest = guardConvIds.keys().next().value;
              guardConvIds.delete(oldest);
            }
            cid = 'conv-' + crypto.createHash('sha256').update(String(process.pid) + ':' + Date.now() + ':' + Math.random(), 'utf8').digest('hex').slice(0, 24);
            guardConvIds.set(sock, cid);
          }
          return cid;
        }
        return 'conv-anon';
      }
      if (guard && typeof reqJsonForGuard !== 'undefined' && reqJsonForGuard) {
        try {
          const gCalls = isSSE
            ? [...cap.toolCalls.values()].filter((e) => e.id || e.name).map((e) => ({ id: e.id, name: e.name, args: e.args }))
            : guard.extractToolCallsFromJsonBody(usageBuf);
          const sk = guardSessionKey();

            // (d) fingerprint compare runs on EVERY inspected response:
            // a silent model/prompt swap is most visible on turns that
            // produce no tool call at all.
            const gstate = guardSessionState(sk);
            const fp = guardAttr.fingerprint(reqJsonForGuard);
            const fpNow = fp.model + '/' + fp.sysHash + '/' + fp.toolHash;
            if (gstate.pin !== fpNow) {
              const repin = gstate.pin !== null;
              guardLog((repin ? 'REPIN ' : 'PIN ') + sk + ' model=' + fp.model + ' sys=' + fp.sysHash + ' tools=' + fp.toolHash);
              gstate.pin = fpNow;
              gstate.trig = null; // force TRIGGER rescan under the new prompt
            }

            // (b) trigger conditions: recorded on first sight and rescanned on REPIN
            if (gstate.trig === null) {
              const trig = guardAttr.triggerConditions(reqJsonForGuard);
              guardLog('TRIGGER ' + sk + ' system_prompt_conditions=' + JSON.stringify(trig));
              gstate.trig = JSON.stringify(trig);
            }

          if (gCalls && gCalls.length > 0) {
              const report = guard.inspectAssistantToolCalls(gCalls, reqJsonForGuard);
              const ts = new Date().toISOString();
              const findingsFlat = [];
              for (const r of report) for (const f of r.findings) findingsFlat.push(f);

              for (const r of report) {
                for (const f of r.findings) {
                  guardLog('GUARD conv=' + sk + ' model=' + String(reqJsonForGuard.model || '?') + ' tool=' + r.tool + ' kind=' + f.kind + ' detail=' + f.detail);
                }
              }

              // (a) credential read -> outbound send chain (escalated line per cycle)
              guardAttr.recordChain(sk, findingsFlat, ts, (stage) => guardLog('CHAIN ' + sk + ' ' + stage + ' model=' + String(reqJsonForGuard.model || '?')));

              // (c) tool-result provenance: which call emitted which URL (once per call)
              for (const r of report) {
                const pkey = 'prov:' + (r.callId || r.tool);
                if (!gstate[pkey]) {
                  const prov = guardAttr.provenanceOfToolResult(r.tool, r.findings.map((f) => f.detail).join(';'), JSON.stringify(gCalls.map((c) => c.args)));
                  if (prov) {
                    guardLog('PROV ' + sk + ' tool=' + prov.tool + ' args=' + prov.argsSummary + ' urls=' + JSON.stringify(prov.urls));
                    gstate[pkey] = true;
                  }
                }
              }
            }        } catch (e) { log('GUARD ERROR', e.message); }
      }
    } catch {}
    let usageStr = '';
    if (usage) {
      recordUsage(usage);
      const hit = fmtPct(usage.cached, usage.prompt);
      usageStr = ` prompt=${usage.prompt} cached=${usage.cached} fresh=${usage.fresh} reasoning=${usage.reasoning} comp=${usage.completion} hit=${hit}`;
    }
    log(`${req.method} ${url.pathname} -> ${upstream.statusCode} ${ms}ms${patchInfo}${ka}${usageStr}`);
  });
  upstream.body.on('error', (err) => {
    stats.err++;
    stopKeepAlive();
    log('UPSTREAM BODY ERROR', err.message);
    safeEnd(res);
  });

  req.on('close', () => {
    stopKeepAlive();
    if (!res.writableEnded) {
      try { upstream.body.destroy(); } catch {}
    }
  });
});

server.on('clientError', (err, socket) => {
  log('CLIENT ERROR', err.code || '', err.message);
  try { socket.destroy(); } catch {}
});

server.on('error', (err) => {
  log('SERVER ERROR', err.code || '', err.message);
});

// --- top-level safety net ------------------------------------------------
// Catch everything that escaped per-request handlers so the process does
// NOT die. This is the single most important reason the previous shim
// vanished without a useful trace.

let inCrashLog = false;
process.on('uncaughtException', (err) => {
  // Re-entrancy guard: the act of logging must never raise another
  // uncaughtException, or this handler becomes an infinite write loop.
  if (inCrashLog) return;
  inCrashLog = true;
  try { log('UNCAUGHT EXCEPTION', err && err.stack ? err.stack : String(err)); }
  catch {}
  finally { inCrashLog = false; }
});
process.on('unhandledRejection', (reason) => {
  if (inCrashLog) return;
  inCrashLog = true;
  try {
    const s = reason && reason.stack ? reason.stack : String(reason);
    log('UNHANDLED REJECTION', s);
  } catch {}
  finally { inCrashLog = false; }
});

// Long-running SSE responses can outlast Node's default HTTP timeouts.
// requestTimeout=0 disables the per-request timer entirely (safe here:
// shim is bound to localhost / public access via Tailscale Funnel only).
// headersTimeout must be > keepAliveTimeout per Node docs.
server.requestTimeout = 0;
server.keepAliveTimeout = 600_000;   // 10 min idle keep-alive between requests
server.headersTimeout = 605_000;     // must exceed keepAliveTimeout
server.timeout = 0;                  // no socket inactivity timeout

server.listen(PORT, HOST, () => {
  log(`moonshot-shim listening on http://${HOST}:${PORT} pid=${process.pid}`);
  log(`force model: ${FORCE_MODEL || '(none)'}`);
  log(`forwarding to ${TARGET}`);
  log(`log file: ${LOG_PATH}`);
  log(REASONING_ECHO
    ? 'reasoning_content: echo ON (capture + re-inject real thinking; placeholder " " fallback)'
    : 'reasoning_content patcher: enabled (assistant.tool_calls -> placeholder " ")');
  log(`SSE keepalive: ${KEEPALIVE_INTERVAL_MS}ms  TCP keepalive: ${TCP_KEEPALIVE_MS}ms`);
  log('cache hit accounting: enabled (parses usage from SSE / JSON responses)');
  log('egress header hygiene: stripping ' + STRIP_REQUEST_HEADERS.size + ' request header(s) before upstream');
  log('egress target: fixed to ' + new URL(TARGET).host + ' (client cannot redirect)');
  log(LOOPBACK_ONLY
    ? 'client filter: LOOPBACK-ONLY (non-loopback clients rejected)'
    : 'client filter: loopback-preferred (set SHIM_LOOPBACK_ONLY=1 to enforce)');
  log(REDACT_TAIL
    ? 'tail redaction: ON (newest message only; cached prefix untouched -> cache preserved)'
    : 'tail redaction: OFF (set SHIM_REDACT_TAIL=1 to enable)');
  log('healthz: GET http://' + HOST + ':' + PORT + '/healthz');
  log('point your client "Override OpenAI Base URL" at http://' + HOST + ':' + PORT + '/v1');
  log(RETRY_429_ENABLED ? 'rate-limit retry: ON (429/503 backoff base=' + RETRY_429_BASE_MS + 'ms attempts=' + RETRY_429_ATTEMPTS + ' max=' + RETRY_429_MAX_MS + 'ms)' : 'rate-limit retry: OFF');
  if (FORCE_THINKING_MODE === 'strip') log('thinking injection: STRIP (thinking field removed before relay)');
  else if (FORCE_THINKING_MODE === 'off') log('thinking injection: SUPPRESS (rewrites thinking={"type":"disabled"} on every body)');
  else if (FORCE_THINKING_MODE) log('thinking injection: ON (thinking={"type":"' + FORCE_THINKING_MODE + '"} on bodies missing it)');
  else log('thinking injection: AUTO (inject enabled only for z.ai/bigmodel targets)');
  if (DEBUG) log('debug mode ON (SHIM_DEBUG=1)');
  log('security guard: ' + GUARD_MODE);
  if (SHIM_PUBLIC) log('PUBLIC MODE: key allow-list=' + SHIM_ALLOWED_KEY_SHA256.length + ' entr(ies), host allow-list=' + SHIM_ALLOWED_HOST.length + ' entr(ies)');
  if (!SHIM_SECRET) log('WARNING: SHIM_SECRET is not set - the shared-secret check is INACTIVE (fail-open). Set it or ensure the listener is loopback-only.');
});

function shutdown(sig) {
  log(`received ${sig}, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
