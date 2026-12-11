// Tests of the Google Docs citation edit planner (browser_extension/docs_edit.js) on invented
// documents shaped like the Docs API's documents.get answer.
import test from "node:test";
import assert from "node:assert/strict";
import { compressLabel, expandLabel, paragraphs, pickBody, planCitation, planRenumber, toRequests }
  from "../../browser_extension/docs_edit.js";

/** A Docs-API-like body from paragraphs given as arrays of [text, superscript?] runs. */
function makeDoc(paras, { bulletRefs = false } = {}) {
  let i = 1;
  const content = [];
  let afterRefs = false;
  for (const p of paras) {
    const runs = (typeof p === "string" ? [[p]] : p).map(([text, sup]) => ({ text, sup }));
    runs[runs.length - 1].text += "\n";
    const start = i;
    const elements = runs.map((r) => {
      const e = { startIndex: i, endIndex: i + r.text.length, textRun: { content: r.text, textStyle: r.sup ? { baselineOffset: "SUPERSCRIPT" } : {} } };
      i += r.text.length;
      return e;
    });
    const text = runs.map((r) => r.text).join("");
    const para = { elements, paragraphStyle: { namedStyleType: /^References\n$/.test(text) ? "HEADING_1" : "NORMAL_TEXT" } };
    if (afterRefs && bulletRefs) para.bullet = { listId: "l1" };
    if (/^References\n$/.test(text)) afterRefs = true;
    content.push({ startIndex: start, endIndex: i, paragraph: para });
  }
  return { revisionId: "rev1", body: { content } };
}

/** Apply the plan's edits to plain text (indexes are 1-based like Docs). */
function apply(doc, plan) {
  let text = " " + paragraphs(doc.body).map((p) => p.text).join("");
  for (const e of plan.edits) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  return text.slice(1);
}

const DOC = [
  "Title of the paper",
  [["Reefs store carbon."], ["1,2", true], [" Storms move sand in winter."], ["3", true], [" Corals grow slowly near the surface."]],
  [["Ice melts at 10"], ["3", true], [" degrees which is warm. Lakes freeze in winter."], ["2,4", true]],
  "References",
  "1. Lee, A. (2001). Reef carbon. Oceans 1, 1–2. https://doi.org/10.5555/a",
  "2. Roe, B. (2002). Winter lakes. Lakes 2, 3–4. https://doi.org/10.5555/b",
  "3. Moe, C. (2003). Sand and storms. Sand 3, 5–6. https://doi.org/10.5555/c",
  "4. Poe, D. (2004). Frozen lakes. Ice 4, 7–8. https://doi.org/10.5555/d",
];
const NEW = { doi: "10.5555/new", title: "Slow coral growth near the sea surface",
  reference: "New, E. (2020). Slow coral growth near the sea surface. Coral 9, 1–9. https://doi.org/10.5555/new" };

test("labels", () => {
  assert.deepEqual(expandLabel("4,5,8–10"), [4, 5, 8, 9, 10]);
  assert.deepEqual(expandLabel("1-3"), [1, 2, 3]);
  assert.equal(expandLabel("a1"), null);
  assert.equal(compressLabel([10, 4, 5, 8, 9]), "4,5,8–10");
  assert.equal(compressLabel([1, 2]), "1,2");
});

test("a new paper gets the next number; later citations and references move up", () => {
  const doc = makeDoc(DOC);
  const paras = paragraphs(doc.body);
  const plan = planCitation(paras, "Corals grow slowly near the surface.", NEW);
  assert.equal(plan.number, 4);
  assert.equal(plan.isNew, true);
  const out = apply(doc, plan);
  assert.match(out, /Corals grow slowly near the surface\.4\n/);
  assert.match(out, /Ice melts at 103 degrees/);                       // the exponent-like '3' after '10' is left alone
  assert.match(out, /Lakes freeze in winter\.2,5\n/);                   // old 4 -> 5
  assert.match(out, /3\. Moe[^\n]*\n4\. New, E\. \(2020\)[^\n]*10\.5555\/new\n5\. Poe/);
  assert.equal(plan.renumbered, 1);
  assert.equal(plan.refsShifted, 1);
});

test("a paper already in the list keeps its number and merges with the citation already there", () => {
  const doc = makeDoc(DOC);
  const paras = paragraphs(doc.body);
  const plan = planCitation(paras, "Storms move sand in winter.3", { doi: "10.5555/a", title: "Reef carbon", reference: "x" });
  assert.equal(plan.number, 1);
  assert.equal(plan.isNew, false);
  const out = apply(doc, plan);
  assert.match(out, /Storms move sand in winter\.1,3 Corals/);
  assert.match(out, /1\. Lee[^\n]*\n2\. Roe/);                          // list untouched
});

test("selection without the final period, quotes and dashes normalised; new entry at the end of the list", () => {
  const doc = makeDoc([...DOC.slice(0, 3), [["Lakes freeze “fast” – sometimes in winter."]], ...DOC.slice(3)]);
  const paras = paragraphs(doc.body);
  const plan = planCitation(paras, 'Lakes freeze "fast" - sometimes in winter', NEW);
  assert.equal(plan.number, 5);
  const out = apply(doc, plan);
  assert.match(out, /sometimes in winter\.5\n/);
  assert.match(out, /4\. Poe[^\n]*\n5\. New, E\./);
  const reqs = toRequests(plan, null);
  assert.ok(reqs.some((r) => r.updateTextStyle && r.updateTextStyle.textStyle.baselineOffset === "SUPERSCRIPT"));
  assert.ok(reqs.some((r) => r.updateTextStyle && r.updateTextStyle.textStyle.link
    && r.updateTextStyle.textStyle.link.url === "https://doi.org/10.5555/new"));
});

