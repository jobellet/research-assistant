"""Find a citation for a sentence of the manuscript that has none yet.

Searched in order, and kept apart in the answer:

1. the project's papers, sentence by sentence (``evidence_module.passages.find_evidence``);
2. the rest of the local library: the papers closest by meaning (the library's semantic
   index), then their best sentences (or shared words while a paper's sentences are not
   indexed yet);
3. optionally the web (OpenAlex, Semantic Scholar, arXiv). This sends the sentence to those
   services, so it runs only when asked for (``online``) and never by default.

Each paper comes with a formatted reference that can be pasted into a reference list.
"""

from __future__ import annotations

import json
import re
import threading
from concurrent.futures import ThreadPoolExecutor, wait
from pathlib import Path
from typing import Callable, Dict, List, Optional, Sequence

from evidence_module import passages as ev


def _year(meta: Dict) -> str:
    for k in ("year", "publication_year", "publication_date", "date", "published"):
        m = re.search(r"\b(1[89]\d\d|20\d\d)\b", str(meta.get(k) or ""))
        if m:
            return m.group(1)
    return ""


def _author_list(meta: Dict) -> List[str]:
    a = meta.get("authors") or []
    if isinstance(a, str):
        a = [x.strip() for x in re.split(r";| and ", a) if x.strip()]
    return [str(x).strip() for x in a if str(x).strip()]


def _short_author(name: str) -> str:
    """'Randolph F. Helfrich' -> 'Helfrich RF'; 'Helfrich, Randolph F.' -> 'Helfrich RF'."""
    name = " ".join(name.split())
    if "," in name:
        last, first = [x.strip() for x in name.split(",", 1)]
    else:
        parts = name.split(" ")
        # keep particles with the family name: 'Ludwig van Beethoven' -> 'van Beethoven L'
        i = len(parts) - 1
        while i > 0 and parts[i - 1].lower() in {"van", "von", "de", "der", "den", "du", "da", "di", "le", "la"}:
            i -= 1
        last, first = " ".join(parts[i:]), " ".join(parts[:i])
    initials = "".join(p[0].upper() for p in re.split(r"[\s.\-]+", first) if p and p[0].isalpha())
    return f"{last} {initials}".strip()


def short_authors(meta: Dict) -> str:
    names = _author_list(meta)
    if not names:
        return ""
    fam = lambda n: _short_author(n).rsplit(" ", 1)[0] if " " in _short_author(n) else _short_author(n)
    if len(names) == 1:
        return fam(names[0])
    if len(names) == 2:
        return f"{fam(names[0])} & {fam(names[1])}"
    return f"{fam(names[0])} et al."


def format_reference(meta: Dict) -> str:
    """One-line reference: 'Helfrich RF, Huang M, … (2017) Title. Journal. https://doi.org/…'."""
    names = [_short_author(n) for n in _author_list(meta)]
    if len(names) > 6:
        names = names[:6] + ["et al."]
    authors = ", ".join(names)
    year = _year(meta)
    title = " ".join(str(meta.get("title") or "").split()).rstrip(".")
    journal = " ".join(str(meta.get("journal") or meta.get("venue") or meta.get("container_title") or "").split())
    doi = str(meta.get("doi") or "").strip()
    doi = re.sub(r"^(https?://(dx\.)?doi\.org/|doi:\s*)", "", doi, flags=re.I)
    arxiv = str(meta.get("arxiv_id") or "").strip()
    out = authors + (f" ({year})" if year else "")
    out = (out + " " if out else "") + (title + "." if title else "")
    if journal and journal.lower() != "arxiv":
        out += f" {journal}."
    if doi:
        out += f" https://doi.org/{doi}"
    elif arxiv:
        out += f" arXiv:{arxiv}"
    return out.strip()


def read_meta(library_dir: Path, hash_id: str) -> Dict:
    try:
        return json.loads((Path(library_dir) / hash_id / "metadata.json").read_text())
    except (OSError, ValueError):
        return {}


