"""Cell-style reference entries and the /cite endpoint (invented data, no network)."""
import json

import pytest

from project_module.reference_style import cell_reference, clean_doi

CROSSREF = {"author": [{"family": "Hopper", "given": "Grace B."}, {"family": "Lovelace", "given": "Ada"},
                       {"family": "Babbage", "given": "Jean-Paul"}],
            "title": ["Reef carbon budgets in winter"], "short-container-title": ["Oceans Res."],
            "container-title": ["Oceans Research"], "volume": "12", "page": "100-110",
            "issued": {"date-parts": [[2020, 3]]}, "DOI": "10.5555/OC.3"}


def test_cell_style_from_crossref():
    assert cell_reference(CROSSREF) == ("Hopper, G.B., Lovelace, A., and Babbage, J.-P. (2020). Reef carbon budgets "
                                        "in winter. Oceans Res. 12, 100–110. https://doi.org/10.5555/OC.3")
    one = {**CROSSREF, "author": [{"family": "Hopper", "given": "Grace"}], "page": None, "article-number": "e42"}
    assert cell_reference(one).startswith("Hopper, G. (2020). Reef carbon budgets in winter. Oceans Res. 12, e42.")
    two = {**CROSSREF, "author": CROSSREF["author"][:2]}
    assert cell_reference(two).startswith("Hopper, G.B., and Lovelace, A. (2020).")
    many = {**CROSSREF, "author": [{"family": f"N{i}", "given": "Ann"} for i in range(12)]}
    assert cell_reference(many).startswith("N0, A., N1, A., N2, A., N3, A., N4, A., N5, A., N6, A., N7, A., N8, A., N9, A., et al. (2020).")


def test_cell_style_from_library_metadata_and_doi_cleaning():
    meta = {"title": "Mangroves trap carbon.", "authors": ["Ludwig van Beethoven", "Curie, Marie"], "year": "2021",
            "journal": "Coast", "doi": "https://doi.org/10.5555/m"}
    assert cell_reference(meta) == "van Beethoven, L., and Curie, M. (2021). Mangroves trap carbon. Coast. https://doi.org/10.5555/m"
    assert clean_doi("doi: 10.1/x.") == "10.1/x"


def test_cite_endpoint_preview_then_add(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient
    from server_module import refs_api
    import project_module.reference_style as rs

    lib, projects = tmp_path / "library", tmp_path / "projects"
    (lib / "h1").mkdir(parents=True)
    (lib / "h1" / "metadata.json").write_text(json.dumps({"title": "Reef carbon budgets in winter", "doi": "10.5555/oc.3",
                                                          "authors": ["Grace Hopper"]}))
    (projects / "paper").mkdir(parents=True)
    (projects / "paper" / "references.bib").write_text("")
    asked = []
    monkeypatch.setattr(rs, "crossref_record", lambda doi, timeout=10.0: (asked.append(doi), CROSSREF)[1])
    monkeypatch.setattr(refs_api, "_index_job", lambda project, ids: {"running": True, "ids": ids})
    refs_api.configure(project_path=lambda n: projects / n, get_searcher=lambda: None, library_dir=lib,
                       on_library_changed=lambda: None, add_citation=lambda p, h: "hopper2020reef")
    app = FastAPI()
    app.include_router(refs_api.router)
    monkeypatch.setattr("server_module.auth.SERVER_PASSWORD", "pw")
    c = TestClient(app, headers={"x-auth-token": "pw"})
    r = c.post("/api/projects/paper/cite", json={"hash_id": "h1", "dry_run": True}).json()
    assert r["status"] == "preview" and r["reference"].startswith("Hopper, G.B.") and r["source"] == "crossref"
    assert asked == ["10.5555/oc.3"]
    assert json.loads((projects / "paper" / "project.json").read_text()).get("papers", []) == [] \
        if (projects / "paper" / "project.json").exists() else True
    r = c.post("/api/projects/paper/cite", json={"hash_id": "h1"}).json()
    assert r["status"] == "added" and r["bib_key"] == "hopper2020reef"
    papers = json.loads((projects / "paper" / "project.json").read_text())["papers"]
    assert [p["hash_id"] for p in papers] == ["h1"]
    assert c.post("/api/projects/paper/cite", json={"hash_id": "../x"}).status_code in (400, 422)
