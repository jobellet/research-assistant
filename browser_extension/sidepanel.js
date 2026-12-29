import { DEFAULT_SERVER, VERDICT, api, countBetween, renderPickList, retractionHtml, docIdFromUrl, docMobilePathFromUrl, esc, htmlToText,
  looksLikeDocHtml, normalizeServer, renderAudit, renderEvidence, renderOnline, renderSuggestions, ringSvg, splitSentences }
  from "./lib.js";
import { paragraphs, pickBody, planCitation, planRenumber, toRequests } from "./docs_edit.js";
import { batchUpdate, forgetGoogleToken, getDocument, googleToken, redirectUri } from "./google.js";

const $ = (id) => document.getElementById(id);
const st = { server: DEFAULT_SERVER, token: "", project: "", groups: [], groupsProject: "", seq: 0,
  aiEnabled: false, docCache: { key: null, text: null, at: 0 }, auditTimer: null, findText: "", findProject: "",
  candidates: [] };

function status(msg, bad = false) {
  $("status").textContent = msg || "";
  $("status").classList.toggle("bad", !!bad);
}
const call = (path, opts) => api(st.server, st.token, path, opts);
const P = () => encodeURIComponent(st.project);

// The tab this panel was opened in (the panel only shows in that tab).
const OWN_TAB = Number(new URLSearchParams(location.search).get("tab")) || null;

async function activeTab() {
  if (OWN_TAB != null) return chrome.tabs.get(OWN_TAB).catch(() => null);
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

// ------------------------------------------------------------------ settings and projects
async function loadSettings() {
  const s = await chrome.storage.local.get(["server", "token", "docProjects", "lastProject", "googleClientId"]);
  st.googleClientId = s.googleClientId || "";
  $("gclient").value = st.googleClientId;
  try { $("redirect-uri").textContent = redirectUri(); } catch (e) { /* no identity API */ }
  st.server = s.server || DEFAULT_SERVER;
  st.token = s.token || "";
  st.docProjects = s.docProjects || {};
  st.lastProject = s.lastProject || "";
  $("server").value = st.server;
  $("password").value = st.token;
}

async function saveSettings() {
  try {
    st.server = normalizeServer($("server").value);
  } catch (e) { status(e.message, true); return; }
  st.token = $("password").value;
  const gid = $("gclient").value.trim();
  if (gid !== st.googleClientId) await forgetGoogleToken();
  st.googleClientId = gid;
  await chrome.storage.local.set({ server: st.server, token: st.token, googleClientId: gid });
  $("settings").hidden = true;
  $("btn-settings").setAttribute("aria-expanded", "false");
  await loadProjects();
}

async function loadProjects() {
  if (!st.token) {
    $("settings").hidden = false;
    status("Enter the password of your research-assistant server (SERVER_PASSWORD).");
    return;
  }
  try {
    const { projects } = await call("/api/projects");
    const tab = await activeTab();
    const docId = tab && docIdFromUrl(tab.url);
    const wanted = (docId && st.docProjects[docId]) || st.lastProject;
    if (!projects.length) {
      $("project").innerHTML = '<option value="" disabled selected>No project</option>';
      st.project = "";
      status("No project yet: create one in the research-assistant app, then reopen this panel.", true);
      return;
    }
    $("project").innerHTML = projects.map((p) => `<option value="${esc(p)}">${esc(p)}</option>`).join("");
    st.project = projects.includes(wanted) ? wanted : projects[0] || "";
    $("project").value = st.project;
    status(`Connected to ${st.server}.`);
    try { st.aiEnabled = !!(await call("/api/ai/settings")).enabled; } catch (e) { st.aiEnabled = false; }
    await showProjectInfo();
  } catch (e) {
    status(e.message, true);
    if (/password/i.test(e.message)) $("settings").hidden = false;
  }
}

async function showProjectInfo() {
  if (!st.project) return;
  try {
    const r = await call(`/api/projects/${P()}/refs`);
    const n = (r.papers || []).length;
    const z = r.zotero ? ` · Zotero: ${r.zotero.collection_name}` : "";
    status(n ? `${n} paper(s) in “${st.project}”${z}.` : `“${st.project}” has no papers yet: link a Zotero collection in the app.`, !n);
  } catch (e) { status(e.message, true); }
}

async function chooseProject() {
  if ($("project").value !== st.project) {
    st.seq++;                                   // results of the previous project are dropped
    clearInterval(st.auditTimer);
  }
  st.project = $("project").value;
  const tab = await activeTab();
  const docId = tab && docIdFromUrl(tab.url);
  if (docId) st.docProjects[docId] = st.project;     // remember the project of each Doc
  await chrome.storage.local.set({ docProjects: st.docProjects, lastProject: st.project });
  await showProjectInfo();
}

// ------------------------------------------------------------------ Google Doc text
/** Plain text of the Google Doc open in ``tab`` (Docs' own text export, with your session). */
async function docText(tab, maxAgeMs = 60000) {
  const path = docMobilePathFromUrl(tab && tab.url);
  if (!path) return null;
  if (st.docCache.key === path && Date.now() - st.docCache.at < maxAgeMs) return st.docCache.text;
  // The page fetches its own 'mobilebasic' HTML (same origin, your session); the text is
  // extracted here. (The .txt export redirects to another domain the page cannot read.)
  const [r] = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (path) => {
      const res = await fetch(path, { credentials: "include" });
      if (!res.ok) return { error: res.status };
      return { html: await res.text() };
    },
    args: [path],
  });
  const out = r && r.result;
  if (!out || out.error) throw new Error(`Could not read the document (Google Docs answered ${out ? out.error : "nothing"}).`);
  if (!looksLikeDocHtml(out.html)) throw new Error("Google Docs did not return the document (is this account allowed to open it?).");
  const text = htmlToText(out.html);
  st.docCache = { key: path, text, at: Date.now() };
  return text;
}

