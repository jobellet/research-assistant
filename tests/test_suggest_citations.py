"""'Find a citation': formatted references, project then library search, and the web search
that only runs on request. All data is invented; the embedding model is a bag-of-words fake."""
import json

import pytest

from evidence_module import passages as ev
from project_module.suggest import format_reference, online_suggestions, short_authors, suggest
from tests.test_zotero_projects import bow_encoder

PAGES = {
    "pA": ["Coral reefs store large amounts of carbon in their sediments. Storms move sand."],
    "pB": ["Mangrove roots trap sediment and carbon during tides. Crabs dig burrows in mud."],
    "pC": ["Alpine lakes freeze in winter. Ice cover lasts four months."],
}
META = {
    "pA": {"title": "Carbon in reef sediments", "authors": ["Ada Lovelace", "Charles Babbage"], "year": "2019",
           "journal": "Reef Science", "doi": "10.5555/reef.1"},
    "pB": {"title": "Mangroves trap carbon", "authors": ["Ludwig van Beethoven"], "publication_date": "2021-03-01",
           "doi": "https://doi.org/10.5555/mang.2"},
    "pC": {"title": "Alpine lake ice", "authors": ["Marie Curie", "Pierre Curie", "Paul Langevin"], "year": "2015"},
}


@pytest.fixture
def library(tmp_path):
    enc = bow_encoder()
    for h, pages in PAGES.items():
        d = tmp_path / h
        d.mkdir()
        (d / "metadata.json").write_text(json.dumps(META[h]))
        ev.build_passage_index(d, enc, pages=pages)
    return tmp_path


def test_format_reference_and_short_authors():
    assert format_reference(META["pA"]) == ("Lovelace A, Babbage C (2019) Carbon in reef sediments. Reef Science. "
                                            "https://doi.org/10.5555/reef.1")
    assert format_reference(META["pB"]) == "van Beethoven L (2021) Mangroves trap carbon. https://doi.org/10.5555/mang.2"
    assert format_reference({"title": "X", "authors": ["Curie, Marie"], "arxiv_id": "2101.00001", "venue": "arXiv"}) \
        == "Curie M X. arXiv:2101.00001"
    many = {"title": "T", "authors": [f"Ann Name{i}" for i in range(8)], "year": "2000"}
    assert format_reference(many).startswith("Name0 A, Name1 A, Name2 A, Name3 A, Name4 A, Name5 A, et al. (2000)")
    assert short_authors(META["pA"]) == "Lovelace & Babbage"
    assert short_authors(META["pC"]) == "Curie et al."
    assert short_authors({}) == ""


def test_project_first_then_library_ranked_by_meaning(library):
    project = [{"hash_id": "pC", "title": "Alpine lake ice"}]
    # the 'semantic index' returns the project paper too: it must not appear twice
    search = lambda q, n: [{"hash_id": "pC", "score": 0.9}, {"hash_id": "pA", "score": 0.8}, {"hash_id": "pB", "score": 0.7}]
    r = suggest("Reef sediments store carbon,12 as shown before [3].", project, bow_encoder(), library,
                library_search=search, max_library=2)
    assert r["claim"] == "Reef sediments store carbon, as shown before."
    assert [p["hash_id"] for p in r["project"]] == ["pC"]
    assert [p["hash_id"] for p in r["library"]] == ["pA", "pB"]
    best = r["library"][0]
    assert "reefs store large amounts of carbon" in best["passages"][0]["text"].lower()
    assert best["reference"].endswith("https://doi.org/10.5555/reef.1") and best["paper_score"] == 0.8
    assert best["authors"] == "Lovelace & Babbage" and best["year"] == "2019"


def test_without_library_search_and_too_short(library):
    r = suggest("Mangrove roots trap carbon in sediment.", [{"hash_id": "pB"}], bow_encoder(), library)
    assert [p["hash_id"] for p in r["project"]] == ["pB"] and r["library"] == []
    with pytest.raises(ValueError):
        suggest("[3]", [], bow_encoder(), library)


