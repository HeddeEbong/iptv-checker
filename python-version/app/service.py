"""Refresh sources and run checks: the jobs the scheduler calls."""

import asyncio
import logging
import os
from datetime import datetime, timezone

import httpx

from .checker import check_many
from .db import DB
from .m3u import categorise, parse_m3u, to_m3u_entry

log = logging.getLogger("iptv")


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def passes_filters(name, category, cfg):
    f = cfg.get("filters", {})
    cat = category.lower()
    only = [g.lower() for g in f.get("only_groups", [])]
    if only and cat not in only:
        return False
    if cat in [g.lower() for g in f.get("exclude_groups", [])]:
        return False
    return not any(k.lower() in name.lower() for k in f.get("exclude_name_keywords", []))


async def fetch_text(url: str, user_agent: str) -> str:
    if url.startswith("file://"):
        url = url[len("file://"):]
    if not url.lower().startswith(("http://", "https://")):
        with open(os.path.expanduser(url), encoding="utf-8", errors="replace") as f:
            return f.read()
    async with httpx.AsyncClient(timeout=60, follow_redirects=True,
                                 headers={"User-Agent": user_agent}) as client:
        r = await client.get(url)
        r.raise_for_status()
        return r.text


class Service:
    def __init__(self, db: DB, cfg: dict):
        self.db, self.cfg = db, cfg
        self.busy = asyncio.Lock()
        self.state = {"phase": "idle", "last_refresh": None, "last_check": None}

    async def refresh_sources(self):
        """Download every enabled playlist, merge, dedupe by URL, then check new streams."""
        async with self.busy:
            self.state["phase"] = "downloading playlists"
            run_id = self.db.max_run() + 1
            failed = []
            for src in self.db.sources(enabled_only=True):
                try:
                    chans = parse_m3u(await fetch_text(src["url"], self.cfg["checks"]["user_agent"]))
                    rows = []
                    for ch in chans:
                        cat = categorise(ch.name, ch.attrs, self.cfg.get("category_keywords", {}))
                        if passes_filters(ch.name, cat, self.cfg):
                            rows.append((ch.url, ch.name, ch.attrs, ch.options, src["id"], cat))
                    self.db.upsert_channels(rows, run_id)
                    if not chans:
                        raise ValueError("no streams found (is this an M3U playlist?)")
                    self.db.set_source_status(src["id"], f"ok: {len(chans)} streams", len(chans), now_iso())
                    log.info("Source %s: %d streams", src["name"], len(chans))
                except Exception as e:  # noqa: BLE001
                    failed.append(src["id"])
                    self.db.set_source_status(src["id"], f"failed: {str(e).splitlines()[0][:200]}", src["entry_count"] or 0, now_iso())
                    log.warning("Source %s failed: %s", src["name"], e)
            gone = self.db.drop_unseen(run_id, failed)
            log.info("Removed %d streams no longer listed by any source", gone)
            self.state["last_refresh"] = now_iso()
            await self._check(self.db.urls_to_check(only_unchecked=True), "checking new streams")

    async def recheck_all(self):
        async with self.busy:
            await self._check(self.db.urls_to_check(), "re-checking all streams")

    async def _check(self, urls, phase):
        if urls:
            self.state["phase"] = f"{phase} ({len(urls)})"
            log.info("Checking %d streams", len(urls))
            batch = 500  # save as we go so the playlist updates while a big check runs
            for i in range(0, len(urls), batch):
                results = await check_many(urls[i:i + batch], self.cfg)
                self.db.record_checks(results, self.cfg["checks"]["remove_after_failures"], now_iso())
            self.state["last_check"] = now_iso()
        self.state["phase"] = "idle"

    def build_m3u(self, category=None):
        rows = self.db.live_channels(category)
        body = "\n".join(to_m3u_entry(r["name"], r["url"], r["attrs"], r["options"], r["category"])
                         for r in rows)
        return "#EXTM3U\n" + body + "\n"
