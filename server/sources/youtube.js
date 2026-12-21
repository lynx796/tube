import { spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { fetchWithTimeout, limiter, log, warn } from '../util.js';

let YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
// Extra flags, e.g. "--js-runtimes node" (YouTube needs a JS runtime; the Docker image uses Node).
const EXTRA = (process.env.YTDLP_ARGS || '').split(/\s+/).filter(Boolean);
const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtube-nocookie.com', 'youtube-nocookie.com']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

export function isYouTube(url) {
  try {
    return YT_HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Classify a YouTube URL.
 *  { kind: 'video', videoId }            single video (watch, youtu.be, shorts, live, embed)
 *  { kind: 'list', url, listId? }        playlist, or a channel / channel tab
 */
export function parseYouTube(raw) {
  const u = new URL(raw);
  const list = u.searchParams.get('list');
  if (list && !list.startsWith('RD')) {
    // A watch URL with &list= is treated as the playlist (RD... "mixes" are not real playlists).
    return { kind: 'list', listId: list, url: `https://www.youtube.com/playlist?list=${list}` };
  }
  if (u.hostname === 'youtu.be') {
    const id = u.pathname.slice(1).split('/')[0];
    if (VIDEO_ID.test(id)) return { kind: 'video', videoId: id };
  }
  const v = u.searchParams.get('v');
  if (v && VIDEO_ID.test(v)) return { kind: 'video', videoId: v };
  const m = /^\/(?:shorts|live|embed|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
  if (m) return { kind: 'video', videoId: m[1] };
  // Channels (/@handle, /@handle/videos, /channel/UC..., /c/...) and anything else: let yt-dlp try.
  return { kind: 'list', url: u.toString() };
}

export const thumb = (id) => `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
export const watchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

// One yt-dlp process at a time (~100 MB each): keeps peak memory predictable.
const ytLimit = limiter(1);
const runYtDlp = (args, timeoutMs) => ytLimit(() => spawnYtDlp(args, timeoutMs));

function spawnYtDlp(args, timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    const child = spawn(YTDLP, ['--no-warnings', '--ignore-config', '--no-cache-dir', ...EXTRA, ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = [];
    let size = 0;
    let err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => {
      size += d.length;
      if (size > 64 * 1024 * 1024) child.kill('SIGKILL');
      else out.push(d);
    });
    child.stderr.on('data', (d) => {
      if (err.length < 4000) err += d;
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(e.code === 'ENOENT' ? `yt-dlp not found (${YTDLP})` : e.message));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(Buffer.concat(out).toString('utf8'));
      else reject(new Error(`yt-dlp exited ${code}: ${err.trim().split('\n').pop() || 'no output'}`));
    });
  });
}

function ytDate(s) {
  // yt-dlp: "20240131"
  return s && /^\d{8}$/.test(s) ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : undefined;
}

function decodeXml(s) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&amp;/g, '&');
}

export function channelKeyFor({ channelId, channel }) {
  if (channelId) return `yt:ch:${channelId}`;
  if (channel) return `yt:name:${channel.toLowerCase()}`;
  return undefined;
}

function item(id, title, extra = {}) {
  if (!extra.channelKey) extra.channelKey = channelKeyFor(extra);
  return {
    key: `yt:${id}`,
    provider: 'youtube',
    id,
    title: title || id,
    thumbnail: thumb(id),
    url: watchUrl(id),
    ...extra,
  };
}

async function videoViaYtDlp(videoId) {
  const json = await runYtDlp([
    '--skip-download',
    '--no-playlist',
    '-O',
    '%(.{id,title,duration,channel,channel_id,uploader,upload_date,chapters,description,tags,categories})j',
    '--',
    watchUrl(videoId),
  ]);
  const d = JSON.parse(json);
  return item(d.id, d.title, {
    duration: d.duration || undefined,
    channel: d.channel || d.uploader,
    channelId: d.channel_id || undefined,
    date: ytDate(d.upload_date),
    description: d.description ? String(d.description).slice(0, 2000) : undefined,
    tags: [...(d.tags || []), ...(d.categories || [])].slice(0, 30),
    chapters: Array.isArray(d.chapters) && d.chapters.length > 1
      ? d.chapters.map((c) => ({ start: c.start_time, end: c.end_time, title: c.title }))
      : undefined,
  });
}

async function videoViaOembed(videoId) {
  const res = await fetchWithTimeout(
    `https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(watchUrl(videoId))}`,
  );
  if (!res.ok) throw new Error(`oEmbed HTTP ${res.status}`);
  const d = await res.json();
  return item(videoId, d.title, { channel: d.author_name });
}

/** Fetch a single video's metadata; never throws for a valid id (falls back to a bare item). */
export async function resolveVideo(videoId) {
  try {
    return await videoViaYtDlp(videoId);
  } catch (e) {
    warn(`yt-dlp failed for video ${videoId}: ${e.message}; falling back to oEmbed`);
  }
  try {
    return await videoViaOembed(videoId);
  } catch (e) {
    warn(`oEmbed failed for ${videoId}: ${e.message}`);
    return item(videoId, undefined);
  }
}

async function listViaYtDlp(url, limit) {
  const args = ['--flat-playlist', '-J'];
  if (limit) args.push('--playlist-end', String(limit));
  const d = JSON.parse(await runYtDlp([...args, '--', url]));
  const entries = (d.entries || [])
    // Channel root URLs return tabs (Videos, Shorts, Live) as nested playlists: take the first tab's videos.
    .flatMap((e) => (e._type === 'playlist' && Array.isArray(e.entries) ? e.entries : [e]))
    .filter((e) => e && e.id && VIDEO_ID.test(e.id))
    .filter((e) => !/^\[(Private|Deleted) video\]$/.test(e.title || ''));
  // Playlist entries often lack the channel. For a channel feed the list's own channel is right;
  // for a mixed playlist (e.g. your queue) it would be wrong, so those get enriched per video later.
  const isChannel = d.id && /^UC[\w-]{22}$/.test(d.channel_id || '') && (d.id === d.channel_id || /\/(@|channel\/|c\/|user\/)/.test(url));
  return {
    title: isChannel ? String(d.title || '').replace(/ - (Videos|Shorts|Live|Streams)$/, '') : d.title,
    channel: d.channel || d.uploader,
    channelId: d.channel_id || undefined,
    description: d.description ? String(d.description).slice(0, 2000) : undefined,
    items: entries.map((e) =>
      item(e.id, e.title, {
        duration: e.duration || undefined,
        channel: e.channel || e.uploader || (isChannel ? d.channel || d.uploader : undefined),
        channelId: e.channel_id || (isChannel ? d.channel_id : undefined),
        date: ytDate(e.upload_date),
        description: e.description || undefined,
      }),
    ),
  };
}

/** RSS fallback: only the 15 most recent entries, but needs no yt-dlp. */
async function listViaRss(listId) {
  const res = await fetchWithTimeout(`https://www.youtube.com/feeds/videos.xml?playlist_id=${encodeURIComponent(listId)}`);
  if (!res.ok) throw new Error(`RSS HTTP ${res.status}`);
  const xml = await res.text();
  const feedTitle = /<title>([^<]*)<\/title>/.exec(xml)?.[1];
  const author = /<author>\s*<name>([^<]*)<\/name>/.exec(xml)?.[1];
  const items = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].map(([, e]) => {
    const id = /<yt:videoId>([^<]+)<\/yt:videoId>/.exec(e)?.[1];
    const title = /<title>([^<]*)<\/title>/.exec(e)?.[1];
    const published = /<published>([^<]+)<\/published>/.exec(e)?.[1];
    return item(id, title && decodeXml(title), { date: published?.slice(0, 10) });
  });
  return { title: feedTitle && decodeXml(feedTitle), channel: author && decodeXml(author), items, partial: true };
}

export async function resolveList(spec, { limit } = {}) {
  try {
    return await listViaYtDlp(spec.url, limit);
  } catch (e) {
    if (!spec.listId) throw e;
    warn(`yt-dlp failed for ${spec.url}: ${e.message}; falling back to RSS (latest 15 only)`);
    return await listViaRss(spec.listId);
  }
}

/** YouTube search via yt-dlp (used only for exploration, driven by your own terms). */
export async function search(query, { limit = 15 } = {}) {
  const d = JSON.parse(await runYtDlp(['--flat-playlist', '-J', '--', `ytsearch${limit}:${query}`]));
  return (d.entries || [])
    .filter((e) => e && e.id && VIDEO_ID.test(e.id) && e.duration)
    .map((e) =>
      item(e.id, e.title, {
        duration: e.duration,
        channel: e.channel || e.uploader,
        channelId: e.channel_id || undefined,
        description: e.description || undefined,
      }),
    );
}

/**
 * The image's yt-dlp lives on a read-only filesystem. To let it self-update, run a copy from the
 * data volume (copied once from the image).
 */
export function useWritableYtDlp(dataDir) {
  if (!path.isAbsolute(YTDLP) || !existsSync(YTDLP)) return;
  const dest = path.join(dataDir, 'bin', 'yt-dlp');
  try {
    if (!existsSync(dest)) {
      mkdirSync(path.dirname(dest), { recursive: true });
      copyFileSync(YTDLP, dest);
      chmodSync(dest, 0o755);
    }
    YTDLP = dest;
  } catch (e) {
    warn(`could not copy yt-dlp to ${dest}: ${e.message}`);
  }
}

/** Keep yt-dlp current: YouTube changes often and stale versions break. */
export async function selfUpdate() {
  try {
    const out = await runYtDlp(['-U'], 120000);
    log(`yt-dlp: ${out.trim().split('\n').pop()}`);
  } catch (e) {
    warn(`yt-dlp self-update failed: ${e.message}`);
  }
}

