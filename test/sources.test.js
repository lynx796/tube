import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseYouTube } from '../server/sources/youtube.js';
import { parseEth, describePath } from '../server/sources/eth.js';
import { parsePeerTube } from '../server/sources/peertube.js';
import { providerOf, isSingleVideoUrl } from '../server/catalog.js';
import { normalize } from '../server/config.js';

test('YouTube URL classification', () => {
  assert.deepEqual(parseYouTube('https://www.youtube.com/watch?v=kCc8FmEb1nY'), { kind: 'video', videoId: 'kCc8FmEb1nY' });
  assert.deepEqual(parseYouTube('https://youtu.be/kCc8FmEb1nY?t=10'), { kind: 'video', videoId: 'kCc8FmEb1nY' });
  assert.deepEqual(parseYouTube('https://www.youtube.com/shorts/kCc8FmEb1nY'), { kind: 'video', videoId: 'kCc8FmEb1nY' });
  assert.equal(parseYouTube('https://www.youtube.com/playlist?list=PL123').listId, 'PL123');
  // watch URL inside a playlist -> the playlist
  assert.equal(parseYouTube('https://www.youtube.com/watch?v=kCc8FmEb1nY&list=PL123').kind, 'list');
  // auto-generated "mix" is not a playlist
  assert.equal(parseYouTube('https://www.youtube.com/watch?v=kCc8FmEb1nY&list=RDkCc8FmEb1nY').kind, 'video');
  assert.equal(parseYouTube('https://www.youtube.com/@3blue1brown/videos').kind, 'list');
});

test('ETH URL classification', () => {
  assert.deepEqual(parseEth('https://video.ethz.ch/!s/Lw5gD1FIn6l'), { type: 'series', id: 'srLw5gD1FIn6l' });
  assert.deepEqual(parseEth('https://video.ethz.ch/!v/F13lONdE-0r'), { type: 'event', id: 'evF13lONdE-0r' });
  assert.deepEqual(parseEth('https://video.ethz.ch/lectures/d-infk/2023/autumn/252-0543-01L/v/abc'), { type: 'event', id: 'evabc' });
  assert.deepEqual(parseEth('https://video.ethz.ch/lectures/d-infk/2023/autumn/252-0543-01L.html'), { type: 'realm', path: '/lectures/d-infk/2023/autumn/252-0543-01L' });
  assert.equal(parseEth('https://video.ethz.ch/lectures/d-infk/2019/autumn/252-0543-01L/0b1c2d3e-aaaa-bbbb-cccc-0123456789ab.html').type, 'eventOc');
  assert.deepEqual(describePath('/lectures/d-infk/2025/autumn/252-0027-00L'), { dept: 'D-INFK', semester: 'HS25', course: '252-0027-00L' });
  assert.equal(describePath('/lectures/d-math/2024/spring/401-0232-10L').semester, 'FS24');
});

test('PeerTube URL classification', () => {
  assert.equal(parsePeerTube('https://tube.the-morpheus.de/c/the_morpheus_tutorials/videos').type, 'channel');
  assert.equal(parsePeerTube('https://tube.the-morpheus.de/video-channels/the_morpheus_tutorials').id, 'the_morpheus_tutorials');
  assert.equal(parsePeerTube('https://tilvids.com/w/abc123').type, 'video');
  assert.equal(parsePeerTube('https://tilvids.com/w/p/xyz').type, 'playlist');
  assert.equal(parsePeerTube('https://tilvids.com/a/someone').type, 'account');
  assert.equal(parsePeerTube('https://example.com/blog/post'), null);
});

test('provider detection + single video detection', () => {
  assert.equal(providerOf('https://www.youtube.com/watch?v=kCc8FmEb1nY'), 'youtube');
  assert.equal(providerOf('https://video.ethz.ch/!v/x'), 'eth');
  assert.equal(providerOf('https://tube.the-morpheus.de/w/abc'), 'peertube');
  assert.equal(providerOf('https://example.com/'), null);
  assert.equal(isSingleVideoUrl('https://youtu.be/kCc8FmEb1nY'), true);
  assert.equal(isSingleVideoUrl('https://www.youtube.com/@3blue1brown'), false);
  assert.equal(isSingleVideoUrl('https://tilvids.com/w/abc'), true);
});

test('config normalisation reports problems instead of crashing', () => {
  process.env.TEST_PW = 'secret';
  const { config, problems } = normalize({
    categories: [
      {
        name: 'Education',
        boxes: [
          'https://youtu.be/kCc8FmEb1nY',
          { source: 'not a url' },
          { source: 'https://video.ethz.ch/!s/x', moods: ['learn', 'bogus'], auth: { user: 'u', password: '${TEST_PW}' } },
          { videos: ['https://youtu.be/kCc8FmEb1nY'] },
        ],
      },
    ],
  });
  const boxes = config.categories[0].boxes;
  assert.equal(boxes.length, 3);
  assert.equal(boxes[1].auth.password, 'secret');
  assert.deepEqual(boxes[1].moods, ['learn']);
  assert.ok(problems.some((p) => p.includes('not a URL')));
  assert.ok(problems.some((p) => p.includes('bogus')));
  assert.ok(problems.some((p) => p.includes('should have a title')));
  assert.notEqual(boxes[0].id, boxes[2].id);
});

test('untrusted PeerTube data: javascript: URLs are dropped, internal hosts refused', async () => {
  const { mapVideo, safeUrl, resolve } = await import('../server/sources/peertube.js');
  assert.equal(safeUrl('javascript:alert(1)'), undefined);
  const v = mapVideo({ uuid: 'u1', name: 'x', url: 'javascript:alert(1)', thumbnailUrl: 'javascript:alert(2)', channel: { name: 'c', url: 'javascript:x' } }, 'https://pt.example');
  assert.match(v.url, /^https:\/\/pt\.example\/w\/u1$/);
  assert.equal(v.thumbnail, undefined);
  assert.equal(v.channelUrl, undefined);
  await assert.rejects(resolve('http://127.0.0.1/c/x'), /not a public address/);
  await assert.rejects(resolve('http://localhost/w/abc'), /not a public address/);
});
