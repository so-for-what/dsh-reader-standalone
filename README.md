# @linxin666/dsh-client-ui-reader

English | [中文](README.zh.md)

> **Standalone since 2026-10-11.** This package no longer needs dsh to run. It
> ships its own HTTP server (`lib/server.js`), its own web UI (`web/`, served at
> `/`), and an MCP server (`lib/mcp.js`) so any agent host can drive it. dsh
> remains a supported host through a thin adapter (`src/adapter-dsh/`), with the
> same reader UI, the same routes, and the same state directory — see
> [docs/DEPLOY.md](docs/DEPLOY.md) for deployment, configuration, the HTTP API
> and the MCP tool list.

Research-library reader: a floating reader over a library's PDFs and markdown
notes. It lists what is there, renders PDFs with pdf.js in a continuous
scrolling view, supports in-place highlight / underline / text annotations
(including cross-page selections) written straight back into the PDF file, and
adds a document outline, full-text search, and one-click annotation export. It
renders `.md` files (reviews / notes) with a built-in lightweight renderer and
offers an AI sidebar (translate / explain / ask / template summarization), using
whatever model channel its host supplies (a dsh profile, or its own configured
list). Ask and template modes can target the selection, the current page, a page
range, or the full text.

## What it does

- Sidebar `Reader` entry (registered into the shell's `sidebar.footer.action` seat; the Tools panel carries a card for the same action).
- Directory tree over `library/` under the active session's workspace cwd.
- In-tree file management: each row's `···` menu moves / copies a file or
  directory into another library directory (a directory-tree picker chooses the
  destination), deletes it to the library recycle bin (`library/.trash/`), and
  permanently expunges trashed items (trash-only, so a mis-click can never
  destroy a formal document). A temporary (`tmp/`) file can be promoted into
  its own per-article `正式/` folder with one click, following the library
  layout convention (folder named after the file basename; the staging area's
  README is never promoted).
- Review index upkeep: a paper downloaded into `tmp/` is listed in
  `tmp/待读清单.md` (with its real title and source), and promoting it files it
  into `正式/评价.md` as one 价值总表 row plus one 详评 section (`待补`
  placeholders). Deleting an article folder drops its entry. An entry is
  identified by the `[title](./article-folder/)` link it carries — clickable,
  and why a hand-written row is adopted and relinked instead of duplicated.
  Any directory's `···` menu offers `Sync 评价.md` to reconcile on demand.
- pdf.js continuous-scroll rendering: pages lazy-load as they enter the
  viewport; previous / next and outline / search / note navigation scroll the
  target page into view.
- In-place annotations: selecting text (including across page boundaries)
  writes a highlight / underline / comment annotation directly into the PDF
  (single file, reversible via delete). A cross-page selection writes one mark
  per involved page and anchors comments to the starting page.
- Markdown viewing + editing: library `.md` files (e.g. review notes next to a
  paper) render with the shared MarkdownRenderer (GFM tables, fenced code,
  KaTeX math, images) and can be edited in place (source textarea, save writes
  back atomically); select rendered text to reuse the AI sidebar on the
  excerpt.
- AI sidebar: translate (zh/en), explain, ask, or template-summarize text,
  streaming answers through the DSH-configured LLM runtime (no extra keys).
  Ask and template modes can target the selection, the current page, a page
  range (for cross-page passages), or the full text. Generation can be stopped
  at any time; when a transient API error aborts the stream or you just want a
  rephrased answer, a "regenerate" button re-runs the exact last request (same
  question & scope) in place instead of appending the same question as a new
  chat round. When the selected model exposes configurable thinking levels, a
  **思考强度 (reasoning-effort) selector** appears next to the model picker (a
  "follow default" row plus each adapter effort).
- **Generation runs on the host (background jobs)**: ask, translate, template and
  summarize each keep their own last request and their own run state, so one
  mode never disables or overwrites another and several may run at once.
  Closing the AI panel, switching papers, or reloading the page does not
  interrupt a generation; reopening the panel re-attaches to it (including a run
  that already finished while it was closed), and the toolbar shows
  "generating in background: N". Because the run belongs to the host, the
  regenerate button no longer depends on the panel staying open — it is still
  there after reopening the paper, and still re-runs the exact last request.
- The choice is forwarded to
  the provider for every mode — translate, explain, ask, template and the
  note summarizer — replayed on regenerate, and remembered with the ask thread
  across dialog close / reload. Full-text / range extraction runs host-side
  with pdf.js, so the browser never parses whole documents. Every streamed
  answer renders as Markdown (tables and `$...$` / `$$...$$` formulas included)
  while the copy buttons keep the raw Markdown source. ASCII handwritten
  formulas the model occasionally emits (e.g. `x̂m k,j`) are upshifted to KaTeX
  automatically.
- Conversation persistence, **several sessions per paper**: every document keeps
  its own set of explain / ask conversations, so reading another paper never
  overwrites the one you built — and inside one paper a long survey thread can
  live next to a focused thread on a single equation. A session bar above the
  conversation switches / renames / creates / deletes them. Threads are stored
  long-term in `~/.dsh/storages/dsh-reader/chats-<hash>.json` (per workspace,
  surviving a browser-cache clear or a different browser) with a localStorage
  mirror so a reopen paints instantly; come back days later and keep asking
  follow-ups. A restored thread says "restored N earlier rounds".
- Collapsible toolbars: the ask input region (copy / reset + input), the
  single-shot output hint, and the "find papers" query/config area can each be
  collapsed / re-expanded (preference remembered across sessions). The
  conversation and candidate list then stretch to fill the dialog, and the
  dialog shrinks to its content height, freeing space for the core content.
- Region recognition (OCR): select text or drag a free box over any part of the
  PDF (formulas, tables, and text-less scans included, since these often cannot
  be text-selected) and a USTC vision model extracts it — formulas become
  LaTeX, general content / tables become Markdown — with one-click copy of the
  LaTeX / Markdown source. Reuses the DSH-configured USTC key (no extra
  credentials) and consumes real model quota per call.
- Built-in 8 one-click summarization templates (research paper): background /
  motivation / progress / method / experiment / contribution / limitation /
  insight, aligned with the deep-paper-reader reading dimensions.
- Survey templates: a “Survey” type switch at the top of the template grid adds
  9 review-oriented dimensions — background / scope / taxonomy / method lineage
  / comparison / trends / challenges & open problems / gap & your opportunity /
  takeaway — matching the field-map structure of surveys, reviews and tutorials.
- PDF outline panel: reads the document bookmarks — or auto-extracts section
  headings from font sizes when the PDF carries none — and jumps to each
  entry's page.
- Full-text search: matches a keyword against the whole document, lists
  per-page hits with context snippets, walks them with previous / next, and
  highlights the keyword on the page you jump to.
- Whole-library content search: a search box at the top of the library tree
  takes a description or a few keywords and finds matching articles across the
  whole `library/` (PDF full text + markdown notes), opening the article on
  its matching page. A persistent, per-workspace index
  (`~/.dsh/storages/dsh-reader/`) is built lazily and refreshed incrementally
  by mtime/size. Ranking blends keyword hits with a character cosine over each
  article's best page, plus an optional AI layer (on by default, toggle off in
  the panel) that builds one Chinese retrieval summary per article and
  reranks the candidates against your intent — which makes cross-language
  queries (Chinese description → English paper) work through the summaries.
  The AI layer costs real model quota; the local ranking is free.
