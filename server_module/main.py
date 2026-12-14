import os
import signal
import sys
import logging
import json
import csv
from pathlib import Path
from typing import List, Dict, Any, Optional

# --- Simple .env loader ---
def load_env():
    env_path = Path(".env")
    if env_path.exists():
        for line in env_path.read_text().splitlines():
            line = line.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            key, value = line.split("=", 1)
            key = key.strip()
            if key.startswith("export "):
                key = key[len("export "):].strip()
            os.environ.setdefault(key, value.strip().strip('"').strip("'"))

load_env()

import uvicorn
from fastapi import FastAPI, Depends, HTTPException, Body, BackgroundTasks, Security
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel

# Internal imports using absolute paths from root
from server_module.mutex import ServerMutex
from server_module.auth import verify_auth_token, SERVER_PASSWORD
from search_module.searcher import SemanticSearcher
from search_module.bow_searcher import BowSearcher
from processor_module.processor import ManuscriptProcessor
from citation_module.citation_manager import CitationManager
from datetime import datetime
from graph_module.graph_builder import build_semantic_graph, compute_focus_distances
from graph_module.citation_fetcher import build_citation_graph
from graph_module.neighbor_graph import build_neighbor_graph_bow
from audit_module.claim_auditor import audit_claims
from config import LIBRARY_DIR, EXTERNAL_LIBRARY_PATH, BOW_INDEX_PATH, CHROMA_DB_PATH, DATA_DIR
from discovery_module import discover as discovery
from server_module import refs_api
import re
import subprocess
import threading

# Configure logging
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')
logger = logging.getLogger(__name__)

app = FastAPI(title="My AI Research Assistant API")

# Enable CORS
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

# Global instances
mutex = ServerMutex()
searcher = None
bow_searcher = None
processor = None
_graph_cache = None           # in-memory graph cache
_graph_building = False       # lock flag for background build

PROJECTS_DIR = Path("projects")
INVENTORY_PATH = DATA_DIR / "papers_inventory.csv"
PROTECTED_PROJECTS = {"default"}

# --- Models ---

class ProcessorConfig(BaseModel):
    process_new_pdfs: Optional[bool] = None
    add_doi: Optional[bool] = None
    add_authors: Optional[bool] = None
    add_title: Optional[bool] = None
    find_keyword: Optional[bool] = None
    compute_semantic_embedding: Optional[bool] = None

class QueryRequest(BaseModel):
    query: str
    n_results: int = 5
    method: str = "semantic" # 'semantic' or 'bow'
    year: Optional[int] = None
    author: Optional[str] = None
    journal: Optional[str] = None
    project: Optional[str] = None   # search only this project's papers

class ProjectCreateRequest(BaseModel):
    name: str

class DraftSaveRequest(BaseModel):
    content: str
    updated_at: Optional[int] = None   # ms since epoch, used by Drive sync

class CitationAddRequest(BaseModel):
    hash_id: str
    project: Optional[str] = "default"

class ChatRequest(BaseModel):
    query: str
    context_papers: List[Dict[str, Any]]
    model: Optional[str] = "phi3"

class ClaimAuditRequest(BaseModel):
    """Manuscript and the analysis text used to substantiate its claims."""
    manuscript: str
    analysis: str
    min_support_score: float = 0.45

# --- Helpers ---

def sanitize_project_name(name: str) -> str:
    """Keep letters, digits, '-', '_', '.', spaces; refuse '.', '..' and hidden names."""
    safe_name = "".join(c for c in (name or "") if c.isalnum() or c in "-_. ").strip()
    if not safe_name or safe_name.startswith(".") or set(safe_name) <= {"."}:
        raise HTTPException(status_code=400, detail="Invalid project name.")
    return safe_name


def get_project_path(name: str) -> Path:
    """Resolve and validate a project path, preventing path traversal."""
    safe_name = sanitize_project_name(name)
    path = PROJECTS_DIR / safe_name
    if path.resolve().parent != PROJECTS_DIR.resolve():
        raise HTTPException(status_code=400, detail="Invalid project name.")
    return path

PROJECT_FILES = {"draft": "draft.tex", "bib": "references.bib"}


def _mtime_ms(path: Path) -> int:
    try:
        return int(round(path.stat().st_mtime * 1000))
    except OSError:
        return 0


def _write_project_file(path: Path, content: str, updated_at: Optional[int] = None):
    """Write a project file; ``updated_at`` (ms) keeps a synced file's original timestamp
    so that devices syncing through Google Drive do not ping-pong the same version."""
    path.write_text(content)
    if updated_at:
        ts = updated_at / 1000
        os.utime(path, (ts, ts))


def ensure_project_exists(name: str) -> Path:
    path = get_project_path(name)
    if not path.exists():
        raise HTTPException(status_code=404, detail=f"Project '{name}' not found.")
    return path

def update_access_file(url: str, password: str):
    """Update SERVER_ACCESS.md with the latest connection details."""
    access_file = Path("SERVER_ACCESS.md")
    now = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    
    # Use the public URL if available, otherwise fallback to local
    display_url = url if url else "http://localhost:8000"
    
    content = f"""# 🚀 Research Assistant Access Details
**Last Started:** {now}

- **Public URL:** {display_url}
- **Access Password:** `{password}`
- **Direct Login Link:** [{display_url}/ui?token={password}]({display_url}/ui?token={password})

### 📎 Multi-File Support Enabled
The system is configured to group supplements and main papers by DOI. You can choose which file to open directly from the search result card.

---
*This file is updated automatically every time the server starts. If you are using a random ngrok tunnel, the URL will change on every restart.*
"""
    try:
        access_file.write_text(content)
        logger.info(f"Updated access details in {access_file}")
    except Exception as e:
        logger.error(f"Failed to update access file: {e}")

# --- Project reference lists (Zotero collections, sentence-level evidence) ---
refs_api.configure(
    project_path=lambda name: get_project_path(name),
    get_searcher=lambda: searcher,
    library_dir=LIBRARY_DIR,
    on_library_changed=lambda: _on_library_changed(),
    add_citation=lambda project, hash_id: _add_to_bib(project, hash_id),
    related_to_text=lambda text, sources=("openalex", "semantic_scholar", "crossref"), limit=10:
        discovery.related_to_text(text, sources=sources, limit=limit, library_dir=LIBRARY_DIR,
                                  bow_index=_load_bow_index()),
    list_projects=lambda: sorted(d.name for d in PROJECTS_DIR.iterdir() if (d / "project.json").exists()),
)
app.include_router(refs_api.router)

