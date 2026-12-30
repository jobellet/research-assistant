"""Retraction notices, and literature sources that refuse to answer."""
import json

import pytest

from audit_module.citation_audit import check_doi
from audit_module.retraction import retraction_notice


def update(kind, *date, doi="10.5555/notice"):
    return {"type": kind, "DOI": doi, "updated": {"date-parts": [list(date)]}}


def test_retraction_notice():
    r = retraction_notice({"title": ["Reefs"], "updated-by": [update("correction", 2004, 3, 6), update("retraction", 2010, 2, 6)]})
    assert r == {"kind": "retracted", "label": "Retracted", "date": "2010-02-06", "doi": "10.5555/notice"}
    assert retraction_notice({"title": ["Reefs"], "updated-by": [update("correction", 2004)]}) is None
    assert retraction_notice({"title": ["Reefs"]}) is None
    assert retraction_notice({"updated-by": [update("expression-of-concern", 2020)]})["kind"] == "concern"
    # the retraction counts more than a later expression of concern
    assert retraction_notice({"updated-by": [update("expression_of_concern", 2021), update("retraction", 2020)]})["kind"] == "retracted"
    assert retraction_notice({"updated-by": [update("retraction", 2020), update("reinstatement", 2021)]}) is None
    assert retraction_notice({"title": ["RETRACTED: Reefs"]})["kind"] == "retracted"
    assert retraction_notice({"title": ["Retracted papers in ecology"]}) is None


def test_audit_reports_retractions_and_unchecked_references(tmp_path):
    from audit_module.citation_audit import run_audit
    from project_module.citations import CitationResolver
    draft = ("Intro\n\nReferences\n1. Lee, A. (2010). Reef budgets. https://doi.org/10.5555/bad\n"
             "2. Roe, B. (2011). Kelp budgets. No identifier.\n"
             "3. Poe, C. (2013). Mangrove budgets of tropical coasts. No identifier either.\n")
    papers = [{"hash_id": "h3", "title": "Mangrove budgets of tropical coasts", "first_author": "Poe", "year": "2013", "doi": "10.5555/lib"}]
    notice = {"kind": "retracted", "label": "Retracted", "date": "2012", "doi": ""}
    rec = {"title": "Reef budgets", "year": 2010, "first_author": "Lee", "journal": "", "retraction": notice}
    out = run_audit(draft, papers, None, tmp_path, CitationResolver(papers, draft), doi_lookup=lambda d: rec)
    assert out["summary"]["references"] == 3
    assert out["summary"]["retracted"] == ["1", "3"] and out["references"][0]["retraction"] == notice
    assert out["summary"]["retraction_unchecked"] == ["2"]      # 3 is checked with the library's DOI


def test_check_doi_passes_the_notice_on():
    rec = {"title": "Reef budgets", "year": 2010, "first_author": "Lee", "journal": "", "retraction": None}
    assert check_doi({"doi": "10.5555/a", "text": "Lee A. Reef budgets 2010"}, lambda d: rec)["retraction"] is None


class FakeResponse:
    def __init__(self, status, text="", headers=None):
        self.status_code, self.text, self.headers = status, text, headers or {}

    def json(self):
        return json.loads(self.text)


@pytest.fixture
def web(monkeypatch, tmp_path):
    """Answers by host name; no network and no waiting."""
    from discovery_module import sources as S
    answers, calls, sleeps = {}, [], []

    def get(url, **kw):
        host = url.split("/")[2]
        calls.append(host)
        a = answers[host]
        if isinstance(a, Exception):
            raise a
        return a
    monkeypatch.setattr(S._session, "get", get)
    monkeypatch.setattr(S.time, "sleep", sleeps.append)
    monkeypatch.setattr(S, "S2_CLOCK", tmp_path / "clock")
    monkeypatch.delenv("OPENALEX_API_KEY", raising=False)
    monkeypatch.delenv("S2_API_KEY", raising=False)
    return answers, calls, sleeps


CROSSREF_HIT = json.dumps({"message": {"items": [{"title": ["Reef budgets"], "DOI": "10.5555/a"}]}})


def test_refusing_sources_are_reported(web):
    from discovery_module.discover import search_literature
    answers, calls, sleeps = web
    answers.update({"api.openalex.org": FakeResponse(429, '{"reason": "daily_budget"}', {"Retry-After": "32669"}),
                    "api.semanticscholar.org": FakeResponse(429, "Too Many Requests"),
                    "api.crossref.org": FakeResponse(200, CROSSREF_HIT)})
    r = search_literature("reef", sources=("openalex", "semantic_scholar", "crossref"))
    assert [x["title"] for x in r["results"]] == ["Reef budgets"]
    assert set(r["failed"]) == {"openalex", "semantic_scholar"}
    assert "daily limit" in r["failed"]["openalex"] and "OPENALEX_API_KEY" in r["failed"]["openalex"]
    assert "S2_API_KEY" in r["failed"]["semantic_scholar"]
    assert calls.count("api.openalex.org") == 1          # told to come back tomorrow: not retried
    assert max(sleeps) <= 31


