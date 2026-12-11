#!/usr/bin/env node
// Agent Office 3D — Claude Code hook (standalone, zero dependencies).
//
// Claude Code runs this script for each configured hook event and pipes the
// event JSON to stdin. The script builds a WHITELISTED, privacy-safe payload
// and POSTs it to the local Agent Office service on 127.0.0.1.
//
// Guarantees (this script must never interfere with Claude Code):
//   - always exits with code 0 and never writes to stdout
//   - writes to stderr only when AGENT_OFFICE_DEBUG=1
//   - stdin is capped at 1 MiB / 3 s, the HTTP request at 1.5 s
//   - every error is swallowed; if the service is not running nothing happens
//   - prompts, tool inputs/outputs, messages, transcript paths and raw error
//     texts NEVER leave this process
//
// Config: $AGENT_OFFICE_HOME/config.json, else <this script dir>/../config.json
// when installed in <data dir>/bin, else ~/.agent-office-3d/config.json.
// Env: AGENT_OFFICE_DISABLED=1 (no-op), AGENT_OFFICE_PORT (port override),
//      AGENT_OFFICE_URL (remote service, e.g. https://office.example.com; the
//      token comes from AGENT_OFFICE_TOKEN or config.json; also "url" in config.json),
//      AGENT_OFFICE_DEBUG=1 (diagnostics to stderr, never payload contents).
//
// The trailing "--agent-office-3d" argument in the installed command is only an
// ownership marker for the uninstaller; argv is ignored here.
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_STDIN_BYTES = 1024 * 1024;
const STDIN_TIMEOUT_MS = 3000;
const POST_TIMEOUT_MS = 1500;
const HARD_EXIT_MS = 5000;
const TOKEN_HEADER = 'x-agent-office-token';
const PROVIDER = 'claude-code';

const SUBAGENT_TOOLS = new Set(['Agent', 'Task']);
const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'NotebookEdit', 'MultiEdit']);

const RE_EVENT = /^[A-Za-z]{1,64}$/;
const RE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const RE_TOOL = /^[A-Za-z0-9_.:-]{1,128}$/;
const RE_CATEGORY = /^[a-z_]{1,40}$/;
const RE_MODE = /^[A-Za-z_-]{1,40}$/;
// Control characters and bidi overrides are stripped from every free string.
// eslint-disable-next-line no-control-regex
const RE_UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202A-\u202E\u2066-\u2069]/g;