- Reading progress & favourites: every readable file (pdf / md) carries a
  reading status — unread / reading / finished — plus a star, shown as row
  badges in the tree and adjustable from the row's “…” menu. The last-read PDF
  page is remembered per session (throttled write-back while you flip pages),
  and reopening a paper jumps straight back to where you left off. Records are
  isolated per workspace under `~/.dsh/storages/dsh-reader/`, so progress
  survives host restarts and workspace switches.
- Find papers into tmp/: a panel (header button) turns a research need into a
  ranked candidate list fetched from pluggable sources (today the arXiv API and
  Hugging Face Daily Papers), and YOU decide what gets downloaded: tick the
  candidates you want and the footer downloads exactly those into
  `library/tmp/` — **each paper is its own download**: several can be in flight
  at once, every card shows its own path the moment that file lands, one slow
  paper never blocks the rest, and the batch keeps going (as a host-side job)
  after the panel is closed or the page reloaded. Files follow the
  paper-inbox naming convention (`<short-title>-<arxiv-id>.pdf`). **Every card
  explains itself, not just scores:** a relevance score, a **strong / partial /
  weak fit verdict**, a Chinese **overview** of the paper (problem / method /
  result — enough to judge it without opening the PDF) and a **fit note** that
  names the concrete matches *and* mismatches against your need (empty phrases
  like “relevant to your topic” are banned by the prompt), plus the original
  English abstract behind a per-card expander (ticking a card expands it
  automatically). **Scores never appear or vanish on their own:** the old “every
  batch after the first has no explanation” symptom came from a **batch-index
  mismatch** — the prompt numbered candidates by their absolute offset (20, 21…)
  while the model renumbers each batch from 0, so only the first batch ever
  matched (the invented `50 - i` fallback hid it). Batches are now numbered from
  0 and matched adaptively, supplement rounds no longer pay twice for the same
  paper, and a genuinely unanswered batch is retried once, then dropped with a
  visible header warning (“N candidates got no model score”) — or fails the run
  with a Regenerate hint when nothing at all was scored. **Asking for a survey
  actually gets you surveys:** `survey / review / overview / tutorial / 综述` are
  recognised as a **publication type**, not a topic word, and become an arXiv
  **title filter** (`ti:survey OR ti:review OR …`) ANDed into every topic query —
  previously it was a peer of the topic in one big OR, i.e. “tactile OR anything
  containing survey”, measured at 10035 hits that only the ranker could sift.
  The same phrases now return 18 real surveys, non-surveys are pushed below 40 so
  they stop crowding the list, and a survey search widens its supplement window
  to three years (surveys are retrospective). Quality is
  enforced end to end: candidates the ranker scores at or below 30 are dropped,
  the HF Daily feed is coarse-filtered by the search phrases before any model
  spend, and the result header reports how many candidates were fetched /
  low-score-dropped / shown (with a warning when a source fails). Each search
  phrase becomes its own arXiv sub-topic query (force arrays / GelSight /
  e-skin / magnetic all get quota and results are merged de-duped), sources
  are interleaved round-robin so a crowded first source cannot starve the
  next, and candidates are scored by the model in batches of ≤20 on one
  shared 0-100 scale so the tail of a long list is not skimmed.
  **Recall is now a wide-mouth funnel** — the fix for "the papers it finds are
  off-topic" *and* for "there are far too few". Every candidate used to come from
  one wide query that `OR`ed `all:"your phrase"` with its generic words, sorted by
  **submission date**: the pool was "the newest 20 papers in cs.RO/AI/CV that
  mention *representation*". Measured, `tactile representation learning` matched
  **71358** papers and date-sorting returned *Towards Practical Compression of 3D
  Gaussian Splatting* and a multimodal sentiment-analysis paper — while **97% of
  the top-1000 by relevance have the topic word in the title**. Taking only the
  top 30 threw away 97% of a list arXiv had already ranked for us. The four stages
  now narrow instead of widening: **① pull a big pool** (panel “First pass”,
  default **1000**; it costs *no* model quota — measured 998 papers in ~4s in a
  single HTTP call) → **② title screen** (the model reads titles only: 1000 titles
  = 11 batches ≈ 10s, ~10x cheaper than abstracts) → **③ local safety net**
  (re-adds candidates whose titles carry a term that is rare *in this pool*, so a
  sub-topic the screen skipped cannot vanish silently) → **④ abstract ranking**
  (title+abstract for the ≤120 survivors only, producing score / reason /
  summary). A “visuotactile world model” need now surfaces FeelWorld / ViTacWorld
  / OmniVTA / TacWAM / HiTac-WAM / Dream-Tac / ContactWorld / TacForeSight / TACO
  / Deform360 directly. End to end ≈ 2 minutes, of which the first three stages
  are 16s — the rest is generating 120 Chinese reason paragraphs. **The time window
  is a hard filter**: it is ANDed into the arXiv query (`submittedDate:[…]`) while
  the results stay **relevance-sorted** — measured, the same need matches 17077
  papers unbounded and 1492 within 90 days, with the same on-target head
  (Compact Visuotactile World Models / FeelWorld / TACO) on both sides; the
  returned papers spanned exactly 06-29…09-23 for a 90-day window and
  09-20…09-24 for 7 days, zero out of range. Only a window that yields *nothing*
  is widened, and the panel says so. The recency bias (recent / balanced /
  classics) no longer decides *whether* there is a window — it decides the
  emphasis *inside* it: *recent* sorts the rescue rungs newest-first and favours
  recent work when scoring, *balanced* is relevance-led, *classics* favours
  surveys and foundational work. Exclude-terms
  shape the scoring and persist across rounds. A whole paper title used as the
  query (from a reference's “add to find-papers”, or “similar papers”) is never
  ANDed — the coinages in a title (`ViTacFormer`) occur in exactly one record, so
  the narrow rung degrades to a title/abstract-restricted query instead. The English
  search phrases are editable above the sources; a manual phrase overrides the
  auto-translation (toggleable), which is how you pin down a core sub-topic the
  automatic translation might miss, e.g. “tactile representation learning”.
  Sources, arXiv categories, time window and candidate count are configurable in
  the panel (persisted), along with a **scoring model** dropdown **grouped by
  provider** — both `ustc` and `deepseek-official` are listed, and since they
  expose same-named models (`deepseek-flash`, `deepseek-v4-flash`) the grouping
  is what makes the pick unambiguous; when the model declares thinking levels, a
  **reasoning-effort selector** sits next to it and rides along on every
  translation / ranking call (both remembered across sessions). A running search
  lives in a **host-side background job**: closing the panel (Esc, another
  reader view, a page reload) no longer interrupts it, and re-opening
  re-attaches to its progress and result (the toolbar's “Find papers” button
  shows “N searching in background”, so spending stays visible). It can be
  **stopped** at any time — which also stops the host-side run — after which a
  **Regenerate** button re-runs the very same search, so a stalled or
  accidentally stopped run does not have to be retyped. The panel also
  **parks several searches side by side**: the session bar at the top creates /
  switches / renames / deletes them (a running one is flagged in the dropdown),
  **several sessions can search at the same time**, each with its own progress
  and result, and each session keeps its own query,
  phrases, config, model + effort, results and download state (persisted
  locally, up to 8 — reopening the panel restores the one you were on). “another
  batch” re-runs with the same config but skips every paper already surfaced, so
  batches never repeat unless the recall is reset. Each candidate opens its
  arXiv page online. Ranking/translation cost model quota; downloads are free.
- Find similar papers: from the reader toolbar (active PDF) or a tree row's
  “…” menu, the current article's title seeds the same recommender and searches
  for related new work automatically — no need to retype the topic. Candidates
  come back ranked with reasons, and the same pick-then-download flow applies
  (the same verdict / overview / abstract cards as above).
  “Add to find papers” on a **reference entry** runs a three-step precise
  mode: **step 1 “locate the paper”** — a single verbatim arXiv title query
  (no model quota, seconds) pins the citation itself and shows it as a green
  “Target paper” card, downloadable / openable in place; **step 2 “analyze
  the paper”** — a structured deep read along the reader's 8 template
  dimensions (背景 / 动机 / 进展 / 原理方法 / 实验 / 贡献 / 局限 / 启发) grounded in
  the arXiv abstract (uses model quota; missing info is called out honestly,
  output renders as Markdown); **step 3 “find similar work”** runs a
  broad-recall search (both sources, ~60-candidate budget, up to 2
  auto-supplement rounds, default ≤30 keep-threshold so it never returns
  "no candidates" where the old strict precise gate did), and every candidate
  keeps the rich Chinese multi-dimension summary (背景 / 动机 / 方法 / 结果 /
  与目标关系). Steps 2 and 3 each offer stop & regenerate; both share the
  one scoring-model select at the top of the panel — for the "get the exact
  paper, read its ideas, then its close kind" case where the target is a
  small, exact set.
- Institutional download (non-arXiv): for papers not on arXiv (IEEE / ACM /
  Springer … with a DOI or link), “Institutional download” on the target
  card opens the paper in YOUR real browser (reusing the USTC CAS session);
  you click the publisher's PDF button to save, then “Done, fetch it” picks
  up the PDF, validates it, renames per paper-inbox (`<title>-<source>.pdf`)
  and moves it into `library/tmp/`. Anti-bot (e.g. IEEE) requires a real
  browser gesture, so the single PDF click is yours — everything else is
  automatic.
- Notes-by-article view: the header's “Notes view” button aggregates every
  markdown note in the library — `<article>.summary.md`,
  `<article>.annotations.md`, and same-dir `评价.md` reviews — grouped under
  their article, plus unlinked notes at the bottom. Clicking an article or a
  note opens it in the reader. Pure client-side aggregation by filename
  conventions (no new host endpoint); the notes themselves were already in the
  whole-library search index.
- Reading statistics: the header's “Stats” button sums up the library at a
  glance — paper/note/annotation counts, how many are finished / reading /
  unread / starred (with a completion bar), how many were read in the last 7
  and 30 days, a topic distribution across top-level folders, and reading time
  (today / this week / this month / this year / all time). Pure client-side
  aggregation over the file list, the progress store, and per-PDF annotation
  counts, plus the readtime store.
- Multi-paper compare: the header's “Compare” button (or “Compare mode” on the
  tree, which turns file clicks into picks) selects 2–4 PDFs and renders them
  side by side with synchronized page-turn reading (read-only). Below, a
  dimension table lets you fill each cell by hand or with one click of AI
  summarization from the paper's full text; the finished table can be copied as
  Markdown or saved into `library/对比/`. The dimension table switches between
  “Research paper” and “Survey”: the paper set is method / experiment /
  contribution / limitation, the survey set is scope / taxonomy / comparison /
  challenges & open problems — both AI fills and the exported table follow the
  selected type.
