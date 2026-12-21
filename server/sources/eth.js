// video.ethz.ch runs Tobira (an Opencast frontend). Everything here goes through its GraphQL API.
// Access levels seen in the wild:
//   - public events:            AuthorizedEvent, authorizedData has tracks
//   - per-course password:      AuthorizedEvent with hasPassword=true; tracks only via authorizedData(user, password)
//   - ETH-login only:           NotAllowed (nothing visible) unless a Tobira session cookie is sent
import { fetchWithTimeout, stripHtml } from '../util.js';

const BASE = process.env.ETH_BASE_URL || 'https://video.ethz.ch';
const HOSTS = new Set(['video.ethz.ch', 'www.video.ethz.ch', new URL(BASE).hostname]);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isEth(url) {
  try {
    return HOSTS.has(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * Classify a video.ethz.ch URL:
 *   /!s/<key>                     series
 *   /!v/<key>, /<realm>/v/<key>   single video
 *   /!p/<key>                     Tobira playlist
 *   /<realm>/<uuid>.html          single video from the old portal (Opencast id)
 *   /<realm path>[.html]          a page, e.g. /lectures/d-infk/2025/autumn/252-0027-00L
 */
export function parseEth(raw) {
  const u = new URL(raw);
  let p = decodeURIComponent(u.pathname).replace(/\/+$/, '');
  let m;
  if ((m = /^\/!s\/([^/]+)/.exec(p))) return { type: 'series', id: `sr${m[1]}` };
  if ((m = /^\/!v\/([^/]+)/.exec(p))) return { type: 'event', id: `ev${m[1]}` };
  if ((m = /^\/!p\/([^/]+)/.exec(p))) return { type: 'playlist', id: `pl${m[1]}` };
  if ((m = /\/v\/([^/]+)$/.exec(p))) return { type: 'event', id: `ev${m[1]}` };
  p = p.replace(/\.html$/, '');
  const last = p.split('/').pop();
  if (UUID.test(last)) return { type: 'eventOc', id: last };
  return { type: 'realm', path: p || '/' };
}

/** "/lectures/d-infk/2025/autumn/252-0027-00L" -> { semester: "HS25", course: "252-0027-00L", dept: "D-INFK" } */
export function describePath(path) {
  const m = /^\/lectures\/([^/]+)\/(\d{4})\/(autumn|spring)\/([^/]+)/.exec(path || '');
  if (!m) return {};
  return {
    dept: m[1].toUpperCase(),
    semester: `${m[3] === 'autumn' ? 'HS' : 'FS'}${m[2].slice(2)}`,
    course: m[4],
  };
}

async function gql(query, variables, { session } = {}) {
  const headers = { 'content-type': 'application/json', accept: 'application/json' };
  if (session) headers.cookie = session.includes('=') ? session : `tobira-session=${session}`;
  const res = await fetchWithTimeout(`${BASE}/graphql`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ query, variables }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`video.ethz.ch GraphQL HTTP ${res.status}: ${text.slice(0, 200)}`);
  const body = JSON.parse(text);
  if (body.errors?.length) throw new Error(`video.ethz.ch GraphQL: ${body.errors.map((e) => e.message).join('; ')}`);
  return body.data;
}

// Note: Series.numVideos makes ETH's server return HTTP 500, so it is deliberately not queried.
const EVENT = `
  __typename
  ... on AuthorizedEvent {
    id title created creators description isLive hasPassword
    series { id title }
    syncedData { duration thumbnail startTime audioOnly }
  }`;
const SERIES = `id title description entries { ${EVENT} }`;
const PLAYLIST = `__typename ... on AuthorizedPlaylist { id title description entries { node { ${EVENT} } } }`;

function mapEvents(nodes) {
  const items = [];
  let hidden = 0;
  for (const e of nodes) {
    if (!e || e.__typename !== 'AuthorizedEvent') {
      hidden++;
      continue;
    }
    const sd = e.syncedData || {};
    items.push({
      key: `eth:${e.id}`,
      provider: 'eth',
      id: e.id,
      title: e.title,
      duration: sd.duration ? Math.round(sd.duration / 1000) : undefined,
      thumbnail: sd.thumbnail || undefined,
      date: sd.startTime || e.created,
      channel: e.creators?.length ? e.creators.join(', ') : e.series?.title,
      // ETH has no channels: a course (series) plays that role for the recommender.
      channelKey: e.series ? `eth:${e.series.id}` : e.creators?.length ? `eth:people:${e.creators.join(',')}` : undefined,
      series: e.series?.title,
      description: stripHtml(e.description) || undefined,
      protected: e.hasPassword || undefined,
      live: e.isLive || undefined,
      audioOnly: sd.audioOnly || undefined,
      url: `${BASE}/!v/${e.id.slice(2)}`,
      // Events still processing have no syncedData yet.
      processing: !e.syncedData || undefined,
    });
  }
  return { items, hidden };
}

const byDate = (a, b) => String(a.date).localeCompare(String(b.date));

/** Resolve an ETH URL to { title, subtitle, description, items, hidden, single }. */
export async function resolve(url, { session } = {}) {
  const spec = parseEth(url);
  const opts = { session };

  if (spec.type === 'event' || spec.type === 'eventOc') {
    const field = spec.type === 'event' ? 'eventById' : 'eventByOpencastId';
    const d = await gql(`query($id: ID!) { e: ${field}(id: $id) { ${EVENT} } }`, { id: spec.id }, opts);
    if (!d.e) throw new Error('video not found on video.ethz.ch');
    const { items, hidden } = mapEvents([d.e]);
    if (!items.length) throw new Error('video requires an ETH login (set eth.session in the config)');
    return { title: items[0].title, subtitle: d.e.series?.title, items, hidden, single: true };
  }

  if (spec.type === 'series') {
    const d = await gql(`query($id: ID!) { s: seriesById(id: $id) { ${SERIES} } }`, { id: spec.id }, opts);
    if (!d.s) throw new Error('series not found on video.ethz.ch');
    const { items, hidden } = mapEvents(d.s.entries);
    return { title: d.s.title, description: stripHtml(d.s.description), items: items.sort(byDate), hidden };
  }

  if (spec.type === 'playlist') {
    const d = await gql(`query($id: ID!) { p: playlistById(id: $id) { ${PLAYLIST} } }`, { id: spec.id }, opts);
    if (!d.p || d.p.__typename !== 'AuthorizedPlaylist') throw new Error('playlist not found or not accessible');
    const { items, hidden } = mapEvents(d.p.entries.map((x) => x.node));
    return { title: d.p.title, description: stripHtml(d.p.description), items, hidden };
  }

  // A realm (page): collect every series / video / playlist block on it, in page order.
  const d = await gql(
    `query($path: String!) { r: realmByPath(path: $path) { name path blocks {
        __typename
        ... on SeriesBlock { series { ${SERIES} } }
        ... on VideoBlock { event { ${EVENT} } }
        ... on PlaylistBlock { playlist { ${PLAYLIST} } }
     } } }`,
    { path: spec.path },
    opts,
  );
  if (!d.r) throw new Error(`no page at ${spec.path} on video.ethz.ch`);
  const items = [];
  let hidden = 0;
  let description;
  let blocksWithVideos = 0;
  for (const b of d.r.blocks) {
    let res;
    if (b.__typename === 'SeriesBlock' && b.series) {
      res = mapEvents(b.series.entries);
      res.items.sort(byDate);
      description ??= stripHtml(b.series.description);
    } else if (b.__typename === 'VideoBlock' && b.event) {
      res = mapEvents([b.event]);
    } else if (b.__typename === 'PlaylistBlock' && b.playlist?.__typename === 'AuthorizedPlaylist') {
      res = mapEvents(b.playlist.entries.map((x) => x.node));
    } else continue;
    blocksWithVideos++;
    items.push(...res.items);
    hidden += res.hidden;
  }
  if (!blocksWithVideos) throw new Error(`the page ${spec.path} has no videos (is it a category page?)`);
  const meta = describePath(d.r.path);
  return {
    title: d.r.name,
    subtitle: [meta.semester, meta.course].filter(Boolean).join(' · ') || undefined,
    description,
    items,
    hidden,
  };
}

/**
 * Playable media for one event: fetched on demand (right before playback) so that any signed
 * or short-lived URLs are always fresh. `auth` = { user, password } for password-protected lectures.
 */
export async function media(eventId, { session, auth } = {}) {
  const d = await gql(
    `query($id: ID!, $user: String, $password: String) {
       e: eventById(id: $id) {
         __typename
         ... on AuthorizedEvent {
           id title hasPassword
           authorizedData(user: $user, password: $password) {
             tracks { uri flavor mimetype resolution isMaster }
             captions { uri lang }
           }
         }
       }
     }`,
    { id: eventId, user: auth?.user ?? null, password: auth?.password ?? null },
    { session },
  );
  const e = d.e;
  if (!e) throw httpError(404, 'video not found');
  if (e.__typename !== 'AuthorizedEvent') throw httpError(403, 'this video requires an ETH login: set eth.session in the config');
  if (!e.authorizedData) {
    throw httpError(
      403,
      e.hasPassword
        ? auth?.password
          ? 'video.ethz.ch rejected the username/password configured for this box'
          : 'this lecture is password-protected: add auth.user and auth.password to the box in the config'
        : 'not authorized to play this video',
    );
  }
  const tracks = e.authorizedData.tracks
    .filter((t) => t.uri && (t.mimetype?.startsWith('video/') || t.mimetype?.startsWith('audio/') || /\.mp4($|\?)/.test(t.uri)))
    .filter((t) => !/mpegurl|dash/i.test(t.mimetype || ''))
    .map((t) => ({
      src: t.uri,
      flavor: t.flavor?.split('/')[0] || 'video',
      mimetype: t.mimetype,
      width: t.resolution?.[0],
      height: t.resolution?.[1],
    }))
    .sort((a, b) => (b.height || 0) - (a.height || 0));
  const hls = e.authorizedData.tracks.find((t) => /mpegurl/i.test(t.mimetype || '') && t.isMaster)?.uri;
  return {
    id: e.id,
    title: e.title,
    tracks,
    hls,
    captions: e.authorizedData.captions.map((c) => ({ src: c.uri, lang: c.lang || 'und' })),
  };
}

/** Only proxy caption files from ETH's own media hosts. */
export function isEthMediaUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && (u.hostname === 'video.ethz.ch' || u.hostname.endsWith('.tobira.ethz.ch'));
  } catch {
    return false;
  }
}

export function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}
