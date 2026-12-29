// Tests of the Chrome extension's shared logic (browser_extension/lib.js).
import test from "node:test";
import assert from "node:assert/strict";
import { api, docIdFromUrl, esc, htmlToText, normalizeServer, renderAudit, renderEvidence }
  from "../../browser_extension/lib.js";

test("only local servers are accepted", () => {
  assert.equal(normalizeServer(""), "http://127.0.0.1:8000");
  assert.equal(normalizeServer("localhost:8001/"), "http://localhost:8001");
  assert.equal(normalizeServer("http://127.0.0.1:8000/ui"), "http://127.0.0.1:8000");
  assert.throws(() => normalizeServer("https://example.com"), /this computer/);
  assert.throws(() => normalizeServer("http://127.0.0.1.evil.com"), /this computer/);
});

test("Google Doc ids", () => {
  assert.equal(docIdFromUrl("https://docs.google.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit?tab=t.0"),
    "1AbCdEfGhIjKlMnOpQrStUvWxYz012345");
  assert.equal(docIdFromUrl("https://docs.google.com/document/u/1/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit"),
    "1AbCdEfGhIjKlMnOpQrStUvWxYz012345");
  assert.equal(docIdFromUrl("https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345/edit"), null);
  assert.equal(docIdFromUrl("https://evil.com/document/d/1AbCdEfGhIjKlMnOpQrStUvWxYz012345"), null);
});

test("Docs mobilebasic HTML to text keeps glued citation numbers and paragraphs", () => {
  const html = '<html><head><style>.c1{vertical-align:super}</style><script>var x="<p>no</p>"</script></head>' +
    '<body><div class="doc-content"><p class="c2"><span>Wetlands store carbon in peat,</span><span class="c1">12</span>' +
    '<span> and silt&nbsp;&amp; sand.</span></p><h2>References</h2><p>12. Smith, A. (2001). Peat &#8211; carbon. ' +
    'https://doi.org/10.5555/x.12</p><table><tr><td>a</td><td>b</td></tr></table></div></body></html>';
  assert.equal(htmlToText(html),
    "Wetlands store carbon in peat,12 and silt & sand.\nReferences\n12. Smith, A. (2001). Peat – carbon. https://doi.org/10.5555/x.12\na b");
});

test("api reports server errors, wrong passwords and unreachable servers", async () => {
  const ok = async () => ({ ok: true, status: 200, json: async () => ({ projects: ["p"] }) });
  assert.deepEqual(await api("http://127.0.0.1:8000", "t", "/api/projects", { fetchImpl: ok }), { projects: ["p"] });
  const denied = async () => ({ ok: false, status: 403, json: async () => ({ detail: "Invalid" }) });
  await assert.rejects(api("http://x", "t", "/a", { fetchImpl: denied }), /password/);
  const err = async () => ({ ok: false, status: 422, json: async () => ({ detail: "Select at least a few words" }) });
  await assert.rejects(api("http://x", "t", "/a", { fetchImpl: err }), /few words/);
  const down = async () => { throw new TypeError("Failed to fetch"); };
  await assert.rejects(api("http://x", "t", "/a", { fetchImpl: down }), /Is it running/);
  let sent;
  const spy = async (url, opts) => { sent = { url, opts }; return { ok: true, status: 200, json: async () => ({}) }; };
  await api("http://x", "secret", "/b", { method: "POST", body: { a: 1 }, fetchImpl: spy });
  assert.equal(sent.url, "http://x/b");
  assert.equal(sent.opts.headers["x-auth-token"], "secret");
  assert.equal(sent.opts.body, '{"a":1}');
});

const passage = (text, sim) => ({ text, page: 3, similarity: sim, before: "<b>ctx</b>", after: "" });

