// Planning the Google Docs API edit that cites a paper at the end of a sentence (pure code, no
// browser APIs, tested with node).
//
// The manuscript uses numbered citations in order of first appearance: superscript numbers
// ('12', '4,5,8–10') in the text and a numbered list under a 'References' heading (typed
// numbers '12. ' or an auto-numbered list). Citing a paper:
// - the citation is put after the sentence's final punctuation (merged with a citation already there);
// - a paper not in the list gets an entry;
// - then every citation and the reference list are renumbered in order of first appearance (the
//   list is reordered to match; references never cited keep their order at the end).
// The same renumbering is available alone (planRenumber).

const DASH = "–";

/** '4,5,8–10' -> [4, 5, 8, 9, 10] (null if it is not a citation label). */
export function expandLabel(label) {
  const s = String(label || "").replace(/\s+/g, "");
  if (!/^\d+([,–—-]\d+)*$/.test(s)) return null;
  const out = [];
  for (const part of s.split(",")) {
    const m = part.match(/^(\d+)(?:[–—-](\d+))?$/);
    if (!m) return null;
    const a = Number(m[1]), b = m[2] ? Number(m[2]) : a;
    if (b < a || b - a > 500) return null;
    for (let i = a; i <= b; i++) out.push(i);
  }
  return out;
}

/** [4, 5, 8, 9, 10] -> '4,5,8–10' (three or more consecutive numbers become a range). */
export function compressLabel(nums) {
  const n = [...new Set(nums)].sort((a, b) => a - b);
  const parts = [];
  for (let i = 0; i < n.length;) {
    let j = i;
    while (j + 1 < n.length && n[j + 1] === n[j] + 1) j++;
    if (j - i >= 2) parts.push(`${n[i]}${DASH}${n[j]}`);
    else for (let k = i; k <= j; k++) parts.push(String(n[k]));
    i = j + 1;
  }
  return parts.join(",");
}

// ------------------------------------------------------------------ reading the document
/** The body to edit: the tab of the URL ('?tab=t.0') in a document read with includeTabsContent. */
export function pickBody(doc, tabId) {
  if (doc.tabs && doc.tabs.length) {
    const all = [];
    const walk = (tabs) => tabs.forEach((t) => { all.push(t); walk(t.childTabs || []); });
    walk(doc.tabs);
    const tab = all.find((t) => t.tabProperties && t.tabProperties.tabId === tabId) || all[0];
    return { body: tab.documentTab.body, tabId: tab.tabProperties && tab.tabProperties.tabId };
  }
  return { body: doc.body, tabId: null };
}

/** Paragraphs in document order (table cells included) with their text runs and indexes. */
export function paragraphs(body) {
  const out = [];
  const walk = (content) => (content || []).forEach((el) => {
    if (el.paragraph) {
      const runs = (el.paragraph.elements || []).filter((e) => e.textRun).map((e) => ({
        start: e.startIndex, end: e.endIndex, text: e.textRun.content,
        sup: (e.textRun.textStyle || {}).baselineOffset === "SUPERSCRIPT",
        link: !!((e.textRun.textStyle || {}).link), ts: e.textRun.textStyle || {},
      }));
      out.push({ start: el.startIndex, end: el.endIndex, runs, text: runs.map((r) => r.text).join(""),
        bullet: !!el.paragraph.bullet, style: (el.paragraph.paragraphStyle || {}).namedStyleType || "" });
    } else if (el.table) {
      (el.table.tableRows || []).forEach((row) => (row.tableCells || []).forEach((cell) => walk(cell.content)));
    } else if (el.tableOfContents) {
      walk(el.tableOfContents.content);
    }
  });
  walk(body.content);
  return out;
}

const REF_HEADING = /^\s*(references( and notes)?|bibliography|literature cited|works cited)\s*:?\s*$/i;

/** The reference list: entries after the 'References' heading, with their numbers. */
export function referenceList(paras) {
  const h = paras.findIndex((p) => REF_HEADING.test(p.text));
  if (h < 0) return null;
  const entries = [];
  let auto = null;
  for (let i = h + 1; i < paras.length; i++) {
    const p = paras[i];
    const text = p.text.replace(/\n$/, "");
    if (!text.trim()) continue;
    if (/^HEADING_|^TITLE/.test(p.style)) break;               // the next section
    const m = text.match(/^\s*(\d+)\.\s+/);
    if (m && auto !== true) {
      auto = false;
      entries.push({ para: p, number: Number(m[1]), numStart: p.start + text.indexOf(m[1]),
        numEnd: p.start + text.indexOf(m[1]) + m[1].length, text });
    } else if (p.bullet && auto !== false) {
      auto = true;
      entries.push({ para: p, number: entries.length + 1, text });
    } else if (entries.length) {
      break;                                                     // the list ended
    }
  }
  return { heading: paras[h], entries, auto: !!auto, startIndex: paras[h].end };
}

