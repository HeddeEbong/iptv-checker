// Run with: npm test
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { checkMany } from '../src/checker.js';
import { DB } from '../src/db.js';
import { categorise, parseM3u, toM3uEntry } from '../src/m3u.js';

const cfg = {
  checks: { timeout_seconds: 3, parallel_checks: 4, use_ffprobe: false, user_agent: 'test', remove_after_failures: 2 },
};

test('parses M3U with attributes, commas in quotes and VLC options', () => {
  const chans = parseM3u([
    '#EXTM3U',
    '#EXTINF:-1 tvg-id="a.1" tvg-name="A, Inc" group-title="News;General",Channel A',
    '#EXTVLCOPT:http-user-agent=Foo',
    'http://x/a.m3u8',
    'http://x/no-info.ts',
  ].join('\n'));
  assert.equal(chans.length, 2);
  assert.equal(chans[0].name, 'Channel A');
  assert.equal(chans[0].attrs['tvg-name'], 'A, Inc');
  assert.deepEqual(chans[0].options, ['#EXTVLCOPT:http-user-agent=Foo']);
  assert.equal(chans[1].name, 'no-info.ts');
  assert.match(toM3uEntry({ ...chans[0], category: 'News' }), /group-title="News",Channel A\n#EXTVLCOPT/);
});

test('categorises by group-title, then keywords', () => {
  const kw = { Kids: ['cartoon'] };
  assert.equal(categorise('X', { 'group-title': 'News;General' }, kw), 'News');
  assert.equal(categorise('X', { 'group-title': 'SPORTS' }, kw), 'Sports');
  assert.equal(categorise('Cartoon TV', { 'group-title': 'Undefined' }, kw), 'Kids');
  assert.equal(categorise('Plain', {}, kw), 'Uncategorized');
});

test('a live stream gets a second chance; a new dead one is removed at once', () => {
  const db = new DB(':memory:');
  const sid = db.addSource('s', 'u');
  const ch = (url) => ({ url, name: url, attrs: {}, options: [], sourceId: sid, category: 'News' });
  db.upsertChannels([ch('a'), ch('b')], 1);
  db.recordChecks([{ url: 'a', ok: true }, { url: 'b', ok: false }], 2, 't');
  assert.deepEqual(db.liveChannels().map((c) => c.url), ['a']);
  db.recordChecks([{ url: 'a', ok: false }], 2, 't');
  assert.equal(db.liveChannels().length, 1);
  db.recordChecks([{ url: 'a', ok: false }], 2, 't');
  assert.equal(db.liveChannels().length, 0);
  db.upsertChannels([ch('a')], 2);
  assert.equal(db.dropUnseen(2, []), 1); // b is no longer in any playlist
  assert.equal(db.addSource('dup', 'u'), null);
});

test('checks streams: live, 404, broken HLS, web page, unreachable', async () => {
  const server = http.createServer((req, res) => {
    const routes = {
      '/live.m3u8': ['application/vnd.apple.mpegurl', '#EXTM3U\n#EXTINF:6,\nseg.ts\n'],
      '/broken.m3u8': ['application/vnd.apple.mpegurl', '#EXTM3U\n#EXTINF:6,\nmissing.ts\n'],
      '/seg.ts': ['video/mp2t', Buffer.alloc(4000, 1)],
      '/page': ['text/html', '<html></html>'],
    };
    const r = routes[req.url];
    if (!r) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': r[0] });
    res.end(r[1]);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const results = await checkMany(
    [`${base}/live.m3u8`, `${base}/nothere`, `${base}/broken.m3u8`, `${base}/page`, 'http://127.0.0.1:1/x'], cfg);
  server.close();
  assert.deepEqual(results.map((r) => r.ok), [true, false, false, false, false]);
  assert.equal(results[1].reason, 'HTTP 404');
  assert.equal(results[3].reason, 'returned a web page, not a stream');
});