test("evidence rendering: escaped, cited first, at most 5 other papers, groups for the AI check", () => {
  const papers = [
    { hash_id: "a", title: "<img src=x onerror=alert(1)>", authors: "Smith", year: "2001", cited: false, passages: [passage("one", 0.7)] },
    { hash_id: "b", title: "Cited paper", authors: "Jones", year: "1999", cited: true, passages: [passage("two", 0.5)] },
    ...["c", "d", "e", "f", "g", "h"].map((h) => ({ hash_id: h, title: h, cited: false, passages: [passage(h, 0.4)] })),
  ];
  const data = { claim: "x", parts: [{ claim: "feature alpha", cites: "12", papers,
    unresolved: [{ label: "13", reference: "Okafor (1992) <script>" }] }], not_indexed: ["z"] };
  const groups = [];
  const html = renderEvidence(data, groups);
  assert.ok(!html.includes("<img") && html.includes("&lt;img") && !html.includes("<script>") && !html.includes("<b>ctx"));
  assert.ok(html.indexOf("Cited paper") < html.indexOf("&lt;img"));
  assert.equal(groups.length, 1);
  assert.equal(groups[0].passages.length, 6);                   // 1 cited + 5 others (of 7)
  assert.equal(groups[0].passages[0].hash_id, "b");
  assert.match(html, /Reference 13 is not among/);
  assert.match(html, /still being indexed/);
  assert.match(html, /data-pdf="b" data-page="3"/);
});

test("audit rendering lists DOI problems and missing references", () => {
  const report = {
    source: "My <doc>", summary: { citing_sentences: 2, references: 3, references_in_project: 1,
      uncited_references: ["3"], citation_numbers_without_reference: ["9"] },
    references: [
      { n: "1", doi: "10.5555/a", in_project: "h", cited_in: [0], doi_check: { status: "ok" }, reference: "" },
      { n: "2", doi: "10.5555/b", in_project: null, cited_in: [1], reference: "Jones",
        doi_check: { status: "mismatch", problems: ["title differs"], crossref: { title: "Other", first_author: "Kim", year: 2003 } } },
      { n: "3", doi: "", in_project: null, cited_in: [], doi_check: { status: "no_doi" }, reference: "" },
    ],
    citations: [{ sentence: "S <i>", parts: [{ cites: "1", claim: "c", refs: [
      { status: "in_project", authors: "Smith", year: "2001", best_sentences: [{ text: "match", similarity: 0.61, page: 2 }] },
      { status: "not_in_project", label: "2" }],
      better_match_elsewhere: { authors: "Lee", year: "2010", text: "better" } }] }],
    possibly_missing: [{ sentence: "uncited", paper: "P", text: "t", similarity: 0.7 }],
  };
  const html = renderAudit(report);
  assert.match(html, /DOI problems/);
  assert.match(html, /Ref\. 2: 10\.5555\/b/);
  assert.match(html, /title differs/);
  assert.match(html, /References not in the project[\s\S]*2, 3/);
  assert.match(html, /Never cited: 3/);
  assert.match(html, /missing from the reference list: 9/);
  assert.match(html, /Better match elsewhere/);
  assert.match(html, /Possibly missing citations/);
  assert.ok(!html.includes("<doc>") && !html.includes("S <i>"));
  assert.equal(esc(`<"'&>`), "&lt;&quot;&#39;&amp;&gt;");
});

test("account-specific Doc paths and access pages", async () => {
  const { docMobilePathFromUrl, looksLikeDocHtml } = await import("../../browser_extension/lib.js");
  const id = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";
  assert.equal(docMobilePathFromUrl(`https://docs.google.com/document/d/${id}/edit?tab=t.0`), `/document/d/${id}/mobilebasic`);
  assert.equal(docMobilePathFromUrl(`https://docs.google.com/document/u/1/d/${id}/edit`), `/document/u/1/d/${id}/mobilebasic`);
  assert.equal(docMobilePathFromUrl("https://example.com/"), null);
  assert.ok(looksLikeDocHtml('<div class="x doc-content">'));
  assert.ok(!looksLikeDocHtml("<html><body>You need access</body></html>"));
});

test("auto-numbered lists keep their numbers, including continued lists", () => {
  const html = '<div class="doc-content"><h2>References</h2>' +
    '<ol class="lst-kix_a start" start="1"><li class="c1"><span>Smith A. Peat. https://doi.org/10.5555/x.1</span></li>' +
    '<li><span>Jones B. Silt.</span></li></ol><p>Note between</p>' +
    '<ol class="lst-kix_a" start="3"><li><span>Lopez C. Reeds.</span></li></ol>' +
    '<ul><li>bullet</li></ul></div>';
  assert.equal(htmlToText(html),
    "References\n1. Smith A. Peat. https://doi.org/10.5555/x.1\n2. Jones B. Silt.\nNote between\n3. Lopez C. Reeds.\nbullet");
});

