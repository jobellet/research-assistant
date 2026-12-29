"""Fill in the missing publication years of the library from Crossref (by DOI).

    python patch_years.py            # report what would change
    python patch_years.py --apply    # back up, then write

Only papers with a DOI and no year are touched, and only their ``year``; a year that is
already there is never changed or removed. A DOI whose Crossref title does not match the
paper's title is skipped and listed. ``--apply`` first saves every metadata.json in a zip
file and copies ``chroma_db`` (folder ``backups/``), then updates the search index too: stop
the server before. Only DOIs are sent to Crossref, 40 per request.
"""
import argparse
import json
import re
import shutil
import sys
import time
import zipfile
from pathlib import Path

import requests

from config import CHROMA_DB_PATH, LIBRARY_DIR
from project_module.reference_style import clean_doi

API = "https://api.crossref.org/works"
HEADERS = {"User-Agent": "research-assistant year-fill"}
ARXIV_DOI = re.compile(r"^10\.48550/arxiv\.(\d\d)(\d\d)\.\d{4,5}", re.I)


def _get(params=None, url=API):
    for attempt in range(5):
        try:
            r = requests.get(url, params=params, headers=HEADERS, timeout=60)
        except requests.RequestException:
            r = None
        if r is not None and r.status_code == 200:
            return r.json()["message"]
        if r is not None and r.status_code in (400, 404):
            return None
        time.sleep(3 * (attempt + 1))
    raise RuntimeError("Crossref does not answer; try again later (nothing was written).")


def crossref_year(item):
    for field in ("issued", "published-print", "published-online", "published"):
        parts = (item.get(field) or {}).get("date-parts") or []
        if parts and parts[0] and parts[0][0]:
            return str(parts[0][0])
    return ""


def fetch_records(dois):
    """{doi (lower case): (year, title)} for the DOIs Crossref knows."""
    found, dois = {}, sorted({d.lower() for d in dois})
    batchable = [d for d in dois if "," not in d]          # a comma separates filters
    for i in range(0, len(batchable), 40):
        chunk = batchable[i:i + 40]
        msg = _get({"filter": ",".join(f"doi:{d}" for d in chunk), "rows": len(chunk),
                    "select": "DOI,title,issued,published-print,published-online,published"})
        for item in (msg or {}).get("items", []):
            found[item["DOI"].lower()] = (crossref_year(item), (item.get("title") or [""])[0])
        print(f"  Crossref: {min(i + 40, len(batchable))}/{len(batchable)} DOIs", flush=True)
        time.sleep(0.5)
    for d in dois:
        if d not in found and not ARXIV_DOI.match(d):
            item = _get(url=f"{API}/{requests.utils.quote(d, safe='/:;()')}")
            if item:
                found[d] = (crossref_year(item), (item.get("title") or [""])[0])
    return found


def same_title(a, b):
    words = lambda t: set(re.findall(r"[^\W_]{3,}", re.sub(r"<[^>]+>|&\w+;", " ", str(t)).lower()))
    a, b = words(a), words(b)
    return bool(a and b) and len(a & b) / min(len(a), len(b)) >= 0.6


def plan(library_dir):
    """({metadata path: year}, [(paper title, Crossref title, doi)], [dois without a year])"""
    todo = {}
    for path in sorted(Path(library_dir).glob("*/metadata.json")):
        try:
            meta = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        if isinstance(meta, dict) and meta.get("doi") and not meta.get("year"):
            todo[path] = (clean_doi(meta["doi"]), meta.get("title") or "")
    print(f"{len(todo)} papers with a DOI and no year")
    records = fetch_records(d for d, _ in todo.values())
    years, mismatches, unknown = {}, [], []
    for path, (doi, title) in todo.items():
        year, cr_title = records.get(doi.lower(), ("", ""))
        arxiv = ARXIV_DOI.match(doi)
        if not year and arxiv:
            years[path] = "20" + arxiv.group(1)            # arXiv ids start with YYMM
        elif not year:
            unknown.append(doi)
        elif not same_title(title, cr_title):
            mismatches.append((title, cr_title, doi))
        else:
            years[path] = year
    return years, mismatches, unknown


def backup(library_dir, chroma_dir, dest):
    dest.mkdir(parents=True)
    paths = sorted(Path(library_dir).glob("*/metadata.json"))
    with zipfile.ZipFile(dest / "metadata.zip", "w", zipfile.ZIP_DEFLATED) as z:
        for p in paths:
            z.write(p, f"{p.parent.name}/metadata.json")
    with zipfile.ZipFile(dest / "metadata.zip") as z:
        if z.testzip() is not None or len(z.namelist()) != len(paths):
            raise RuntimeError("The backup is not readable; nothing was changed.")
    if Path(chroma_dir).exists():
        shutil.copytree(chroma_dir, dest / "chroma_db")
    print(f"Backup of {len(paths)} metadata files and the search index: {dest}")


def write_years(years):
    for path, year in years.items():
        meta = json.loads(path.read_text(encoding="utf-8"))
        if meta.get("year"):
            continue
        meta["year"] = year
        tmp = path.with_suffix(".json.tmp")
        tmp.write_text(json.dumps(meta, indent=4), encoding="utf-8")
        tmp.replace(path)


def update_index(years, chroma_dir):
    """Set the year in the search index (used by the year filter); embeddings are untouched."""
    import chromadb
    col = chromadb.PersistentClient(path=str(chroma_dir)).get_collection("research_library")
    by_id = {p.parent.name: int(y) for p, y in years.items()}
    ids = col.get(ids=list(by_id), include=[])["ids"]
    for i in range(0, len(ids), 500):
        part = ids[i:i + 500]
        col.update(ids=part, metadatas=[{"year": by_id[h]} for h in part])
    return len(ids)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="write the years (after a backup)")
    args = ap.parse_args()
    if args.apply:
        try:
            requests.get("http://127.0.0.1:8000/health", timeout=3)
            sys.exit("The server is running: stop it first, it uses the search index.")
        except requests.RequestException:
            pass
    years, mismatches, unknown = plan(LIBRARY_DIR)
    print(f"{len(years)} years found; {len(mismatches)} skipped (title differs from the DOI's); "
          f"{len(unknown)} without a year in Crossref")
    for title, cr_title, doi in mismatches:
        print(f"  title differs: {doi}\n    library:  {title[:110]}\n    Crossref: {cr_title[:110]}")
    if not args.apply:
        print("Nothing written. Run again with --apply to write.")
        return
    if years:
        backup(LIBRARY_DIR, CHROMA_DB_PATH, Path(__file__).resolve().parent / "backups" / time.strftime("years-%Y%m%d-%H%M%S"))
        write_years(years)
        print(f"{len(years)} metadata files written; {update_index(years, CHROMA_DB_PATH)} entries of the search index updated")


if __name__ == "__main__":
    main()
