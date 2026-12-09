"""M3U parsing, writing and categorising."""

import re
from dataclasses import dataclass, field

ATTR_RE = re.compile(r'([\w-]+)="([^"]*)"')
EXTINF_RE = re.compile(r'#EXTINF:[^,"]*?((?:\s+[\w-]+="[^"]*")*)\s*,(.*)$')


@dataclass
class Channel:
    name: str
    url: str
    attrs: dict = field(default_factory=dict)
    options: list = field(default_factory=list)  # #EXTVLCOPT / #KODIPROP lines


def parse_m3u(text: str) -> list[Channel]:
    channels, info, options = [], None, []
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if line.startswith("#EXTINF"):
            m = EXTINF_RE.match(line)
            if m:
                attrs, name = dict(ATTR_RE.findall(m.group(1))), m.group(2)
            else:
                head, _, name = line.partition(",")
                attrs = dict(ATTR_RE.findall(head))
            info, options = (name.strip(), attrs), []
        elif line.startswith(("#EXTVLCOPT", "#KODIPROP")):
            options.append(line)
        elif line.startswith("#"):
            continue
        else:
            name, attrs = info if info else (line.rsplit("/", 1)[-1], {})
            channels.append(Channel(name or attrs.get("tvg-name", "Unknown"), line, attrs, options))
            info, options = None, []
    return channels


def to_m3u_entry(name: str, url: str, attrs: dict, options: list, category: str) -> str:
    attrs = {**attrs, "group-title": category}
    attr_str = " ".join(f'{k}="{v}"' for k, v in attrs.items())
    return "\n".join([f"#EXTINF:-1 {attr_str},{name}", *options, url])


IGNORED_GROUPS = {"", "undefined", "other", "others", "general", "uncategorized", "uncategorised"}


def categorise(name: str, attrs: dict, keywords: dict) -> str:
    group = attrs.get("group-title", "").strip()
    # iptv-org writes multiple categories as "News;General": use the first useful one.
    for part in re.split(r"[;|]", group):
        part = part.strip()
        if part.lower() not in IGNORED_GROUPS:
            return part.title() if part.islower() or part.isupper() else part
    hay = f" {name} {group} ".lower()
    for cat, words in keywords.items():
        if any(w.lower() in hay for w in words):
            return cat
    return "General" if group else "Uncategorized"
