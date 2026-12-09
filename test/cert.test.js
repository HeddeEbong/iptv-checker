// Streams with untrusted HTTPS certificates: detection, http fallback and the relay.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import Fastify from 'fastify';

import { checkHttp } from '../src/checker.js';
import { DB } from '../src/db.js';
import { registerRelay, rewriteHls } from '../src/relay.js';
import { Service } from '../src/service.js';

const cfg = {
  checks: { timeout_seconds: 3, parallel_checks: 4, use_ffprobe: false, user_agent: 'test', remove_after_failures: 2 },
};

function selfSignedCert() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'cert-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-keyout', path.join(dir, 'key.pem'), '-out', path.join(dir, 'cert.pem')], { stdio: 'ignore' });
  return { key: readFileSync(path.join(dir, 'key.pem')), cert: readFileSync(path.join(dir, 'cert.pem')) };
}

const SEGMENT = Buffer.alloc(3000, 7);
function streamHandler(req, res) {
  if (req.url === '/live.m3u8') {
    res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
    return res.end('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:6,\nseg1.ts\n');
  }
  if (req.url === '/seg1.ts' || req.url === '/key.bin') {
    res.writeHead(200, { 'Content-Type': 'video/mp2t' });
    return res.end(SEGMENT);
  }
  res.writeHead(404);
  res.end();
}

const listen = (server) => new Promise((ok) => server.listen(0, '127.0.0.1', () => ok(server.address().port)));

test('rewrites HLS playlists so segments and keys also go through the relay', () => {
  const hosts = new Set();
  const out = rewriteHls('#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI="k.bin"\n#EXTINF:6,\nseg.ts\nhttps://cdn.example/x.ts\n',
    'https://a.example/live/index.m3u8', 'http://127.0.0.1:8765', (h) => hosts.add(h));
  const lines = out.split('\n');
  assert.match(lines[1], /URI="http:\/\/127\.0\.0\.1:8765\/relay\/[\w-]+\/k\.bin"/);
  assert.match(lines[3], /^http:\/\/127\.0\.0\.1:8765\/relay\/[\w-]+\/seg\.ts$/);
  assert.deepEqual([...hosts].sort(), ['a.example', 'cdn.example']);
});

test('flags a bad certificate, plays it through the relay, and prefers plain http when it works', async () => {
  const tls = https.createServer(selfSignedCert(), streamHandler);
  const tlsPort = await listen(tls);
  const badUrl = `https://127.0.0.1:${tlsPort}/live.m3u8`;

  // 1. Detection: works only without certificate checks, and there's no http version.
  const r = await checkHttp(badUrl, cfg);
  assert.equal(r.ok, true);
  assert.equal(r.certIssue, true);
  assert.equal(r.httpUrl, null);

  // 2. The playlist points VLC at the relay, which serves the stream.
  const db = new DB(':memory:');
  const sid = db.addSource('s', 'u');
  db.upsertChannels([{ url: badUrl, name: 'Bad cert TV', attrs: {}, options: [], sourceId: sid, category: 'News' }], 1);
  db.recordChecks([{ url: badUrl, ...r }], 2, 't');
  const service = new Service(db, cfg, { info() {}, warn() {}, error() {} });

  const app = Fastify();
  registerRelay(app, db, cfg);
  const appPort = await new Promise((ok) => app.listen({ port: 0, host: '127.0.0.1' }, () => ok(app.server.address().port)));
  const base = `http://127.0.0.1:${appPort}`;

  const m3u = service.buildM3u(undefined, base);
  const relayed = m3u.split('\n').find((l) => l.startsWith(`${base}/relay/`));
  assert.ok(relayed, m3u);

  const hls = await (await fetch(relayed)).text();
  const segUrl = hls.split('\n').find((l) => l.startsWith(`${base}/relay/`) && l.endsWith('seg1.ts'));
  assert.ok(segUrl, hls);
  assert.match(hls, /URI="http:\/\/127\.0\.0\.1:\d+\/relay\/[\w-]+\/key\.bin"/);
  const seg = Buffer.from(await (await fetch(segUrl)).arrayBuffer());
  assert.deepEqual(seg, SEGMENT);

  // 3. The relay refuses hosts that aren't flagged streams.
  const other = Buffer.from('https://example.com/x.ts').toString('base64url');
  assert.equal((await fetch(`${base}/relay/${other}/x.ts`)).status, 403);

  // 4. "keep" leaves the original address; "drop" leaves the stream out.
  db.setSetting('bad_cert_mode', 'keep');
  assert.ok(service.buildM3u(undefined, base).includes(badUrl));
  db.setSetting('bad_cert_mode', 'drop');
  assert.ok(!service.buildM3u(undefined, base).includes('Bad cert TV'));

  // 5. When the plain http address also works, that's used instead of the relay.
  db.setSetting('bad_cert_mode', 'fix');
  db.recordChecks([{ url: badUrl, ...r, httpUrl: 'http://plain.example/live.m3u8' }], 2, 't');
  const m3u2 = service.buildM3u(undefined, base);
  assert.ok(m3u2.includes('http://plain.example/live.m3u8') && !m3u2.includes('/relay/'), m3u2);

  await app.close();
  tls.close();
});
