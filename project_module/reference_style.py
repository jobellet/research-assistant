"""Reference-list entries in Cell Press style, from Crossref (by DOI) or the library metadata.

    Hopper, G.B., and Lovelace, A. (2020). Reef carbon budgets in winter. Oceans Res. 12, 100–110.
    https://doi.org/10.5555/oc.3

Cell style: authors 'Family, I.I.' joined with ', ' and ', and ' before the last; ten or more
authors are cut to the first ten followed by 'et al.'; sentence-case titles are kept as the
publisher gives them; the abbreviated journal name; volume, page range or article number.
Only the DOI is sent to Crossref.
"""

from __future__ import annotations

import json
import re
import urllib.parse
import urllib.request
from typing import Dict, List, Optional

_DOI_PREFIX = re.compile(r"^(https?://(dx\.)?doi\.org/|doi:\s*)", re.I)


def clean_doi(doi: str) -> str:
    return _DOI_PREFIX.sub("", str(doi or "").strip()).rstrip(".")


def crossref_record(doi: str, timeout: float = 10.0) -> Optional[Dict]:
    """The Crossref 'message' of a DOI, or None."""
    doi = clean_doi(doi)
    if not doi:
        return None
    url = "https://api.crossref.org/works/" + urllib.parse.quote(doi, safe="/:;()")
    req = urllib.request.Request(url, headers={"User-Agent": "research-assistant reference-format"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.loads(r.read()).get("message") or None
    except Exception:
        return None


def _initials(given: str) -> str:
    """'Ziad M.' -> 'Z.M.'; 'Jean-Paul' -> 'J.-P.'"""
    out = []
    for part in re.split(r"\s+", (given or "").strip()):
        if not part:
            continue
        sub = [s for s in part.split("-") if s]
        out.append("-".join(s[0].upper() + "." for s in sub if s[0].isalpha()))
    return "".join(out)


def _cell_author(family: str, given: str) -> str:
    ini = _initials(given)
    return f"{family}, {ini}" if ini else family


def _join_authors(names: List[str], etal: bool) -> str:
    if etal:
        return ", ".join(names) + ", et al."
    if len(names) == 1:
        return names[0]
    if len(names) == 2:
        return f"{names[0]}, and {names[1]}"
    return ", ".join(names[:-1]) + ", and " + names[-1]


def _split_name(name: str):
    name = " ".join(str(name).split())
    if "," in name:
        family, given = [x.strip() for x in name.split(",", 1)]
        return family, given
    parts = name.split(" ")
    i = len(parts) - 1
    while i > 0 and parts[i - 1].lower() in {"van", "von", "de", "der", "den", "du", "da", "di", "le", "la"}:
        i -= 1
    return " ".join(parts[i:]), " ".join(parts[:i])


def cell_reference(rec: Dict) -> str:
    """Cell-style entry from a Crossref message or a library-like dict (title, authors, year, journal...)."""
    if "author" in rec or "container-title" in rec:            # Crossref message
        authors = [(a.get("family") or a.get("name") or "", a.get("given") or "") for a in rec.get("author") or []]
        title = " ".join(((rec.get("title") or [""])[0]).split())
        journal = (rec.get("short-container-title") or rec.get("container-title") or [""])[0]
        parts = (rec.get("issued") or rec.get("published-print") or rec.get("published-online") or {}).get("date-parts") or [[None]]
        year = str(parts[0][0] or "") if parts and parts[0] else ""
        volume, pages = rec.get("volume") or "", rec.get("page") or rec.get("article-number") or ""
        doi = rec.get("DOI") or ""
    else:
        authors = [_split_name(a) for a in (rec.get("authors") or [])]
        title = " ".join(str(rec.get("title") or "").split())
        journal = rec.get("journal") or rec.get("venue") or ""
        m = re.search(r"(1[89]\d\d|20\d\d)", str(rec.get("year") or rec.get("publication_date") or ""))
        year = m.group(1) if m else ""
        volume, pages = rec.get("volume") or "", rec.get("pages") or ""
        doi = rec.get("doi") or ""
    names = [_cell_author(f, g) for f, g in authors if f]
    etal = len(names) > 10
    out = _join_authors(names[:10], etal) if names else ""
    out += f" ({year})." if year else "."
    if title:
        out += " " + title.rstrip(".") + "."
    src = " ".join(x for x in [journal.strip(), str(volume).strip()] if x)
    if src:
        pages = str(pages).replace("-", "–")
        out += " " + src + (f", {pages}" if pages else "") + "."
    if doi:
        out += f" https://doi.org/{clean_doi(doi)}"
    return out.strip()
