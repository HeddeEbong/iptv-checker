// Web server: the playlist URLs for VLC, the playlists web page, and the schedule.
import { timingSafeEqual } from 'node:crypto';
import dns from 'node:dns';
import net from 'node:net';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';

import { DB } from './db.js';
import { registerRelay } from './relay.js';
import { CERT_MODES, Service } from './service.js';

// Slow or high-latency connections: Node gives each IPv6/IPv4 connection attempt only 250 ms
// by default, then reports ETIMEDOUT for every download. Prefer IPv4 and allow more time.
dns.setDefaultResultOrder(process.env.IPTV_DNS_ORDER || 'ipv4first');
net.setDefaultAutoSelectFamilyAttemptTimeout(Number(process.env.IPTV_CONNECT_ATTEMPT_MS || 2500));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = process.env.IPTV_CONFIG ?? path.join(ROOT, 'config.json');
const ON_RAILWAY = Boolean(process.env.RAILWAY_ENVIRONMENT || process.env.RAILWAY_PROJECT_ID);
// Where the SQLite file lives. On Railway, it goes on the attached volume wherever it's mounted.
const DATA_DIR = process.env.RAILWAY_VOLUME_MOUNT_PATH || process.env.IPTV_DATA || path.join(ROOT, 'data');
const DB_PATH = process.env.IPTV_DB || path.join(DATA_DIR, 'iptv.db');
// Hosting platforms need the app to listen on every interface; at home, stay on this computer only.
const HOST = process.env.HOST || (ON_RAILWAY ? '0.0.0.0' : '127.0.0.1');
const PORT = Number(process.env.PORT || 8765);
// Password for the web page and /api. Playlists and the relay stay open so VLC can read them.
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';

const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
mkdirSync(path.dirname(DB_PATH), { recursive: true });
const db = new DB(DB_PATH);

// Playlists in config.json are added the first time they are seen.
// After that, turn them on/off, add or remove them on the web page.
// Each config.json playlist is added only once, so one you remove stays removed after a restart.
{
  const seeded = new Set(db.getSetting('seeded_sources', null) ?? db.sources().map((s) => s.url));
  for (const s of cfg.sources ?? []) {
    if (seeded.has(s.url)) continue;
    db.addSource(s.name || s.url, s.url, s.enabled ?? true);
    seeded.add(s.url);
  }
  db.setSetting('seeded_sources', [...seeded]);
}

function safeEqual(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const stamp = () => new Date().toLocaleTimeString();
const log = {
  info: (m) => console.log(`[${stamp()}] ${m}`),
  warn: (m) => console.warn(`[${stamp()}] ${m}`),
  error: (m) => console.error(`[${stamp()}]`, m),
};

// Behind Railway's (or any) HTTPS proxy, trust X-Forwarded-Proto/Host so playlist links use https.
const app = Fastify({ trustProxy: ON_RAILWAY || process.env.TRUST_PROXY === '1' });
const service = new Service(db, cfg, log);
const PAGE = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const M3U = 'audio/x-mpegurl; charset=utf-8';

// ---------------- password (optional) ----------------
const isAdminRoute = (url) => url === '/' || url.startsWith('/?') || url.startsWith('/api/');
app.addHook('onRequest', (req, reply, done) => {
  if (!ADMIN_PASSWORD || !isAdminRoute(req.url)) return done();
  const [scheme, value] = (req.headers.authorization ?? '').split(' ');
  const pass = scheme === 'Basic' && value
    ? Buffer.from(value, 'base64').toString('utf8').split(':').slice(1).join(':') : '';
  if (safeEqual(pass, ADMIN_PASSWORD)) return done();
  reply.code(401).header('WWW-Authenticate', 'Basic realm="IPTV checker"').send('Password required');
});

// ---------------- health check (used by Railway) ----------------
app.get('/health', () => ({ ok: true }));

// ---------------- playlists for VLC ----------------
const baseUrl = (req) => `${req.protocol}://${req.host}`;
const sendM3u = (req, reply, category) =>
  reply.type(M3U).header('Cache-Control', 'no-store').send(service.buildM3u(category, baseUrl(req)));

app.get('/playlist.m3u', (req, reply) => sendM3u(req, reply));
app.get('/playlist.m3u8', (req, reply) => sendM3u(req, reply));
app.get('/category/:file', (req, reply) => sendM3u(req, reply, req.params.file.replace(/\.m3u8?$/i, '')));
registerRelay(app, db, cfg);

// ---------------- JSON API (used by the web page) ----------------
app.get('/api/status', () => ({
  ...service.state,
  ...db.counts(),
  categories: db.categories(service.certMode() === 'drop'),
  bad_cert_mode: service.certMode(),
  sources: db.sources(),
  recently_removed: db.recentlyRemoved(25),
}));

app.get('/api/sources', () => db.sources());

app.post('/api/sources', {
  schema: {
    body: {
      type: 'object',
      required: ['url'],
      properties: { url: { type: 'string', minLength: 1 }, name: { type: 'string' } },
    },
  },
}, (req, reply) => {
  const url = req.body.url.trim();
  if (!url) return reply.code(400).send({ detail: 'URL is required' });
  const id = db.addSource(req.body.name?.trim() || url, url);
  if (id === null) return reply.code(409).send({ detail: 'That playlist is already in the list' });
  service.refreshSources();
  return reply.code(201).send({ id });
});

app.patch('/api/sources/:id', {
  schema: { body: { type: 'object', required: ['enabled'], properties: { enabled: { type: 'boolean' } } } },
}, (req) => {
  db.setSourceEnabled(Number(req.params.id), req.body.enabled);
  // Re-read playlists so channels that other playlists also list come back.
  service.refreshSources();
  return { ok: true };
});

app.delete('/api/sources/:id', (req) => {
  db.deleteSource(Number(req.params.id));
  service.refreshSources();
  return { ok: true };
});

app.put('/api/settings', {
  schema: { body: { type: 'object', properties: { bad_cert_mode: { enum: CERT_MODES } } } },
}, (req) => {
  if (req.body.bad_cert_mode) db.setSetting('bad_cert_mode', req.body.bad_cert_mode);
  return { ok: true, bad_cert_mode: service.certMode() };
});

app.post('/api/refresh', () => {
  service.refreshSources();
  return { ok: true };
});

// ---------------- web page ----------------
app.get('/', (_req, reply) => reply.type('text/html; charset=utf-8').send(PAGE));

// ---------------- schedule ----------------
function every(minutes, job) {
  return setInterval(job, minutes * 60 * 1000);
}

await app.listen({ host: HOST, port: PORT });
const shown = process.env.RAILWAY_PUBLIC_DOMAIN
  ? `https://${process.env.RAILWAY_PUBLIC_DOMAIN}`
  : `http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}`;
log.info(`Database: ${DB_PATH}`);
log.info(`Open ${shown}/ in your browser, and ${shown}/playlist.m3u in VLC`);
if (ON_RAILWAY && !ADMIN_PASSWORD) log.warn('ADMIN_PASSWORD is not set: anyone with the link can change your playlists.');

service.refreshSources();
every(cfg.schedule.refresh_sources_minutes, () => service.refreshSources());
every(cfg.schedule.recheck_streams_minutes, () => service.recheckAll());
