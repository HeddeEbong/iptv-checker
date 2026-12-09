// Stream checks: a quick HTTP check, plus an optional ffprobe playback check.
import { execFile } from 'node:child_process';
import { Agent, fetch } from 'undici';

// Streams are checked with normal certificate checks first. If a stream only fails
// because of its certificate (expired, self-signed, unknown authority, missing
// intermediate), it is checked again without them and flagged as a "certificate issue".
const secureAgent = new Agent({ keepAliveTimeout: 1 });
export const insecureAgent = new Agent({ connect: { rejectUnauthorized: false }, keepAliveTimeout: 1 });

const CERT_ERROR = /CERT|SELF_SIGNED|UNABLE_TO_(VERIFY|GET)|ALTNAME|ERR_TLS|ERR_SSL/i;
export function isCertError(err) {
  const code = String(err?.cause?.code ?? err?.code ?? '');
  const msg = String(err?.cause?.message ?? err?.message ?? '');
  return CERT_ERROR.test(code) || /certificate/i.test(msg);
}

/** GET the first `nbytes` of a URL. Returns { status, type, data, finalUrl }. */
async function peek(url, nbytes, cfg, insecure = false) {
  const res = await fetch(url, {
    dispatcher: insecure ? insecureAgent : secureAgent,
    redirect: 'follow',
    signal: AbortSignal.timeout(cfg.checks.timeout_seconds * 1000),
    headers: { 'User-Agent': cfg.checks.user_agent, Range: `bytes=0-${nbytes - 1}` },
  });
  const chunks = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    while (size < nbytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
    reader.cancel().catch(() => {});
  }
  return {
    status: res.status,
    type: (res.headers.get('content-type') ?? '').toLowerCase(),
    data: Buffer.concat(chunks).subarray(0, nbytes),
    finalUrl: res.url || url,
  };
}

function errorReason(err) {
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError') return 'timeout';
  return err?.cause?.code ?? err?.code ?? err?.name ?? 'error';
}

async function probe(url, cfg, insecure) {
  try {
    const { status, type, data, finalUrl } = await peek(url, 8192, cfg, insecure);
    if (status >= 400) return { ok: false, reason: `HTTP ${status}` };
    if (!data.length) return { ok: false, reason: 'empty response' };
    const text = data.toString('utf8');
    const head = text.slice(0, 256).trimStart();
    if (finalUrl.toLowerCase().includes('.m3u8') || type.includes('mpegurl') || head.startsWith('#EXTM3U')) {
      if (!head.startsWith('#EXTM3U')) return { ok: false, reason: 'not a valid HLS playlist' };
      // Follow one level down: the first variant or segment must also respond.
      const child = text.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
      if (child) {
        const sub = await peek(new URL(child, finalUrl).href, 1024, cfg, insecure);
        if (sub.status >= 400 || !sub.data.length) return { ok: false, reason: `HLS segment HTTP ${sub.status}` };
      }
    } else if (type.includes('text/html')) {
      return { ok: false, reason: 'returned a web page, not a stream' };
    }
    return { ok: true, reason: 'ok' };
  } catch (err) {
    return { ok: false, reason: errorReason(err), certError: isCertError(err) };
  }
}

/**
 * Returns { ok, reason, certIssue, httpUrl }.
 * certIssue: the stream works, but only when its certificate is ignored (VLC will warn about it).
 * httpUrl: a plain http:// address for the same stream that works, if there is one.
 */
export async function checkHttp(url, cfg) {
  if (!/^https?:\/\//i.test(url)) return { ok: true, reason: 'not http (not checked)' };
  const first = await probe(url, cfg, false);
  if (!first.certError) return { ok: first.ok, reason: first.reason, certIssue: false };

  const relaxed = await probe(url, cfg, true);
  if (!relaxed.ok) return { ok: false, reason: relaxed.reason, certIssue: false };
  const httpVersion = url.replace(/^https:/i, 'http:');
  const plain = await probe(httpVersion, cfg, false);
  return {
    ok: true,
    reason: `ok, but its certificate is not trusted (${first.reason})`,
    certIssue: true,
    httpUrl: plain.ok ? httpVersion : null,
  };
}

export function checkFfprobe(url, cfg) {
  const t = cfg.checks.ffprobe_timeout_seconds;
  const args = ['-v', 'error', '-user_agent', cfg.checks.user_agent, '-rw_timeout', String(t * 1_000_000),
    '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', url];
  return new Promise((resolve) => {
    execFile('ffprobe', args, { timeout: (t + 5) * 1000 }, (err, stdout) => {
      if (err?.killed) return resolve({ ok: false, reason: 'ffprobe timeout' });
      if (err?.code === 'ENOENT') return resolve({ ok: true, reason: 'ok (ffprobe not installed)' });
      if (!err && stdout.trim()) return resolve({ ok: true, reason: 'ok (ffprobe)' });
      resolve({ ok: false, reason: 'ffprobe: no playable stream' });
    });
  });
}

/** Check many URLs with limited parallelism. Returns [{url, ok, reason}]. */
export async function checkMany(urls, cfg) {
  const results = new Array(urls.length);
  let next = 0;
  async function worker() {
    while (next < urls.length) {
      const i = next++;
      const url = urls[i];
      let r = await checkHttp(url, cfg);
      if (r.ok && !r.certIssue && cfg.checks.use_ffprobe) {
        r = { ...r, ...(await checkFfprobe(url, cfg)) };
      }
      results[i] = { url, ...r };
    }
  }
  const n = Math.min(cfg.checks.parallel_checks, urls.length);
  await Promise.all(Array.from({ length: n }, worker));
  return results;
}
