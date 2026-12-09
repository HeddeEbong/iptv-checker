"""FastAPI app: the playlist URLs for VLC, the sources web page, and the schedule."""

import json
import logging
import os
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

from apscheduler.schedulers.asyncio import AsyncIOScheduler
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel

from .db import DB
from .service import Service

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
log = logging.getLogger("iptv")
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("apscheduler").setLevel(logging.WARNING)

ROOT = Path(__file__).resolve().parent.parent
CONFIG_PATH = Path(os.environ.get("IPTV_CONFIG", ROOT / "config.json"))
DATA_DIR = Path(os.environ.get("IPTV_DATA", ROOT / "data"))

cfg = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
DATA_DIR.mkdir(parents=True, exist_ok=True)
db = DB(str(DATA_DIR / "iptv.db"))
service = Service(db, cfg)
scheduler = AsyncIOScheduler()

# Sources listed in config.json are added the first time they are seen.
# After that, the web page is where you turn them on/off, add or remove them.
for s in cfg.get("sources", []):
    db.add_source(s.get("name") or s["url"], s["url"], s.get("enabled", True))


@asynccontextmanager
async def lifespan(_app):
    sched = cfg["schedule"]
    soon = datetime.now() + timedelta(seconds=2)
    scheduler.add_job(service.refresh_sources, "interval", id="refresh", max_instances=1,
                      coalesce=True, minutes=sched["refresh_sources_minutes"], next_run_time=soon)
    scheduler.add_job(service.recheck_all, "interval", id="recheck", max_instances=1,
                      coalesce=True, minutes=sched["recheck_streams_minutes"])
    scheduler.start()
    yield
    scheduler.shutdown(wait=False)


app = FastAPI(title="IPTV playlist checker", lifespan=lifespan)
M3U = "audio/x-mpegurl; charset=utf-8"


# ---------------- playlists for VLC ----------------

@app.get("/playlist.m3u")
@app.get("/playlist.m3u8")
def playlist():
    return Response(service.build_m3u(), media_type=M3U, headers={"Cache-Control": "no-store"})


@app.get("/category/{name}.m3u")
def category_playlist(name: str):
    return Response(service.build_m3u(name), media_type=M3U, headers={"Cache-Control": "no-store"})


# ---------------- JSON API (used by the web page) ----------------

class NewSource(BaseModel):
    url: str
    name: str | None = None


class SourceUpdate(BaseModel):
    enabled: bool


@app.get("/api/status")
def status():
    return {**service.state, **db.counts(), "categories": db.categories(),
            "sources": db.sources(), "recently_removed": db.recently_removed(25)}


@app.get("/api/sources")
def list_sources():
    return db.sources()


@app.post("/api/sources", status_code=201)
def add_source(body: NewSource):
    url = body.url.strip()
    if not url:
        raise HTTPException(400, "URL is required")
    sid = db.add_source(body.name.strip() if body.name and body.name.strip() else url, url)
    if sid is None:
        raise HTTPException(409, "That playlist is already in the list")
    _refresh_soon()
    return {"id": sid}


@app.patch("/api/sources/{sid}")
def update_source(sid: int, body: SourceUpdate):
    db.set_source_enabled(sid, body.enabled)
    if body.enabled:
        _refresh_soon()
    return {"ok": True}


@app.delete("/api/sources/{sid}")
def delete_source(sid: int):
    db.delete_source(sid)
    return {"ok": True}


@app.post("/api/refresh")
def refresh_now():
    _refresh_soon()
    return {"ok": True}


def _refresh_soon():
    scheduler.modify_job("refresh", next_run_time=datetime.now() + timedelta(seconds=1))


# ---------------- web page ----------------

@app.get("/", response_class=HTMLResponse)
def index(request: Request):
    return PAGE.replace("{{BASE}}", str(request.base_url).rstrip("/"))


