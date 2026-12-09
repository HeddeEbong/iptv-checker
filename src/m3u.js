// M3U parsing, writing and categorising.

const ATTR_RE = /([\w-]+)="([^"]*)"/g;
const EXTINF_RE = /^#EXTINF:[^,"]*?((?:\s+[\w-]+="[^"]*")*)\s*,(.*)$/;

function parseAttrs(str) {
  const attrs = {};
  for (const m of str.matchAll(ATTR_RE)) attrs[m[1]] = m[2];
  return attrs;
}

/**
 * Parse M3U text into [{ name, url, attrs, options }].
 * base: the playlist's own URL, used for relative stream links the way VLC resolves them.
 */
export function parseM3u(text, base) {
  const channels = [];
  let info = null;
  let options = [];
  let extgrp = '';
  for (const raw of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const m = line.match(EXTINF_RE);
      if (m) {
        info = { name: m[2].trim(), attrs: parseAttrs(m[1]) };
      } else {
        const comma = line.indexOf(',');
        info = {
          name: comma >= 0 ? line.slice(comma + 1).trim() : '',
          attrs: parseAttrs(comma >= 0 ? line.slice(0, comma) : line),
        };
      }
      options = [];
    } else if (line.startsWith('#EXTGRP:')) {
      extgrp = line.slice(8).trim();
    } else if (line.startsWith('#EXTVLCOPT') || line.startsWith('#KODIPROP')) {
      options.push(line);
    } else if (line.startsWith('#')) {
      continue;
    } else {
      const { name, attrs } = info ?? { name: line.split('/').pop(), attrs: {} };
      if (extgrp && !attrs['group-title']) attrs['group-title'] = extgrp;
      let url = line;
      if (base && !/^[a-z][a-z0-9+.-]*:/i.test(url)) {
        try { url = new URL(url, base).href; } catch { /* keep as written */ }
      }
      channels.push({ name: name || attrs['tvg-name'] || 'Unknown', url, attrs, options });
      info = null;
      options = [];
      extgrp = '';
    }
  }
  return channels;
}

/** One playlist entry, with group-title set to our category. */
export function toM3uEntry({ name, url, attrs, options, category }) {
  const all = { ...attrs, 'group-title': category };
  const attrStr = Object.entries(all).map(([k, v]) => `${k}="${v}"`).join(' ');
  return [`#EXTINF:-1 ${attrStr},${name}`, ...options, url].join('\n');
}

const IGNORED_GROUPS = new Set(['', 'undefined', 'other', 'others', 'general', 'uncategorized', 'uncategorised']);

function niceCase(s) {
  if (s === s.toLowerCase() || s === s.toUpperCase()) {
    return s.toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return s;
}

/** Pick a category from group-title (first useful part), else by keywords in the name. */
export function categorise(name, attrs, keywords = {}) {
  const group = (attrs['group-title'] ?? '').trim();
  // iptv-org writes multiple categories as "News;General".
  for (let part of group.split(/[;|]/)) {
    part = part.trim();
    if (!IGNORED_GROUPS.has(part.toLowerCase())) return niceCase(part);
  }
  const hay = ` ${name} ${group} `.toLowerCase();
  for (const [cat, words] of Object.entries(keywords)) {
    if (words.some((w) => hay.includes(w.toLowerCase()))) return cat;
  }
  return group ? 'General' : 'Uncategorized';
}