# --- Lifecycle Management ---

@app.on_event("startup")
def startup_event():
    """Server startup: acquire mutex, initialize modules, start tunnel."""
    global searcher, processor, bow_searcher

    # 0. Ensure projects dir and default project exist
    PROJECTS_DIR.mkdir(exist_ok=True)
    default_project = PROJECTS_DIR / "default"
    default_project.mkdir(exist_ok=True)
    if not (default_project / "draft.tex").exists():
        (default_project / "draft.tex").write_text("% Default project draft\n")
    if not (default_project / "references.bib").exists():
        (default_project / "references.bib").write_text("")

    # 1. Mutex Check
    if not mutex.acquire():
        logger.error("Mutex acquisition failed. Another instance running?")
        sys.exit(1)

    # 2. Initialize Searcher
    try:
        searcher = SemanticSearcher()
        bow_searcher = BowSearcher()
        logger.info("Searchers initialized.")
    except Exception as e:
        logger.error(f"Failed to initialize searcher: {e}")

    # 3. Initialize Processor
    try:
        processor = ManuscriptProcessor(
            library_dir=LIBRARY_DIR,
            inbox_dir=EXTERNAL_LIBRARY_PATH,
            db_manager=searcher.db_manager if searcher else None,  # load the embedding model once
            on_library_changed=_on_library_changed,
        )
        logger.info("Processor initialized.")
        refs_api.start_auto_sync()       # linked Zotero collections are synced when they change
    except Exception as e:
        logger.error(f"Failed to initialize processor: {e}")

    # 4. Start Tunnel (if enabled)
    from dotenv import load_dotenv
    load_dotenv()
    
    public_url = None

    # 5. Update access file for remote retrieval
    if public_url:
        update_access_file(public_url, SERVER_PASSWORD)
    # 6. Kick off semantic graph build in the background (non-blocking)
    if searcher:
        t = threading.Thread(target=_background_build_graph, daemon=True)
        t.start()

def _on_library_changed():
    """Called by the processor after new papers were added: refresh indexes and graph."""
    global _graph_cache
    if bow_searcher:
        bow_searcher.load_index()
    _graph_cache = None
    # citation links involve the new papers too: rebuild them on next request
    try:
        from config import CITATION_GRAPH_PATH
        CITATION_GRAPH_PATH.unlink(missing_ok=True)
    except Exception as e:
        logger.warning(f"Could not reset citation cache: {e}")
    # project graphs are cached per project: drop them so they show the new papers/metadata
    try:
        for cache in PROJECTS_DIR.glob("*/graph_cache.json"):
            cache.unlink(missing_ok=True)
    except Exception as e:
        logger.warning(f"Could not reset project graph caches: {e}")
    if searcher:
        threading.Thread(target=_background_build_graph, args=(True,), daemon=True).start()


_graph_rebuild_pending = False
_graph_forced = False          # a user-requested rebuild is running or queued
_graph_lock = threading.Lock()


def _background_build_graph(force: bool = False):
    """Build the semantic graph in a background thread.

    A forced rebuild requested while another build runs is queued and runs
    right after it (previously it was silently dropped).
    """
    global _graph_cache, _graph_building, _graph_rebuild_pending, _graph_forced
    with _graph_lock:
        if force:
            _graph_forced = True
        if _graph_building:
            if force:
                _graph_rebuild_pending = True
            return
        _graph_building = True
    try:
        while True:
            logger.info("[Graph] Background build started…")
            _graph_cache = build_semantic_graph(searcher.db_manager, force_rebuild=force)
            logger.info(f"[Graph] Build complete: {_graph_cache['stats']['n_nodes']} nodes, {_graph_cache['stats']['n_edges']} edges.")
            with _graph_lock:
                if not _graph_rebuild_pending:
                    break
                _graph_rebuild_pending = False
                force = True
    except Exception as e:
        logger.error(f"[Graph] Background build failed: {e}")
    finally:
        _graph_building = False
        _graph_forced = False

@app.on_event("shutdown")
def shutdown_event():
    """Server shutdown: release mutex, stop tunnel, stop processor."""
    logger.info("Server shutting down. Cleaning up...")
    if processor:
        processor.stop()
    mutex.release()

# --- Core Endpoints ---

@app.get("/health")
def health_check():
    return {"status": "ok", "message": "Research Assistant API is online."}


@app.get("/api/client-config")
def client_config():
    """Public, non-secret settings for the web page (Google OAuth Client ID for Drive sync)."""
    return {"google_client_id": os.getenv("GOOGLE_CLIENT_ID", "")}

@app.get("/api/stats")
async def get_library_stats():
    library_dir = LIBRARY_DIR
    if not library_dir.exists():
        return {"error": "Library directory not found"}
        
    hash_dirs = [d for d in library_dir.iterdir() if d.is_dir() and len(d.name) == 64]
    
    total = len(hash_dirs)
    with_metadata = 0
    with_doi = 0
    with_text = 0
    
    for d in hash_dirs:
        if (d / "metadata.json").exists():
            with_metadata += 1
            try:
                with open(d / "metadata.json", "r") as f:
                    meta = json.load(f)
                    if meta.get("doi"):
                        with_doi += 1
            except:
                pass
        if (d / "full_text.txt").exists():
            with_text += 1
            
    return {
        "total_papers": total,
        "processed_metadata": with_metadata,
        "processed_text": with_text,
        "verified_dois": with_doi,
        "percent_complete": round((with_metadata / total * 100), 1) if total > 0 else 0
    }

@app.get("/api/status", dependencies=[Depends(verify_auth_token)])
def get_status():
    if not processor:
        raise HTTPException(status_code=500, detail="Processor not initialized.")
    return processor.get_status()

@app.post("/api/process/start", dependencies=[Depends(verify_auth_token)])
def start_processing(config: ProcessorConfig):
    if not processor:
        raise HTTPException(status_code=500, detail="Processor not initialized.")
    processor.update_config(config.dict(exclude_unset=True))
    processor.start()
    return {"status": "started", "config": processor.config}

@app.post("/api/process/stop", dependencies=[Depends(verify_auth_token)])
def stop_processing():
    if not processor:
        raise HTTPException(status_code=500, detail="Processor not initialized.")
    processor.stop()
    return {"status": "stopped"}

REQUIRED_FIELDS = ("title", "authors", "year", "doi", "summary", "keywords")