// ------------------------------------------------------------------ clipboard
async function readClipboard() {
  try {
    const t = await navigator.clipboard.readText();
    if (t) return t;
  } catch (e) { /* not focused: try the old way */ }
  const ta = document.createElement("textarea");
  ta.style.position = "fixed"; ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  let ok = false;
  try { ok = document.execCommand("paste"); } catch (e) { ok = false; }
  const t = ta.value;
  ta.remove();
  return ok ? t : "";
}

// ------------------------------------------------------------------ checking a claim
function noProjectMessage() {
  return $("project").options.length && $("project").value ? "Choose a project."
    : "No project yet: create one in the research-assistant app, then reopen this panel.";
}

async function checkClaim(text, tabId = null) {
  st.selection = text || "";
  text = (text || "").replace(/\s+/g, " ").trim();
  if (!text) { status("Nothing selected.", true); return; }
  if (!st.project) { status(noProjectMessage(), true); return; }
  if (text.length > 5000) { status("Select a shorter passage (at most 5000 characters).", true); return; }
  const seq = ++st.seq;
  st.findProject = st.project;
  clearInterval(st.auditTimer);
  $("results-head").hidden = false;
  $("results-title").textContent = "Matching sentences";
  $("btn-judge").hidden = true;
  $("results").innerHTML = `<p class="note">Checking “${esc(text.slice(0, 200))}”…</p>`;
  const body = { text, per_paper: 3, top_k: 10 };
  const project = st.project;
  const tab = tabId != null ? await chrome.tabs.get(tabId).catch(() => null) : await activeTab();
  try {
    const doc = await docText(tab);
    if (doc) body.document_text = doc;          // its numbered reference list identifies the cited papers
  } catch (e) { /* the claim is still checked; numbered citations stay unresolved */ }
  try {
    const data = await call(`/api/projects/${encodeURIComponent(project)}/evidence`, { method: "POST", body });
    if (seq !== st.seq) return;
    st.groups = [];
    st.groupsProject = project;
    $("results").innerHTML = `<p class="note">${esc(data.claim)}</p>` + renderEvidence(data, st.groups);
    $("btn-judge").hidden = !st.aiEnabled;
    $("btn-judge").disabled = false;
    $("btn-judge").textContent = "Check with AI";
    status(data.numbered_references ? `Citations read from the document's ${data.numbered_references} numbered references.`
      : "");
  } catch (e) {
    if (seq === st.seq) $("results").innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
  }
}

async function checkSelection() {
  const tab = await activeTab();
  if (!tab) return;
  status("Reading the selection…");
  try {
    const r = await chrome.runtime.sendMessage({ type: "grab-selection", tabId: tab.id });
    await usePending({ ...(r || {}), tabId: tab.id });
  } catch (e) {
    status(String((e && e.message) || e), true);
  }
}