- References pipeline: a “References” button on the PDF toolbar parses the
  paper's reference list (title / authors / year / venue best-effort). A live
  filter box at the top narrows the list by title / author / venue / year so
  the relevant handful surfaces instantly, and also accepts index
  expressions — `[2]`, `[2-5]`, `[2,5,8]` — to jump straight to specific
  entries. Every entry can be opened online
  (Google Scholar search, plus a direct arXiv link when an arXiv id is
  present), **downloaded into `library/tmp/`** (entries carrying an arXiv id
  are fetched from arXiv directly, named like the find-papers downloads, and
  open in place), has its BibTeX copied (built locally, no external citation
  API), or seeds “Find papers” for that title in one click. When no standard
  References heading is found (scanned / heading-less PDFs) the list is
  recovered via a numbered-entry fallback and the panel notes which mode it
  used. Long lists are fully captured: the tail scan window expands adaptively,
  so a several-hundred-entry survey extracts in full (a 453-entry survey
  yielded all 453, 86% with a downloadable arXiv id).
- Post-reading knowledge base: the header's “Knowledge base” button groups each
  paper's notes (summary / annotations / review) by article, generates a single
  `library/知识库/README.md` with one click, and offers “ask only within read
  papers” — a question mode that answers solely from the notes of papers whose
  status is reading/finished (the model is told never to invent content outside
  those notes).