def _read_metadata(hash_dir: Path) -> Optional[dict]:
    meta_path = hash_dir / "metadata.json"
    if not meta_path.exists():
        return None
    try:
        return json.loads(meta_path.read_text())
    except Exception:
        return {}


@app.get("/api/papers", dependencies=[Depends(verify_auth_token)])
def list_papers():
    """List ingested papers with their processing status and missing metadata (filesystem based)."""
    if not LIBRARY_DIR.exists():
        return []

    papers = []
    for hash_dir in sorted(LIBRARY_DIR.iterdir()):
        if not hash_dir.is_dir():
            continue
        pdfs = sorted(hash_dir.glob("*.pdf"))
        info = {"hash": hash_dir.name, "filename": pdfs[0].name if pdfs else "", "title": "Unknown",
                "authors": [], "year": "", "status": "Ingested", "missing_fields": list(REQUIRED_FIELDS)}
        meta = _read_metadata(hash_dir)
        if meta is None:
            papers.append(info)
            continue
        if meta == {}:
            info["status"] = "Corrupt Metadata"
            papers.append(info)
            continue
        authors = meta.get("authors") or []
        info.update({
            "title": meta.get("title") or "Unknown",
            "authors": authors if isinstance(authors, list) else [a.strip() for a in str(authors).split(",") if a.strip()],
            "year": meta.get("year", ""),
            "filename": meta.get("pdf_filename") or info["filename"],
            "status": "Processed",
            "missing_fields": [f for f in REQUIRED_FIELDS if not meta.get(f)],
        })
        papers.append(info)
    return papers

def _name(a) -> str:
    """An author or keyword as text ('Ada Lovelace'), also when stored as a record."""
    if isinstance(a, dict):
        return str(a.get("name") or " ".join(x for x in (a.get("given") or a.get("first"),
                                                         a.get("family") or a.get("last")) if x) or "")
    return str(a)


def _library_entry(hash_dir: Path, meta: dict) -> dict:
    authors = meta.get("authors") or []
    keywords = meta.get("keywords") or []
    return {
        "hash_id": hash_dir.name,
        "metadata": {
            "title": meta.get("title", ""),
            "authors": ", ".join(_name(a) for a in authors) if isinstance(authors, list) else str(authors),
            "year": meta.get("year", ""),
            "journal": meta.get("journal", ""),
            "doi": meta.get("doi", ""),
            "keywords": ", ".join(_name(k) for k in keywords) if isinstance(keywords, list) else str(keywords),
            "pdf_filename": meta.get("pdf_filename", ""),
        },
        "files": [{"filename": f.name, "source": "local"} for f in sorted(hash_dir.glob("*.pdf"))],
    }


@app.get("/api/library", dependencies=[Depends(verify_auth_token)])
def get_library(project: Optional[str] = None):
    """All papers of the library (read from each paper's metadata.json), newest year first.
    With ``project``, only the papers of that project."""
    papers = []
    scope = set(refs_api.project_hash_ids(project)) if project else None
    if LIBRARY_DIR.exists():
        for hash_dir in LIBRARY_DIR.iterdir():
            if not hash_dir.is_dir() or (scope is not None and hash_dir.name not in scope):
                continue
            meta = _read_metadata(hash_dir)
            if meta:
                papers.append(_library_entry(hash_dir, meta))
    papers.sort(key=lambda p: (str(p["metadata"].get("year") or ""), p["metadata"].get("title", "").lower()),
                reverse=True)
    return {"papers": papers}

@app.get("/api/library/export", dependencies=[Depends(verify_auth_token)])
def export_library_index():
    """Compact library index (metadata + abstracts, no PDFs or full text) that the web page
    copies to Google Drive so the phone can browse, search and cite the library."""
    import hashlib
    papers = []
    if LIBRARY_DIR.exists():
        for hash_dir in sorted(LIBRARY_DIR.iterdir()):
            if not hash_dir.is_dir():
                continue
            meta = _read_metadata(hash_dir)
            if not meta:
                continue
            authors = meta.get("authors") or []
            keywords = meta.get("keywords") or []
            arxiv_id = meta.get("arxiv_id") or ""
            if not arxiv_id:
                m = re.match(r"^(\d{4}\.\d{4,5})", meta.get("pdf_filename") or "")
                arxiv_id = m.group(1) if m else ""
            papers.append({
                "hash_id": hash_dir.name,
                "title": meta.get("title", ""),
                "authors": authors if isinstance(authors, list) else [a.strip() for a in str(authors).split(",") if a.strip()],
                "year": str(meta.get("year") or ""),
                "journal": meta.get("journal", ""),
                "doi": meta.get("doi", ""),
                "arxiv_id": arxiv_id,
                "keywords": keywords if isinstance(keywords, list) else [k.strip() for k in str(keywords).split(",") if k.strip()],
                "summary": meta.get("summary", ""),
            })
    version = hashlib.sha256(json.dumps(papers, sort_keys=True).encode()).hexdigest()[:16]
    return {"app": "research-assistant-library", "version": version, "papers": papers}


@app.get("/api/library/text/{hash_id}", dependencies=[Depends(verify_auth_token)])
def get_library_text(hash_id: str):
    """Retrieve raw text for a specific paper."""
    # Check for various possible filenames created by different versions of the pipeline
    possible_names = ["full_text.txt", "preprocessed_text.txt", "extracted_text.txt"]
    txt_path = None
    
    if not re.fullmatch(r"[A-Za-z0-9_-]+", hash_id):
        raise HTTPException(status_code=400, detail="Invalid paper id.")
    for name in possible_names:
        p = LIBRARY_DIR / hash_id / name
        if p.exists():
            txt_path = p
            break
            
    if not txt_path:
        raise HTTPException(status_code=404, detail="Extracted text not found.")
    try:
        with open(txt_path, 'r', encoding='utf-8') as f:
            text = f.read()
        return {"text": text}
    except Exception as e:
        logger.error(f"Error reading text for {hash_id}: {e}")
        raise HTTPException(status_code=500, detail="Error reading text file.")

