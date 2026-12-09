// Web server: the playlist URLs for VLC, the playlists web page, and the schedule.
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import Fastify from 'fastify';

import { DB } from './db.js';
import { registerRelay } from './relay.js';
import { CERT_MODES, Service } from './service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CONFIG_PATH = process.env.IPTV_CONFIG ?? path.join(ROOT, 'config.json');
const DATA_DIR = process.env.IPTV_DATA ?? path.join(ROOT, 'data');
const HOST = process.env.HOST ?? '127.0.0.1';
const PORT = Number(process.env.PORT ?? 8765);

const cfg = JSON.parse(readFileSync(CONFIG_PATH, 'utf8'));
mkdirSync(DATA_DIR, { recursive: true });
const db = new DB(path.join(DATA_DIR, 'iptv.db'));

// Playlists in config.json are added the first time they are seen.
// After that, turn them on/off, add or remove them on the web page.
for (const s of cfg.sources ?? []) db.addSource(s.name || s.url, s.url, s.enabled ?? true);

const stamp = () => new Date().toLocaleTimeString();
const log = {
  info: (m) => console.log(`[${stamp()}] ${m}`),
  warn: (m) => console.warn(`[${stamp()}] ${m}`),
  error: (m) => console.error(`[${stamp()}]`, m),
};

const app = Fastify();
const service = new Service(db, cfg, log);
const PAGE = readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const M3U = 'audio/x-mpegurl; charset=utf-8';

// ---------------- playlists for VLC ----------------
const baseUrl = (req) => `${req.protocol}://${req.headers.host}`;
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
log.info(`Open http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/ in your browser, `
  + `and http://${HOST === '0.0.0.0' ? '127.0.0.1' : HOST}:${PORT}/playlist.m3u in VLC`);

service.refreshSources();
every(cfg.schedule.refresh_sources_minutes, () => service.refreshSources());
every(cfg.schedule.recheck_streams_minutes, () => service.recheckAll());