test("auto-numbered reference list: no typed numbers, the entry is inserted in the list", () => {
  const refs = DOC.slice(4).map((s) => s.replace(/^\d+\. /, ""));
  const doc = makeDoc([...DOC.slice(0, 4), ...refs], { bulletRefs: true });
  const plan = planCitation(paragraphs(doc.body), "Corals grow slowly near the surface.", NEW);
  const out = apply(doc, plan);
  assert.match(out, /Moe[^\n]*\nNew, E\. \(2020\)[^\n]*\nPoe/);
  assert.doesNotMatch(out, /\n\d\. /);
});

test("errors: missing sentence, duplicated sentence, no reference list", () => {
  const paras = paragraphs(makeDoc(DOC).body);
  assert.throws(() => planCitation(paras, "This sentence is not in the document at all.", NEW), /not found/);
  const dup = paragraphs(makeDoc([DOC[0], "Lakes freeze in winter.", ...DOC.slice(1)]).body);
  assert.throws(() => planCitation(dup, "Lakes freeze in winter.", NEW), /more than once/);
  assert.throws(() => planCitation(paragraphs(makeDoc(DOC.slice(0, 3)).body), "Reefs store carbon.", NEW), /reference list/);
});

test("tabs: the URL's tab is edited and requests carry its id", () => {
  const d = makeDoc(DOC);
  const doc = { revisionId: "r", tabs: [{ tabProperties: { tabId: "t.0" }, documentTab: { body: { content: [] } } },
    { tabProperties: { tabId: "t.1" }, documentTab: { body: d.body } }] };
  const { body, tabId } = pickBody(doc, "t.1");
  assert.equal(tabId, "t.1");
  const plan = planCitation(paragraphs(body), "Corals grow slowly near the surface.", NEW);
  const reqs = toRequests(plan, tabId);
  assert.ok(reqs.every((r) => JSON.stringify(r).includes('"tabId":"t.1"')));
});

test("a paper of the list cited earlier than before: everything is renumbered and the list reordered", () => {
  // 'Storms...' cites 3 before 1,2 would make the order 3,1,2: citing ref 4 in the first sentence
  const doc = makeDoc(DOC);
  const plan = planCitation(paragraphs(doc.body), "Reefs store carbon.", { doi: "10.5555/d", title: "Frozen lakes", reference: "x" });
  // order of first appearance: 1,2,4 (first sentence), 3, -> old 4 becomes 3, old 3 becomes 4
  assert.equal(plan.number, 3);
  assert.equal(plan.isNew, false);
  const out = apply(doc, plan);
  assert.match(out, /Reefs store carbon\.1–3 Storms move sand in winter\.4 Corals/);
  assert.match(out, /Lakes freeze in winter\.2,3\n/);
  assert.match(out, /1\. Lee[^\n]*\n2\. Roe[^\n]*\n3\. Poe[^\n]*\n4\. Moe[^\n]*\n?$/);
  assert.equal(plan.refsShifted, 2);
});

test("a space before the period: the citation goes after the period", () => {
  const doc = makeDoc([DOC[0], [["Corals grow in the same direction as the reef ."], [" Next sentence here."]], ...DOC.slice(3)]);
  const plan = planCitation(paragraphs(doc.body), "Corals grow in the same direction as the reef", NEW);
  assert.match(apply(doc, plan), /as the reef \.1 Next sentence/);
});

test("planRenumber puts the numbers in order of first appearance and keeps the run styles", () => {
  const doc = makeDoc([DOC[0], [["A first claim."], ["2", true], [" A second claim."], ["1", true]], "References",
    [["1. Lee, A. (2001). Reef carbon. "], ["Oceans", false], [" 1, 1–2."]],
    "2. Roe, B. (2002). Winter lakes. Lakes 2, 3–4.",
    "3. Uncited, C. (2003). Never cited. Sand 3, 5–6."]);
  // make 'Oceans' italic
  const el = doc.body.content[3].paragraph.elements[1];
  el.textRun.textStyle = { italic: true };
  const plan = planRenumber(paragraphs(doc.body));
  const out = apply(doc, plan);
  assert.match(out, /A first claim\.1 A second claim\.2\n/);
  assert.match(out, /1\. Roe[^\n]*\n2\. Lee[^\n]*\n3\. Uncited/);
  assert.deepEqual(plan.uncited, [3]);
  const reqs = toRequests(plan, null);
  const italic = reqs.find((r) => r.updateTextStyle && r.updateTextStyle.textStyle.italic);
  const t = out.slice(italic.updateTextStyle.range.startIndex - 1, italic.updateTextStyle.range.endIndex - 1);
  assert.equal(t, "Oceans");
  // already in order: nothing to do
  assert.equal(planRenumber(paragraphs(makeDoc(DOC).body)).edits.length, 0);
});
