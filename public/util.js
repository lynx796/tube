// Tiny DOM + API helpers. All text from external sources goes through text nodes (never innerHTML).

export function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    // URLs come from third parties (any PeerTube instance): never allow javascript:/data: links.
    else if ((k === 'href' || k === 'src') && !/^(https?:\/\/|\/(?!\/))/i.test(String(v))) continue;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, v);
  }
  append(el, children);
  return el;
}

function append(el, children) {
  for (const c of children) {
    if (c == null || c === false) continue;
    if (Array.isArray(c)) append(el, c);
    else el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

/**
 * JSON API call. `keepalive` lets a request finish while the page is closing (saving progress).
 * A 401 means the session token is gone: the app listens for "tube:signedout" and shows the gate.
 */
export async function api(path, { method = 'GET', body, keepalive = false } = {}) {
  const res = await fetch(path, {
    method,
    keepalive,
    credentials: 'same-origin',
    // Every state-changing call says JSON (even a body-less DELETE): the server's cross-site guard requires it.
    headers: method !== 'GET' ? { 'content-type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* empty */
  }
  if (res.status === 401 && data?.needToken) window.dispatchEvent(new CustomEvent('tube:signedout'));
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { status: res.status });
  return data;
}

export function fmtDuration(s) {
  if (!s && s !== 0) return '';
  s = Math.round(s);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

export function fmtLong(s) {
  if (!s) return '';
  const hours = s / 3600;
  if (hours >= 1) return `${hours >= 10 ? Math.round(hours) : hours.toFixed(1).replace(/\.0$/, '')} h`;
  return `${Math.max(1, Math.round(s / 60))} min`;
}

export function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(+d)) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export const PROVIDERS = {
  youtube: { short: 'YT', name: 'YouTube' },
  eth: { short: 'ETH', name: 'video.ethz.ch' },
  peertube: { short: 'PT', name: 'PeerTube' },
};

export function thumb(src, { badge, providers = [], progress, slot } = {}) {
  return h(
    'div',
    { class: 'thumb' },
    src ? h('img', { src, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer', onerror: (e) => e.target.remove() }) : null,
    h('div', { class: 'ph', 'aria-hidden': 'true' }, '▶'),
    providers.length ? h('div', { class: 'prov' }, providers.map((p) => h('span', { class: p, title: PROVIDERS[p]?.name }, PROVIDERS[p]?.short || p))) : null,
    slot ? h('span', { class: 'slot-badge' }, slot) : null,
    badge ? h('span', { class: 'badge' }, badge) : null,
    progress > 0 ? h('div', { class: 'progress' }, h('i', { style: `width:${Math.min(100, progress * 100).toFixed(1)}%` })) : null,
  );
}

let toastTimer;
export function toast(message, action) {
  const el = document.getElementById('toast');
  el.replaceChildren(...[h('span', {}, message), action ? h('button', { type: 'button', onclick: () => (action.run(), (el.hidden = true)) }, action.label) : null].filter(Boolean));
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), action ? 6000 : 3500);
}

export const store = {
  get(k, d) {
    try {
      return JSON.parse(localStorage.getItem(`tube:${k}`)) ?? d;
    } catch {
      return d;
    }
  },
  set(k, v) {
    try {
      localStorage.setItem(`tube:${k}`, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  },
};