async function usePending(r) {
  if (!r) return;
  if (r.error) { status(r.error, true); return; }
  if (r.text) { await (r.action === "find" ? findCitation(r.text) : checkClaim(r.text, r.tabId)); return; }
  status(r.docs ? "Nothing selected, or Google Docs did not hand over the selection: select the sentence, press ⌘C / Ctrl+C, then click “Check copied text”."
    : "Nothing selected in the page.", true);
}

async function checkClipboard() {
  const t = await readClipboard();
  if (!t) { status("The clipboard is empty, or Chrome refused to read it.", true); return; }
  await checkClaim(t);
}

async function judge() {
  const btn = $("btn-judge");
  btn.disabled = true;
  btn.textContent = "Checking…";
  const seq = st.seq;
  try {
    await Promise.all(st.groups.map(async (g, gi) => {
      if (!g.passages.length) return;
      const r = await call(`/api/projects/${encodeURIComponent(st.groupsProject)}/evidence/judge`, {
        method: "POST", body: { claim: g.claim, passages: g.passages.slice(0, 12) } });
      if (seq !== st.seq) return;
      (r.verdicts || []).forEach((v) => {
        const el = document.querySelector(`.passage[data-group="${gi}"][data-pass="${v.i}"] .verdict`);
        if (!el) return;
        const [label, cls] = VERDICT[v.verdict] || [v.verdict, "muted"];
        el.hidden = false;
        el.innerHTML = `<strong class="${cls}">${esc(label)}</strong> ${esc(v.reason)}`;
      });
    }));
    btn.textContent = "Checked ✓";
  } catch (e) {
    status(e.message, true);
    btn.textContent = "Check with AI";
    btn.disabled = false;
  }
}


// ------------------------------------------------------------------ find a citation
async function findCitation(text) {
  st.selection = text || "";
  text = (text || "").replace(/\s+/g, " ").trim();
  if (!text) { status("Nothing selected.", true); return; }
  if (!st.project) { status(noProjectMessage(), true); return; }
  if (text.length > 5000) { status("Select a shorter passage (at most 5000 characters).", true); return; }
  const seq = ++st.seq;
  clearInterval(st.auditTimer);
  st.findText = text;
  st.findProject = st.project;
  st.candidates = [];
  $("results-head").hidden = false;
  $("results-title").textContent = "Papers to cite";
  $("btn-judge").hidden = true;
  $("results").innerHTML = `<p class="note">Searching the project and the library for “${esc(text.slice(0, 200))}”…</p>`;
  try {
    const data = await call(`/api/projects/${encodeURIComponent(st.project)}/suggest-citations`, {
      method: "POST", body: { text, library: true } });
    if (seq !== st.seq) return;
    $("results").innerHTML = renderSuggestions(data);
    st.pick = { project: null, library: undefined, loadingLib: false };
    status("");
  } catch (e) {
    if (seq === st.seq) $("results").innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
  }
}

async function findOnline(btn) {
  const seq = st.seq;
  btn.disabled = true;
  btn.textContent = "Searching the web…";
  try {
    const data = await call(`/api/projects/${encodeURIComponent(st.findProject)}/suggest-citations/online`, {
      method: "POST", body: { text: st.findText, limit: 10 } });
    if (seq !== st.seq) return;
    $("online-results").innerHTML = renderOnline(data, st.candidates);
    btn.textContent = "Searched the web ✓";
  } catch (e) {
    if (seq !== st.seq) return;
    $("online-results").innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
    btn.textContent = "Search the web";
    btn.disabled = false;
  }
}

async function findSelection() {
  const tab = await activeTab();
  if (!tab) return;
  status("Reading the selection…");
  try {
    const r = await chrome.runtime.sendMessage({ type: "grab-selection", tabId: tab.id });
    await usePending({ ...(r || {}), tabId: tab.id, action: "find" });
  } catch (e) {
    status(String((e && e.message) || e), true);
  }
}


// ------------------------------------------------------------------ cite here (edits the Doc)
function docTabId(url) {
  try { return new URL(url).searchParams.get("tab") || null; } catch (e) { return null; }
}

async function readAndPlan(token, docId, tabUrl, paper) {
  const doc = await getDocument(token, docId);
  const { body, tabId } = pickBody(doc, docTabId(tabUrl));
  const plan = planCitation(paragraphs(body), st.selection, paper);
  return { doc, tabId, plan };
}