test("word limits: same counts as project_module/wordcount.py", async () => {
  const { countBetween, countWords, splitSentences, ringSvg } = await import("../../browser_extension/lib.js");
  const DOC = "Title of the paper\nAbstract\nWetlands store carbon in peat.12 They emit “methane” – a lot (Smith, 2001).\n" +
    "Introduction\nPeat forms slowly, e.g. 1 mm per year.3,4 It is old.\nMethods\nWe sampled 12 sites.";
  assert.equal(countWords("e.g. 1 mm – per year.3,4"), 5);
  assert.equal(countWords("state-of-the-art “quotes” (Smith, 2001)"), 4);
  let r = countBetween(DOC, "Abstract", "Introduction", 10);
  assert.equal(r.words, 12); assert.equal(r.over, true); assert.equal(r.remaining, -2); assert.equal(r.percent, 120);
  assert.equal(countBetween(DOC, "abstract", "introduction", null, true).words, 14);
  r = countBetween(DOC, 'They emit "methane" - a  lot (Smith, 2001).', "Methods", 100);
  assert.equal(r.words, 12); assert.equal(r.over, false);
  const doc = "Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu. One two three. End here.";
  r = countBetween(doc, "Alpha beta gamma delta epsilon zeta CHANGED theta iota kappa lambda mu.", "End here.");
  assert.equal(r.approximate, true); assert.equal(r.words, 3);
  r = countBetween(doc, "CHANGED beta gamma delta epsilon zeta eta theta iota kappa lambda mu.", "End here.");
  assert.equal(r.approximate, true); assert.equal(r.words, 3);
  assert.match(countBetween(DOC, "Not there at all", "Methods").error, /start/);
  assert.equal(countBetween(DOC, "Methods", "Abstract").found_end, false);
  assert.deepEqual(splitSentences("Peat forms slowly.3,4 It is old. “Quoted” too!\nMethods"),
    ["Peat forms slowly.3,4", "It is old.", "“Quoted” too!", "Methods"]);
  assert.match(ringSvg(130, true), /class="ring over"/);
  assert.match(ringSvg(50, false), /stroke-dashoffset="[\d.]+"/);
  assert.match(ringSvg(null, false), />–</);
});

test("find a citation: project and library results, web search only on click, safe links", async () => {
  const { renderSuggestions, renderOnline } = await import("../../browser_extension/lib.js");
  const data = { claim: "Reefs store <carbon>.", not_indexed: ["x"],
    project: [{ hash_id: "h1", title: "Reef carbon", authors: "Doe", year: "2020", in_project: true,
      reference: "Doe J (2020) Reef carbon. https://doi.org/10.5555/r", passages: [{ text: "Reefs store carbon.", page: 3, similarity: 0.81 }] }],
    library: [{ hash_id: "h2", title: "Lake ice", in_project: false, reference: "Roe R (2001) Lake ice.", passages: [] }] };
  const html = renderSuggestions(data);
  assert.match(html, /Reefs store &lt;carbon&gt;\./);
  assert.match(html, /data-copy="Doe J \(2020\) Reef carbon\. https:\/\/doi\.org\/10\.5555\/r"/);
  assert.match(html, /data-pdf="h1" data-page="3"/);
  assert.match(html, /data-add-project="h2"/);
  assert.doesNotMatch(html, /data-add-project="h1"/);
  assert.match(html, /id="btn-online"/);
  assert.match(html, /shared words/);
  const cands = [];
  const online = renderOnline({ results: [
    { title: "Web <b>paper</b>", authors: "Hopper", year: "2020", doi: "10.5555/w", reference: "Hopper G (2020) Web paper.",
      downloadable: true, in_library: false, candidate: { doi: "10.5555/w" } },
    { title: "Bad link", url: "javascript:alert(1)", reference: "x", in_library: true, hash_id: "h9" }] }, cands);
  assert.match(online, /Web &lt;b&gt;paper&lt;\/b&gt;/);
  assert.match(online, /data-open="https:\/\/doi\.org\/10\.5555\/w"/);
  assert.match(online, /data-fetch="0"/);
  assert.match(online, /data-add-project="h9"/);
  assert.doesNotMatch(online, /javascript:/);
  assert.deepEqual(cands[0], { doi: "10.5555/w" });
  assert.match(renderOnline({ results: [] }, []), /Nothing found/);
});

