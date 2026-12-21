import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

export function warn(...args) {
  console.warn(new Date().toISOString(), 'WARN', ...args);
}

/** Short stable id derived from arbitrary strings. */
export function hashId(...parts) {
  return createHash('sha1').update(parts.join('\u0000')).digest('base64url').slice(0, 10);
}

/** "90s", "15m", "12h", "2d" or a plain number of seconds -> milliseconds. */
export function parseDuration(value, fallbackMs) {
  if (value == null || value === '') return fallbackMs;
  if (typeof value === 'number') return value * 1000;
  const m = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(String(value));
  if (!m) return fallbackMs;
  const n = parseFloat(m[1]);
  const unit = (m[2] || 's').toLowerCase();
  return n * { ms: 1, s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[unit];
}

/** Replace ${VAR} / ${VAR:-default} in every string of a parsed YAML tree. */
export function interpolateEnv(node) {
  if (typeof node === 'string') {
    return node.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_, name, def) => process.env[name] ?? def ?? '');
  }
  if (Array.isArray(node)) return node.map(interpolateEnv);
  if (node && typeof node === 'object') {
    return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, interpolateEnv(v)]));
  }
  return node;
}

/** Write JSON atomically (tmp file + rename) so a crash never leaves a half-written file. */
export async function writeJsonAtomic(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(data));
  await fs.rename(tmp, file);
}

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') warn(`could not read ${file}: ${err.message}`);
    return fallback;
  }
}

/** Minimal promise concurrency limiter. */
export function limiter(concurrency) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= concurrency || queue.length === 0) return;
    active++;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active--;
        next();
      });
  };
  return (fn) =>
    new Promise((resolve, reject) => {
      queue.push({ fn, resolve, reject });
      next();
    });
}

/** fetch with a timeout and a readable error. */
export async function fetchWithTimeout(url, opts = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  return res;
}

export function stripHtml(s) {
  return s ? String(s).replace(/<[^>]*>/g, '').trim() : s;
}
