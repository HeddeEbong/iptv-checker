"""SQLite storage for sources and channels."""

import json
import sqlite3
import threading
from contextlib import contextmanager

SCHEMA = """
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
"""


class DB:
    def __init__(self, path: str):
        self.conn = sqlite3.connect(path, check_same_thread=False)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA foreign_keys = ON")
        self.conn.execute("PRAGMA journal_mode = WAL")
        self.conn.executescript(SCHEMA)
        self.lock = threading.Lock()

    @contextmanager
    def tx(self):
        with self.lock, self.conn:
            yield self.conn

    def q(self, sql, args=()):
        with self.lock:
            return [dict(r) for r in self.conn.execute(sql, args).fetchall()]

    # ---- sources ----
    def sources(self, enabled_only=False):
        where = "WHERE enabled = 1" if enabled_only else ""
        return self.q(f"SELECT * FROM sources {where} ORDER BY id")

    def add_source(self, name, url, enabled=True):
        with self.tx() as c:
            cur = c.execute("INSERT OR IGNORE INTO sources(name, url, enabled) VALUES (?,?,?)",
                            (name, url, int(enabled)))
            return cur.lastrowid if cur.rowcount else None

    def set_source_enabled(self, sid, enabled):
        with self.tx() as c:
            c.execute("UPDATE sources SET enabled=? WHERE id=?", (int(enabled), sid))
            if not enabled:
                c.execute("DELETE FROM channels WHERE source_id=?", (sid,))

    def delete_source(self, sid):
        with self.tx() as c:
            c.execute("DELETE FROM channels WHERE source_id=?", (sid,))
            c.execute("DELETE FROM sources WHERE id=?", (sid,))

    def set_source_status(self, sid, status, count, when):
        with self.tx() as c:
            c.execute("UPDATE sources SET last_status=?, entry_count=?, last_fetched=? WHERE id=?",
                      (status, count, when, sid))

    # ---- channels ----
    def upsert_channels(self, rows, run_id):
        """rows: (url, name, attrs, options, source_id, category). First source to list a URL keeps it."""
        with self.tx() as c:
            c.executemany(
                """INSERT INTO channels(url, name, attrs, options, source_id, category, seen_run)
                   VALUES (?,?,?,?,?,?,?)
                   ON CONFLICT(url) DO UPDATE SET seen_run=excluded.seen_run,
                     name=CASE WHEN channels.seen_run=excluded.seen_run THEN channels.name ELSE excluded.name END,
                     category=CASE WHEN channels.seen_run=excluded.seen_run THEN channels.category ELSE excluded.category END,
                     attrs=CASE WHEN channels.seen_run=excluded.seen_run THEN channels.attrs ELSE excluded.attrs END,
                     source_id=CASE WHEN channels.seen_run=excluded.seen_run THEN channels.source_id ELSE excluded.source_id END""",
                [(u, n, json.dumps(a), json.dumps(o), s, cat, run_id) for u, n, a, o, s, cat in rows])

    def drop_unseen(self, run_id, failed_source_ids):
        """Remove channels no longer listed by any source (keep those from sources that failed to load)."""
        sql, args = "DELETE FROM channels WHERE seen_run<>?", [run_id]
        if failed_source_ids:
            sql += f" AND source_id NOT IN ({','.join('?' * len(failed_source_ids))})"
            args += list(failed_source_ids)
        with self.tx() as c:
            return c.execute(sql, args).rowcount

    def max_run(self):
        return self.q("SELECT COALESCE(MAX(seen_run),0) AS r FROM channels")[0]["r"]

    def urls_to_check(self, only_unchecked=False):
        where = "WHERE ok IS NULL" if only_unchecked else ""
        return [r["url"] for r in self.q(f"SELECT url FROM channels {where}")]

    def record_checks(self, results, threshold, when):
        """results: list of (url, ok, reason)."""
        with self.tx() as c:
            for url, ok, reason in results:
                row = c.execute("SELECT fails, ok FROM channels WHERE url=?", (url,)).fetchone()
                if not row:
                    continue
                fails = 0 if ok else row["fails"] + 1
                # A stream that was live gets a few chances before removal; a new one must pass first time.
                live = 1 if ok or (row["ok"] == 1 and fails < threshold) else 0
                c.execute("UPDATE channels SET ok=?, fails=?, reason=?, checked_at=? WHERE url=?",
                          (live, fails, reason, when, url))

    def live_channels(self, category=None):
        sql = "SELECT * FROM channels WHERE ok=1"
        args = ()
        if category:
            sql += " AND lower(category)=lower(?)"
            args = (category,)
        rows = self.q(sql + " ORDER BY lower(category), lower(name)", args)
        for r in rows:
            r["attrs"], r["options"] = json.loads(r["attrs"]), json.loads(r["options"])
        return rows

    def categories(self):
        return self.q("SELECT category, COUNT(*) AS n FROM channels WHERE ok=1 "
                      "GROUP BY category ORDER BY lower(category)")

    def counts(self):
        return self.q("""SELECT COUNT(*) AS total,
                                SUM(ok=1) AS live, SUM(ok=0) AS dead, SUM(ok IS NULL) AS pending
                         FROM channels""")[0]

    def recently_removed(self, limit=50):
        return self.q("SELECT name, url, reason, checked_at FROM channels WHERE ok=0 "
                      "ORDER BY checked_at DESC LIMIT ?", (limit,))