PAGE = """<!doctype html><html><head><meta charset="utf-8"><title>IPTV playlist checker</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
 body{font-family:system-ui,sans-serif;margin:0;background:#f6f7f9;color:#1d2330}
 main{max-width:64rem;margin:0 auto;padding:1.5rem}
 h1{font-size:1.4rem;margin:.2rem 0 1rem} h2{font-size:1.05rem;margin:1.6rem 0 .6rem}
 .card{background:#fff;border:1px solid #dde1e7;border-radius:10px;padding:1rem 1.2rem;margin-bottom:1rem}
 code{background:#eef1f5;padding:.15rem .4rem;border-radius:4px;word-break:break-all}
 table{width:100%;border-collapse:collapse} td,th{padding:.45rem .5rem;text-align:left;border-bottom:1px solid #eef0f3;font-size:.92rem}
 th{color:#5b6475;font-weight:600} .muted{color:#6b7385;font-size:.85rem}
 .stats{display:flex;gap:2rem;flex-wrap:wrap} .stats b{font-size:1.5rem;display:block}
 input[type=text]{padding:.5rem;border:1px solid #c9ced6;border-radius:6px;font:inherit}
 button{padding:.45rem .9rem;border:1px solid #c9ced6;border-radius:6px;background:#fff;cursor:pointer;font:inherit}
 button.primary{background:#2457d6;color:#fff;border-color:#2457d6} .bad{color:#b42318} .ok{color:#067647}
 form{display:flex;gap:.5rem;flex-wrap:wrap} form input{flex:1;min-width:12rem}
</style></head><body><main>
<h1>IPTV playlist checker</h1>
<div class="card">Open this in VLC (Media &gt; Open Network Stream):<br><code>{{BASE}}/playlist.m3u</code>
<div class="stats" style="margin-top:1rem">
 <div><b id="live">–</b><span class="muted">live streams</span></div>
 <div><b id="dead">–</b><span class="muted">removed (dead)</span></div>
 <div><b id="pending">–</b><span class="muted">waiting for check</span></div>
 <div><b id="phase" style="font-size:1rem">–</b><span class="muted" id="last">status</span></div>
</div></div>

<h2>Playlists</h2>
<div class="card">
 <table><thead><tr><th>On</th><th>Name</th><th>Last result</th><th></th></tr></thead><tbody id="sources"></tbody></table>
 <h2 style="margin-top:1.2rem">Add a playlist</h2>
 <form id="add"><input type="text" id="url" placeholder="https://example.com/playlist.m3u  or a local file path" required>
  <input type="text" id="name" placeholder="Name (optional)" style="flex:.5"><button class="primary">Add</button></form>
 <p class="muted">Only add playlists of free-to-air or licensed streams you're allowed to watch.</p>
 <button onclick="post('/api/refresh').then(load)">Refresh all now</button>
</div>

<h2>Categories</h2>
<div class="card"><table><thead><tr><th>Category</th><th>Live</th><th>VLC URL</th></tr></thead><tbody id="cats"></tbody></table></div>

<h2>Recently removed</h2>
<div class="card"><table><thead><tr><th>Channel</th><th>Reason</th><th>Checked</th></tr></thead><tbody id="dead_list"></tbody></table></div>
</main>
<script>
const BASE = "{{BASE}}";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
const post = (u, body, method="POST") => fetch(u, {method, headers:{"Content-Type":"application/json"}, body: body && JSON.stringify(body)});
async function load(){
  const s = await (await fetch("/api/status")).json();
  live.textContent = s.live ?? 0; dead.textContent = s.dead ?? 0; pending.textContent = s.pending ?? 0;
  phase.textContent = s.phase; last.textContent = "last check " + (s.last_check ? new Date(s.last_check).toLocaleString() : "not yet");
  sources.innerHTML = s.sources.map(x => `<tr>
    <td><input type="checkbox" ${x.enabled ? "checked" : ""} onchange="post('/api/sources/${x.id}', {enabled:this.checked}, 'PATCH').then(load)"></td>
    <td>${esc(x.name)}<br><span class="muted">${esc(x.url)}</span></td>
    <td class="${(x.last_status||'').startsWith('failed') ? 'bad' : 'ok'}">${esc(x.last_status || "not loaded yet")}</td>
    <td><button onclick="if(confirm('Remove this playlist?')) post('/api/sources/${x.id}', null, 'DELETE').then(load)">Remove</button></td></tr>`).join("");
  cats.innerHTML = s.categories.map(c => `<tr><td>${esc(c.category)}</td><td>${c.n}</td>
    <td><code>${esc(BASE)}/category/${encodeURIComponent(c.category)}.m3u</code></td></tr>`).join("") || '<tr><td colspan=3 class="muted">No live streams yet</td></tr>';
  dead_list.innerHTML = s.recently_removed.map(d => `<tr><td>${esc(d.name)}</td><td>${esc(d.reason)}</td>
    <td class="muted">${d.checked_at ? new Date(d.checked_at).toLocaleString() : ""}</td></tr>`).join("");
}
add.onsubmit = async e => {
  e.preventDefault();
  const r = await post("/api/sources", {url: url.value, name: document.getElementById("name").value});
  if (!r.ok) alert((await r.json()).detail); else { url.value = ""; document.getElementById("name").value = ""; }
  load();
};
load(); setInterval(load, 5000);
</script></body></html>"""