from collections import Counter
@app.get("/api/papers_of_the_day", dependencies=[Depends(verify_auth_token)])
def get_papers_of_the_day():
    """Return new (recently published) papers that cite our library papers, fetching live citations dynamically."""
    import random
    import requests
    import time
    
    library_dir = LIBRARY_DIR
    library_dois = set()
    cited_counts = Counter()
    paper_info = {}
    valid_metas = []

    # 1. Gather all existing DOIs and metadata
    for meta_file in library_dir.glob("*/metadata.json"):
        try:
            with open(meta_file, 'r') as f:
                meta = json.load(f)
                doi = meta.get("doi")
                if doi:
                    doi_clean = doi.strip().lower()
                    library_dois.add(doi_clean)
                    valid_metas.append((meta_file, meta, doi_clean))
        except:
            pass

    # 2. Live search for new citations on a random subset of 5 papers
    sample_size = min(5, len(valid_metas))
    if sample_size > 0:
        sampled = random.sample(valid_metas, sample_size)
        for meta_file, meta, doi_clean in sampled:
            doi_no_url = doi_clean.replace("https://doi.org/", "").replace("http://doi.org/", "")
            url = f"https://api.semanticscholar.org/graph/v1/paper/DOI:{doi_no_url}"
            params = {"fields": "citations.externalIds,citations.title,citations.year"}
            try:
                resp = requests.get(url, params=params, timeout=10)
                if resp.status_code == 200:
                    data = resp.json()
                    fresh_citations = []
                    for cite in data.get("citations", []):
                        ext_ids = cite.get("externalIds", {})
                        c_doi = ext_ids.get("DOI")
                        c_title = cite.get("title")
                        c_year = cite.get("year")
                        
                        obj = {}
                        if c_title: obj["title"] = c_title
                        if c_year: obj["year"] = c_year
                        if c_doi: obj["doi"] = c_doi
                        if obj: fresh_citations.append(obj)
                        
                    # Merge with existing
                    existing_citations = meta.get("cited_by", [])
                    existing_dois = {c.get("doi") for c in existing_citations if c.get("doi")}
                    existing_titles = {c.get("title") for c in existing_citations if c.get("title")}
                    
                    new_citations = []
                    for c in fresh_citations:
                        c_doi = c.get("doi")
                        c_title = c.get("title")
                        if c_doi and c_doi not in existing_dois:
                            new_citations.append(c)
                            existing_dois.add(c_doi)
                        elif c_title and c_title not in existing_titles and not c_doi:
                            new_citations.append(c)
                            existing_titles.add(c_title)
                            
                    if new_citations:
                        meta["cited_by"] = existing_citations + new_citations
                        with open(meta_file, 'w') as f:
                            json.dump(meta, f, indent=4)
                time.sleep(0.35) # respect rate limits
            except Exception as e:
                logger.debug(f"Live POTD citation fetch failed for {doi_clean}: {e}")

    # 3. Count citations across the entire library
    for meta_file, meta, doi_clean in valid_metas:
        cited_by = meta.get("cited_by", [])
        for cite in cited_by:
            cite_doi = cite.get("doi", "").strip().lower() if cite.get("doi") else ""
            cite_title = cite.get("title", "").strip() if cite.get("title") else ""
            
            # Skip if it is already in our library
            if cite_doi and cite_doi in library_dois:
                continue
                
            key = cite_doi if cite_doi else cite_title.lower()
            if not key:
                continue
                
            cited_counts[key] += 1
            if key not in paper_info:
                paper_info[key] = {
                    "doi": cite.get("doi"),
                    "title": cite_title,
                    "year": cite.get("year")
                }

    # 4. Extract and sort by newest first, then by citation count
    candidates = []
    for key, count in cited_counts.items():
        info = paper_info[key]
        info["citation_count"] = count
        candidates.append(info)

    def safe_year(x):
        try:
            # Handle potential non-integer years gracefully
            return int(x.get("year") or 0)
        except:
            return 0

    # Sort descending by year, then descending by citation count
    candidates.sort(key=lambda x: (safe_year(x), x["citation_count"]), reverse=True)
    top_papers = candidates[:20]
        
    return {"papers_of_the_day": top_papers}

@app.get("/api/seminal_papers", dependencies=[Depends(verify_auth_token)])
def get_seminal_papers():
    """Return top papers that our library papers cite, which are not in our library."""
    library_dir = LIBRARY_DIR
    library_dois = set()
    ref_counts = Counter()
    ref_info = {}

    # 1. Gather all DOIs currently in the library
    for meta_file in library_dir.glob("*/metadata.json"):
        try:
            with open(meta_file, 'r') as f:
                meta = json.load(f)
                doi = meta.get("doi")
                if doi:
                    library_dois.add(doi.strip().lower())
        except: continue

    # 2. Count outgoing references
    for meta_file in library_dir.glob("*/metadata.json"):
        try:
            with open(meta_file, 'r') as f:
                meta = json.load(f)
                refs = meta.get("references", [])
                for ref in refs:
                    if not ref: continue
                    ref_doi = ref.strip().lower() if "10." in ref else ref.strip()
                    
                    # Skip if already in library
                    if ref_doi in library_dois: continue
                    
                    ref_counts[ref_doi] += 1
                    if ref_doi not in ref_info:
                        ref_info[ref_doi] = {
                            "doi": ref_doi if "10." in ref_doi else None,
                            "title": ref if "10." not in ref_doi else "Loading title...", # Fallback
                            "raw_ref": ref
                        }
        except: continue

    # 3. Drop references that are in the library under another form (title only)
    library_titles = set()
    for meta_file in library_dir.glob("*/metadata.json"):
        try:
            t = json.loads(meta_file.read_text()).get("title") or ""
        except Exception:
            continue
        t = " ".join(re.sub(r"[^a-z0-9 ]", " ", t.lower()).split())
        if len(t) > 20:
            library_titles.add(t)

    def in_library(ref: str) -> bool:
        r = " ".join(re.sub(r"[^a-z0-9 ]", " ", (ref or "").lower()).split())
        return any(t in r for t in library_titles)

    # 4. Top 20, with titles of DOI references resolved through Crossref (cached)
    top_seminal = []
    for key, count in ref_counts.most_common():
        if len(top_seminal) >= 20:
            break
        info = ref_info[key]
        if not info.get("doi") and in_library(info.get("raw_ref", "")):
            continue
        info["cite_count"] = count
        top_seminal.append(info)
    _resolve_doi_titles(top_seminal)
    return {"seminal_papers": top_seminal}