- Glossary: the selection toolbar's “术语” button looks the selected text up in
  a cross-article, per-workspace term→definition table (exact match first, then
  containment), and lets you add the selection as a new term — definition typed
  or AI-generated via a dedicated “define” mode. The full table is browsable /
  searchable / editable / exportable from the header's “Glossary” panel.
- Table extraction: the region-recognition dialog adds a “Table → MD + CSV”
  task: the vision model emits a markdown table and the host also produces
  CSV, both copyable in one click.
- Citation graph: the header's “Citation graph” draws “who cites whom” inside
  the library as an SVG (papers on a circle, citation edges as chords). The
  data comes entirely from each PDF's reference text matched against the other
  papers' titles — no network API.
- Cited-by (track downstream): the “References” panel gains a “Cited by” tab
  answering “who cites this paper” — **in-library** cited-by is free / offline
  (reverse edges of the same citation graph; clicking opens the citing PDF),
  while **open-web** cited-by is optional / networked (OpenAlex, free, no key:
  locates the paper by title with a confidence check, then lists the works
  that cite it); each row opens online or seeds “find papers”.
- To-read queue + reading pace: every file can be added to a “backlog” queue
  from the tree's ⋯ menu (a `待` badge marks it); the header's “Backlog” panel
  lists the queue with open / finish / remove actions. The reader header shows
  a “today N minutes” badge, and the pace is also summarized in Stats.
