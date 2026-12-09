// SQLite storage for playlists (sources) and channels.
import Database from 'better-sqlite3';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS sources (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT NOT NULL,
  url          TEXT NOT NULL UNIQUE,
  enabled      INTEGER NOT NULL DEFAULT 1,
  last_status  TEXT,
  last_fetched TEXT,
  entry_count  INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS channels (
  url        TEXT PRIMARY KEY,
  name       TEXT NOT NULL,
  attrs      TEXT NOT NULL,
  options    TEXT NOT NULL,
  source_id  INTEGER REFERENCES sources(id) ON DELETE CASCADE,
  category   TEXT NOT NULL,
  ok         INTEGER,            -- NULL = not checked yet, 1 = live, 0 = removed
  fails      INTEGER NOT NULL DEFAULT 0,
  reason     TEXT,
  checked_at TEXT,
  seen_run   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_channels_ok ON channels(ok, category);
`;

export class DB {
  constructor(path) {
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.db.exec(SCHEMA);
  }

  // ---- sources ----
  sources(enabledOnly = false) {
    return this.db.prepare(`SELECT * FROM sources ${enabledOnly ? 'WHERE enabled = 1' : ''} ORDER BY id`).all();
  }

  /** Returns the new id, or null if that URL is already listed. */
  addSource(name, url, enabled = true) {
    const r = this.db.prepare('INSERT OR IGNORE INTO sources(name, url, enabled) VALUES (?,?,?)')
      .run(name, url, enabled ? 1 : 0);
    return r.changes ? Number(r.lastInsertRowid) : null;
  }

  setSourceEnabled(id, enabled) {
    this.db.transaction(() => {
      this.db.prepare('UPDATE sources SET enabled=? WHERE id=?').run(enabled ? 1 : 0, id);
      if (!enabled) this.db.prepare('DELETE FROM channels WHERE source_id=?').run(id);
    })();
  }

  deleteSource(id) {
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM channels WHERE source_id=?').run(id);
      this.db.prepare('DELETE FROM sources WHERE id=?').run(id);
    })();
  }

  setSourceStatus(id, status, count, when) {
    this.db.prepare('UPDATE sources SET last_status=?, entry_count=?, last_fetched=? WHERE id=?')
      .run(status, count, when, id);
  }

  // ---- channels ----
  /** rows: [{url, name, attrs, options, sourceId, category}]. The first source to list a URL in a run keeps it. */
  upsertChannels(rows, runId) {
    const stmt = this.db.prepare(`
      INSERT INTO channels(url, name, attrs, options, source_id, category, seen_run)
      VALUES (@url, @name, @attrs, @options, @sourceId, @category, @runId)
      ON CONFLICT(url) DO UPDATE SET
        name      = CASE WHEN channels.seen_run = excluded.seen_run THEN channels.name      ELSE excluded.name      END,
        attrs     = CASE WHEN channels.seen_run = excluded.seen_run THEN channels.attrs     ELSE excluded.attrs     END,
        options   = CASE WHEN channels.seen_run = excluded.seen_run THEN channels.options   ELSE excluded.options   END,
        category  = CASE WHEN channels.seen_run = excluded.seen_run THEN channels.category  ELSE excluded.category  END,
        source_id = CASE WHEN channels.seen_run = excluded.seen_run THEN channels.source_id ELSE excluded.source_id END,
        seen_run  = excluded.seen_run`);
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run({ ...r, attrs: JSON.stringify(r.attrs), options: JSON.stringify(r.options), runId });
      }
    })();
  }

  /** Remove channels no longer listed by any playlist (keep those whose playlist failed to download). */
  dropUnseen(runId, failedSourceIds) {
    let sql = 'DELETE FROM channels WHERE seen_run <> ?';
    if (failedSourceIds.length) sql += ` AND source_id NOT IN (${failedSourceIds.map(() => '?').join(',')})`;
    return this.db.prepare(sql).run(runId, ...failedSourceIds).changes;
  }

  maxRun() {
    return this.db.prepare('SELECT COALESCE(MAX(seen_run), 0) AS r FROM channels').get().r;
  }

  urlsToCheck(onlyUnchecked = false) {
    return this.db.prepare(`SELECT url FROM channels ${onlyUnchecked ? 'WHERE ok IS NULL' : ''}`)
      .all().map((r) => r.url);
  }

  /** results: [{url, ok, reason}] */
  recordChecks(results, threshold, when) {
    const get = this.db.prepare('SELECT fails, ok FROM channels WHERE url=?');
    const set = this.db.prepare('UPDATE channels SET ok=?, fails=?, reason=?, checked_at=? WHERE url=?');
    this.db.transaction(() => {
      for (const { url, ok, reason } of results) {
        const row = get.get(url);
        if (!row) continue;
        const fails = ok ? 0 : row.fails + 1;
        // A stream that was live gets a few chances before removal; a new one must pass first time.
        const live = ok || (row.ok === 1 && fails < threshold) ? 1 : 0;
        set.run(live, fails, reason, when, url);
      }
    })();
  }

  liveChannels(category) {
    let sql = 'SELECT * FROM channels WHERE ok = 1';
    const args = [];
    if (category) { sql += ' AND lower(category) = lower(?)'; args.push(category); }
    return this.db.prepare(`${sql} ORDER BY lower(category), lower(name)`).all(...args)
      .map((r) => ({ ...r, attrs: JSON.parse(r.attrs), options: JSON.parse(r.options) }));
  }

  categories() {
    return this.db.prepare(`SELECT category, COUNT(*) AS n FROM channels WHERE ok = 1
                            GROUP BY category ORDER BY lower(category)`).all();
  }

  counts() {
    return this.db.prepare(`SELECT COUNT(*) AS total,
                              COALESCE(SUM(ok = 1), 0) AS live,
                              COALESCE(SUM(ok = 0), 0) AS dead,
                              COALESCE(SUM(ok IS NULL), 0) AS pending
                            FROM channels`).get();
  }

  recentlyRemoved(limit = 25) {
    return this.db.prepare(`SELECT name, url, reason, checked_at FROM channels WHERE ok = 0
                            ORDER BY checked_at DESC LIMIT ?`).all(limit);
  }
}
