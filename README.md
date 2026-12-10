# IPTV playlist checker for VLC

📖 Read the full setup and troubleshooting guide on my blog: [How to Clean Up Your IPTV Playlist in VLC (No More Dead Links)](https://blog-post-alpha-sable.vercel.app/posts/how-to-clean-up-your-iptv-playlist-in-vlc-no-more-dead-links)

A small app that runs on your computer next to VLC. It:

1. Downloads the M3U playlists you pick (web links or files on your computer).
2. Merges them and removes duplicate stream links.
3. Checks every stream the way VLC opens it (same user agent, plus any `#EXTVLCOPT:http-user-agent` / `http-referrer` lines from the playlist) and drops the dead ones. It runs a quick HTTP check, and can also run an optional ffprobe "does it really play" check. A stream that was working gets one more chance before it's removed, so a short outage doesn't wipe it.
4. Sorts channels into categories using the playlist's `group-title` tag. If a channel has no useful tag, it uses keywords in the channel name.
5. Serves one clean playlist at `http://127.0.0.1:8765/playlist.m3u`, plus one per category.

Playlists are downloaded again every 6 hours, and every stream is checked again every 30 minutes. You can change both in `config.json`.

**Stack:** Node.js 20+, Fastify (server and web page), undici (stream checks), better-sqlite3 (storage), optional ffprobe. Docker files are included. An earlier Python version is kept in `python-version/`.

## Run it

**With Node.js** (install it from https://nodejs.org, LTS version)

```bash
cd iptv-checker
npm install
npm start
```

**With Docker**

```bash
docker compose up -d --build
```

Then open http://127.0.0.1:8765 in your browser.

## Deploy to Railway

The repo has a `railway.json`, so Railway builds the Dockerfile and checks `/health` on each deploy.

1. In Railway, click **New Project > Deploy from GitHub repo** and pick `iptv-checker`.
2. Open the service, right-click it (or press Ctrl/Cmd+K) and choose **Attach volume**. Set the mount path to `/data`. This keeps your playlists and checks when the app redeploys.
3. In **Variables**, add `ADMIN_PASSWORD` with a password of your choice (without it, anyone who finds the link can change your playlists), and `PORT` = `8765`.
4. In **Settings > Networking**, click **Generate Domain** and enter port `8765`.
5. Open `https://<your-domain>/`, log in with any user name and your password, and check the playlists.
6. In VLC, open `https://<your-domain>/playlist.m3u`. This URL doesn't need the password.

Things to know:

- Railway charges for usage. Checking iptv-org's ~10,000 streams every 30 minutes and relaying streams with certificate problems use CPU and network. Raise `recheck_streams_minutes` in `config.json`, or set the certificate setting to **Remove them**, to keep it cheaper.
- The checks run from Railway's servers, not your home. Streams that are blocked outside your country can look dead there, and some may work there but not at home.
- Anyone with the playlist URL can watch through it and use the relay. Don't share the link.

## Use it in VLC

In VLC, go to Media > Open Network Stream and enter `http://127.0.0.1:8765/playlist.m3u`.

To watch one category only, use the URL shown next to it on the web page, such as `http://127.0.0.1:8765/category/News.m3u`. Each time VLC opens the URL, it gets the current list of live streams.

## Choosing and adding playlists

Open http://127.0.0.1:8765. The **Playlists** section lists every playlist with:

- a checkbox to turn it on or off,
- its last result (how many streams it had, or why it failed),
- a Remove button.

Use **Add a playlist** to paste a new M3U link or a local file path. It's downloaded and checked within a few seconds.

The `sources` list in `config.json` is only the starting set, and it's added the first time the app runs. After that, manage your playlists on the web page.

Only add playlists of free-to-air or licensed streams you're allowed to watch. The default playlist is [iptv-org](https://github.com/iptv-org/iptv), a community list of publicly available channels. It also has playlists split by country, language and category under `https://iptv-org.github.io/iptv/`.

## Streams with certificate problems

Some HTTPS streams have a certificate VLC doesn't trust (expired, self-signed, or missing part of its chain). VLC then shows a "security certificate ... is unknown" warning. The app finds these during its checks and, by default, fixes them:

1. If the same stream works over plain `http://`, the playlist uses that address.
2. Otherwise the stream plays through this app (`http://127.0.0.1:8765/relay/...`). The app fetches it without the certificate check, so VLC never sees the bad certificate. HLS segments and keys go through the app too.

You can change this in the **Certificate problems** section of the web page:

- **Fix them** (default): as above.
- **Leave them**: VLC shows its warning and you decide there.
- **Remove them**: keep only the ones with a working plain http address.

The relay only contacts hosts of streams that were flagged with a certificate problem, so it can't be used to reach other sites. Relayed streams pass through your computer, so this uses a little more of its bandwidth and CPU.

## Settings (`config.json`)

| Setting | What it does |
|---|---|
| `schedule.refresh_sources_minutes` | How often playlists are downloaded again (default 360). |
| `schedule.recheck_streams_minutes` | How often every stream is checked again (default 30). |
| `checks.timeout_seconds` | How long to wait for a stream to answer. |
| `checks.parallel_checks` | How many streams are checked at once. |
| `checks.use_ffprobe` | `true` adds a real playback check with ffprobe. It's slower but more accurate, and it needs FFmpeg installed. The Docker image already has it. |
| `checks.bad_certificates` | Starting choice for streams with certificate problems: `fix`, `keep` or `drop` (default `fix`). The web page setting overrides it. |
| `checks.remove_after_failures` | How many failed checks in a row before a working stream is removed (default 2). |
| `filters.only_groups` / `exclude_groups` | Keep or drop whole categories, such as `["Religious"]`. |
| `filters.exclude_name_keywords` | Drop channels whose name contains any of these words. |
| `category_keywords` | Keywords used to categorise channels that have no useful `group-title`. |

Restart the app after you edit `config.json`. Your data is stored in `data/iptv.db`; delete that file to start fresh.

Environment variables:

| Variable | What it does |
|---|---|
| `PORT` | Port to listen on (default 8765). Railway sets it for you. |
| `HOST` | Address to listen on. Default `127.0.0.1`, or `0.0.0.0` on Railway and in Docker. |
| `IPTV_DATA` | Folder for the database (default `data/`, `/data` in Docker). On Railway the volume's mount path is used. |
| `IPTV_DB` | Full path of the database file. Overrides `IPTV_DATA`. |
| `IPTV_CONFIG` | Path of `config.json`. |
| `ADMIN_PASSWORD` | If set, the web page and `/api` ask for this password. Playlist and relay URLs stay open so VLC can read them. |
| `IPTV_CONNECT_ATTEMPT_MS` | How long each connection attempt may take, in ms (default 2500). Raise it if every playlist fails with `ETIMEDOUT`. |
| `IPTV_DNS_ORDER` | `ipv4first` (default) or `verbatim`. |
| `TRUST_PROXY` | Set to `1` behind your own HTTPS proxy so playlist links use `https`. On by default on Railway. |

## Other URLs

- `GET /api/status` returns counts, categories, playlists and recently removed streams as JSON.
- `POST /api/refresh` downloads all playlists again right away.
- `PUT /api/settings` with `{"bad_cert_mode": "fix" | "keep" | "drop"}` changes the certificate setting.

## Tests

```bash
npm test
```

## Notes

- When run on your computer, the server only listens on 127.0.0.1, so other devices on your network can't reach it. To use it from another device, such as VLC on a TV, start it with `HOST=0.0.0.0`. Anyone on your network will then be able to change your playlist list, unless you set `ADMIN_PASSWORD`.
- iptv-org's full list has about 10,000 streams, so the first full check takes a few minutes. The playlist fills in as the checks finish.