- Reading time tracking: active reading time is measured only while the reader
  view is open AND the window has focus, attributed to the currently open
  document; flipping pages does not restart the clock, and any interaction in
  the reader (selection, annotation, AI Q&A) counts as reading. Time is bucketed
  per calendar day and persisted per workspace under `~/.dsh/storages/`; the
  Stats panel and the header badge show the aggregated minutes.
- One-click annotation export: writes `<pdf>.annotations.md` (grouped by page)
  right next to the PDF.
- One-click summarize the PDF's annotations into `xxx.pdf.summary.md`.
- Host-side `/dsh-reader/*` routes (loopback-only, workspace-gated) serving
  directory listings, PDF and markdown bytes, annotations, references,
  knowledge-base (collect / generate / ask), glossary, citation graph,
  readtime, models, SSE ask/summarize, and the pdf.js module worker.
- A system-prompt section announcing the plugin to every agent.

## Install

### From npm (recommended)

```sh
dsh plugin --profile web add @linxin666/dsh-client-ui-reader
```

### From the repository (development)

```sh
git clone https://github.com/zhu1090093659/dsh-web-ui.git
cd dsh-web-ui
pnpm install
pnpm -r build
dsh plugin --profile web add link:$(pwd)/packages/dsh-reader
```

## Security model

