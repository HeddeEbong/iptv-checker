# IPTV playlist checker for VLC (Python version)

This is the original Python version, kept for reference. The main app is the Node.js version in the folder above.

A small local app that runs next to VLC. It:

1. Downloads the M3U playlists you pick (web URLs or files on your computer).
2. Merges them and removes duplicate stream URLs.
3. Checks every stream (HTTP check, plus an optional ffprobe "does it really play" check) and drops dead ones. A stream that was working gets one more chance before it's removed, so a short outage doesn't wipe it.
4. Sorts channels into categories using the playlist's `group-title` tag, falling back to keywords in the channel name.
5. Serves one clean playlist at `http://127.0.0.1:8765/playlist.m3u`, plus one per category.

Playlists are re-downloaded every 6 hours and every stream is re-checked every 30 minutes (change this in `config.json`).

**Stack:** Python 3.10+, FastAPI + Uvicorn (server and web page), httpx (async stream checks), APScheduler (schedule), SQLite (storage), optional ffprobe. Docker files included.

## Run it

**With Python**

```bash
cd iptv-checker/python-version
python -m venv .venv
# Windows: .venv\Scripts\activate    macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --port 8765
```

**With Docker**

```bash
docker compose up -d --build
```

Then open http://127.0.0.1:8765 in your browser.

## Use it in VLC

VLC > Media > Open Network Stream > `http://127.0.0.1:8765/playlist.m3u`

For one category only, use the URL shown next to it on the web page, for example `http://127.0.0.1:8765/category/News.m3u`. Each time VLC opens the URL it gets the current list of live streams.

## Choosing and adding playlists

Open http://127.0.0.1:8765. The **Playlists** section lists every source with:

- a checkbox to turn it on or off (turning it off removes its channels straight away),
- its last result (how many streams it had, or why it failed),
- a Remove button.

Use **Add a playlist** to paste a new M3U URL or a local file path. It is downloaded and checked within a few seconds.

The `sources` list in `config.json` is only the starting set: those are added the first time the app runs. After that, manage playlists on the web page.

Only add playlists of free-to-air or licensed streams you're allowed to watch. The default source is [iptv-org](https://github.com/iptv-org/iptv), a community list of publicly available channels; it also has playlists per country, language and category under `https://iptv-org.github.io/iptv/`.

## Settings (`config.json`)

| Setting | What it does |
|---|---|
| `schedule.refresh_sources_minutes` | How often playlists are re-downloaded (default 360). |
| `schedule.recheck_streams_minutes` | How often every stream is re-checked (default 30). |
| `checks.timeout_seconds` | How long to wait for a stream to answer. |
| `checks.parallel_checks` | How many streams are checked at once. |
| `checks.use_ffprobe` | `true` adds a real playback probe with ffprobe (slower, more accurate). Needs FFmpeg installed; the Docker image has it. |
| `checks.remove_after_failures` | Failed checks in a row before a working stream is removed (default 2). |
| `filters.only_groups` / `exclude_groups` | Keep or drop whole categories, e.g. `["Religious"]`. |
| `filters.exclude_name_keywords` | Drop channels whose name contains any of these words. |
| `category_keywords` | Keywords used to categorise channels that have no useful `group-title`. |

Restart the app after editing `config.json`. Data lives in `data/iptv.db` (delete it to start fresh).

## Other URLs

- `GET /api/status` — counts, categories, sources and recently removed streams as JSON.
- `POST /api/refresh` — re-download all playlists now.

## Notes

- The server listens on 127.0.0.1 only, so nothing else on your network can reach it. If you want to use it from another device (e.g. VLC on a TV), run with `--host 0.0.0.0` and know that anyone on your network can then change your playlist list.
- The stream check skips TLS certificate validation, because many public streams use expired certificates. It only reads a few bytes to see whether the stream answers.
- A big source like iptv-org's full list has roughly 10,000 streams; the first full check takes a few minutes. The playlist fills in as checks finish.