/** Superscript citation labels in the text (outside the reference list). */
export function citationRuns(paras, refs) {
  const skip = new Set(refs ? refs.entries.map((e) => e.para) : []);
  const out = [];
  for (const p of paras) {
    if (skip.has(p)) continue;
    let cur = null;
    p.runs.forEach((r, i) => {
      if (r.sup) {
        if (cur && cur.end === r.start) { cur.end = r.end; cur.text += r.text; }
        else { cur = { start: r.start, end: r.end, text: r.text, before: i ? p.runs[i - 1].text.slice(-1) : "" }; out.push(cur); }
      } else cur = null;
    });
  }
  return out.map((c) => {
    const lead = c.text.length - c.text.trimStart().length;
    const core = c.text.trim();
    const nums = expandLabel(core);
    // '10³'-like exponents follow a digit: not citations
    if (!nums || /\d/.test(c.before)) return null;
    return { start: c.start + lead, end: c.start + lead + core.length, label: core, nums };
  }).filter(Boolean);
}

// ------------------------------------------------------------------ finding the sentence
function normChar(c) {
  if ("‘’‚‛′".includes(c)) return "'";
  if ("“”„‟″".includes(c)) return '"';
  if ("‐‑‒–—−".includes(c)) return "-";
  return c.toLowerCase();
}

/** Normalised text of the paragraphs (citation labels left out) with the document index of each character. */
function searchable(paras, cites, refs) {
  const skip = new Set(refs ? refs.entries.map((e) => e.para) : []);
  const inCite = (i) => cites.some((c) => i >= c.start && i < c.end);
  let text = "";
  const map = [];
  let space = true;
  for (const p of paras) {
    if (skip.has(p)) continue;
    for (const r of p.runs) {
      for (let k = 0; k < r.text.length; k++) {
        const idx = r.start + k;
        if (inCite(idx)) continue;
        const c = r.text[k];
        if (/\s/.test(c) || c === "​") {
          if (!space) { text += " "; map.push(idx); space = true; }
          continue;
        }
        text += normChar(c); map.push(idx); space = false;
      }
    }
    if (!space) { text += " "; map.push(p.end - 1); space = true; }
  }
  return { text, map };
}

/** The selected sentence as the editor copied it, without citation numbers glued to it. */
export function cleanSelection(sel) {
  return String(sel || "").replace(/\s+/g, " ").trim()
    .replace(/(\D)\d+(?:[,–—-]\d+)*(?=\s|$)/g, "$1")   // pasted superscripts: 'onset.12' -> 'onset.'
    .trim();
}

/**
 * Document index just after the selected sentence (after its final punctuation). Throws if
 * the sentence is not found or found more than once.
 */
export function locateSentenceEnd(paras, cites, refs, selection) {
  const sel = cleanSelection(selection);
  if (sel.split(" ").length < 3) throw new Error("Select the whole sentence to cite (at least a few words).");
  const { text, map } = searchable(paras, cites, refs);
  const want = [...sel].map(normChar).join("").replace(/\s+/g, " ");
  const tail = want.slice(-80);
  const head = want.slice(0, Math.min(80, want.length));
  const hits = [];
  for (let i = text.indexOf(tail); i >= 0; i = text.indexOf(tail, i + 1)) {
    const e = i + tail.length;
    if (text.lastIndexOf(head, e) >= 0 && e - text.lastIndexOf(head, e) <= want.length + 40) hits.push(e);
  }
  if (!hits.length) throw new Error("The selected sentence was not found in the document (was it edited since?).");
  if (hits.length > 1) throw new Error("The selected sentence appears more than once in the document; select a longer passage.");
  let end = map[hits[0] - 1] + 1;                               // document index after the last character
  return end;
}

// ------------------------------------------------------------------ the plan
function refMatches(entry, paper) {
  const t = entry.text.toLowerCase();
  const doi = String(paper.doi || "").toLowerCase().replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
  if (doi && t.includes(doi)) return true;
  const title = String(paper.title || "").toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  const words = title.split(" ").slice(0, 8).join(" ");
  return words.length > 20 && t.replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").includes(words);
}

