/**
 * 结构化日志（JSON lines）：便于接入 ELK / Loki，也方便在豆包办公插件宿主里排查。
 * 约定：任何日志都不得输出 BOT_SECRET、token、ARK_API_KEY 等敏感值。
 */

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
let threshold = LEVELS.info;

export function setLogLevel(level) {
  threshold = LEVELS[String(level || '').toLowerCase()] || LEVELS.info;
}

function normalize(fields) {
  if (!fields || typeof fields !== 'object') return {};
  const out = {};
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined) continue;
    if (v instanceof Error) {
      out[k] = { message: v.message, code: v.code, status: v.status };
      continue;
    }
    out[k] = v;
  }
  return out;
}

function write(level, msg, fields) {
  if (LEVELS[level] < threshold) return;
  const line = { ts: new Date().toISOString(), level, msg, ...normalize(fields) };
  const stream = level === 'error' || level === 'warn' ? process.stderr : process.stdout;
  stream.write(`${JSON.stringify(line)}\n`);
}

export const logger = {
  debug: (msg, fields) => write('debug', msg, fields),
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
  setLevel: setLogLevel
};

/** 只保留首尾各 4 位，用于日志中展示 bot_id / session_id */
export function maskId(id) {
  const s = String(id || '');
  if (s.length <= 10) return s;
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}
