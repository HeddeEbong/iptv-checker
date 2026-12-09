// Relay for streams whose HTTPS certificate VLC doesn't trust.
//
// VLC opens http://127.0.0.1:8765/relay/... and this app fetches the real stream,
// ignoring the bad certificate only for that request. HLS playlists are rewritten so
// that their segments also go through the relay. Only hosts of streams that were
// flagged with a certificate problem (and hosts their playlists point to) are relayed,
// so this can't be used as a general-purpose proxy.
import { Readable } from 'node:stream';

import { fetch } from 'undici';

import { insecureAgent } from './checker.js';

const toToken = (url) => Buffer.from(url).toString('base64url');
const fromToken = (token) => Buffer.from(token, 'base64url').toString('utf8');

/** The relay address for a stream. The file name at the end helps VLC guess the format. */
export function relayUrl(base, url) {
  let name = 'stream';
  try { name = new URL(url).pathname.split('/').pop() || 'stream'; } catch { /* keep default */ }
  return `${base}/relay/${toToken(url)}/${encodeURIComponent(name)}`;
}

export function rewriteHls(text, playlistUrl, base, learnHost) {
  const toRelay = (ref) => {
    const abs = new URL(ref, playlistUrl);
    learnHost(abs.host.toLowerCase());
    return relayUrl(base, abs.href);
  };
  return text.split(/\r?\n/).map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) return line.replace(/URI="([^"]+)"/g, (_m, ref) => `URI="${toRelay(ref)}"`);
    return toRelay(t);
  }).join('\n');
}

export function registerRelay(app, db, cfg) {
  const learned = new Set(); // hosts that relayed playlists point to (e.g. a CDN for segments)
  const learnHost = (h) => {
    if (learned.size > 5000) learned.clear();
    learned.add(h);
  };

  app.get('/relay/:token/*', async (req, reply) => {
    let target;
    try {
      target = new URL(fromToken(req.params.token));
    } catch {
      return reply.code(400).send('Bad relay address');
    }
    const host = target.host.toLowerCase();
    if (!/^https?:$/.test(target.protocol) || !(db.certIssueHosts().has(host) || learned.has(host))) {
      return reply.code(403).send('This address is not a stream that needs relaying');
    }

    const headers = { 'User-Agent': cfg.checks.user_agent };
    if (req.headers.range) headers.Range = req.headers.range;
    const controller = new AbortController();
    req.raw.on('close', () => controller.abort());

    let res;
    try {
      res = await fetch(target.href, {
        dispatcher: insecureAgent, redirect: 'follow', headers, signal: controller.signal,
      });
    } catch (err) {
      return reply.code(502).send(`Could not reach the stream: ${err?.cause?.code ?? err?.message}`);
    }

    const type = res.headers.get('content-type') ?? '';
    const finalUrl = res.url || target.href;
    const isHls = /mpegurl/i.test(type) || /\.m3u8?($|\?)/i.test(new URL(finalUrl).pathname);
    const base = `${req.protocol}://${req.headers.host}`;

    if (isHls && res.ok) {
      learnHost(new URL(finalUrl).host.toLowerCase());
      const text = await res.text();
      return reply.code(200).type('application/vnd.apple.mpegurl')
        .header('Cache-Control', 'no-store').send(rewriteHls(text, finalUrl, base, learnHost));
    }

    reply.code(res.status);
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = res.headers.get(h);
      if (v) reply.header(h, v);
    }
    return reply.send(res.body ? Readable.fromWeb(res.body) : '');
  });
}