const NUM_PREFIX = /^\s*\d+\.\s+/;

/** Old number -> new number, in order of first appearance of the citations (then uncited references). */
function orderMap(cites, refs) {
  const map = new Map();
  let next = 1;
  for (const c of cites) for (const n of c.nums) if (!map.has(n)) map.set(n, next++);
  for (const e of refs.entries) if (!map.has(e.number)) map.set(e.number, next++);
  return map;
}

/** The text style of a run as an updateTextStyle request needs it (no link unless asked). */
function plainStyle(ts) {
  const { link, ...rest } = ts || {};
  return { ...rest, baselineOffset: "NONE" };
}

/**
 * The edit that rewrites the reference list from the first entry whose place changes:
 * entries in their new order with their new numbers, keeping each run's text style.
 */
function listEdit(refs, map, extra) {
  const items = refs.entries.map((e) => ({ e, n: map.get(e.number) }));
  if (extra) items.push({ extra, n: map.get(extra.number) });
  const sorted = [...items].sort((a, b) => a.n - b.n);
  // first entry whose place or typed number changes
  let k = 0;
  while (k < refs.entries.length && sorted[k].e === refs.entries[k]
         && (refs.auto || map.get(refs.entries[k].number) === refs.entries[k].number)) k++;
  if (k === sorted.length) return null;                   // nothing changes
  const tail = sorted.slice(k);
  const base = plainStyle((refs.entries[0].para.runs[0] || {}).ts);
  // blank lines between the entries are kept
  const gaps = refs.entries.slice(1).map((e, i) => e.para.start !== refs.entries[i].para.end);
  const sep = gaps.length && gaps.every(Boolean) ? "\n\n" : "\n";
  let text = "";
  const styles = [];
  const links = [];
  tail.forEach((it, i) => {
    if (i) text += sep;
    const prefix = refs.auto ? "" : `${it.n}. `;
    if (it.extra) {
      styles.push({ s: text.length, e: text.length + prefix.length + it.extra.reference.length, ts: base });
      text += prefix + it.extra.reference;
      const url = (it.extra.reference.match(/https:\/\/doi\.org\/\S+$/) || [""])[0];
      if (url) links.push({ s: text.length - url.length, e: text.length, url });
      return;
    }
    const p = it.e.para;
    const raw = p.text.replace(/\n$/, "");
    const cut = refs.auto ? 0 : (raw.match(NUM_PREFIX) || [""])[0].length;
    if (prefix) { styles.push({ s: text.length, e: text.length + prefix.length, ts: base }); text += prefix; }
    for (const r of p.runs) {
      const a = Math.max(r.start, p.start + cut), b = Math.min(r.end, p.end - 1);
      if (b <= a) continue;
      const piece = r.text.slice(a - r.start, b - r.start);
      styles.push({ s: text.length, e: text.length + piece.length, ts: r.ts, full: true });
      text += piece;
    }
  });
  const last = refs.entries[refs.entries.length - 1];
  if (k === refs.entries.length) {                       // only a new entry at the end: append it
    const at = last.para.end - 1;
    return { start: at, end: at, text: sep + text, list: true, styles: styles.map((x) => ({ ...x, s: x.s + sep.length, e: x.e + sep.length })),
      links: links.map((x) => ({ ...x, s: x.s + sep.length, e: x.e + sep.length })), moved: 0 };
  }
  const moved = tail.filter((it) => it.e && map.get(it.e.number) !== it.e.number).length;
  return { start: refs.entries[k].para.start, end: last.para.end - 1, text, list: true, styles, links, moved };
}

/** Edits for the citations (new labels) and the reference list, in descending document order. */
function renumberEdits(cites, refs, extra) {
  const map = orderMap(cites, refs);
  const edits = [];
  let changed = 0;
  for (const c of cites) {
    const label = compressLabel(c.nums.map((n) => map.get(n)));
    if (c.target || label !== c.label) {
      edits.push({ start: c.start, end: c.end, text: label, sup: true });
      if (!c.target) changed++;
    }
  }
  const list = listEdit(refs, map, extra);
  if (list) edits.push(list);
  edits.sort((a, b) => b.start - a.start);
  return { map, edits, changed, moved: list ? list.moved : 0 };
}