def test_no_result_is_not_a_failure(web, monkeypatch):
    import requests
    from discovery_module.discover import search_literature
    answers, _, _ = web
    answers["api.crossref.org"] = FakeResponse(200, '{"message": {"items": []}}')
    assert search_literature("reef", sources=("crossref",))["failed"] == {}
    answers["api.crossref.org"] = requests.ConnectionError("https://x/?api_key=secret")
    failed = search_literature("reef", sources=("crossref",))["failed"]
    assert "no connection" in failed["crossref"] and "secret" not in str(failed)


def test_web_suggestions_name_the_failed_source():
    from project_module.suggest import SourceUnavailable, online_suggestions

    def search(claim, source, n):
        if source == "a":
            raise SourceUnavailable("daily limit reached")
        return [{"title": "Reef budgets", "doi": "10.5555/a"}]
    r = online_suggestions("Reef sediments store carbon.", search, sources=("a", "b"))
    assert r["failed"] == {"a": "daily limit reached"} and len(r["results"]) == 1


def test_patch_years_only_fills_missing_years(tmp_path, monkeypatch):
    import patch_years as py
    metas = {"a": {"title": "Reef budgets", "doi": "10.5555/A"},
             "b": {"title": "Kelp", "doi": "10.5555/b", "year": "1999"},
             "c": {"title": "Another subject entirely", "doi": "10.5555/c"},
             "d": {"title": "Preprint", "doi": "10.48550/arXiv.2301.01234"},
             "e": {"title": "Unknown", "doi": "10.5555/e"}}
    for k, m in metas.items():
        (tmp_path / "lib" / k).mkdir(parents=True)
        (tmp_path / "lib" / k / "metadata.json").write_text(json.dumps(m))
    monkeypatch.setattr(py, "fetch_records", lambda dois: {"10.5555/a": ("2010", "Reef Budgets"), "10.5555/c": ("2011", "Mangrove roots")})
    years, mismatches, unknown = py.plan(tmp_path / "lib")
    assert {p.parent.name: y for p, y in years.items()} == {"a": "2010", "d": "2023"}
    assert [m[2] for m in mismatches] == ["10.5555/c"] and unknown == ["10.5555/e"]
    py.backup(tmp_path / "lib", tmp_path / "none", tmp_path / "backup")
    py.write_years(years)
    read = lambda k: json.loads((tmp_path / "lib" / k / "metadata.json").read_text())
    assert read("a") == {**metas["a"], "year": "2010"} and read("b") == metas["b"] and read("c") == metas["c"]


def test_semantic_scholar_backs_off_exponentially(web, monkeypatch):
    from discovery_module import sources as S
    answers, calls, sleeps = web
    monkeypatch.setattr(S.random, "random", lambda: 0.0)
    monkeypatch.setattr(S, "S2_INTERVAL", 0.0)
    answers["api.semanticscholar.org"] = FakeResponse(429, "Too Many Requests")
    S.reset_failure()
    assert S.semantic_scholar_paper(doi="10.5555/a", fields="title") is None
    assert len(calls) == 4 and [s for s in sleeps if s >= 1] == [2, 4, 8] and "rate limit" in S.last_failure()


def test_semantic_scholar_requests_are_spaced_across_threads_and_processes(tmp_path):
    import subprocess
    import sys
    from pathlib import Path
    code = ("import sys, time, threading; from pathlib import Path; from discovery_module import sources as S\n"
            "S.S2_CLOCK = Path(sys.argv[1]); S.S2_INTERVAL = 0.3\n"
            "def go(): S._s2_wait_turn(); print(time.time(), flush=True)\n"
            "ts = [threading.Thread(target=go) for _ in range(3)]; [t.start() for t in ts]; [t.join() for t in ts]")
    root = Path(__file__).resolve().parent.parent
    procs = [subprocess.Popen([sys.executable, "-c", code, str(tmp_path / "clock")], cwd=root, stdout=subprocess.PIPE, text=True)
             for _ in range(2)]
    times = sorted(float(t) for p in procs for t in p.communicate(timeout=60)[0].split())
    assert len(times) == 6 and min(b - a for a, b in zip(times, times[1:])) > 0.2
