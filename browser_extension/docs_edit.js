// Planning the Google Docs API edit that cites a paper at the end of a sentence (pure code, no
// browser APIs, tested with node).
//
// The manuscript uses numbered citations in order of first appearance: superscript numbers
// ('12', '4,5,8–10') in the text and a numbered list under a 'References' heading (typed
// numbers '12. ' or an auto-numbered list). Citing a paper:
// - already in the list: its number is added after the sentence (merged with a citation that is
//   already there);
// - new: it gets the number that follows the citations before the sentence; every later citation
//   and reference number goes up by one, and its entry is inserted at that place in the list.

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
        link: !!((e.textRun.textStyle || {}).link),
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

/**
 * Edits (descending document order) that cite ``paper`` ({doi, title, reference}) at the end of
 * ``selection``. Returns {number, isNew, edits, renumbered, after} or throws with a message.
 * Each edit: {start, end, text, sup?, link?} (replace document range [start, end) by text).
 */
export function planCitation(paras, selection, paper) {
  const refs = referenceList(paras);
  if (!refs || !refs.entries.length) throw new Error("No numbered reference list under a 'References' heading was found.");
  const cites = citationRuns(paras, refs);
  let at = locateSentenceEnd(paras, cites, refs, selection);
  const full = paras.map((p) => p.runs).flat();
  const charAt = (i) => { const r = full.find((x) => i >= x.start && i < x.end); return r ? r.text[i - r.start] : ""; };
  while (/[.,;:!?)\]”"’']/.test(charAt(at)) && !cites.some((c) => c.start === at)) at++;   // after the punctuation
  const existing = cites.find((c) => c.start === at || (c.start <= at && at <= c.end));

  const found = refs.entries.find((e) => refMatches(e, paper));
  let number, isNew = !found, shift = (n) => n;
  if (found) {
    number = found.number;
  } else {
    const before = cites.filter((c) => c.end <= at || c === existing).flatMap((c) => c.nums);
    number = (before.length ? Math.max(...before) : 0) + 1;
    shift = (n) => (n >= number ? n + 1 : n);
  }
  const edits = [];
  if (isNew) {
    for (const c of cites) {
      if (c === existing) continue;
      const nums = c.nums.map(shift);
      if (nums.some((n, i) => n !== c.nums[i])) edits.push({ start: c.start, end: c.end, text: compressLabel(nums), sup: true });
    }
    if (!refs.auto) {
      for (const e of refs.entries) {
        if (e.number >= number) edits.push({ start: e.numStart, end: e.numEnd, text: String(e.number + 1) });
      }
    }
    const entryText = (refs.auto ? "" : `${number}. `) + paper.reference;
    const next = refs.entries.find((e) => e.number >= number);
    const doiUrl = (paper.reference.match(/https:\/\/doi\.org\/\S+$/) || [""])[0];
    if (next) {
      // inserted at the start of the entry that moves down: takes that paragraph's style
      edits.push({ start: next.para.start, end: next.para.start, text: entryText + "\n", entry: true, doiUrl });
    } else {
      const last = refs.entries[refs.entries.length - 1];
      edits.push({ start: last.para.end - 1, end: last.para.end - 1, text: "\n" + entryText, entry: true, doiUrl });
    }
  }
  if (existing) {
    const nums = existing.nums.map(shift).concat(number);
    edits.push({ start: existing.start, end: existing.end, text: compressLabel(nums), sup: true });
  } else {
    edits.push({ start: at, end: at, text: String(number), sup: true });
  }
  // descending order; at the same index the old entry's number is changed before the new entry is put in front of it
  edits.sort((a, b) => b.start - a.start || (a.entry ? 1 : 0) - (b.entry ? 1 : 0));
  const renumbered = isNew ? cites.filter((c) => c !== existing && c.nums.some((n) => n >= number)).length : 0;
  const ctx = full.filter((r) => r.start < at).map((r) => r.text).join("").slice(-60).replace(/\s+/g, " ");
  return { number, isNew, edits, renumbered, refsShifted: isNew ? refs.entries.filter((e) => e.number >= number).length : 0,
    after: ctx, label: existing ? compressLabel(existing.nums.map(shift).concat(number)) : String(number) };
}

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
    } else if (e.entry) {
      // plain text (no inherited superscript or link), then the DOI as a link
      reqs.push({ updateTextStyle: { range: range(s, t), textStyle: { baselineOffset: "NONE" }, fields: "baselineOffset,link" } });
      if (e.doiUrl) {
        const i = e.text.lastIndexOf(e.doiUrl);
        reqs.push({ updateTextStyle: { range: range(s + i, s + i + e.doiUrl.length), textStyle: { link: { url: e.doiUrl } }, fields: "link" } });
      }
    } else {
      reqs.push({ updateTextStyle: { range: range(s, t), textStyle: { baselineOffset: "NONE" }, fields: "baselineOffset" } });
    }
  }
  return reqs;
}