function isPlainObject(v) {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Strip unsafe characters and truncate to `max` code points. Returns undefined for non-strings/empty. */
function cleanString(v, max) {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(RE_UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  const chars = Array.from(s);
  return chars.length > max ? chars.slice(0, max - 1).join('') + '…' : s;
}

function matching(v, re) {
  return typeof v === 'string' && re.test(v) ? v : undefined;
}

function fileBasename(p) {
  if (typeof p !== 'string') return undefined;
  const parts = p.replace(/[\\/]+$/, '').split(/[\\/]/);
  return cleanString(parts[parts.length - 1], 120);
}

/**
 * Coarse, local classification of a tool failure. The raw error text is only
 * inspected here and never forwarded.
 */
export function classifyToolError(error, isInterrupt) {
  if (isInterrupt === true) return 'interrupted';
  if (typeof error !== 'string') return 'other';
  const e = error.slice(0, 4000);
  if (/interrupt|aborted|cancell?ed by (the )?user/i.test(e)) return 'interrupted';
  if (/timed? ?out|timeout|ETIMEDOUT|deadline exceeded/i.test(e)) return 'timeout';
  if (/does not exist|not found|no such file|ENOENT|cannot find|could not find|unknown file/i.test(e)) return 'not_found';
  if (/permission|EACCES|EPERM|access is denied|not permitted|not allowed|forbidden|unauthori[sz]ed|denied/i.test(e)) {
    return 'permission';
  }
  if (/invalid|validation|malformed|must be|is required|required parameter|expected|unexpected|parse error|InputValidationError/i.test(e)) {
    return 'invalid_input';
  }
  return 'other';
}

/**
 * Build the whitelisted payload sent to the local service.
 * Anything not explicitly listed here is dropped.
 *
 * @param {unknown} raw  hook event JSON from Claude Code
 * @param {{ shareFileNames?: boolean }} [options]
 * @returns {Record<string, unknown> | null} null when the input is not a usable hook event
 */
export function sanitizePayload(raw, options = {}) {
  if (!isPlainObject(raw)) return null;
  const event = matching(raw.hook_event_name, RE_EVENT);
  const sessionId = matching(raw.session_id, RE_ID);
  if (!event || !sessionId) return null;

  /** @type {Record<string, unknown>} */
  const out = { hook_event_name: event, session_id: sessionId };
  const put = (key, value) => {
    if (value !== undefined) out[key] = value;
  };

  put('cwd', cleanString(raw.cwd, 1024));
  put('agent_id', matching(raw.agent_id, RE_ID));
  put('agent_type', cleanString(raw.agent_type, 64));
  const toolName = matching(raw.tool_name, RE_TOOL);
  put('tool_name', toolName);
  put('tool_use_id', matching(raw.tool_use_id, RE_ID));
  put('source', matching(raw.source, RE_CATEGORY));
  // `reason` is a category for SessionEnd; PermissionDenied may carry free text, which the regex rejects.
  put('reason', matching(raw.reason, RE_CATEGORY));
  put('notification_type', matching(raw.notification_type, /^[a-z_]{1,64}$/));
  put('permission_mode', matching(raw.permission_mode, RE_MODE));
  if (typeof raw.is_interrupt === 'boolean') out.is_interrupt = raw.is_interrupt;
  put('model', cleanString(raw.model, 100));
  put('session_title', cleanString(raw.session_title, 80));

  if (event === 'StopFailure') {
    put('error_kind', matching(raw.error, RE_CATEGORY));
  } else if (event === 'PostToolUseFailure') {
    out.error_kind = classifyToolError(raw.error, raw.is_interrupt);
  }

  if (toolName && isPlainObject(raw.tool_input)) {
    const input = raw.tool_input;
    /** @type {Record<string, string>} */
    const detail = {};
    if (SUBAGENT_TOOLS.has(toolName)) {
      const description = cleanString(input.description, 100);
      const subagentType = cleanString(input.subagent_type, 64);
      if (description) detail.description = description;
      if (subagentType) detail.subagent_type = subagentType;
    } else if (options.shareFileNames === true && FILE_TOOLS.has(toolName)) {
      const file = fileBasename(input.file_path ?? input.notebook_path);
      if (file) detail.file = file;
    }
    if (Object.keys(detail).length > 0) out.tool_detail = detail;
  }

  return out;
}

/* --------------------------------- runtime --------------------------------- */

function debug(message) {
  if (process.env.AGENT_OFFICE_DEBUG === '1') {
    try {
      process.stderr.write(`[agent-office-3d hook] ${message}\n`);
    } catch {}
  }
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

function loadConfig() {
  const candidates = [];
  const home = process.env.AGENT_OFFICE_HOME;
  if (home && home.trim()) {
    candidates.push(path.join(path.resolve(home), 'config.json'));
  } else {
    const scriptDir = path.dirname(fileURLToPath(import.meta.url));
    if (path.basename(scriptDir) === 'bin') candidates.push(path.join(scriptDir, '..', 'config.json'));
    candidates.push(path.join(os.homedir(), '.agent-office-3d', 'config.json'));
  }
  const envToken = process.env.AGENT_OFFICE_TOKEN;
  const envUrl = process.env.AGENT_OFFICE_URL;
  if (envToken && /^[a-f0-9]{32,128}$/.test(envToken) && envUrl) {
    return { port: 4317, token: envToken, url: envUrl, shareFileNames: false };
  }
  for (const file of candidates) {
    const cfg = readJsonFile(file);
    if (!isPlainObject(cfg) || typeof cfg.token !== 'string' || !/^[a-f0-9]{32,128}$/.test(cfg.token)) continue;
    let port = Number.isInteger(cfg.port) && cfg.port > 0 && cfg.port < 65536 ? cfg.port : 4317;
    const envPort = Number(process.env.AGENT_OFFICE_PORT);
    if (Number.isInteger(envPort) && envPort > 0 && envPort < 65536) port = envPort;
    return {
      port,
      token: cfg.token,
      url: envUrl || (typeof cfg.url === 'string' ? cfg.url : undefined),
      shareFileNames: cfg.shareFileNames === true,
    };
  }
  return null;
}

function readStdin() {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        process.stdin.removeAllListeners('data');
        process.stdin.pause();
        process.stdin.destroy();
      } catch {}
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), STDIN_TIMEOUT_MS);
    try {
      process.stdin.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_STDIN_BYTES) return finish(null);
        chunks.push(chunk);
      });
      process.stdin.on('end', () => finish(Buffer.concat(chunks).toString('utf8')));
      process.stdin.on('error', () => finish(null));
    } catch {
      finish(null);
    }
  });
}

