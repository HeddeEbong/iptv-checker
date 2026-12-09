// Download playlists and run checks: the jobs the schedule runs.
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

import { checkMany } from './checker.js';
import { categorise, parseM3u, toM3uEntry } from './m3u.js';
import { relayUrl } from './relay.js';

// What to do with streams whose HTTPS certificate isn't trusted (VLC shows a warning for them):
//   fix  - use the plain http address if it works, otherwise relay them through this app
//   keep - leave them as they are
//   drop - use the plain http address if it works, otherwise leave them out
export const CERT_MODES = ['fix', 'keep', 'drop'];

const nowIso = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

function passesFilters(name, category, cfg) {
  const f = cfg.filters ?? {};
  const cat = category.toLowerCase();
  const lower = (a) => (a ?? []).map((x) => x.toLowerCase());
  const only = lower(f.only_groups);
  if (only.length && !only.includes(cat)) return false;
  if (lower(f.exclude_groups).includes(cat)) return false;
  return !lower(f.exclude_name_keywords).some((k) => name.toLowerCase().includes(k));
}

async function fetchText(url, userAgent) {
  if (url.startsWith('file://')) return readFile(fileURLToPath(url), 'utf8');
  if (!/^https?:\/\//i.test(url)) return readFile(url.replace(/^~(?=$|[\\/])/, os.homedir()), 'utf8');
  // Try up to 3 times: a slow or busy connection often times out once and works the next time.
  let lastErr;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': userAgent }, signal: AbortSignal.timeout(120_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (err) {
      lastErr = err;
      if (/^HTTP 4/.test(err?.message)) break;
      await new Promise((r) => setTimeout(r, 3000 * attempt));
    }
  }
  throw lastErr;
}

export class Service {
  constructor(db, cfg, log = console) {
    this.db = db;
    this.cfg = cfg;
    this.log = log;
    this.state = { phase: 'idle', last_refresh: null, last_check: null };
    this.queue = Promise.resolve(); // run one job at a time
  }

  enqueue(job) {
    this.queue = this.queue.then(job).catch((e) => this.log.error(e));
    return this.queue;
  }

  /** Download every enabled playlist, merge, remove duplicates, then check the new streams. */
  refreshSources() {
    return this.enqueue(async () => {
      this.state.phase = 'downloading playlists';
      const runId = this.db.maxRun() + 1;
      const failed = [];
      for (const src of this.db.sources(true)) {
        try {
          const base = /^(https?|file):/i.test(src.url) ? src.url : undefined;
          const chans = parseM3u(await fetchText(src.url, this.cfg.checks.user_agent), base);
          if (!chans.length) throw new Error('no streams found (is this an M3U playlist?)');
          const rows = [];
          for (const ch of chans) {
            const category = categorise(ch.name, ch.attrs, this.cfg.category_keywords);
            if (passesFilters(ch.name, category, this.cfg)) rows.push({ ...ch, sourceId: src.id, category });
          }
          this.db.upsertChannels(rows, runId);
          this.db.setSourceStatus(src.id, `ok: ${chans.length} streams`, chans.length, nowIso());
          this.log.info(`Playlist "${src.name}": ${chans.length} streams`);
        } catch (err) {
          failed.push(src.id);
          const msg = String(err?.cause?.code ?? err?.message ?? err).split('\n')[0].slice(0, 200);
          this.db.setSourceStatus(src.id, `failed: ${msg}`, src.entry_count ?? 0, nowIso());
          this.log.warn(`Playlist "${src.name}" failed: ${msg}`);
        }
      }
      const gone = this.db.dropUnseen(runId, failed);
      this.log.info(`Removed ${gone} streams no longer listed by any playlist`);
      this.state.last_refresh = nowIso();
      await this.check(this.db.urlsToCheck(true), 'checking new streams');
    });
  }

  recheckAll() {
    return this.enqueue(() => this.check(this.db.urlsToCheck(), 're-checking all streams'));
  }

  async check(urls, phase) {
    if (urls.length) {
      this.log.info(`Checking ${urls.length} streams`);
      const batch = 500; // save as we go so the playlist fills in during a big check
      for (let i = 0; i < urls.length; i += batch) {
        this.state.phase = `${phase} (${Math.min(i + batch, urls.length)} of ${urls.length})`;
        const results = await checkMany(urls.slice(i, i + batch), this.cfg);
        this.db.recordChecks(results, this.cfg.checks.remove_after_failures, nowIso());
      }
      this.state.last_check = nowIso();
    }
    this.state.phase = 'idle';
  }

  certMode() {
    return this.db.getSetting('bad_cert_mode', this.cfg.checks.bad_certificates ?? 'fix');
  }

  /** base: this server's address as VLC reaches it, e.g. http://127.0.0.1:8765 */
  buildM3u(category, base) {
    const mode = this.certMode();
    const entries = [];
    for (const ch of this.db.liveChannels(category)) {
      let url = ch.url;
      if (ch.cert_issue && mode !== 'keep') {
        if (ch.http_url) url = ch.http_url;
        else if (mode === 'fix') url = relayUrl(base, ch.url);
        else continue;
      }
      entries.push(toM3uEntry({ ...ch, url }));
    }
    return `#EXTM3U\n${entries.join('\n')}\n`;
  }
}