def test_online_search_sends_only_the_cleaned_sentence_and_skips_slow_sources():
    import time
    sent = []

    def search(claim, source, limit):
        sent.append((claim, source))
        if source == "slow":
            time.sleep(1.0)
            return [{"title": "Never shown"}]
        base = {"title": "Reef carbon budgets", "authors": ["Grace Hopper"], "year": "2020", "venue": "Oceans",
                "doi": "10.5555/oc.3", "abstract": "a" * 900, "in_library": False, "downloadable": True}
        return [base, {"title": f"Other {source}", "doi": f"10.5555/{source}"}]

    r = online_suggestions("Reef sediments store carbon.12", search, sources=("a", "b", "slow"), limit=5, timeout=0.3)
    assert {c for c, _ in sent} == {"Reef sediments store carbon."}
    assert r["slow"] == ["slow"]
    titles = [x["title"] for x in r["results"]]
    assert titles[0] == "Reef carbon budgets" and titles.count("Reef carbon budgets") == 1    # de-duplicated by DOI
    assert set(titles[1:]) == {"Other a", "Other b"} and "Never shown" not in titles
    res = r["results"][0]
    assert res["reference"] == "Hopper G (2020) Reef carbon budgets. Oceans. https://doi.org/10.5555/oc.3"
    assert len(res["abstract"]) == 600 and res["downloadable"] and res["candidate"]["doi"] == "10.5555/oc.3"


def test_missing_year_and_journal_come_from_the_doi(library):
    from project_module import suggest as sg
    sg._DOI_CACHE.clear()
    asked = []

    def lookup(doi):
        asked.append(doi)
        return {"year": 2018, "journal": "Mangrove Letters"}

    meta = {"doi": "https://doi.org/10.5555/x1", "title": "T", "authors": ["Ann Lee"]}
    full = {"doi": "10.5555/x2", "year": "2001", "journal": "J"}
    sg.complete_metadata([meta, full, {"title": "no doi"}], lookup)
    assert sorted(asked) == ["10.5555/x1", "10.5555/x2"] and full["year"] == "2001" and meta["year"] == "2018" and meta["journal"] == "Mangrove Letters"
    sg.complete_metadata([{"doi": "10.5555/x1"}], lookup)
    assert len(asked) == 2                                           # cached
    sg.complete_metadata([{"doi": "10.5555/err"}], lambda d: (_ for _ in ()).throw(OSError("offline")))
    r = suggest("Mangrove roots trap carbon in sediment.", [{"hash_id": "pB"}], bow_encoder(), library,
                doi_lookup=lambda d: {"year": 2021, "journal": "Mangrove Letters"})
    assert r["project"][0]["reference"] == ("van Beethoven L (2021) Mangroves trap carbon. Mangrove Letters. "
                                            "https://doi.org/10.5555/mang.2")


def test_api_suggest_endpoints(tmp_path, monkeypatch, library):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from server_module import refs_api

    projects = tmp_path / "projects"
    (projects / "paper").mkdir(parents=True)
    (projects / "paper" / "project.json").write_text(json.dumps({"papers": [{"hash_id": "pC", "title": "Alpine lake ice"}]}))

    class Searcher:
        def search(self, q, n_results=5):
            return [{"hash_id": "pA", "score": 0.8}, {"hash_id": "pC", "score": 0.5}]

    online = []
    monkeypatch.setattr(refs_api, "_encoder", bow_encoder())
    monkeypatch.setattr(refs_api, "_doi_lookup", lambda d: None)      # no network in tests
    refs_api.configure(project_path=lambda n: projects / n, get_searcher=lambda: Searcher(), library_dir=library,
                       on_library_changed=lambda: None, add_citation=lambda p, h: "k",
                       related_to_text=lambda t, sources=(), limit=10: (online.append((t, sources)), {"results": []})[1])
    app = FastAPI()
    app.include_router(refs_api.router)
    monkeypatch.setattr("server_module.auth.SERVER_PASSWORD", "pw")
    c = TestClient(app, headers={"x-auth-token": "pw"})
    r = c.post("/api/projects/paper/suggest-citations", json={"text": "Reef sediments store carbon."}).json()
    assert r["project"][0]["in_project"] is True
    assert [(p["hash_id"], p["in_project"]) for p in r["library"]] == [("pA", False)]
    assert online == []                                   # nothing went to the web
    assert c.post("/api/projects/paper/suggest-citations/online", json={"text": "Reef sediments store carbon."}).status_code == 200
    assert {x[0] for x in online} == {"Reef sediments store carbon."} and len(online) == 3   # one call per source
    assert c.post("/api/projects/paper/suggest-citations", json={"text": "x" * 6000}).status_code == 413
    assert c.post("/api/projects/paper/suggest-citations", json={"text": "[3]"}).status_code == 422
    assert c.post("/api/projects/paper/suggest-citations", json={"text": "a b c d"},
                  headers={"x-auth-token": "bad"}).status_code in (401, 403)
