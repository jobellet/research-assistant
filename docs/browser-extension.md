# Chrome extension: check citations in Google Docs

The extension in [`browser_extension/`](../browser_extension) adds a side panel to Chrome
(or Edge, Brave, any Chromium browser). In a Google Doc, or any web page, you select a
claim and the panel shows the sentences of your project's papers that match it, with
the cited paper first. It can also audit every citation and DOI of a whole Google Doc.

It talks only to **your own research-assistant server on this computer**
(`http://127.0.0.1:8000` by default): your papers, the document's text and your
password go nowhere else (the password is sent in a request header, never in a URL;
the optional AI check and the DOI check are described below). The server must be running (`./launch.command`), and
the project needs papers (see [Zotero projects](zotero-projects.md)).

## Install (once)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose the `browser_extension` folder of this repository.
4. Pin the extension: puzzle-piece icon, then the pin next to *Research Assistant*.
5. Click its icon: the side panel opens **in this tab only** (other tabs show no panel; it comes back when
   you return to this tab, and each tab can have its own panel). In ⚙ Settings enter your server password
   (`SERVER_PASSWORD` in `.env`) and click **Save and connect**.

After a `git pull` that changes the extension, click the ↻ button of the extension
in `chrome://extensions`, then reload the Google Docs tab.

## Check a claim

1. Choose the **project** at the top of the panel. The project is remembered for
   each Google Doc.
2. In the document, **select** the sentence (or the part before a citation).
3. Press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>K</kbd>, or click **Check selection** in the panel.
   On other web pages (a journal article, a preprint), use the shortcut or right-click the
   selection and choose **Check this claim in my references**: Chrome lets an extension
   read such a page only right after one of these two actions.