_DOI_CACHE: Dict[str, Optional[Dict]] = {}
_DOI_LOCK = threading.Lock()


def complete_metadata(metas: Sequence[Dict], doi_lookup: Optional[Callable[[str], Optional[Dict]]],
                      timeout: float = 8.0) -> None:
    """Fill in the missing year and journal of papers from their DOI (Crossref), in place, and
    flag the retracted ones (``_retraction``, see audit_module.retraction).

    Only the DOIs are sent, never text of the manuscript. Lookups run in parallel; the ones
    not back within ``timeout`` seconds are skipped (nothing is then filled in or flagged).
    """
    if not doi_lookup:
        return
    todo = [m for m in metas if m.get("doi")]
    if not todo:
        return

    def one(doi):
        with _DOI_LOCK:
            if doi in _DOI_CACHE:
                return _DOI_CACHE[doi]
        try:
            rec = doi_lookup(doi)
        except Exception:
            return None             # network trouble: ask again next time
        with _DOI_LOCK:
            _DOI_CACHE[doi] = rec
        return rec

    pool = ThreadPoolExecutor(max_workers=min(8, len(todo)))
    futs = {pool.submit(one, re.sub(r"^(https?://(dx\.)?doi\.org/|doi:\s*)", "", str(m["doi"]), flags=re.I)): m
            for m in todo}
    done, _ = wait(futs, timeout=timeout)
    pool.shutdown(wait=False)
    for f in done:
        rec, m = f.result(), futs[f]
        if not rec:
            continue
        if rec.get("retraction"):
            m["_retraction"] = rec["retraction"]
        if not _year(m) and rec.get("year"):
            m["year"] = str(rec["year"])
        if not (m.get("journal") or m.get("venue")) and rec.get("journal"):
            m["journal"] = rec["journal"]


def _with_reference(paper: Dict, meta: Dict) -> Dict:
    paper = dict(paper)
    paper["reference"] = format_reference(meta) if meta else ""
    paper["doi"] = meta.get("doi", "") if meta else ""
    if meta and meta.get("_retraction"):
        paper["retraction"] = meta["_retraction"]
    if not paper.get("authors"):
        paper["authors"] = short_authors(meta)
    if not paper.get("year"):
        paper["year"] = _year(meta)
    return paper


def suggest(text: str, project_papers: Sequence[Dict], encoder, library_dir: Path,
            library_search: Optional[Callable[[str, int], List[Dict]]] = None,
            max_project: int = 5, max_library: int = 6, per_paper: int = 2,
            doi_lookup: Optional[Callable[[str], Optional[Dict]]] = None) -> Dict:
    """Papers that could be cited for ``text``: from the project, then from the rest of the library.

    ``library_search(query, n)`` returns library hits ``[{"hash_id", "score"}]`` best first
    (the semantic index); without it only the project is searched.
    """
    claim = ev.clean_claim(text)
    if len(claim.split()) < 3:
        raise ValueError("Select at least a few words of the sentence.")
    library_dir = Path(library_dir)
    out: Dict = {"claim": claim, "project": [], "library": [], "not_indexed": []}

    if project_papers:
        r = ev.find_evidence(claim, project_papers, encoder, library_dir, per_paper=per_paper, split=False)
        found = [p for p in r["papers"] if p.get("passages")][:max_project]
        metas = [read_meta(library_dir, p["hash_id"]) for p in found]
        complete_metadata(metas, doi_lookup)
        out["project"] = [_with_reference(p, m) for p, m in zip(found, metas)]
        out["not_indexed"] += r.get("not_indexed", [])

    if library_search and max_library > 0:
        in_project = {p["hash_id"] for p in project_papers}
        hits = [h for h in (library_search(claim, max_library * 3 + len(in_project)) or [])
                if h.get("hash_id") and h["hash_id"] not in in_project][:max_library]
        papers, scores = [], {}
        for h in hits:
            meta = read_meta(library_dir, h["hash_id"])
            papers.append({"hash_id": h["hash_id"], "title": meta.get("title") or h.get("title", ""),
                           "authors": short_authors(meta), "year": _year(meta), "_meta": meta})
            scores[h["hash_id"]] = h.get("score")
        if papers:
            r = ev.find_evidence(claim, [{k: v for k, v in p.items() if k != "_meta"} for p in papers],
                                 encoder, library_dir, per_paper=per_paper, split=False)
            metas = {p["hash_id"]: p["_meta"] for p in papers}
            complete_metadata(list(metas.values()), doi_lookup)
            found = {p["hash_id"]: p for p in r["papers"]}
            for p in papers:                      # keep the order of the semantic search
                hit = found.get(p["hash_id"]) or {k: v for k, v in p.items() if k != "_meta"}
                hit = _with_reference({**hit, "year": hit.get("year") or _year(metas[p["hash_id"]])},
                                      metas[p["hash_id"]])
                hit["paper_score"] = scores.get(p["hash_id"])
                hit.setdefault("passages", [])
                out["library"].append(hit)
            out["not_indexed"] += [h for h in r.get("not_indexed", []) if h not in out["not_indexed"]]
    return out