async function citeHere(btn) {
  const tab = await activeTab();
  const docId = docIdFromUrl(tab && tab.url);
  if (!docId) { status("Open the Google Doc in this tab.", true); return; }
  if (!st.selection) { status("Select the sentence in the Doc and check it first.", true); return; }
  const project = st.findProject || st.project;
  const hash = btn.dataset.cite;
  const box = document.getElementById("cite-preview") || document.createElement("div");
  box.id = "cite-preview";
  box.className = "cite-preview";
  $("results").prepend(box);
  box.innerHTML = `<p class="note">Preparing the citation of “${esc(btn.dataset.title)}”…</p>`;
  box.scrollIntoView({ block: "nearest" });
  try {
    const ref = await call(`/api/projects/${encodeURIComponent(project)}/cite`, {
      method: "POST", body: { hash_id: hash, dry_run: true } });
    const paper = { doi: ref.doi || btn.dataset.doi, title: ref.title || btn.dataset.title, reference: ref.reference };
    const token = await googleToken(st.googleClientId);
    let { doc, tabId, plan } = await readAndPlan(token, docId, tab.url, paper);
    const moves = plan.renumbered || plan.refsShifted
      ? `${plan.renumbered} other citation(s) and ${plan.refsShifted} reference(s) renumbered (order of first appearance).`
      : "Nothing else is renumbered.";
    const what = (plan.isNew ? `New reference <strong>${plan.number}</strong>. ` : `Reference <strong>${plan.number}</strong> of the list. `) + moves;
    const warning = ref.retraction
      ? `<p class="note bad">${retractionHtml(ref.retraction)}: read the notice before citing this paper.</p>`
      : ref.retraction_checked ? "" : `<p class="hint">Retraction not checked (no DOI, or Crossref did not answer).</p>`;
    box.innerHTML = `<h3>Cite here</h3>${warning}<p class="note">After “…${esc(plan.after.slice(-50))}” insert <strong>${esc(plan.label)}</strong>.
      ${what}</p>${plan.isNew ? `<p class="ref">${esc(plan.number)}. ${esc(ref.reference)}</p>` : ""}
      <p class="hint">The paper is also added to the project “${esc(project)}” and its sentences are indexed.
      To undo: Docs › File › Version history.</p>
      <div class="row gap"><button class="primary" id="cite-apply">Insert</button><button id="cite-cancel">Cancel</button></div>`;
    await new Promise((resolve) => {
      box.querySelector("#cite-cancel").onclick = () => { box.remove(); resolve(); };
      box.querySelector("#cite-apply").onclick = async (ev) => {
        ev.target.disabled = true;
        ev.target.textContent = "Inserting…";
        try {
          try {
            await batchUpdate(token, docId, toRequests(plan, tabId), doc.revisionId);
          } catch (e) {
            if (e.status !== 400) throw e;
            ({ doc, tabId, plan } = await readAndPlan(token, docId, tab.url, paper));   // the Doc changed: plan again
            await batchUpdate(token, docId, toRequests(plan, tabId), doc.revisionId);
          }
          const added = await call(`/api/projects/${encodeURIComponent(project)}/cite`, { method: "POST", body: { hash_id: hash } });
          box.innerHTML = `<p class="note">✓ Inserted <strong>${esc(plan.label)}</strong>` +
            (plan.isNew ? ` and reference ${esc(plan.number)}` : "") +
            (plan.renumbered || plan.refsShifted ? `; ${plan.renumbered} citation(s) and ${plan.refsShifted} reference(s) renumbered` : "") +
            `. ${added.status === "added" ? "Added to the project; its sentences are being indexed." : "Already in the project."}</p>`;
          st.docCache = { key: null, text: null, at: 0 };
        } catch (e) {
          box.innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
        }
        resolve();
      };
    });
  } catch (e) {
    box.innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
  }
}

