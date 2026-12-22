// Which provider handles a URL, and resolving any supported URL to a list of videos.
import * as eth from './eth.js';
import * as pt from './peertube.js';
import * as yt from './youtube.js';

export function providerOf(url) {
  if (yt.isYouTube(url)) return 'youtube';
  if (eth.isEth(url)) return 'eth';
  if (pt.isPeerTube(url)) return 'peertube';
  return null;
}

/** Does this URL point at exactly one video? */
export function isSingleVideoUrl(url) {
  const p = providerOf(url);
  if (p === 'youtube') return yt.parseYouTube(url).kind === 'video';
  if (p === 'eth') return ['event', 'eventOc'].includes(eth.parseEth(url).type);
  if (p === 'peertube') return pt.parsePeerTube(url)?.type === 'video';
  return false;
}

/** Resolve any supported URL to { title, subtitle, description, items, hidden, single, channelKey }. */
export async function resolveUrl(url, { limit, session } = {}) {
  const p = providerOf(url);
  if (p === 'youtube') {
    const spec = yt.parseYouTube(url);
    if (spec.kind === 'video') {
      const item = await yt.resolveVideo(spec.videoId);
      return { title: item.title, subtitle: item.channel, items: [item], single: true, channelKey: item.channelKey };
    }
    const r = await yt.resolveList(spec, { limit });
    return { ...r, subtitle: r.channel, channelKey: yt.channelKeyFor(r) };
  }
  if (p === 'eth') {
    const r = await eth.resolve(url, { session });
    return { ...r, channelKey: r.items[0]?.channelKey };
  }
  if (p === 'peertube') {
    const r = await pt.resolve(url, { limit });
    return { ...r, channelKey: r.items[0]?.channelKey };
  }
  throw new Error(`unsupported URL (YouTube, video.ethz.ch and PeerTube are supported): ${url}`);
}