def _key(c: Dict) -> str:
    doi = str(c.get("doi") or "").lower().strip()
    return doi or re.sub(r"[^a-z0-9]", "", str(c.get("title") or "").lower())[:80]


class SourceUnavailable(RuntimeError):
    """A web source refused or did not answer; the message says why."""


def online_suggestions(text: str, search_source: Callable[[str, str, int], List[Dict]],
                       sources: Sequence[str] = ("openalex", "semantic_scholar", "crossref"),
                       limit: int = 10, timeout: float = 20.0) -> Dict:
    """Web search for ``text`` (sends the sentence, without its citation markers, to ``sources``).

    ``search_source(claim, source, limit)`` returns that source's results best first. Sources
    that do not answer within ``timeout`` seconds (rate limits, retries) are left out and
    listed in ``slow``; those that refused (``search_source`` raises SourceUnavailable) in
    ``failed`` with the reason. The results of the others are interleaved and de-duplicated.
    """
    claim = ev.clean_claim(text)
    if len(claim.split()) < 3:
        raise ValueError("Select at least a few words of the sentence.")
    pool = ThreadPoolExecutor(max_workers=max(1, len(sources)))
    futs = {pool.submit(search_source, claim, s, limit): s for s in sources}
    done, pending = wait(futs, timeout=timeout)
    pool.shutdown(wait=False)
    lists, failed = [], {}
    for f in done:
        try:
            lists.append(f.result() or [])
        except SourceUnavailable as e:
            failed[futs[f]] = str(e)
        except Exception:
            failed[futs[f]] = "unexpected answer"
    merged, seen = [], set()
    for rank in range(max((len(x) for x in lists), default=0)):
        for lst in lists:
            if rank < len(lst):
                k = _key(lst[rank])
                if k and k not in seen:
                    seen.add(k)
                    merged.append(lst[rank])
    results = []
    for c in merged[:limit]:
        results.append({
            "title": c.get("title", ""), "authors": short_authors(c), "year": _year(c),
            "venue": c.get("venue", ""), "doi": c.get("doi", ""), "arxiv_id": c.get("arxiv_id", ""),
            "url": c.get("url", ""), "abstract": (c.get("abstract") or "")[:600],
            "citation_count": c.get("citation_count"), "source": c.get("source", ""),
            "in_library": bool(c.get("in_library")), "hash_id": c.get("hash_id", ""),
            "downloadable": bool(c.get("downloadable")), "reference": format_reference(c), "candidate": c,
        })
    return {"claim": claim, "results": results, "slow": sorted(futs[f] for f in pending), "failed": failed}