def _resolve_doi_titles(items: list):
    """Fill 'title' for DOI-only references (one Crossref request, cached on disk)."""
    cache_path = LIBRARY_DIR / "doi_titles_cache.json"
    try:
        cache = json.loads(cache_path.read_text()) if cache_path.exists() else {}
    except Exception:
        cache = {}
    missing = [i["doi"] for i in items if i.get("doi") and i["doi"] not in cache]
    if missing:
        import requests
        try:
            resp = requests.get("https://api.crossref.org/works",
                                params={"filter": ",".join(f"doi:{d}" for d in missing), "rows": len(missing)},
                                timeout=20)
            if resp.status_code == 200:
                for it in resp.json().get("message", {}).get("items", []):
                    title = (it.get("title") or [""])[0]
                    year = ((it.get("issued") or {}).get("date-parts") or [[None]])[0][0]
                    cache[(it.get("DOI") or "").lower()] = {"title": title, "year": year}
                cache_path.write_text(json.dumps(cache))
        except Exception as e:
            logger.warning(f"Crossref title lookup failed: {e}")
    for i in items:
        hit = cache.get((i.get("doi") or "").lower())
        if hit and hit.get("title"):
            i["title"] = hit["title"]
            i["year"] = hit.get("year")
        elif i.get("doi") and i.get("title") == "Loading title...":
            i["title"] = i["doi"]

@app.post("/api/audit/claims", dependencies=[Depends(verify_auth_token)])
def audit_manuscript_claims(request: ClaimAuditRequest):
    """Return a human-review queue that grounds draft claims in analysis text."""
    try:
        return audit_claims(
            request.manuscript,
            request.analysis,
            min_support_score=request.min_support_score,
        )
    except ValueError as exc:
        raise HTTPException(status_code=422, detail=str(exc)) from exc


def _known_author_words() -> set:
    """Surname-like words of library authors (used to detect '... by Butlin' queries)."""
    words = set()
    if LIBRARY_DIR.exists():
        for meta_path in LIBRARY_DIR.glob("*/metadata.json"):
            try:
                authors = json.loads(meta_path.read_text()).get("authors") or []
            except Exception:
                continue
            if isinstance(authors, str):
                authors = authors.split(",")
            for a in authors:
                parts = str(a).split()
                if parts and len(parts[-1]) > 2:
                    words.add(parts[-1].lower())
    return words


def _passes_filters(metadata: dict, author: Optional[str], journal: Optional[str]) -> bool:
    if author and author.lower() not in str(metadata.get("authors", "")).lower():
        return False
    if journal and journal.lower() not in str(metadata.get("journal", "")).lower():
        return False
    return True


def _run_search(request: "QueryRequest", year: Optional[int], author: Optional[str], journal: Optional[str]) -> list:
    """One search pass. Year is filtered in ChromaDB; author/journal are substring
    filters applied afterwards (ChromaDB has no substring operator on metadata).
    With ``request.project`` only that project's papers are searched."""
    where = {"year": year} if year else None
    scope = set(refs_api.project_hash_ids(request.project)) if request.project else None
    post_filter = bool(author or journal)
    fetch_n = request.n_results * 5 if post_filter else request.n_results
    try:
        fetch_n = max(1, min(fetch_n, searcher.db_manager.collection.count()))
    except Exception:
        pass

    if request.method == "bow":
        if not bow_searcher:
            raise HTTPException(status_code=500, detail="BOW search engine not available.")
        hits = bow_searcher.search(request.query, top_k=max(fetch_n, request.n_results * 5)
                                   if scope is None else 100000)
        enriched = []
        for res in hits:
            if scope is not None and res["hash_id"] not in scope:
                continue
            get_kwargs = {"ids": [res["hash_id"]], "include": ["metadatas", "documents"]}
            if where:
                get_kwargs["where"] = where
            meta_res = searcher.db_manager.collection.get(**get_kwargs)
            if not meta_res or not meta_res["ids"]:
                continue
            metadata = meta_res["metadatas"][0]
            enriched.append({
                "hash_id": res["hash_id"],
                "score": res["score"],
                "metadata": metadata,
                "summary": meta_res["documents"][0],
                "files": searcher.find_all_pdfs(res["hash_id"], pdf_filename=metadata.get("pdf_filename")),
                "method": "bow",
            })
        results = enriched
    else:
        results = searcher.search(request.query, n_results=fetch_n, where=where,
                                  ids=sorted(scope) if scope is not None else None)

    if post_filter:
        results = [r for r in results if _passes_filters(r.get("metadata") or {}, author, journal)]
    results = results[: request.n_results]
    # ChromaDB stores the text used for embedding (title + authors + ...);
    # show the paper's abstract instead.
    for r in results:
        meta = _read_metadata(LIBRARY_DIR / r["hash_id"]) if re.fullmatch(r"[A-Za-z0-9_-]+", r.get("hash_id", "")) else None
        if meta and meta.get("summary"):
            r["summary"] = meta["summary"]
    return results


@app.post("/api/search", dependencies=[Depends(verify_auth_token)])
def search_papers(request: QueryRequest):
    """Semantic ('semantic') or word-frequency ('bow') search of the library.

    Explicit filters (year/author/journal) are strict. A year or a library
    author's surname mentioned in the query text is used as a *soft* filter:
    if nothing matches it, the search is repeated without it.
    """
    if not searcher:
        raise HTTPException(status_code=500, detail="Search engine not available.")
    try:
        implicit_year = None
        implicit_author = None
        # Only short, query-like inputs get implicit filters; a highlighted
        # sentence from the draft is searched as-is.
        short_query = len(request.query.split()) <= 8
        if short_query and not request.year:
            m = re.search(r"\b(19\d{2}|20\d{2})\b", request.query)
            if m:
                implicit_year = int(m.group(1))
        if short_query and not request.author:
            known = _known_author_words()
            for word in re.findall(r"[a-zà-ÿ'-]+", request.query.lower()):
                if word in known and word not in {"the", "and", "for", "with"}:
                    implicit_author = word
                    break

        year = request.year or implicit_year
        author = request.author or implicit_author
        results = _run_search(request, year, author, request.journal)
        if not results and (implicit_year or implicit_author):
            results = _run_search(request, request.year, request.author, request.journal)
        return results
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Search failed: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/pdf/{hash_id}", dependencies=[Depends(verify_auth_token)])
def get_pdf(hash_id: str, filename: Optional[str] = None):
    if not searcher:
        raise HTTPException(status_code=500, detail="Search engine not available.")

    all_files = searcher.find_all_pdfs(hash_id)
    
    if not all_files:
        raise HTTPException(status_code=404, detail="No PDFs found for this entry.")
    
    selected_path = None
    if filename:
        # Find the specific file by name
        for f in all_files:
            if f["filename"] == filename:
                selected_path = f["path"]
                break
        if not selected_path:
            raise HTTPException(status_code=404, detail=f"File '{filename}' not found.")
    else:
        # Default to the first file found (usually the main paper)
        selected_path = all_files[0]["path"]

    if not os.path.exists(selected_path):
        raise HTTPException(status_code=404, detail="PDF file not found on disk.")

    return FileResponse(selected_path, media_type="application/pdf", content_disposition_type="inline")