test("Cite here buttons on matching papers and suggestions", async () => {
  const { renderEvidence, renderSuggestions } = await import("../../browser_extension/lib.js");
  const ev = renderEvidence({ claim: "c", parts: [], papers: [{ hash_id: "h1", title: "T <1>", passages: [{ text: "s", similarity: 0.7 }] }] }, []);
  assert.match(ev, /data-cite="h1" data-title="T &lt;1&gt;"/);
  const sg = renderSuggestions({ claim: "c", project: [{ hash_id: "h2", title: "P", doi: "10.1/x", passages: [] }], library: [] });
  assert.match(sg, /data-cite="h2"[^>]*data-doi="10\.1\/x"/);
});

test("pick a paper by its title: filter over title, authors and year; library only when typing", async () => {
  const { filterPapers, renderPickList } = await import("../../browser_extension/lib.js");
  const P = (h, title, authors, year) => ({ hash_id: h, metadata: { title, authors, year, doi: "" } });
  const project = [P("a1", "Reef carbon budgets", "Grace Hopper, Ada Lovelace", "2020"), P("a2", "Winter lakes", "Émile Roe", "2002")];
  const library = [...project, P("b1", "Sand and storms in winter", "C. Moe", "2003")];
  assert.equal(filterPapers(project, "hopper 2020").length, 1);
  assert.equal(filterPapers(project, "emile").length, 1);               // accents folded
  assert.equal(filterPapers(project, "").length, 2);
  let h = renderPickList(project, undefined, "");
  assert.match(h, /This project \(2\)/);
  assert.match(h, /data-cite="a1"/);
  assert.match(h, /\(Hopper et al\., 2020\)/);
  assert.match(h, /at least 3 letters/);
  h = renderPickList(project, library, "winter");
  assert.match(h, /This project \(1 of 2\)/);
  assert.match(h, /Rest of the library \(1\)[\s\S]*data-cite="b1"[\s\S]*data-add-project="b1"/);
  assert.match(renderPickList(project, library, "nothing like this"), /Not in your library/);
});

test("suggested papers are folded: title line visible, sentences behind the triangle", async () => {
  const { renderSuggestions } = await import("../../browser_extension/lib.js");
  const h = renderSuggestions({ claim: "c", project: [{ hash_id: "a1", title: "Reef carbon", passages: [{ text: "S1", similarity: 0.66 }] }], library: [] });
  assert.match(h, /<details class="fold"><summary><span class="title">Reef carbon<\/span> <span class="badge">66%<\/span><\/summary>/);
  assert.match(h, /<\/details><div class="foot"><button class="link cite" data-cite="a1"/);
  assert.match(h, /id="pick-box"/);
});

test("retraction notices and failed web sources are shown", async () => {
  const { renderOnline, renderSuggestions, retractionHtml } = await import("../../browser_extension/lib.js");
  const notice = { kind: "retracted", label: "Retracted", date: "2010-02-06", doi: "10.5555/notice" };
  assert.equal(retractionHtml(null), "");
  assert.match(retractionHtml(notice), /Retracted \(2010\).*data-open="https:\/\/doi\.org\/10\.5555\/notice"/);
  assert.match(retractionHtml({ kind: "concern", label: "Expression of concern" }), /retraction concern/);
  const sug = renderSuggestions({ claim: "c", library: [], project: [
    { hash_id: "a", title: "Reef", retraction: notice, passages: [] }, { hash_id: "b", title: "Kelp", passages: [] }] });
  assert.equal((sug.match(/<span class="retraction">Retracted<\/span>/g) || []).length, 1);
  assert.match(sug, /OpenAlex, Semantic Scholar and Crossref/);
  const online = renderOnline({ results: [], failed: { openalex: "daily limit <reached>" } }, []);
  assert.match(online, /Not searched: OpenAlex \(daily limit &lt;reached&gt;\)/);
});

test("the audit lists retracted references first and says what was not checked", () => {
  const ref = (n, extra) => ({ n, reference: `Ref ${n}`, doi: "", in_project: "h", cited_in: [0], ...extra });
  const html = renderAudit({ summary: { retracted: ["1"], retraction_unchecked: ["2"] }, citations: [],
    references: [ref("1", { retraction: { label: "Retracted", date: "2012" } }), ref("2")] });
  assert.match(html, /Retracted or questioned papers.*Ref\. 1/s);
  assert.match(html, /Retraction not checked.*reference\(s\) 2/);
  assert.match(renderAudit({ summary: { retracted: [] }, references: [], citations: [] }), /No retraction found/);
  assert.doesNotMatch(renderAudit({ summary: {}, references: [], citations: [] }), /retraction/i);
});