- Every `/dsh-reader/*` route is loopback-only and requires an
  Origin/Host same-origin match, mirroring dsh-aionui-panel.
- The browsable area is the `library/` directory of a workspace registered in
  the DSH workspace registry; path traversal outside the library root is
  rejected.
- Annotations write back into the original PDF (atomic write, no backup by
  design); the generated summary is a plaintext `xxx.pdf.summary.md` sidecar.
- New workspace-gated services (references parsing, knowledge-base generation
  into `library/知识库/README.md`, glossary, citation graph, readtime buckets)
  write only inside the checked-in `library/` root or the DSH storage dir
  (`~/.dsh/storages/dsh-reader/`).
- File operations (move / copy / promote / remove / expunge / markdown write)
  are gated exactly like the read routes: only inside the checked-in `library/`
  root. Deletion is soft by default (moved into `library/.trash/`), and
  permanent expunge accepts trashed paths only — a broken interaction can never
  wipe a formal document directly.
- AI actions consume real DSH model quota and send the chosen scope text
  (selection / page / range / full text) to the configured model.
- Reading-time measurement is browser-side and will only be accurate while the
  reader view is actually visible and focused; it is best-effort, never a
  precise audit (a background tab or an unfocused window counts nothing).

## Known limitations

- Only the `library/` subdirectory is browsable.
- Scanned documents carry no text layer, so selection, search, and annotation
  do not work on them; rotated text is not yet annotatable. They can still be
  read through the drag-box region recognition instead.
- Region recognition is an AI vision result: complex formulas / dense tables
  occasionally need manual verification before reuse.

## License

Apache-2.0.