@app.post("/api/chat/start", dependencies=[Depends(verify_auth_token)])
def start_chat_worker():
    import subprocess
    from pathlib import Path
    
    url_file = LIBRARY_DIR / ".llm_worker_url"
    if url_file.exists():
        return {"status": "ready"}
        
    script = str(Path(os.getcwd()) / "run_llm_worker.sh")
    if Path(script).exists():
        try:
            res = subprocess.run(["sbatch", script], capture_output=True, text=True)
            return {"status": "starting", "job_info": res.stdout.strip()}
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))
    else:
        # Local setup (e.g. Mac)
        import sys
        python_exe = sys.executable
        try:
            # Start worker in background
            subprocess.Popen([python_exe, "server_module/llm_worker.py"], 
                            cwd=os.getcwd(),
                            stdout=open("llm_worker.log", "a"),
                            stderr=subprocess.STDOUT)
            return {"status": "starting", "info": "Local worker started"}
        except Exception as e:
            raise HTTPException(status_code=500, detail=f"Failed to start local worker: {e}")

@app.get("/api/chat/status", dependencies=[Depends(verify_auth_token)])
def chat_worker_status():
    from pathlib import Path
    import requests
    from ai_module import provider
    if provider.is_enabled():
        return {"status": "ready", "provider": provider.public_settings()["label"]}
    
    url_file = LIBRARY_DIR / ".llm_worker_url"
    if url_file.exists():
        url = url_file.read_text().strip()
        try:
            # Quick health check
            requests.get(url + "/docs", timeout=2)
            return {"status": "ready"}
        except:
            return {"status": "starting"}
            
    import getpass
    user = getpass.getuser()
    try:
        res = subprocess.run(["squeue", "-u", user, "-n", "llm_worker", "-h", "-O", "state"], capture_output=True, text=True)
        if "PENDING" in res.stdout or "RUNNING" in res.stdout:
            return {"status": "starting"}
    except:
        pass
        
    return {"status": "offline"}

@app.post("/api/chat/stop", dependencies=[Depends(verify_auth_token)])
def stop_chat_worker():
    import subprocess
    from pathlib import Path
    
    url_file = LIBRARY_DIR / ".llm_worker_url"
    if url_file.exists():
        try:
            url_file.unlink()
        except:
            pass
            
    import getpass
    user = getpass.getuser()
    try:
        res = subprocess.run(["squeue", "-u", user, "-n", "llm_worker", "-h", "-O", "jobid"], capture_output=True, text=True)
        job_ids = [j.strip() for j in res.stdout.strip().split("\n") if j.strip()]
        for jid in job_ids:
            subprocess.run(["scancel", jid])
        return {"status": "stopped"}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/chat", dependencies=[Depends(verify_auth_token)])
def chat_with_papers(request: ChatRequest):
    """Stream a RAG response using the LLM worker and retrieved papers context."""
    from server_module.chat import generate_rag_response
    from fastapi.responses import StreamingResponse
    return StreamingResponse(
        generate_rag_response(request.query, request.context_papers, request.model),
        media_type="text/plain"
    )

# --- Graph API Endpoints ---

class FocusRequest(BaseModel):
    paper_ids: List[str]

@app.get("/api/graph/semantic", dependencies=[Depends(verify_auth_token)])
def get_semantic_graph(project: Optional[str] = None):
    """Return UMAP-projected semantic graph (nodes + k-NN edges + clusters + gaps).
    With ``project``, a graph of that project's papers only (built on demand, cached
    in the project folder until its paper list changes)."""
    if not searcher:
        raise HTTPException(status_code=500, detail="Searcher not initialized.")
    if project:
        ids = refs_api.project_hash_ids(project)
        try:
            return build_semantic_graph(searcher.db_manager, ids=ids,
                                        cache_path=get_project_path(project) / "graph_cache.json")
        except Exception as e:
            raise HTTPException(status_code=500, detail=str(e))
    global _graph_cache
    if _graph_forced:
        return {"status": "building", "message": "Graph is being rebuilt. Please retry in a few seconds.",
                "nodes": [], "edges": [], "clusters": [], "gaps": [], "stats": {}}
    if _graph_cache:
        return _graph_cache
    # Cache not ready yet — try loading from disk
    from graph_module.graph_builder import _load_cache
    cached = _load_cache()
    if cached:
        _graph_cache = cached
        return cached
    if _graph_building:
        return {"status": "building", "message": "Graph is being built in the background. Please retry in ~30s.", "nodes": [], "edges": [], "clusters": [], "gaps": [], "stats": {}}
    # Trigger build synchronously as fallback
    try:
        _graph_cache = build_semantic_graph(searcher.db_manager)
        return _graph_cache
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

@app.post("/api/graph/focus", dependencies=[Depends(verify_auth_token)])
def graph_focus(req: FocusRequest):
    """Given selected paper IDs, return all papers sorted by distance to their mean embedding."""
    if not searcher:
        raise HTTPException(status_code=500, detail="Search engine not available.")
    if not req.paper_ids:
        raise HTTPException(status_code=400, detail="paper_ids list is required.")
    try:
        return {"distances": compute_focus_distances(req.paper_ids, searcher.db_manager)}
    except Exception as e:
        raise HTTPException(status_code=500, detail=str(e))

_citations_building = False


def _background_build_citations():
    global _citations_building
    try:
        build_citation_graph(searcher.db_manager, force_rebuild=True)
    except Exception as e:
        logger.error(f"[Citations] build failed: {e}")
    finally:
        _citations_building = False


@app.get("/api/graph/citations", dependencies=[Depends(verify_auth_token)])
def get_citation_graph():
    """Citation links between library papers (Semantic Scholar).

    Building them takes about a second per paper (API rate limits), so the
    first call starts a background build and returns ``{"status": "building"}``;
    poll until edges are returned.
    """
    global _citations_building
    if not searcher:
        raise HTTPException(status_code=500, detail="Search engine not available.")
    from graph_module.citation_fetcher import _load_citation_cache
    cached = _load_citation_cache()
    if cached:
        return cached
    if not _citations_building:
        _citations_building = True
        threading.Thread(target=_background_build_citations, daemon=True).start()
    return {"status": "building", "edges": [],
            "message": "Fetching references from Semantic Scholar (about 1 s per paper)…"}