The panel shows, for each cited part of the sentence, the best sentences of the cited
paper (with a **cited** badge), the page number (**PDF p. N** opens the PDF at that
page) and the best sentences of up to three other papers of the project. Citation
markers are read as in the app (`,12`, `[12]`, `\cite{key}`, `(Smith, 2001)`). In a
Google Doc, the document's own numbered reference list tells which paper each number
is (typed numbers `12. Author…` and Docs' automatic numbered lists both work).

**Check with AI** (shown when an AI provider is set up in the app) asks that provider
whether each sentence supports, partly supports, contradicts or is unrelated to the claim.

If the selection cannot be read, copy it (<kbd>⌘C</kbd> / <kbd>Ctrl+C</kbd>) and click
**Check copied text**, or paste it under *Type or paste a claim*. The clipboard is read
only when you click **Check copied text**.

**PDF p. N** downloads the PDF from your server and opens it at that page.

## Audit a whole Google Doc

Open the Doc and click **Audit all citations of this Doc**. The panel reads the
document's text and the server checks every citing sentence and every DOI of the
reference list (in Crossref), as described in
[Zotero projects § 5](zotero-projects.md#5-audit-all-citations-of-the-draft). This
takes a few minutes; one audit per project runs at a time. The result lists DOI problems, references that are not in the
project, references never cited, the evidence for each citation and possibly
missing citations. The report is also saved in the project (`citation_audit.json`).

**Retractions.** The DOI check also reports references that were retracted, withdrawn or carry an expression of
concern (Crossref, which includes the Retraction Watch database), and lists the references it could not check.
*Find a citation* and the preview of **Cite here** show the same warning. Only DOIs are sent.

## Cite here: insert a citation in the Doc

Every paper in the results (matching sentences, *Find a citation*) has **Cite here**. With the sentence still
the one you selected, it:

1. finds the sentence in the Doc and the place just after its final punctuation (also when the selection
   stops before the period, or a space precedes it);
2. puts the citation there as a superscript, merged with a citation already at that place;
3. if the paper is not in the Doc's numbered reference list yet (matched by DOI or title), adds its entry
   (Cell style, from Crossref);
4. renumbers every citation in order of first appearance and reorders the reference list to match (typed
   `12. ` numbers or an auto-numbered list; each entry keeps its formatting; references never cited stay at
   the end);
5. adds the paper to the project (BibTeX, reference list) and indexes its sentences; the project's graph is
   rebuilt the next time it is shown.

You see a preview first (number, renumbering, the new entry) and confirm with **Insert**. If the Doc changed
meanwhile, the edit is planned again on the new version. To undo: Docs › File › Version history. Superscript
numbers that follow a digit (`10³`) are never treated as citations.

**Renumber citations** (next to *Audit all citations*) does step 4 alone, for the whole Doc, for example after
you moved paragraphs around or typed citations by hand.

### One-time setup (about 10 minutes)

The extension edits the Doc through Google's Docs API with your Google account; it needs an OAuth client
of your own (free):

1. Open <https://console.cloud.google.com/>, signed in with the Google account that owns or edits your Docs,
   and create a project (for example *research-assistant-docs*).
2. *APIs & Services › Library*: search **Google Docs API** and click **Enable**.
3. *Google Auth Platform* (or *OAuth consent screen*): **Get started**; app name *Research Assistant*, your
   email as support and contact email; audience **External**; then under *Audience › Test users* add your
   Google account. (In *Testing* mode only test users can sign in, which is what you want.)
4. *Clients* › **Create client**: application type **Web application**; under *Authorized redirect URIs* add
   the address shown in the extension's ⚙ Settings, which is
   `https://lipphjhjiklgblnnfgneklicocidjcak.chromiumapp.org/` for this extension (its ID is fixed by the `key`
   in `manifest.json`). **Create**, and copy the **Client ID**.
5. In the extension's ⚙ Settings paste it into *Google OAuth client ID* and click **Save and connect**. The first
   **Cite here** opens Google's sign-in window ("Google hasn't verified this app": *Continue*, since it is your
   own app) and asks to let the app see and edit your Google Docs.

The access token stays in this browser's session storage and goes only to Google; the research-assistant server
never sees it.

## Find a citation for a sentence

For a sentence that has no citation yet (or a "[ref]" placeholder): select it and click **Find a citation**,
press <kbd>Alt</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd>, or right-click it and choose *Find a citation for this sentence*.

Each paper is one line (title, authors, year, best similarity) with **Cite here**; click the ▸ triangle to see
its matching sentences. The same folding applies to *Check selection*.

1. **In this project**: the project's papers whose sentences match best, with the page in the PDF.
2. **Elsewhere in your library**: the papers of your whole library closest by meaning, with their best
   sentences (shared-word matches until a paper's sentences are indexed). **Add to project** adds the paper to the
   project and its BibTeX file, and indexes its sentences.
3. **Pick a paper by its title**: when the search misses the paper you have in mind, open this list of all
   the project's papers (alphabetical) and filter it by words of the title, an author or a year; with 3 letters
   or more it also searches the rest of your library. Each paper has **Cite here**.
4. **Search the web** (only when you click it): OpenAlex, Semantic Scholar and Crossref. This sends the sentence,
   without its citation markers, to those services, so do not use it for text that must stay confidential. Sources
   that do not answer within 20 seconds (rate limits) are skipped and named. **Add to library** downloads an
   open-access PDF into your library.

Every paper has **Copy reference** (`Authors (year) Title. Journal. https://doi.org/…`) to paste into the
reference list. Missing years and journals are completed from the DOI in Crossref (only the DOI is sent).
If a web source refuses to answer (for example OpenAlex's daily limit), the panel says which one and why.
Read the sentences before citing: a paper on the same topic is not always evidence for the claim.

The same search is available to AI assistants through the MCP tool `find_citation` (local by default; `online`
must be asked for).

## Word limits (live)

Keep a part of the Doc (an abstract, a section, a cover letter paragraph) under a word limit:

1. Select the sentence **just before** the part and click **New from selection** in *Word limits*.
2. Select the sentence **just after** the part and click **Set end**. Only the words between the two
   sentences are counted. (Or select the whole part at once and click *New from selection*: its first and
   last sentences are then counted too; the *count these two sentences* box switches between the two.)
3. Type the limit next to the ring.

The ring fills as the part grows and closes at 100 %; above the limit it turns red and says how many words
are too many. While the panel is open the Doc is re-read every 3 seconds, so the count follows what you type
(Google Docs needs a second or two to save). You can keep several limits per Doc, rename them, and they are
remembered in this browser for that Doc. A word is anything between spaces that contains a letter or a digit,
as in Google Docs' own count (citation numbers glued to a word do not add words). If you edit one of the two
bounding sentences, it is still found by its first or last six words; if it is deleted, the panel says so and
you set the limit again.

The same count is available to AI assistants through the MCP tool `word_count`.

## How it works, and what it can access

- Google Docs draws its text on a canvas, so the selection is not visible to web
  extensions. When you ask for a check, the extension tells the Docs editor to *copy*
  the selection and reads the text from that copy event. As with <kbd>Ctrl+C</kbd>, the
  selection is also left in your clipboard.
- For the document's text, the extension asks the Docs page to fetch the Doc's simple
  HTML version (`/mobilebasic`, with your own Google session) and converts it to text
  in the panel. It only does this when you check a claim or start an audit in that Doc,
  and it uses the Google account the Doc is open in (`/u/1/` links included).
- Permissions: `sidePanel`, `storage` (server address and password, kept in this
  browser only), `scripting` and `activeTab` (read the selection of the tab you are
  using), `contextMenus`, `clipboardWrite` (to ask Google Docs to copy the selection),
  `clipboardRead` (only for *Check copied text*), and access
  to `docs.google.com`, `127.0.0.1` and `localhost`. The extension rejects any server
  that is not on this computer.

## Troubleshooting

| Symptom | Fix |
|---|---|
| "Cannot reach the research-assistant server" | start the server (`./launch.command`); check the address in ⚙ Settings |
| "Wrong or missing password" | enter `SERVER_PASSWORD` from `.env` in ⚙ Settings |
| "has no papers yet" | link a Zotero collection to the project in the app (REFERENCES) |
| Numbers like `,12` are not linked to papers | the Doc needs a numbered reference list (`12. Author… https://doi.org/…`) after a *References* heading |
| The shortcut does nothing | set or change it in `chrome://extensions/shortcuts` |
| Google Docs did not hand over the selection | copy it (⌘C / Ctrl+C) and click **Check copied text** |
