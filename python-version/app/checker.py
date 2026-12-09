"""Async stream checks (HTTP, with optional ffprobe)."""

import asyncio
import shutil
from urllib.parse import urljoin

import httpx


async def _peek(client: httpx.AsyncClient, url: str, nbytes: int):
    """GET the first few bytes of a URL. Returns (status, content_type, bytes, final_url)."""
    async with client.stream("GET", url, headers={"Range": f"bytes=0-{nbytes - 1}"}) as r:
        data = b""
        async for chunk in r.aiter_bytes():
            data += chunk
            if len(data) >= nbytes:
                break
        return r.status_code, r.headers.get("content-type", ""), data[:nbytes], str(r.url)


async def check_http(client: httpx.AsyncClient, url: str) -> tuple[bool, str]:
    if not url.lower().startswith(("http://", "https://")):
        return True, "not http (not checked)"
    try:
        status, ctype, data, final = await _peek(client, url, 8192)
        if status >= 400:
            return False, f"HTTP {status}"
        if not data:
            return False, "empty response"
        head = data[:256].decode("utf-8", "ignore").lstrip()
        if ".m3u8" in final.lower() or "mpegurl" in ctype.lower() or head.startswith("#EXTM3U"):
            if not head.startswith("#EXTM3U"):
                return False, "not a valid HLS playlist"
            # Follow one level down: the first variant or segment must also respond.
            for ln in data.decode("utf-8", "ignore").splitlines():
                ln = ln.strip()
                if ln and not ln.startswith("#"):
                    s2, _, d2, _ = await _peek(client, urljoin(final, ln), 1024)
                    if s2 >= 400 or not d2:
                        return False, f"HLS segment HTTP {s2}"
                    break
        elif "text/html" in ctype.lower():
            return False, "returned a web page, not a stream"
        return True, "ok"
    except httpx.TimeoutException:
        return False, "timeout"
    except httpx.HTTPError as e:
        return False, type(e).__name__
    except Exception as e:  # noqa: BLE001 - anything else also means unreachable
        return False, type(e).__name__


async def check_ffprobe(url: str, user_agent: str, timeout: int) -> tuple[bool, str]:
    proc = await asyncio.create_subprocess_exec(
        "ffprobe", "-v", "error", "-user_agent", user_agent, "-rw_timeout", str(timeout * 1_000_000),
        "-show_entries", "stream=codec_type", "-of", "csv=p=0", url,
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout + 5)
    except asyncio.TimeoutError:
        proc.kill()
        return False, "ffprobe timeout"
    if proc.returncode == 0 and out.strip():
        return True, "ok (ffprobe)"
    return False, "ffprobe: no playable stream"


async def check_many(urls: list[str], cfg: dict) -> list[tuple[str, bool, str]]:
    c = cfg["checks"]
    use_ffprobe = c.get("use_ffprobe") and shutil.which("ffprobe")
    sem = asyncio.Semaphore(c["parallel_checks"])
    limits = httpx.Limits(max_connections=c["parallel_checks"], max_keepalive_connections=0)

    async with httpx.AsyncClient(timeout=c["timeout_seconds"], follow_redirects=True, verify=False,
                                 headers={"User-Agent": c["user_agent"]}, limits=limits) as client:
        async def one(url):
            async with sem:
                ok, reason = await check_http(client, url)
                if ok and use_ffprobe:
                    ok, reason = await check_ffprobe(url, c["user_agent"], c["ffprobe_timeout_seconds"])
                return url, ok, reason

        return await asyncio.gather(*(one(u) for u in urls))