@app.post("/api/graph/rebuild", dependencies=[Depends(verify_auth_token)])
def rebuild_graph(background_tasks: BackgroundTasks):
    """Force-rebuild the semantic graph cache in the background."""
    if not searcher:
        raise HTTPException(status_code=500, detail="Search engine not available.")
    queued = _graph_building
    background_tasks.add_task(_background_build_graph, True)
    return {"status": "rebuild_queued" if queued else "rebuild_started"}

# Legacy endpoint kept for backwards compat
@app.get("/api/graph", dependencies=[Depends(verify_auth_token)])
def get_knowledge_graph_legacy():
    """Legacy graph endpoint — redirects to /api/graph/semantic."""
    return get_semantic_graph()

# --- Project Management Endpoints ---

@app.get("/api/projects", dependencies=[Depends(verify_auth_token)])
def list_projects():
    """Return list of all project names."""
    PROJECTS_DIR.mkdir(exist_ok=True)
    dirs = sorted(p for p in PROJECTS_DIR.iterdir() if p.is_dir() and not p.name.startswith("."))
    details = {}
    for p in dirs:
        details[p.name] = {f: _mtime_ms(p / fname) for f, fname in PROJECT_FILES.items()}
    return {"projects": [p.name for p in dirs], "details": details}

@app.post("/api/projects", dependencies=[Depends(verify_auth_token)])
def create_project(req: ProjectCreateRequest):
    """Create a new project folder with starter files."""
    project_path = get_project_path(req.name)
    name = project_path.name
    if project_path.exists():
        raise HTTPException(status_code=409, detail=f"Project '{name}' already exists.")
    project_path.mkdir(parents=True)
    (project_path / "draft.tex").write_text(
        f"% Project: {name}\n\\documentclass{{article}}\n\\begin{{document}}\n\n"
        f"\\bibliographystyle{{plain}}\n\\bibliography{{references}}\n\\end{{document}}\n"
    )
    (project_path / "references.bib").write_text("")
    logger.info(f"Created project: {name}")
    return {"status": "created", "name": name}

@app.delete("/api/projects/{name}", dependencies=[Depends(verify_auth_token)])
def delete_project(name: str):
    """Delete a project and all its files."""
    project_path = ensure_project_exists(name)
    if project_path.name in PROTECTED_PROJECTS:
        raise HTTPException(status_code=400, detail=f"The '{project_path.name}' project cannot be deleted.")
    import shutil
    shutil.rmtree(project_path)
    logger.info(f"Deleted project: {name}")
    return {"status": "deleted", "name": name}

@app.get("/api/projects/{name}/draft", dependencies=[Depends(verify_auth_token)])
def get_draft(name: str):
    """Get the .tex draft content for a project."""
    project_path = ensure_project_exists(name)
    draft_file = project_path / "draft.tex"
    content = draft_file.read_text() if draft_file.exists() else ""
    return {"name": name, "content": content, "updated_at": _mtime_ms(draft_file)}

@app.put("/api/projects/{name}/draft", dependencies=[Depends(verify_auth_token)])
def save_draft(name: str, req: DraftSaveRequest):
    """Save the .tex draft content for a project."""
    project_path = ensure_project_exists(name)
    _write_project_file(project_path / "draft.tex", req.content, req.updated_at)
    return {"status": "saved", "name": name, "updated_at": _mtime_ms(project_path / "draft.tex")}

@app.get("/api/projects/{name}/bib", dependencies=[Depends(verify_auth_token)])
def get_bib(name: str):
    """Get the BibTeX content for a project."""
    project_path = ensure_project_exists(name)
    bib_file = project_path / "references.bib"
    content = bib_file.read_text() if bib_file.exists() else ""
    return {"name": name, "content": content, "updated_at": _mtime_ms(bib_file)}


@app.put("/api/projects/{name}/bib", dependencies=[Depends(verify_auth_token)])
def save_bib(name: str, req: DraftSaveRequest):
    """Save the BibTeX file (edited in the editor or merged from Drive sync)."""
    project_path = ensure_project_exists(name)
    _write_project_file(project_path / "references.bib", req.content, req.updated_at)
    return {"status": "saved", "name": name, "updated_at": _mtime_ms(project_path / "references.bib")}

def _add_to_bib(project_name: str, hash_id: str) -> str:
    """Add a library paper to a project's references.bib; returns its BibTeX key."""
    project_path = ensure_project_exists(project_name)
    metadata = {}
    if searcher:
        data = searcher.db_manager.collection.get(ids=[hash_id], include=["metadatas"])
        if data["ids"]:
            metadata = dict(data["metadatas"][0] or {})
    # metadata.json has the richest information (author list, arXiv id, journal)
    file_meta = _read_metadata(LIBRARY_DIR / hash_id) if re.fullmatch(r"[A-Za-z0-9_-]+", hash_id) else None
    if file_meta:
        metadata.update({k: v for k, v in file_meta.items() if v})
    if not metadata:
        raise HTTPException(status_code=404, detail="Paper not found")
    metadata["hash"] = hash_id
    return CitationManager(bib_path=str(project_path / "references.bib")).add_entry(metadata)


@app.post("/api/citation/add", dependencies=[Depends(verify_auth_token)])
def add_citation(request: CitationAddRequest):
    """Add a paper to a project's BibTeX file and to its reference list."""
    hash_id = request.hash_id
    project_name = request.project or "default"

    if not hash_id or not searcher:
        raise HTTPException(status_code=400, detail="Invalid request")
    if not re.fullmatch(r"[A-Za-z0-9_-]+", hash_id):
        raise HTTPException(status_code=400, detail="Invalid paper id.")

    try:
        bib_key = _add_to_bib(project_name, hash_id)
        try:
            from project_module import ProjectRefs
            ProjectRefs(get_project_path(project_name)).add_paper(
                hash_id, _read_metadata(LIBRARY_DIR / hash_id) or {}, bib_key)
        except Exception as e:
            logger.warning(f"Could not add {hash_id} to the reference list of {project_name}: {e}")
        return {"status": "success", "bib_key": bib_key, "project": project_name}
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Failed to add citation: {e}")
        raise HTTPException(status_code=500, detail=str(e))

