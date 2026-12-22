// Session tokens. A token is a random secret the user keeps (and pastes on other devices); the
// server only stores its SHA-256 hash, which is the user id everywhere in the database.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const COOKIE = 'tube_token';
const TOKEN_RE = /^tube_[A-Za-z0-9_-]{32}$/;
const MAX_AGE = 400 * 86400; // the longest browsers accept

/** 192 random bits, URL- and copy-paste-safe. */
export const newToken = () => `tube_${randomBytes(24).toString('base64url')}`;
export const isToken = (s) => TOKEN_RE.test(String(s || '').trim());
export const userIdFor = (token) => createHash('sha256').update(String(token).trim()).digest('hex');

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k && !(k in out)) out[k] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

export function tokenFrom(req) {
  const t = parseCookies(req.headers.cookie)[COOKIE];
  return isToken(t) ? t : null;
}

const secure = (req) => (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';

export function setCookie(req, token) {
  return `${COOKIE}=${token}; Path=/; Max-Age=${MAX_AGE}; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}`;
}

export function clearCookie(req) {
  return `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure(req) ? '; Secure' : ''}`;
}

/** Constant-time comparison of a submitted signup code with the configured one. */
export function codeMatches(given, expected) {
  const a = createHash('sha256').update(String(given ?? '')).digest();
  const b = createHash('sha256').update(String(expected ?? '')).digest();
  return timingSafeEqual(a, b);
}
