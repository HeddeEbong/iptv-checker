// Checks behave like VLC: per-channel headers, no Range header, relative links, #EXTGRP.
import assert from 'node:assert/strict';
import http from 'node:http';
import { test } from 'node:test';

import { checkMany, vlcHeaders } from '../src/checker.js';
import { parseM3u } from '../src/m3u.js';

const cfg = { checks: { timeout_seconds: 3, parallel_checks: 2, use_ffprobe: false, user_agent: 'VLC/test' } };

test('reads http-user-agent and http-referrer from #EXTVLCOPT', () => {
  assert.deepEqual(vlcHeaders(['#EXTVLCOPT:http-user-agent=Foo/1', '#EXTVLCOPT:http-referrer=https://site/'], cfg),
    { 'User-Agent': 'Foo/1', Referer: 'https://site/' });
  assert.deepEqual(vlcHeaders([], cfg), { 'User-Agent': 'VLC/test' });
});

test('stream checks send the channel\'s referrer and no Range header', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.headers);
    if (req.headers.range) { res.writeHead(416); return res.end(); }
    if (req.headers.referer !== 'https://site/') { res.writeHead(403); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    res.end(Buffer.alloc(2000, 0x47));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/live.ts`;
  try {
    const [withRef, without] = await checkMany([
      { url, options: ['#EXTVLCOPT:http-referrer=https://site/'] },
      { url: `${url}?b`, options: [] },
    ], cfg);
    assert.equal(withRef.ok, true, withRef.reason);
    assert.equal(without.ok, false);
    assert.ok(seen.every((h) => !h.range));
  } finally {
    server.close();
  }
});

test('resolves relative links against the playlist URL and reads #EXTGRP', () => {
  const chans = parseM3u('﻿#EXTM3U\n#EXTINF:-1,A\n#EXTGRP:Sports\nstreams/a.m3u8\n#EXTINF:-1,B\n/b.ts\n',
    'https://host/lists/main.m3u');
  assert.equal(chans[0].url, 'https://host/lists/streams/a.m3u8');
  assert.equal(chans[0].attrs['group-title'], 'Sports');
  assert.equal(chans[1].url, 'https://host/b.ts');
});