@app.get("/api/graph/neighbors/{hash_id}", dependencies=[Depends(verify_auth_token)])
def get_neighbor_graph(hash_id: str):
    """Return a local graph of the 50 nearest neighbors based on BOW."""
    if not searcher or not bow_searcher:
        raise HTTPException(status_code=500, detail="Search engines not available.")
    try:
        from graph_module.neighbor_graph import build_neighbor_graph_bow
        return build_neighbor_graph_bow(hash_id, bow_searcher, searcher.db_manager, top_n=50)
    except Exception as e:
        logger.error(f"Failed to build neighbor graph for {hash_id}: {e}")
        raise HTTPException(status_code=500, detail=str(e))

# --- AI provider (API key: OpenAI, Gemini, Claude, Mistral, Groq, OpenRouter, local) ---

class AISettingsRequest(BaseModel):
    provider: str
    api_key: Optional[str] = None      # None = keep the stored key
    model: str = ""
    base_url: str = ""


@app.get("/api/ai/settings", dependencies=[Depends(verify_auth_token)])
def get_ai_settings():
    """Current AI provider (the API key is never returned, only whether one is set)."""
    from ai_module import provider
    return provider.public_settings()


@app.put("/api/ai/settings", dependencies=[Depends(verify_auth_token)])
def put_ai_settings(req: AISettingsRequest):
    from ai_module import provider
    try:
        return provider.save_settings(req.provider, req.api_key, req.model, req.base_url)
    except provider.AIError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/ai/test", dependencies=[Depends(verify_auth_token)])
def test_ai_settings():
    from ai_module import provider
    if not provider.is_enabled():
        raise HTTPException(status_code=400, detail="No AI provider configured.")
    try:
        answer = provider.test_connection()
    except provider.AIError as e:
        raise HTTPException(status_code=502, detail=str(e))
    return {"ok": True, "answer": answer[:200], **provider.public_settings()}


# --- Literature discovery (arXiv / Semantic Scholar / OpenAlex / Crossref) ---

class DiscoverSearchRequest(BaseModel):
    query: str
    sources: List[str] = ["arxiv", "openalex", "semantic_scholar"]
    limit: int = 15
    year: Optional[str] = ""


class DiscoverTextRequest(BaseModel):
    text: str
    limit: int = 15


class DiscoverFetchRequest(BaseModel):
    identifier: Optional[str] = None          # arXiv id, arXiv URL or DOI
    candidate: Optional[Dict[str, Any]] = None  # a result returned by the search endpoints
    process: bool = True                        # start the processor so the paper gets indexed


def _load_bow_index() -> Optional[dict]:
    if bow_searcher and bow_searcher.index:
        return bow_searcher.index
    return None


@app.post("/api/discover/search", dependencies=[Depends(verify_auth_token)])
def discover_search(req: DiscoverSearchRequest):
    """Search external databases; results say whether a paper is already in the library."""
    if not req.query.strip():
        raise HTTPException(status_code=400, detail="Empty query.")
    return discovery.search_literature(req.query, sources=req.sources, limit=min(req.limit, 50),
                                       year=req.year or "", library_dir=LIBRARY_DIR)


@app.post("/api/discover/text", dependencies=[Depends(verify_auth_token)])
def discover_for_text(req: DiscoverTextRequest):
    """Find external literature relevant to a passage of the draft."""
    if len(req.text.strip()) < 10:
        raise HTTPException(status_code=400, detail="Text too short.")
    return discovery.related_to_text(req.text, limit=min(req.limit, 50), library_dir=LIBRARY_DIR,
                                     bow_index=_load_bow_index())


@app.get("/api/discover/related/{hash_id}", dependencies=[Depends(verify_auth_token)])
def discover_related(hash_id: str, limit: int = 15):
    """Papers related to a library paper (S2 recommendations, OpenAlex related works, citing papers, arXiv)."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", hash_id):
        raise HTTPException(status_code=400, detail="Invalid paper id.")
    meta = _read_metadata(LIBRARY_DIR / hash_id)
    if not meta:
        raise HTTPException(status_code=404, detail="Paper not found in library.")
    seed = dict(meta)
    if not seed.get("arxiv_id"):
        from discovery_module.sources import find_arxiv_id
        seed["arxiv_id"] = find_arxiv_id("", meta.get("pdf_filename", ""))
    return discovery.related_to_paper(seed, limit=min(limit, 50), library_dir=LIBRARY_DIR)


@app.post("/api/discover/fetch", dependencies=[Depends(verify_auth_token)])
def discover_fetch(req: DiscoverFetchRequest):
    """Download an open-access PDF into the inbox (and start processing it)."""
    candidate = req.candidate
    if not candidate and req.identifier:
        candidate = discovery.resolve_identifier(req.identifier)
    if not candidate:
        raise HTTPException(status_code=400, detail="Give an arXiv id, a DOI or a search result.")
    result = discovery.download_to_inbox(candidate, EXTERNAL_LIBRARY_PATH, LIBRARY_DIR)
    if result["status"] == "downloaded" and req.process and processor and not processor.running:
        processor.start()
        result["processing"] = True
    return result


# --- Frontend & Dashboard Static Files ---

frontend_path = Path("frontend_module")
if frontend_path.exists():
    app.mount("/ui", StaticFiles(directory=str(frontend_path), html=True), name="ui")
    logger.info("Mounted Research UI at /ui")

static_path = Path("server_module/static")
static_path.mkdir(parents=True, exist_ok=True)


@app.get("/dashboard", include_in_schema=False)
@app.get("/dashboard/", include_in_schema=False)
def dashboard_page():
    """Backend Monitor (the static folder has no index.html)."""
    return FileResponse(static_path / "dashboard.html", media_type="text/html")


app.mount("/dashboard", StaticFiles(directory=str(static_path), html=True), name="dashboard")

@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    """No icon: avoid a 404 in every browser console."""
    from fastapi.responses import Response
    return Response(status_code=204)


@app.get("/")
def redirect_to_ui():
    from fastapi.responses import RedirectResponse
    return RedirectResponse(url="/ui")

# Signal handling for interactive runs
def handle_exit(sig, frame):
    logger.info(f"Signal {sig} received. Terminating...")
    sys.exit(0)

signal.signal(signal.SIGINT, handle_exit)
signal.signal(signal.SIGTERM, handle_exit)

if __name__ == "__main__":
    port = int(os.getenv("PORT", 8000))
    uvicorn.run("server_module.main:app", host="0.0.0.0", port=port, reload=False)