async function renumberDoc() {
  const tab = await activeTab();
  const docId = docIdFromUrl(tab && tab.url);
  if (!docId) { status("Open the Google Doc in this tab.", true); return; }
  try {
    status("Reading the Doc…");
    const token = await googleToken(st.googleClientId);
    for (let attempt = 0; attempt < 2; attempt++) {
      const doc = await getDocument(token, docId);
      const { body, tabId } = pickBody(doc, docTabId(tab.url));
      const plan = planRenumber(paragraphs(body));
      const uncited = plan.uncited.length ? ` Never cited: reference(s) ${plan.uncited.join(", ")} (left at the end).` : "";
      if (!plan.edits.length) { status("The citations are already numbered in order of first appearance." + uncited); return; }
      if (attempt === 0) {
        const btn = $("btn-renumber");
        if (!btn.dataset.armed) {
          btn.dataset.armed = "1";
          btn.textContent = "Confirm renumbering";
          setTimeout(() => { delete btn.dataset.armed; btn.textContent = "Renumber citations"; }, 15000);
          status(`${plan.renumbered} citation(s) and ${plan.refsShifted} reference(s) would be renumbered.${uncited} Click “Confirm renumbering” to edit the Doc.`);
          return;
        }
        delete btn.dataset.armed;
        btn.textContent = "Renumber citations";
      }
      try {
        await batchUpdate(token, docId, toRequests(plan, tabId), doc.revisionId);
      } catch (e) {
        if (e.status === 400 && attempt === 0) continue;       // the Doc changed meanwhile: read it again
        throw e;
      }
      st.docCache = { key: null, text: null, at: 0 };
      status(`✓ ${plan.renumbered} citation(s) and ${plan.refsShifted} reference(s) renumbered.${uncited} To undo: File › Version history.`);
      return;
    }
  } catch (e) {
    status(e.message, true);
  }
}

// ------------------------------------------------------------------ audit of the whole Doc
async function auditDoc() {
  const tab = await activeTab();
  if (!docIdFromUrl(tab && tab.url)) { status("Open the Google Doc to audit in this tab.", true); return; }
  if (!st.project) { status(noProjectMessage(), true); return; }
  const seq = ++st.seq;
  clearInterval(st.auditTimer);
  const proj = encodeURIComponent(st.project);
  let timer = null;
  $("btn-judge").hidden = true;
  $("results-head").hidden = false;
  $("results-title").textContent = "Citation audit";
  $("results").innerHTML = `<p class="note">Reading the document…</p>`;
  try {
    const text = await docText(tab, 0);
    const title = (tab.title || "").replace(/ - Google (Docs|Documents)$/i, "");
    await call(`/api/projects/${proj}/citation-audit`, { method: "POST", body: { text, source: title } });
    const poll = async () => {
      if (seq !== st.seq) { clearInterval(timer); return; }
      const r = await call(`/api/projects/${proj}/citation-audit`);
      if (seq !== st.seq) { clearInterval(timer); return; }
      const job = r.job || {};
      if (job.running) {
        $("results").innerHTML = `<p class="note">Auditing… ${esc(job.done || 0)}/${esc(job.total || "?")} ` +
          `(DOIs are checked in Crossref; this takes a few minutes).</p>`;
        return;
      }
      clearInterval(timer);
      if (job.error) throw new Error(job.error);
      $("results").innerHTML = r.report ? renderAudit(r.report) : `<p class="note bad">No report.</p>`;
    };
    timer = st.auditTimer = setInterval(() => poll().catch((e) => {
      clearInterval(timer);
      if (seq === st.seq) $("results").innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
    }), 4000);
    await poll();
  } catch (e) {
    clearInterval(timer);
    if (seq === st.seq) $("results").innerHTML = `<p class="note bad">${esc(e.message)}</p>`;
  }
}

// ------------------------------------------------------------------ pick a paper by its title
async function pickRender() {
  const list = $("pick-list");
  if (!list || !st.pick) return;
  const q = ($("pick-filter") || {}).value || "";
  if (!st.pick.project) {
    const r = await call(`/api/library?project=${encodeURIComponent(st.findProject || st.project)}`);
    st.pick.project = r.papers || [];
  }
  if (q.trim().length >= 3 && st.pick.library === undefined && !st.pick.loadingLib) {
    st.pick.loadingLib = true;
    list.innerHTML = renderPickList(st.pick.project, undefined, q) + `<p class="note">Searching the library…</p>`;
    try { st.pick.library = (await call("/api/library")).papers || []; } finally { st.pick.loadingLib = false; }
  }
  if ($("pick-list")) $("pick-list").innerHTML = renderPickList(st.pick.project, st.pick.library, q);
}