// node:http instead of global fetch: same semantics (AbortController timeout),
// but avoids loading undici, which costs ~30-40 ms per hook call on Windows.
function post(port, token, envelope, url) {
  return new Promise((resolve) => {
    const body = Buffer.from(JSON.stringify(envelope), 'utf8');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    const done = (msg) => {
      clearTimeout(timer);
      debug(msg);
      resolve();
    };
    try {
      let target = { host: '127.0.0.1', port, secure: false, prefix: '' };
      if (url) {
        const u = new URL(url);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new Error('bad url');
        const secure = u.protocol === 'https:';
        target = {
          host: u.hostname,
          port: Number(u.port) || (secure ? 443 : 80),
          secure,
          prefix: u.pathname.replace(/\/+$/, ''),
        };
      }
      const req = (target.secure ? https : http).request(
        {
          host: target.host,
          port: target.port,
          path: `${target.prefix}/api/events/${PROVIDER}`,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': body.length,
            [TOKEN_HEADER]: token,
          },
          signal: controller.signal,
          agent: false,
        },
        (res) => {
          res.resume();
          res.on('end', () => done(`POST -> HTTP ${res.statusCode}`));
          res.on('error', () => done('response error'));
        },
      );
      req.on('error', (err) => done(`service unreachable (${err && (err.code || err.name)})`));
      req.end(body);
    } catch (err) {
      done(`request failed (${err && err.name})`);
    }
  });
}

async function main() {
  if (process.env.AGENT_OFFICE_DISABLED === '1') return debug('disabled via AGENT_OFFICE_DISABLED=1');
  const text = await readStdin();
  if (!text || !text.trim()) return debug('empty or oversized stdin');
  let raw;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return debug('stdin is not valid JSON');
  }
  const cfg = loadConfig();
  if (!cfg) return debug('no valid config.json found (run "npm run setup")');
  const payload = sanitizePayload(raw, { shareFileNames: cfg.shareFileNames });
  if (!payload) return debug('not a recognizable hook event');
  await post(cfg.port, cfg.token, { v: 1, source: 'hook', ts: Date.now(), payload }, cfg.url);
}

function isMainModule() {
  try {
    if (!process.argv[1]) return false;
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    const entry = fs.realpathSync(path.resolve(process.argv[1]));
    if (self === entry) return true;
    if (process.platform === 'win32' && self.toLowerCase() === entry.toLowerCase()) return true;
    return pathToFileURL(entry).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  // Safety net: never keep Claude Code waiting, whatever happens.
  setTimeout(() => process.exit(0), HARD_EXIT_MS).unref();
  process.on('uncaughtException', (err) => {
    debug(`uncaught: ${err && err.name}`);
    process.exit(0);
  });
  process.on('unhandledRejection', () => process.exit(0));
  main()
    .catch((err) => debug(`failed: ${err && err.name}`))
    .finally(() => process.exit(0));
}
