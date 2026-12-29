// Shared logic of the side panel (no browser APIs here, so it can be tested with node).

export const DEFAULT_SERVER = "http://127.0.0.1:8000";

export function esc(s) {
  return String(s == null ? "" : s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

/** 'localhost:8000/' -> 'http://localhost:8000'; only local servers are allowed. */
export function normalizeServer(url) {
  let u = String(url || "").trim() || DEFAULT_SERVER;
  if (!/^https?:\/\//i.test(u)) u = "http://" + u;
  let parsed;
  try { parsed = new URL(u); } catch (e) { throw new Error("Invalid server address."); }
  if (!["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname)) {
    throw new Error("Only a server on this computer (127.0.0.1 or localhost) can be used.");
  }
  return `${parsed.protocol}//${parsed.host}`;
}

const DOC_URL = /^https:\/\/docs\.google\.com\/document\/((?:u\/\d+\/)?)d\/([A-Za-z0-9_-]{20,})/;

/** The id of a Google Doc from its URL, or null. */
export function docIdFromUrl(url) {
  const m = String(url || "").match(DOC_URL);
  return m ? m[2] : null;
}

/** Path of the Doc's simple HTML version, keeping the Google account ('/u/1/') it is open in. */
export function docMobilePathFromUrl(url) {
  const m = String(url || "").match(DOC_URL);
  return m ? `/document/${m[1]}d/${encodeURIComponent(m[2])}/mobilebasic` : null;
}

/** Call the research-assistant API; throws an Error with the server's message. */
export async function api(server, token, path, { method = "GET", body, fetchImpl = fetch, timeoutMs = 120000 } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  let res;
  try {
    res = await fetchImpl(server + path, {
      method,
      headers: { "Content-Type": "application/json", "x-auth-token": token || "" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (e) {
    throw new Error(e && e.name === "AbortError"
      ? "The server did not answer in time."
      : `Cannot reach the research-assistant server at ${server}. Is it running?`);
  } finally {
    clearTimeout(timer);
  }
  let data = null;
  try { data = await res.json(); } catch (e) { /* empty body */ }
  if (res.status === 401 || res.status === 403) throw new Error("Wrong or missing password (see Settings).");
  if (!res.ok) throw new Error((data && data.detail && String(data.detail)) || `Request failed (${res.status}).`);
  return data;
}

export const VERDICT = {
  supports: ["✓ supports", "ok"],
  partly: ["◐ partly", "warn"],
  contradicts: ["✗ contradicts", "bad"],
  unrelated: ["– unrelated", "muted"],
};

function passageHtml(paper, s, group, idx) {
  const sim = s.similarity != null ? `${Math.round(s.similarity * 100)}% similar` : "word match";
  return `<div class="passage" data-group="${group}" data-pass="${idx}">` +
    (s.before ? `<span class="ctx">${esc(s.before)} </span>` : "") +
    `<mark>${esc(s.text)}</mark>` +
    (s.after ? `<span class="ctx"> ${esc(s.after)}</span>` : "") +
    `<div class="verdict" hidden></div>` +
    `<div class="foot"><span class="badge">${sim}</span>` +
    (s.page ? `<button class="link" data-pdf="${esc(paper.hash_id)}" data-page="${esc(s.page)}">PDF p. ${esc(s.page)}</button>` : "") +
    `<button class="link" data-copy="${esc(s.text)}">Copy</button></div></div>`;
}

/** HTML of an /evidence result; ``groups`` receives the passages per claim (for the AI check). */
export function renderEvidence(data, groups) {
  const parts = data.parts && data.parts.length ? data.parts : [{ claim: data.claim, cites: "", papers: data.papers,
    unresolved: data.unresolved || [] }];
  let html = "";
  parts.forEach((part, g) => {
    groups.push({ claim: part.claim, passages: [] });
    html += `<section class="part"><h3>“${esc(part.claim)}”${part.cites ? ` <span class="cites">[${esc(part.cites)}]</span>` : ""}</h3>`;
    (part.unresolved || []).forEach((u) => {
      html += `<p class="note">Reference ${esc(u.label)} is not among the project's papers` +
        (u.reference ? `: <em>${esc(String(u.reference).slice(0, 160))}</em>` : "") + ".</p>";
    });
    const papers = (part.papers || []).filter((p) => p.passages && p.passages.length);
    if (!papers.length) html += `<p class="note">No matching sentence in the project's papers.</p>`;
    const cited = papers.filter((p) => p.cited);
    // the papers come best first: show the cited ones and the 5 best others
    const others = papers.filter((p) => !p.cited).slice(0, 5);
    const paperHtml = (p) => {
      let h = `<div class="paper"><details class="fold"><summary><span class="title">${p.cited ? '<span class="cited">cited</span> ' : ""}${esc(p.title || p.hash_id)}` +
        `${p.authors || p.year ? ` <span class="meta">(${esc([p.authors, p.year].filter(Boolean).join(", "))})</span>` : ""}</span>` +
        bestBadge(p.passages) + `</summary>`;
      p.passages.forEach((s) => {
        groups[g].passages.push({ hash_id: p.hash_id, title: p.title || "", text: s.text, before: s.before || "", after: s.after || "" });
        h += passageHtml(p, s, g, groups[g].passages.length - 1);
      });
      return h + "</details>" + citeButton(p) + "</div>";
    };
    cited.forEach((p) => { html += paperHtml(p); });
    if (others.length) {
      html += cited.length
        ? `<details><summary>${others.length} best other paper(s) of the project</summary>${others.map(paperHtml).join("")}</details>`
        : others.map(paperHtml).join("");
    }
    html += "</section>";
  });
  if (data.not_indexed && data.not_indexed.length) {
    html += `<p class="note">${data.not_indexed.length} paper(s) are still being indexed (word matches for now).</p>`;
  }
  return html;
}

/** 'Retracted (2010)' with a link to the notice; '' when there is nothing to report. */
export function retractionHtml(r) {
  if (!r) return "";
  const year = String(r.date || "").slice(0, 4);
  const text = `⚠ ${r.label || "Retracted"}${year ? ` (${year})` : ""}`;
  return `<span class="retraction${r.kind === "concern" ? " concern" : ""}">${esc(text)}</span>` +
    (r.doi ? ` <button class="link" data-open="https://doi.org/${esc(r.doi)}">Notice</button>` : "");
}

/** HTML summary of a citation-audit report. */
export function renderAudit(report) {
  const s = report.summary || {};
  const refs = report.references || [];
  const problems = refs.filter((r) => !r.in_project || !(r.cited_in || []).length || r.doi_differs_from_library ||
    (r.doi_check && !["ok", "no_doi"].includes(r.doi_check.status)));
  let html = `<section class="part"><h3>Audit${report.source && report.source !== "draft" ? ` of “${esc(report.source)}”` : ""}</h3>` +
    `<p class="note">${esc(s.citing_sentences)} citing sentences, ${esc(s.references)} references ` +
    `(${esc(s.references_in_project)} in the project).</p></section>`;
  const retracted = refs.filter((r) => r.retraction);
  if (retracted.length) {
    html += `<section class="part"><h3>Retracted or questioned papers</h3>` + retracted.map((r) =>
      `<div class="paper bad"><div class="title">Ref. ${esc(r.n)}: ${retractionHtml(r.retraction)}</div>` +
      `<p class="ctx">${esc(String(r.reference).slice(0, 200))}</p></div>`).join("") + "</section>";
  } else if (s.retracted) {
    html += `<p class="note">No retraction found among the references checked in Crossref.</p>`;
  }
  if ((s.retraction_unchecked || []).length) {
    html += `<p class="note">Retraction not checked (no DOI, or no answer for it): reference(s) ${esc(s.retraction_unchecked.join(", "))}.</p>`;
  }
  const doiBad = refs.filter((r) => r.doi_check && ["not_found", "mismatch"].includes(r.doi_check.status) || r.doi_differs_from_library);
  if (doiBad.length) {
    html += `<section class="part"><h3>DOI problems</h3>` + doiBad.map((r) => {
      const c = r.doi_check || {};
      const why = c.status === "not_found" ? "Crossref does not know this DOI"
        : (c.problems || []).join("; ") || "";
      const lib = r.doi_differs_from_library ? `; your library has ${r.doi_differs_from_library}` : "";
      return `<div class="paper bad"><div class="title">Ref. ${esc(r.n)}: ${esc(r.doi)}</div>` +
        `<p class="note">${esc(why + lib)}</p>` +
        (c.crossref ? `<p class="note">Crossref: <em>${esc(c.crossref.title)}</em> (${esc(c.crossref.first_author)}, ${esc(c.crossref.year)})</p>` : "") +
        `<p class="ctx">${esc(String(r.reference).slice(0, 200))}</p></div>`;
    }).join("") + "</section>";
  }
  const notIn = problems.filter((r) => !r.in_project);
  if (notIn.length) {
    html += `<section class="part"><h3>References not in the project (not checked)</h3><p class="note">` +
      notIn.map((r) => esc(r.n)).join(", ") + `. Add them, with their PDF, to the project's Zotero collection.</p></section>`;
  }
  if ((s.uncited_references || []).length) html += `<p class="note">Never cited: ${esc(s.uncited_references.join(", "))}.</p>`;
  if ((s.citation_numbers_without_reference || []).length) {
    html += `<p class="note bad">Cited but missing from the reference list: ${esc(s.citation_numbers_without_reference.join(", "))}.</p>`;
  }
  html += `<section class="part"><h3>Citations</h3>`;
  (report.citations || []).forEach((c) => {
    html += `<div class="paper"><div class="sentence">${esc(c.sentence)}</div>`;
    (c.parts || []).forEach((p) => {
      html += `<div class="claimrow"><strong>[${esc(p.cites)}]</strong> ${esc(p.claim)}</div>`;
      (p.refs || []).forEach((r) => {
        if (r.status !== "in_project") {
          html += `<div class="ref muted">ref. ${esc(r.label)}: not in the project</div>`;
          return;
        }
        const best = (r.best_sentences || [])[0];
        html += `<div class="ref"><span class="meta">${esc([r.authors, r.year].filter(Boolean).join(", "))}</span> ` +
          (best ? `<mark>${esc(best.text)}</mark> <span class="badge">${best.similarity != null ? Math.round(best.similarity * 100) + "%" : ""}` +
            `${best.page ? " · p. " + esc(best.page) : ""}</span>` : `<span class="note">no matching sentence</span>`) + `</div>`;
      });
      if (p.better_match_elsewhere) {
        const b = p.better_match_elsewhere;
        html += `<div class="ref warn">Better match elsewhere: ${esc([b.authors, b.year].filter(Boolean).join(", "))}: ` +
          `<mark>${esc(b.text)}</mark></div>`;
      }
    });
    html += "</div>";
  });
  html += "</section>";
  if ((report.possibly_missing || []).length) {
    html += `<section class="part"><h3>Possibly missing citations</h3>` + report.possibly_missing.slice(0, 10).map((m) =>
      `<div class="paper"><div class="sentence">${esc(m.sentence)}</div><div class="ref"><span class="meta">${esc(m.paper)}</span> ` +
      `<mark>${esc(m.text)}</mark> <span class="badge">${Math.round(m.similarity * 100)}%</span></div></div>`).join("") + "</section>";
  }
  return html;
}

const ENTITIES = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", ndash: "–", mdash: "—",
  lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", hellip: "…", deg: "°", plusmn: "±", times: "×", micro: "µ" };

function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === "#") {
      const code = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code > 0 && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTITIES, e.toLowerCase()) ? ENTITIES[e.toLowerCase()] : m;
  });
}

/**
 * Plain text of a Google Doc's 'mobilebasic' HTML: one line per paragraph, heading, list
 * item or table row. No DOM is used (Google Docs pages forbid HTML parsing through
 * Trusted Types, and this also runs in node for the tests).
 */
export function htmlToText(html) {
  let s = String(html || "");
  const start = s.search(/<[^>]+class="[^"]*\bdoc-content\b/);
  if (start > 0) s = s.slice(start);
  s = s.replace(/<(script|style|noscript)\b[\s\S]*?<\/\1>/gi, "");
  // Auto-numbered lists (Format > Numbered list) get their numbers from CSS counters, so
  // write them out: '<ol start="12"><li>' -> '12. '. Docs splits one list into several
  // <ol start=N> elements, hence the start attribute.
  const lists = [];
  s = s.replace(/<(\/?)(ol|ul|li)\b([^>]*)>/gi, (m, close, tag, attrs) => {
    tag = tag.toLowerCase();
    if (tag === "li") {
      if (close) return "\n";
      const top = lists[lists.length - 1];
      return top && top.ordered ? `\n${top.n++}. ` : "\n";
    }
    if (close) { lists.pop(); return "\n"; }
    const start = /\bstart\s*=\s*"?(\d+)/i.exec(attrs);
    lists.push({ ordered: tag === "ol", n: start ? parseInt(start[1], 10) : 1 });
    return "\n";
  });
  s = s.replace(/<br\s*\/?>/gi, "\n");
  s = s.replace(/<\/(p|h[1-6]|li|tr|div|title)>/gi, "\n");
  s = s.replace(/<\/t[dh]>/gi, "\t");
  s = s.replace(/<[^>]*>/g, "");
  s = decodeEntities(s);
  return s.split("\n").map((l) => l.replace(/[ \t ]+/g, " ").trim()).filter(Boolean).join("\n");
}

export function docMobilePath(docId) {
  return `/document/d/${encodeURIComponent(docId)}/mobilebasic`;
}

/** True when a fetched 'mobilebasic' page is the document (not a sign-in or access page). */
export function looksLikeDocHtml(html) {
  return /class="[^"]*\bdoc-content\b/.test(String(html || ""));
}

// ------------------------------------------------------------------ word limits
// Same rules as project_module/wordcount.py (keep both in step): a word is a run of
// non-space characters containing a letter or digit; the two bounding sentences are found
// after normalising quotes, dashes and spaces, or by their first or last six words if edited.
const QUOTE_DASH = { "‘": "'", "’": "'", "‚": "'", "‛": "'", "′": "'",
  "“": '"', "”": '"', "„": '"', "‟": '"', "″": '"',
  "‐": "-", "‑": "-", "‒": "-", "–": "-", "—": "-", "−": "-",
  " ": " ", " ": " ", " ": " ", "​": "", "‌": "", "‍": "", "﻿": "" };
const EDGE_WORDS = 6;

export function normalizeText(text) {
  return String(text || "").normalize("NFC").replace(/[‘-‟′″‐-—−   ​-‍﻿]/g,
    (c) => (c in QUOTE_DASH ? QUOTE_DASH[c] : c)).toLowerCase().replace(/\s+/g, " ").trim();
}

export function countWords(text) {
  return (String(text || "").match(/\S+/g) || []).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

/** [begin, end, approximate] of a sentence in the normalised document, or null. */
export function findAnchor(normDoc, sentence, from = 0) {
  const s = normalizeText(sentence);
  if (!s) return null;
  const i = normDoc.indexOf(s, from);
  if (i >= 0) return [i, i + s.length, false];
  const words = s.split(" ");
  if (words.length < 2 * EDGE_WORDS) return null;
  const head = words.slice(0, EDGE_WORDS).join(" "), tail = words.slice(-EDGE_WORDS).join(" ");
  const ih = normDoc.indexOf(head, from);
  const it = normDoc.indexOf(tail, ih >= 0 ? ih : from);
  if (ih >= 0 && it >= 0 && it - ih <= 3 * s.length) return [ih, it + tail.length, true];
  if (ih >= 0) {
    const re = /[.!?](?=\s|$)/g;
    re.lastIndex = ih + head.length;
    const m = re.exec(normDoc);
    return [ih, m ? m.index + 1 : Math.min(normDoc.length, ih + s.length), true];
  }
  if (it >= 0) {
    const a = normDoc.lastIndexOf(". ", it), b = normDoc.lastIndexOf("\n", it);
    const cut = Math.max(a >= from ? a : -1, b >= from ? b : -1);
    return [cut >= 0 ? cut + 2 : from, it + tail.length, true];
  }
  return null;
}

/** Words between (or including) two sentences of ``text``; same result shape as the MCP tool. */
export function countBetween(text, startSentence, endSentence, limit = null, includeAnchors = false) {
  const doc = normalizeText(text);
  const out = { found_start: false, found_end: false, words: null, limit, percent: null, over: null,
    remaining: null, approximate: false };
  const a = findAnchor(doc, startSentence);
  if (!a) { out.error = "The start sentence is not in the text."; return out; }
  out.found_start = true;
  const b = findAnchor(doc, endSentence, a[1]);
  if (!b) { out.error = "The end sentence is not in the text after the start sentence."; return out; }
  out.found_end = true;
  out.approximate = a[2] || b[2];
  const n = countWords(includeAnchors ? doc.slice(a[0], b[1]) : doc.slice(a[1], b[0]));
  out.words = n;
  if (limit) {
    out.percent = Math.round(1000 * n / limit) / 10;
    out.over = n > limit;
    out.remaining = limit - n;
  }
  return out;
}

/** Sentences of a selection: by line, then after . ! ? (citation numbers glued to the stop stay with it). */
export function splitSentences(text) {
  return String(text || "").split(/\n+/).flatMap((line) =>
    line.split(/(?<=[.!?]["'”’)\]]?[\d,–-]*)\s+(?=["“(\[]?[\p{Lu}\d])/u))
    .map((s) => s.trim()).filter((s) => countWords(s) > 0);
}

/** SVG progress ring: the circle closes at 100 % and turns red above the limit. */
export function ringSvg(percent, over, size = 56) {
  const r = size / 2 - 5, c = 2 * Math.PI * r;
  const p = Math.max(0, Math.min(100, Number(percent) || 0));
  const cls = over ? "ring over" : "ring";
  const label = percent == null ? "–" : `${Math.round(percent)}%`;
  return `<svg class="${cls}" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" role="img" aria-label="${esc(label)} of the limit">` +
    `<circle class="track" cx="${size / 2}" cy="${size / 2}" r="${r}" />` +
    `<circle class="fill" cx="${size / 2}" cy="${size / 2}" r="${r}" stroke-dasharray="${c.toFixed(2)}" ` +
    `stroke-dashoffset="${(c * (1 - p / 100)).toFixed(2)}" transform="rotate(-90 ${size / 2} ${size / 2})" />` +
    `<text x="50%" y="50%" dominant-baseline="central" text-anchor="middle">${esc(label)}</text></svg>`;
}

/** 'Cite here': insert this paper's citation at the end of the selected sentence in the Doc. */
function citeButton(p, inline = false) {
  if (!p.hash_id) return "";
  const b = `<button class="link cite" data-cite="${esc(p.hash_id)}" data-title="${esc(p.title || "")}" data-doi="${esc(p.doi || "")}"` +
    ` title="Insert the citation at the end of the selected sentence, add the reference to the Doc's list (renumbering if needed) and to the project">Cite here</button>`;
  return inline ? b : `<div class="foot">${b}</div>`;
}

// ------------------------------------------------------------------ find a citation
/** ' · 66%' for the best sentence of a paper (shown on the folded line). */
function bestBadge(passages) {
  const sims = (passages || []).map((s) => s.similarity).filter((x) => x != null);
  if (sims.length) return ` <span class="badge">${Math.round(Math.max(...sims) * 100)}%</span>`;
  return (passages || []).length ? ` <span class="badge">words</span>` : "";
}

function retractionBadge(r) {
  return `<span class="retraction${r.kind === "concern" ? " concern" : ""}">${esc(r.label || "Retracted")}</span>`;
}

function suggestedPaperHtml(p, where) {
  const meta = [p.authors, p.year].filter(Boolean).join(", ");
  const n = (p.passages || []).length;
  let h = `<div class="paper"><details class="fold"><summary><span class="title">${p.in_project ? '<span class="cited">in project</span> ' : ""}` +
    `${esc(p.title || p.hash_id)}${meta ? ` <span class="meta">(${esc(meta)})</span>` : ""}${p.retraction ? " " + retractionBadge(p.retraction) : ""}</span>${bestBadge(p.passages)}</summary>`;
  if (p.retraction) h += `<p class="note">${retractionHtml(p.retraction)}</p>`;
  (p.passages || []).forEach((s) => {
    const sim = s.similarity != null ? `${Math.round(s.similarity * 100)}% similar` : "word match";
    h += `<div class="passage">${s.before ? `<span class="ctx">${esc(s.before)} </span>` : ""}<mark>${esc(s.text)}</mark>` +
      `${s.after ? `<span class="ctx"> ${esc(s.after)}</span>` : ""}<div class="foot"><span class="badge">${sim}</span>` +
      (s.page ? `<button class="link" data-pdf="${esc(p.hash_id)}" data-page="${esc(s.page)}">PDF p. ${esc(s.page)}</button>` : "") +
      `</div></div>`;
  });
  if (!n) {
    h += `<p class="note">${where === "library" ? "Close by meaning (title and abstract); no matching sentence found yet." : "No matching sentence."}</p>`;
  }
  h += `</details><div class="foot">` + citeButton(p, true) +
    (p.reference ? `<button class="link" data-copy="${esc(p.reference)}" title="${esc(p.reference)}">Copy reference</button>` : "") +
    (where === "library" && !p.in_project ? `<button class="link" data-add-project="${esc(p.hash_id)}">Add to project</button>` : "") +
    `</div></div>`;
  return h;
}

// ------------------------------------------------------------------ pick a paper by its title
function fold(s) {
  return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** Library entries (GET /api/library) whose title, authors or year contain every word of ``query``. */
export function filterPapers(papers, query) {
  const words = fold(query).split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return papers.slice();
  return papers.filter((p) => {
    const m = p.metadata || {};
    const hay = fold(`${m.title} ${m.authors} ${m.year}`);
    return words.every((w) => hay.includes(w));
  });
}

function firstAuthor(authors) {
  const a = String(authors || "").split(/,|;| and /)[0].trim();
  const fam = a.split(/\s+/).pop() || "";
  return fam && String(authors).split(/,|;| and /).length > 1 ? `${fam} et al.` : fam;
}

/** The list of papers to pick from: the project's papers, then (when filtering) the rest of the library. */
export function renderPickList(project, library, query, max = 40) {
  const inProject = new Set(project.map((p) => p.hash_id));
  const row = (p, where) => {
    const m = p.metadata || {};
    const meta = [firstAuthor(m.authors), m.year].filter(Boolean).join(", ");
    return `<li><span class="title">${esc(m.title || p.hash_id)}${meta ? ` <span class="meta">(${esc(meta)})</span>` : ""}</span>` +
      citeButton({ hash_id: p.hash_id, title: m.title, doi: m.doi }, true) +
      (where === "library" ? `<button class="link" data-add-project="${esc(p.hash_id)}">Add to project</button>` : "") + `</li>`;
  };
  const proj = filterPapers(project, query).sort((a, b) => fold(a.metadata.title).localeCompare(fold(b.metadata.title)));
  let h = `<p class="pick-head">This project (${proj.length}${query ? ` of ${project.length}` : ""})</p>`;
  h += proj.length ? `<ul class="pick">${proj.map((p) => row(p, "project")).join("")}</ul>` : `<p class="note">No paper of the project matches.</p>`;
  if (fold(query).trim().length >= 3 && library) {
    const lib = filterPapers(library.filter((p) => !inProject.has(p.hash_id)), query);
    h += `<p class="pick-head">Rest of the library (${lib.length})</p>`;
    h += lib.length ? `<ul class="pick">${lib.slice(0, max).map((p) => row(p, "library")).join("")}</ul>` +
      (lib.length > max ? `<p class="note">${lib.length - max} more: type more words.</p>` : "")
      : `<p class="note">Not in your library: try <em>Search the web</em> below, then <em>Add to library</em>.</p>`;
  } else if (fold(query).trim().length < 3) {
    h += `<p class="hint">Type at least 3 letters to search the rest of the library too.</p>`;
  }
  return h;
}

/** HTML of a /suggest-citations answer (project papers first, then the rest of the library). */
export function renderSuggestions(data) {
  let html = `<p class="note">Papers that could be cited for “${esc(data.claim)}”. Read the sentences: a paper on the
    same topic is not always evidence for the claim.</p>`;
  html += `<h3>In this project</h3>`;
  html += (data.project || []).length ? data.project.map((p) => suggestedPaperHtml(p, "project")).join("")
    : `<p class="note">No matching sentence in the project's papers.</p>`;
  if (data.library) {
    html += `<h3>Elsewhere in your library</h3>`;
    html += data.library.length ? data.library.map((p) => suggestedPaperHtml(p, "library")).join("")
      : `<p class="note">Nothing close in the rest of the library.</p>`;
  }
  if ((data.not_indexed || []).length) {
    html += `<p class="note">${data.not_indexed.length} paper(s) are matched by shared words until their sentences are indexed.</p>`;
  }
  html += `<details class="pick-box" id="pick-box"><summary>Pick a paper by its title</summary>
    <input id="pick-filter" type="search" placeholder="Filter: words of the title, an author, a year" autocomplete="off">
    <div id="pick-list"><p class="note">Loading the project's papers…</p></div></details>`;
  html += `<div class="online-box"><button id="btn-online" title="Sends this sentence (without citation markers) to OpenAlex, Semantic Scholar and Crossref">Search the web</button>
    <p class="hint">Sends the sentence to OpenAlex, Semantic Scholar and Crossref. Do not use it for text that must stay confidential.</p>
    <div id="online-results"></div></div>`;
  return html;
}

const SOURCE_NAMES = { openalex: "OpenAlex", semantic_scholar: "Semantic Scholar", crossref: "Crossref", arxiv: "arXiv" };

/** HTML of a /suggest-citations/online answer; ``candidates`` receives the raw results (for "Add to library"). */
export function renderOnline(data, candidates) {
  const res = data.results || [];
  const slow = (data.slow || []).length
    ? `<p class="note">No answer in time from ${esc(data.slow.join(", "))} (busy or rate-limited); try again later.</p>` : "";
  const failed = Object.entries(data.failed || {}).map(([k, why]) =>
    `<p class="note bad">Not searched: ${esc(SOURCE_NAMES[k] || k)} (${esc(why)}).</p>`).join("");
  if (!res.length) return `<p class="note">Nothing found online.</p>` + failed + slow;
  return failed + slow + res.map((c) => {
    candidates.push(c.candidate || c);
    const i = candidates.length - 1;
    const meta = [c.authors, c.year, c.venue].filter(Boolean).join(", ");
    const link = c.doi ? `https://doi.org/${c.doi}` : c.url;
    return `<div class="paper"><div class="title">${c.in_library ? '<span class="cited">in library</span> ' : ""}${esc(c.title)}` +
      `${meta ? ` <span class="meta">(${esc(meta)})</span>` : ""}</div>` +
      (c.abstract ? `<details><summary>Abstract</summary><p class="passage">${esc(c.abstract)}</p></details>` : "") +
      `<div class="foot">${c.citation_count != null ? `<span class="badge">cited ${esc(c.citation_count)}×</span>` : ""}` +
      `<button class="link" data-copy="${esc(c.reference)}" title="${esc(c.reference)}">Copy reference</button>` +
      (link && /^https:\/\//.test(link) ? `<button class="link" data-open="${esc(link)}">Open</button>` : "") +
      (c.in_library && c.hash_id ? `<button class="link" data-add-project="${esc(c.hash_id)}">Add to project</button>`
        : c.downloadable ? `<button class="link" data-fetch="${i}" title="Downloads the open-access PDF into your library">Add to library</button>` : "") +
      `</div></div>`;
  }).join("");
}
