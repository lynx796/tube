// PeerTube: any instance. Uses the public REST API (/api/v1) and SepiaSearch for federated search.
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { fetchWithTimeout, stripHtml } from '../util.js';
import { httpError } from './eth.js';

/** Only absolute http(s) URLs survive (instances are untrusted: no javascript: links). */
export const safeUrl = (u) => {
  try {
    const x = new URL(u);
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.toString() : undefined;
  } catch {
    return undefined;
  }
};

function isPrivateAddress(ip) {
  if (ip.includes(':')) {
    const v = ip.toLowerCase();
    if (v.startsWith('::ffff:')) return isPrivateAddress(v.slice(7));
    return v === '::1' || v === '::' || v.startsWith('fc') || v.startsWith('fd') || v.startsWith('fe80');
  }
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || a === 127 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
}

/** Any host can claim to be a PeerTube instance: refuse ones that resolve to internal addresses. */
async function assertPublicHost(base) {
  const { hostname } = new URL(base);
  const addrs = isIP(hostname) ? [{ address: hostname }] : await lookup(hostname, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateAddress(a.address))) throw httpError(400, `refusing to contact ${hostname}: not a public address`);
}

/**
 * Classify a PeerTube URL by its path. Returns null when the path does not look like PeerTube.
 *   /w/<id>, /videos/watch/<id>                 video
 *   /w/p/<id>, /videos/watch/playlist/<id>      playlist
 *   /c/<handle>, /video-channels/<handle>       channel
 *   /a/<name>, /accounts/<name>                 account
 */
export function parsePeerTube(raw) {
  let u;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const base = `${u.protocol}//${u.host}`;
  const p = u.pathname.replace(/\/+$/, '');
  let m;
  if ((m = /^\/(?:w\/p|videos\/watch\/playlist)\/([^/]+)/.exec(p))) return { type: 'playlist', base, id: m[1] };
  if ((m = /^\/(?:w|videos\/watch)\/([^/]+)/.exec(p))) return { type: 'video', base, id: m[1] };
  if ((m = /^\/(?:c|video-channels)\/([^/]+)/.exec(p))) return { type: 'channel', base, id: decodeURIComponent(m[1]) };
  if ((m = /^\/(?:a|accounts)\/([^/]+)/.exec(p))) return { type: 'account', base, id: decodeURIComponent(m[1]) };
  return null;
}

export const isPeerTube = (url) => !!parsePeerTube(url);

async function api(base, path) {
  if (!/^https?:\/\/[^/]+$/.test(base)) throw httpError(400, 'bad instance URL');
  await assertPublicHost(base);
  const res = await fetchWithTimeout(`${base}/api/v1${path}`, { headers: { accept: 'application/json' }, redirect: 'error' });
  if (res.status === 404) throw httpError(404, `not found on ${new URL(base).host}`);
  if (!res.ok) throw new Error(`${new URL(base).host} HTTP ${res.status}`);
  return res.json();
}

const abs = (base, p) => (!p ? undefined : /^https?:/.test(p) ? p : `${base}${p}`);

export function mapVideo(v, base) {
  const origin = safeUrl(v.url) ? new URL(v.url).origin : base;
  const host = new URL(origin).host;
  const ch = v.channel || {};
  return {
    key: `pt:${host}:${v.uuid}`,
    provider: 'peertube',
    id: v.uuid,
    instance: origin,
    title: v.name,
    duration: v.duration || undefined,
    thumbnail: safeUrl(v.thumbnailUrl || abs(base, v.thumbnailPath) || abs(base, v.previewPath)),
    url: safeUrl(v.url) || `${origin}/w/${encodeURIComponent(v.shortUUID || v.uuid)}`,
    date: v.originallyPublishedAt || v.publishedAt,
    channel: ch.displayName || ch.name,
    channelKey: ch.name ? `pt:ch:${ch.name}@${ch.host || host}` : undefined,
    channelUrl: safeUrl(ch.url),
    description: stripHtml(v.description || v.truncatedDescription) || undefined,
    tags: v.tags || [],
    category: v.category?.label || undefined, // broad ("Science & Technology"): moods only, not the profile
    language: v.language?.id || undefined,
    live: v.isLive || undefined,
  };
}

const usable = (v) => v && v.uuid && !v.nsfw && !v.isLive && (v.privacy?.id ?? 1) === 1;

export async function resolve(url, { limit = 100 } = {}) {
  const spec = parsePeerTube(url);
  if (!spec) throw new Error(`not a PeerTube URL: ${url}`);
  const { base, id } = spec;
  const count = Math.min(limit || 100, 100);

  if (spec.type === 'video') {
    const v = await api(base, `/videos/${encodeURIComponent(id)}`);
    const item = mapVideo(v, base);
    return { title: item.title, subtitle: item.channel, items: [item], single: true };
  }
  if (spec.type === 'playlist') {
    const [pl, els] = await Promise.all([
      api(base, `/video-playlists/${encodeURIComponent(id)}`),
      api(base, `/video-playlists/${encodeURIComponent(id)}/videos?count=${count}`),
    ]);
    const items = els.data.map((e) => e.video).filter(usable).map((v) => mapVideo(v, base));
    return { title: pl.displayName, subtitle: pl.ownerAccount?.displayName, description: pl.description, items };
  }
  const kind = spec.type === 'channel' ? 'video-channels' : 'accounts';
  const [info, list] = await Promise.all([
    api(base, `/${kind}/${encodeURIComponent(id)}`),
    api(base, `/${kind}/${encodeURIComponent(id)}/videos?count=${count}&sort=-publishedAt`),
  ]);
  return {
    title: info.displayName || info.name,
    subtitle: new URL(base).host,
    description: stripHtml(info.description) || undefined,
    items: list.data.filter(usable).map((v) => mapVideo(v, base)),
    channel: info.displayName,
  };
}

/** Fetch playable media for one video from its origin instance. */
export async function media(instance, uuid) {
  const v = await api(instance, `/videos/${encodeURIComponent(uuid)}`);
  const hlsPl = (v.streamingPlaylists || []).find((p) => p.playlistUrl);
  const files = [...(v.files || []), ...(hlsPl?.files || [])]
    .filter((f) => safeUrl(f.fileUrl) && f.resolution?.id > 0)
    .map((f) => ({ src: f.fileUrl, height: f.resolution.id, mimetype: 'video/mp4', flavor: 'video' }))
    .sort((a, b) => b.height - a.height);
  // Prefer non-fragmented web-video files when both exist: they seek better without HLS.
  const seen = new Set();
  const tracks = files.filter((t) => (seen.has(t.height) ? false : seen.add(t.height)));
  return {
    id: v.uuid,
    title: v.name,
    hls: safeUrl(hlsPl?.playlistUrl),
    tracks,
    captions: [],
  };
}

/** Federated search through SepiaSearch (or any PeerTube-compatible search index). */
export async function search(query, { sepiasearch = 'https://sepiasearch.org', count = 20, languages = [] } = {}) {
  const params = new URLSearchParams({ search: query, count: String(count), sort: '-match', nsfw: 'false' });
  for (const l of languages) params.append('languageOneOf', l);
  const res = await fetchWithTimeout(`${sepiasearch}/api/v1/search/videos?${params}`);
  if (!res.ok) throw new Error(`SepiaSearch HTTP ${res.status}`);
  const d = await res.json();
  return (d.data || []).filter(usable).map((v) => mapVideo(v, new URL(v.url).origin));
}