/**
 * Edits (descending document order) that cite ``paper`` ({doi, title, reference}) at the end of
 * ``selection`` and renumber everything in order of first appearance.
 * Returns {number, isNew, edits, renumbered, refsShifted, after, label} or throws with a message.
 */
export function planCitation(paras, selection, paper) {
  const refs = referenceList(paras);
  if (!refs || !refs.entries.length) throw new Error("No numbered reference list under a 'References' heading was found.");
  const cites = citationRuns(paras, refs);
  let at = locateSentenceEnd(paras, cites, refs, selection);
  const full = paras.map((p) => p.runs).flat();
  const charAt = (i) => { const r = full.find((x) => i >= x.start && i < x.end); return r ? r.text[i - r.start] : ""; };
  const isCite = (i) => cites.some((c) => c.start === i);
  // 'the reef .' (selection without its period, a space before it): go past the space too
  let j = at;
  while (charAt(j) === " " && !isCite(j)) j++;
  if (j > at && /[.;:!?]/.test(charAt(j))) at = j;
  while (/[.,;:!?)\]”"’']/.test(charAt(at)) && !isCite(at)) at++;              // after the punctuation
  const existing = cites.find((c) => c.start === at || (c.start <= at && at <= c.end));

  const found = refs.entries.find((e) => refMatches(e, paper));
  const old = found ? found.number : Math.max(...refs.entries.map((e) => e.number), ...cites.flatMap((c) => c.nums)) + 1;
  const extra = found ? null : { number: old, reference: paper.reference };
  let all;
  if (existing) {
    all = cites.map((c) => (c === existing ? { ...c, nums: [...c.nums, old].sort((a, b) => a - b), target: true } : c));
  } else {
    all = [...cites, { start: at, end: at, label: "", nums: [old], target: true }].sort((a, b) => a.start - b.start);
  }
  const { map, edits, changed, moved } = renumberEdits(all, refs, extra);
  const target = all.find((c) => c.target);
  const ctx = full.filter((r) => r.start < at).map((r) => r.text).join("").slice(-60).replace(/\s+/g, " ");
  return { number: map.get(old), isNew: !found, edits, renumbered: changed, refsShifted: moved, after: ctx,
    label: compressLabel(target.nums.map((n) => map.get(n))) };
}

/** Edits that renumber all citations and reorder the reference list in order of first appearance. */
export function planRenumber(paras) {
  const refs = referenceList(paras);
  if (!refs || !refs.entries.length) throw new Error("No numbered reference list under a 'References' heading was found.");
  const cites = citationRuns(paras, refs);
  const { edits, changed, moved } = renumberEdits(cites, refs, null);
  const uncited = refs.entries.filter((e) => !cites.some((c) => c.nums.includes(e.number))).map((e) => e.number);
  return { edits, renumbered: changed, refsShifted: moved, uncited };
}

const STYLE_FIELDS = "bold,italic,underline,strikethrough,smallCaps,backgroundColor,foregroundColor,fontSize,weightedFontFamily,baselineOffset,link";

/** Docs API batchUpdate requests for the plan's edits (already in descending order). */
export function toRequests(plan, tabId) {
  const loc = (index) => (tabId ? { index, tabId } : { index });
  const range = (s, e) => (tabId ? { startIndex: s, endIndex: e, tabId } : { startIndex: s, endIndex: e });
  const reqs = [];
  for (const e of plan.edits) {
    if (e.end > e.start) reqs.push({ deleteContentRange: { range: range(e.start, e.end) } });
    reqs.push({ insertText: { location: loc(e.start), text: e.text } });
    const s = e.start, t = e.start + e.text.length;
    if (e.sup) {
      reqs.push({ updateTextStyle: { range: range(s, t), textStyle: { baselineOffset: "SUPERSCRIPT" }, fields: "baselineOffset" } });
    } else if (e.list) {
      // each piece gets back its own style (fields absent from it are reset), then the new DOI links
      for (const x of e.styles) {
        if (x.e <= x.s) continue;
        reqs.push({ updateTextStyle: { range: range(s + x.s, s + x.e), textStyle: x.ts, fields: STYLE_FIELDS } });
      }
      for (const x of e.links) {
        reqs.push({ updateTextStyle: { range: range(s + x.s, s + x.e), textStyle: { link: { url: x.url } }, fields: "link" } });
      }
    } else {
      reqs.push({ updateTextStyle: { range: range(s, t), textStyle: { baselineOffset: "NONE" }, fields: "baselineOffset" } });
    }
  }
  return reqs;
}