$("results").addEventListener("toggle", (e) => {
  if (e.target.id === "pick-box" && e.target.open) {
    pickRender().catch((err) => { $("pick-list").innerHTML = `<p class="note bad">${esc(err.message)}</p>`; });
    setTimeout(() => $("pick-filter") && $("pick-filter").focus(), 0);
  }
}, true);
let pickTimer = null;
$("results").addEventListener("input", (e) => {
  if (e.target.id !== "pick-filter") return;
  clearTimeout(pickTimer);
  pickTimer = setTimeout(() => pickRender().catch((err) => { $("pick-list").innerHTML = `<p class="note bad">${esc(err.message)}</p>`; }), 200);
});

// ------------------------------------------------------------------ result buttons
$("results").addEventListener("click", async (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  if (b.dataset.pdf) {
    // Fetched with the password in a header, then opened from memory: the password never
    // appears in a URL (history, sync, server log).
    try {
      const res = await fetch(`${st.server}/api/pdf/${encodeURIComponent(b.dataset.pdf)}`,
        { headers: { "x-auth-token": st.token } });
      if (!res.ok) throw new Error(`The server could not send the PDF (${res.status}).`);
      const url = URL.createObjectURL(await res.blob());
      chrome.tabs.create({ url: `${url}#page=${encodeURIComponent(b.dataset.page)}` });
      setTimeout(() => URL.revokeObjectURL(url), 10 * 60 * 1000);
    } catch (err) { status(err.message, true); }
  } else if (b.dataset.copy) {
    const label = b.dataset.label || (b.dataset.label = b.textContent);
    try { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied!"; } catch (err) { status("Copy failed.", true); }
    setTimeout(() => { b.textContent = label; }, 1200);
  } else if (b.dataset.cite) {
    await citeHere(b);
  } else if (b.id === "btn-online") {
    await findOnline(b);
  } else if (b.dataset.open) {
    if (/^https:\/\//.test(b.dataset.open)) chrome.tabs.create({ url: b.dataset.open });
  } else if (b.dataset.addProject) {
    b.disabled = true;
    try {
      const r = await call(`/api/projects/${encodeURIComponent(st.findProject || st.project)}/papers`, {
        method: "POST", body: { hash_id: b.dataset.addProject } });
      b.textContent = r.status === "added" ? `Added (${r.bib_key})` : "Already in the project";
    } catch (err) { status(err.message, true); b.disabled = false; }
  } else if (b.dataset.fetch) {
    const c = st.candidates[Number(b.dataset.fetch)];
    if (!c) return;
    b.disabled = true;
    b.textContent = "Downloading…";
    try {
      const r = await call("/api/discover/fetch", { method: "POST", body: { candidate: c, process: true } });
      b.textContent = { downloaded: "Downloaded: in the library after processing", in_library: "Already in the library",
        exists: "Already downloaded", no_pdf: "No open-access PDF", failed: "Download failed" }[r.status] || "Done";
      if (r.status === "no_pdf" || r.status === "failed") b.classList.add("bad");
    } catch (err) { status(err.message, true); b.textContent = "Add to library"; b.disabled = false; }
  }
});


// ------------------------------------------------------------------ word limits
// Counters are kept per Google Doc in this browser (chrome.storage.local): two bounding
// sentences, a limit, and whether the two sentences count. The Doc text is re-read every few
// seconds while the panel is visible, so the rings follow what you type.
const WL_POLL_MS = 3000;
const wl = { docId: null, items: [], pendingStart: null, busy: false, timer: null };
const short = (s, n = 70) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

async function wlLoad() {
  const tab = await activeTab();
  const docId = docIdFromUrl(tab && tab.url);
  if (docId === wl.docId && wl.loaded) return;
  wl.docId = docId;
  wl.loaded = true;
  wl.pendingStart = null;
  const { wordLimits = {} } = await chrome.storage.local.get("wordLimits");
  wl.items = (docId && wordLimits[docId]) || [];
  wlRender();
  wlUpdate(true);
}

async function wlSave() {
  if (!wl.docId) return;
  const { wordLimits = {} } = await chrome.storage.local.get("wordLimits");
  if (wl.items.length) wordLimits[wl.docId] = wl.items; else delete wordLimits[wl.docId];
  await chrome.storage.local.set({ wordLimits });
}

function wlRender() {
  $("btn-wl-add").disabled = !wl.docId;
  $("wl-pending").hidden = !wl.pendingStart;
  if (wl.pendingStart) $("wl-pending-start").textContent = short(wl.pendingStart, 120);
  $("wl-hint").hidden = !!wl.items.length && !wl.pendingStart;
  if (!wl.docId) { $("wl-list").innerHTML = `<p class="note">Open a Google Doc in this tab to set word limits.</p>`; return; }
  $("wl-list").innerHTML = wl.items.map((it) => `<div class="wl" data-id="${esc(it.id)}">
      <div class="wl-ring">${ringSvg(null, false)}</div>
      <div>
        <input class="wl-name" data-field="name" value="${esc(it.name)}" aria-label="Name of this part" />
        <div class="wl-count" aria-live="polite">…</div>
        <div class="wl-anchors" title="${esc(it.start)}
…
${esc(it.end)}">${it.inclusive ? "from" : "after"} “${esc(short(it.start, 50))}”
          ${it.inclusive ? "to" : "until"} “${esc(short(it.end, 50))}”</div>
        <div class="wl-controls">
          <label>Limit <input type="number" min="1" step="1" data-field="limit" value="${esc(it.limit)}" /></label>
          <label><input type="checkbox" data-field="inclusive" ${it.inclusive ? "checked" : ""} /> count these two sentences</label>
          <button class="link" data-wl-remove="${esc(it.id)}" title="Remove this word limit">Remove</button>
        </div>
      </div></div>`).join("");
}

function wlShow(el, r, limit) {
  const svg = el.querySelector(".ring");
  const count = el.querySelector(".wl-count");
  if (r.words == null) {
    count.textContent = r.error || "Not found.";
    count.className = "wl-count over";
    svg.querySelector("text").textContent = "?";
    return;
  }
  const over = !!r.over;
  const fill = svg.querySelector(".fill");
  const c = Number(fill.getAttribute("stroke-dasharray"));
  const p = Math.max(0, Math.min(100, r.percent || 0));
  fill.setAttribute("stroke-dashoffset", (c * (1 - p / 100)).toFixed(2));
  svg.classList.toggle("over", over);
  svg.querySelector("text").textContent = r.percent == null ? "–" : `${Math.round(r.percent)}%`;
  svg.setAttribute("aria-label", `${r.words} of ${limit} words`);
  count.className = "wl-count" + (over ? " over" : "");
  count.textContent = `${r.words} / ${limit} words · ` + (over ? `${-r.remaining} too many` : `${r.remaining} left`) +
    (r.approximate ? " · a bounding sentence was edited (found by its first or last words)" : "");
}

async function wlUpdate(force = false) {
  if (!wl.items.length || wl.busy) return;
  if (!force && document.visibilityState !== "visible") return;
  const tab = await activeTab();
  if (!tab || docIdFromUrl(tab.url) !== wl.docId) return;
  wl.busy = true;
  try {
    const text = await docText(tab, WL_POLL_MS - 500);
    wl.items.forEach((it) => {
      const el = $("wl-list").querySelector(`.wl[data-id="${CSS.escape(it.id)}"]`);
      if (el) wlShow(el, countBetween(text, it.start, it.end, it.limit, it.inclusive), it.limit);
    });
  } catch (e) {
    $("wl-list").querySelectorAll(".wl-count").forEach((c) => { c.textContent = e.message; c.className = "wl-count over"; });
  } finally {
    wl.busy = false;
  }
}

async function grabText() {
  const tab = await activeTab();
  if (!tab) return "";
  const r = await chrome.runtime.sendMessage({ type: "grab-selection", tabId: tab.id }).catch((e) => ({ error: e.message }));
  if (r && r.error) { status(r.error, true); return ""; }
  if (!r || !r.text) { status("Nothing selected in the document.", true); return ""; }
  return r.text;
}

async function wlAddFromSelection() {
  await wlLoad();
  const text = await grabText();
  if (!text) return;
  const sentences = splitSentences(text);
  if (sentences.length >= 2) {          // the whole part was selected: count it, first and last sentences included
    await wlAdd(sentences[0], sentences[sentences.length - 1], true);
  } else {
    wl.pendingStart = sentences[0] || text.trim();
    wlRender();
    wlUpdate(true);
    status("Now select the sentence after the part and click “Set end”.");
  }
}

async function wlSetEnd() {
  const text = await grabText();
  if (!text || !wl.pendingStart) return;
  const sentences = splitSentences(text);
  await wlAdd(wl.pendingStart, sentences[0] || text.trim(), false);
}

async function wlAdd(start, end, inclusive) {
  const last = wl.items[wl.items.length - 1];
  wl.items.push({ id: String(Date.now()), name: `Part ${wl.items.length + 1}`, start, end, inclusive,
    limit: (last && last.limit) || 250 });
  wl.pendingStart = null;
  await wlSave();
  wlRender();
  status("Word limit added: set the limit next to the ring.");
  await wlUpdate(true);
}

$("wl-list").addEventListener("change", async (e) => {
  const row = e.target.closest(".wl");
  const it = row && wl.items.find((x) => x.id === row.dataset.id);
  if (!it) return;
  const f = e.target.dataset.field;
  if (f === "limit") it.limit = Math.max(1, parseInt(e.target.value, 10) || it.limit);
  else if (f === "inclusive") it.inclusive = e.target.checked;
  else if (f === "name") it.name = e.target.value.trim() || it.name;
  await wlSave();
  if (f === "inclusive") wlRender();
  await wlUpdate(true);
});
$("wl-list").addEventListener("click", async (e) => {
  const id = e.target.dataset && e.target.dataset.wlRemove;
  if (!id) return;
  wl.items = wl.items.filter((x) => x.id !== id);
  await wlSave();
  wlRender();
  wlUpdate(true);
});
$("btn-wl-add").addEventListener("click", wlAddFromSelection);
$("btn-wl-end").addEventListener("click", wlSetEnd);
$("btn-wl-cancel").addEventListener("click", () => { wl.pendingStart = null; wlRender(); status(""); });
document.addEventListener("visibilitychange", () => wlUpdate());
wl.timer = setInterval(() => wlUpdate(), WL_POLL_MS);

// ------------------------------------------------------------------ wiring
async function refreshDocHint() {
  const tab = await activeTab();
  $("docs-hint").hidden = !docIdFromUrl(tab && tab.url);
  $("btn-audit").disabled = !docIdFromUrl(tab && tab.url);
  $("btn-renumber").disabled = !docIdFromUrl(tab && tab.url);
}

$("btn-settings").addEventListener("click", () => {
  const open = $("settings").hidden;
  $("settings").hidden = !open;
  $("btn-settings").setAttribute("aria-expanded", String(open));
});
$("btn-save").addEventListener("click", saveSettings);
$("project").addEventListener("change", chooseProject);
$("btn-selection").addEventListener("click", checkSelection);
$("btn-renumber").addEventListener("click", renumberDoc);
$("btn-clipboard").addEventListener("click", checkClipboard);
$("btn-find").addEventListener("click", findSelection);
$("btn-check").addEventListener("click", () => checkClaim($("claim").value));
$("btn-audit").addEventListener("click", auditDoc);
$("btn-judge").addEventListener("click", judge);
chrome.tabs.onActivated.addListener(() => { if (OWN_TAB == null) { refreshDocHint(); loadProjects(); wlLoad(); } });
chrome.tabs.onUpdated.addListener((id, info) => {
  if (info.url && (OWN_TAB == null || id === OWN_TAB)) { refreshDocHint(); wl.loaded = false; wlLoad(); }
});

// The keyboard shortcut and the right-click menu hand the selection over through session storage.
const ready = (async () => {
  await loadSettings();
  await refreshDocHint();
  await wlLoad();
  await loadProjects();
})();

/** Handle a selection handed over by the shortcut or the menu, if it comes from this panel's tab. */
async function takePending(p) {
  if (!p || Date.now() - p.ts > 15000) return;
  if (OWN_TAB != null) {
    if (p.tabId !== OWN_TAB) return;               // the panel of that other tab takes it
  } else {
    const [tab, win] = await Promise.all([chrome.tabs.get(p.tabId).catch(() => null), chrome.windows.getCurrent()]);
    if (!tab || tab.windowId !== win.id) return;
  }
  await chrome.storage.session.remove("pending");
  await ready;
  usePending(p);
}

chrome.storage.session.onChanged.addListener((changes) => {
  if (changes.pending && changes.pending.newValue) takePending(changes.pending.newValue);
});

ready.then(async () => {
  const { pending } = await chrome.storage.session.get("pending");
  takePending(pending);
});
