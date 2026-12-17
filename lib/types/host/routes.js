/**
 * /dsh-reader route layer: workspace-gated library listing (JSON envelope),
 * PDF byte serving, the pdf.js worker, and note load/save. Loopback-only like
 * the sibling /aionui-panel routes — a LAN-exposed dsh web must never serve
 * workspace files to unpaired devices.
 * @module dsh-reader/host/routes
 */
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { parseDownloadAfter } from "../core/download-after.js";
import { normalizeSeedTitles, selectSeeds } from "../core/seeds.js";
import { parseThread } from "../core/chat-history.js";
import { parseByteRange } from "./byte-range.js";
import { compressBody, etagOf, ifNoneMatchHits, negotiateEncoding } from "./http-cache.js";
import { buildAnnotationsMarkdown } from "./notes.js";
const OK = (value) => ({ ok: true, value });
const FAIL = (error) => ({ ok: false, error });
/** Structural request failure (never a workspace fault). */
const BAD_REQUEST = { code: 'internal', message: 'malformed request' };
/** Loopback trust fence (same judgment as dsh-aionui-panel / dsh-ssh). */
function isLoopbackRequest(request) {
    const address = request.socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1')
        return false;
    const host = request.headers.host;
    if (typeof host !== 'string')
        return false;
    let hostUrl;
    try {
        hostUrl = new URL(`http://${host}`);
    }
    catch {
        return false;
    }
    // Host 不再硬编码 localhost：dsh web 只监听 loopback，Tailscale/nginx 反代
    // 仍在本机回环转发，此时 Host 是用户域名而非 localhost，插件再要求
    // localhost 会误伤合法域名请求。跨站与 DNS rebinding 防护由下面的
    // Sec-Fetch-Site 与 Origin 同源校验兜底。
    if (request.headers['sec-fetch-site'] === 'cross-site')
        return false;
    const origin = request.headers.origin;
    if (origin === undefined)
        return true;
    try {
        return new URL(origin).host === hostUrl.host;
    }
    catch {
        return false;
    }
}
/** Write the shared non-loopback rejection. */
function forbidden(res) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: 'forbidden: loopback-only' }));
}
/** Write one JSON envelope response. */
function json(res, envelope, status = 200) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(envelope));
}
/**
 * Serve one library file's bytes, honouring a single `Range` request.
 *
 * Streaming instead of buffering is what makes a large paper usable over a slow
 * link: PDF.js opens by fetching the trailer/xref near the end, then only the
 * objects for the pages it is about to draw — so a 30 MB paper costs a few
 * hundred KB to show page 1, rather than 30 MB before anything appears.
 *
 * `accept-ranges: bytes` is what makes PDF.js pick its ranged loader at all;
 * without that header it silently falls back to downloading everything.
 *
 * @param req - the request; only its `Range` header is consulted.
 * @param res - response to write.
 * @param file - gate-checked path plus the size and content type to advertise.
 */
function serveFileBytes(req, res, file) {
    const etag = etagOf(file.size, file.mtimeMs);
    const base = {
        'content-type': file.mime,
        'cache-control': 'no-cache',
        'x-content-type-options': 'nosniff',
        'accept-ranges': 'bytes',
        etag,
        'last-modified': new Date(file.mtimeMs).toUTCString(),
    };
    // Revalidate only for whole-document requests: a 304 says "the copy you hold
    // is current", which is not a valid answer to a `Range` request (PDF.js asks
    // for the xref table, not the document). Files stay `no-cache` because
    // annotations are written back into them, so the revalidation is what makes a
    // return visit cheap rather than a second full download.
    if (req.headers.range === undefined && ifNoneMatchHits(req.headers['if-none-match'], etag)) {
        res.writeHead(304, base);
        res.end();
        return;
    }
    const verdict = parseByteRange(req.headers.range, file.size);
    if (verdict === 'unsatisfiable') {
        res.writeHead(416, { ...base, 'content-range': `bytes */${file.size}` });
        res.end();
        return;
    }
    const range = typeof verdict === 'object' ? verdict : null;
    if (range === null) {
        res.writeHead(200, { ...base, 'content-length': file.size });
    }
    else {
        res.writeHead(206, {
            ...base,
            'content-length': range.end - range.start + 1,
            'content-range': `bytes ${range.start}-${range.end}/${file.size}`,
        });
    }
    const stream = range === null
        ? createReadStream(file.path)
        : createReadStream(file.path, { start: range.start, end: range.end });
    // The file can disappear or shrink between the stat and the read (the user
    // deletes it, or an annotation write replaces it). Report it once rather
    // than letting it crash the route.
    stream.on('error', () => {
        if (!res.headersSent)
            res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end();
    });
    // A browser abort (switching documents) must not leak the descriptor.
    res.on('close', () => { stream.destroy(); });
    stream.pipe(res);
}
/** Read a JSON request body into an unknown value; null when unparseable. */
async function readJsonBody(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
        const buffer = chunk;
        chunks.push(buffer);
        total += buffer.length;
        if (total > 1 << 20)
            return null;
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (text === '')
        return null;
    try {
        return JSON.parse(text);
    }
    catch {
        return null;
    }
}
/** Extract a required string field from a JSON object payload. */
function strField(payload, key) {
    if (typeof payload !== 'object' || payload === null)
        return null;
    const value = payload[key];
    return typeof value === 'string' && value !== '' ? value : null;
}
/** Extract a string field, accepting the empty string as a value. */
function strOrEmpty(payload, key) {
    if (typeof payload !== 'object' || payload === null)
        return null;
    const value = payload[key];
    return typeof value === 'string' ? value : null;
}
/**
 * Extract an optional reasoning-effort id ('low' / 'medium' / …).
 *
 * The value is opaque to the reader but flows straight into the LLM runtime's
 * `ReasoningEffortId` brand, so anything that is not a plain short token is
 * dropped instead of being forwarded (a junk/empty effort makes the school
 * gateway answer 400).
 */
function effortField(payload) {
    const raw = strOrEmpty(payload, 'reasoningEffort');
    if (raw === null || raw === '')
        return undefined;
    return /^[A-Za-z0-9._:-]{1,32}$/.test(raw) ? raw : undefined;
}
/** Default rescue-round cap: one finer recall rung each (medium → strict). */
const DEFAULT_RECOMMEND_ROUNDS = 2;
/** Default funnel mouth (one arXiv call, ~6s, no model spend). */
const DEFAULT_RECOMMEND_POOL = 1000;
/**
 * Validate one /recommend payload into a `RecommendConfig`.
 *
 * Split out of the route body because two entry points now share it: the legacy
 * one-shot SSE route and the background job route. A validation tweak that
 * reached only one of them would make the same search behave differently
 * depending on which button started it.
 */
/**
 * Validate one AI-generation payload.
 *
 * Shared by the legacy connection-bound `/ask` and the background
 * `/ask/start`, so the two paths cannot drift apart in what they accept.
 */
function parseAskRequest(payload) {
    const provider = strField(payload, 'provider');
    const model = strField(payload, 'model');
    const mode = strField(payload, 'mode');
    const text = strOrEmpty(payload, 'text');
    if (provider === null || model === null || mode === null || text === null)
        return { ok: false, error: BAD_REQUEST };
    if (mode !== 'translate' && mode !== 'elaborate' && mode !== 'question' && mode !== 'template' && mode !== 'define') {
        return { ok: false, error: BAD_REQUEST };
    }
    const scopeField = strField(payload, 'scope');
    const scope = scopeField === 'page' || scopeField === 'range' || scopeField === 'full' || scopeField === 'selection' ? scopeField : undefined;
    const templateField = strField(payload, 'template');
    // Both template sets (research-paper + survey) are accepted here; the shared
    // union is kept explicit so an unknown key is rejected loudly.
    const template = templateField !== null && (templateField === 'background' || templateField === 'motivation' || templateField === 'progress'
        || templateField === 'method' || templateField === 'experiment' || templateField === 'contribution'
        || templateField === 'limitation' || templateField === 'insight'
        || templateField === 'survey_background' || templateField === 'survey_scope' || templateField === 'survey_taxonomy'
        || templateField === 'survey_lineage' || templateField === 'survey_comparison' || templateField === 'survey_trends'
        || templateField === 'survey_challenges' || templateField === 'survey_gap' || templateField === 'survey_insight') ? templateField : undefined;
    if (mode === 'template' && template === undefined)
        return { ok: false, error: BAD_REQUEST };
    // Multi-turn conversation: prior question/answer turns, replayed before the
    // current user message. Malformed entries are dropped.
    const record = (typeof payload === 'object' && payload !== null ? payload : {});
    const historyField = Array.isArray(record.history) ? record.history : [];
    const history = historyField.filter((item) => {
        if (typeof item !== 'object' || item === null)
            return false;
        const turn = item;
        return (turn.role === 'user' || turn.role === 'assistant') && typeof turn.content === 'string' && turn.content !== '';
    });
    return {
        ok: true,
        value: {
            provider,
            model,
            mode,
            text,
            targetLang: strField(payload, 'targetLang') === 'en' ? 'en' : 'zh',
            question: strOrEmpty(payload, 'question') ?? undefined,
            scope,
            template,
            reasoningEffort: strOrEmpty(payload, 'reasoningEffort') ?? undefined,
            history,
        },
    };
}
/**
 * Validate one background-run request: the generation plus the slot it owns and
 * the document it belongs to.
 *
 * The owner ids come from the client (it mints the thread and turn ids), so the
 * host never has to guess which conversation a run belongs to.
 */
export function parseAskStart(payload) {
    const record = (typeof payload === 'object' && payload !== null ? payload : {});
    // The generation parameters ride nested under `request` (they are a job
    // field, not a sibling of cwd/pdf), while `parseAskRequest` reads them flat
    // — the shape the legacy /ask route takes. Parsing the *whole* payload here
    // made every field read as null and turned every run into
    // "malformed request".
    const parsed = parseAskRequest(record.request);
    if (!parsed.ok)
        return parsed;
    const cwd = strField(payload, 'cwd');
    const pdf = strField(payload, 'pdf');
    if (cwd === null || pdf === null)
        return { ok: false, error: BAD_REQUEST };
    const ownerRaw = (typeof record.owner === 'object' && record.owner !== null ? record.owner : {});
    if (ownerRaw.tab === 'ask') {
        const threadId = typeof ownerRaw.threadId === 'string' ? ownerRaw.threadId : '';
        const answerTurnId = typeof ownerRaw.answerTurnId === 'string' ? ownerRaw.answerTurnId : '';
        if (threadId === '' || answerTurnId === '')
            return { ok: false, error: BAD_REQUEST };
        return { ok: true, value: { cwd, pdf, owner: { tab: 'ask', threadId, answerTurnId }, request: parsed.value } };
    }
    if (ownerRaw.tab === 'single') {
        const kind = ownerRaw.kind;
        if (kind !== 'translate' && kind !== 'template' && kind !== 'summarize')
            return { ok: false, error: BAD_REQUEST };
        return { ok: true, value: { cwd, pdf, owner: { tab: 'single', kind }, request: parsed.value } };
    }
    return { ok: false, error: BAD_REQUEST };
}
/**
 * Validate one summarize-job request.
 *
 * Unlike `/ask/start` the generation parameters ARE top-level here: the host
 * builds the prompt from the PDF's annotations, so the client only names the
 * document (and the model to use for it).
 */
export function parseSummarizeStart(payload) {
    const cwd = strField(payload, 'cwd');
    const pdf = strField(payload, 'pdf');
    const provider = strField(payload, 'provider');
    const model = strField(payload, 'model');
    if (cwd === null || pdf === null || provider === null || model === null)
        return { ok: false, error: BAD_REQUEST };
    const effort = strOrEmpty(payload, 'reasoningEffort');
    return { ok: true, value: { cwd, pdf, provider, model, ...(effort !== null && effort !== '' ? { reasoningEffort: effort } : {}) } };
}
/** One ask-job frame as an SSE event. */
function writeAskJobFrame(res, event) {
    res.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
}
/**
 * Whether an ask-job frame keeps the SSE subscription open.
 *
 * Pure so the allow-list is testable: a progress frame (snapshot, answer
 * delta, chain-of-thought, retry note) keeps the stream open, anything else
 * (done / error / stopped) ends it.
 *
 * `reasoning` is progress, NOT terminal. When it was missing from this list
 * (2026-10-26), the very first thinking chunk closed the SSE connection: the
 * host job kept running to completion, but the panel — still `running` — was
 * left staring at "已输出 4 字思考" with the clock ticking forever.
 */
export function isAskJobProgressFrame(kind) {
    return kind === 'text' || kind === 'delta' || kind === 'reasoning' || kind === 'note';
}
function parseRecommendRequest(payload) {
    const cwdField = strField(payload, 'cwd');
    const provider = strField(payload, 'provider');
    const model = strField(payload, 'model');
    const record = (typeof payload === 'object' && payload !== null ? payload : {});
    const raw = (typeof record.config === 'object' && record.config !== null ? record.config : {});
    const query = typeof raw.query === 'string' ? raw.query : '';
    if (cwdField === null || provider === null || model === null || query === '') {
        return { ok: false, error: BAD_REQUEST };
    }
    const sources = Array.isArray(raw.sources)
        ? raw.sources.filter((s) => typeof s === 'string')
        : ['arxiv'];
    const categories = Array.isArray(raw.categories)
        ? raw.categories.filter((s) => typeof s === 'string')
        : [];
    const timeWindowDays = typeof raw.timeWindowDays === 'number' && raw.timeWindowDays >= 0 ? raw.timeWindowDays : 90;
    const showCount = typeof raw.showCount === 'number' && raw.showCount >= 1 && raw.showCount <= 30 ? raw.showCount : 12;
    const autoTranslate = raw.autoTranslate === false ? false : true;
    const phrases = Array.isArray(raw.phrases)
        ? raw.phrases.filter((p) => typeof p === 'string' && p.trim() !== '')
        : [];
    const exclude = Array.isArray(raw.exclude)
        ? raw.exclude.filter((word) => typeof word === 'string' && word.trim() !== '')
        : [];
    const bias = raw.bias === 'recent' || raw.bias === 'classic' ? raw.bias : 'balanced';
    const maxRounds = typeof raw.maxRounds === 'number' && raw.maxRounds >= 1 && raw.maxRounds <= 4
        ? raw.maxRounds
        : DEFAULT_RECOMMEND_ROUNDS;
    // The funnel's mouth. One arXiv call returns 1000 in ~6s and spends no model
    // quota, so a big pool is nearly free.
    const poolSize = typeof raw.poolSize === 'number' && raw.poolSize >= 100 && raw.poolSize <= 2000
        ? raw.poolSize
        : DEFAULT_RECOMMEND_POOL;
    const supplementTarget = typeof raw.supplementTarget === 'number' && raw.supplementTarget >= 1
        ? Math.min(raw.supplementTarget, 30)
        : Math.min(showCount, 12);
    const mode = raw.mode === 'precise' ? 'precise' : 'search';
    const anchor = raw.anchor === false && mode === 'precise' ? false : true;
    const richReasons = raw.richReasons === true;
    // Papers the user already read, used as a targeting signal. Sanitized here
    // because it arrives from the browser.
    const seedTitles = normalizeSeedTitles(raw.seedTitles);
    // The paper a “find similar” run is anchored on (drives Semantic Scholar's
    // citation-graph recommendations). Sanitized like everything else.
    const similarRaw = (typeof raw.similarTo === 'object' && raw.similarTo !== null ? raw.similarTo : {});
    const similarId = typeof similarRaw.id === 'string' ? similarRaw.id.trim().slice(0, 200) : '';
    const similarTitle = typeof similarRaw.title === 'string' ? similarRaw.title.trim().slice(0, 500) : '';
    const similarTo = similarId !== '' ? { id: similarId, title: similarTitle } : undefined;
    return {
        ok: true,
        value: {
            cwd: cwdField,
            provider,
            model,
            config: {
                query,
                sources,
                categories,
                timeWindowDays,
                showCount,
                autoTranslate,
                phrases,
                exclude,
                bias,
                maxRounds,
                poolSize,
                supplementTarget,
                mode,
                ...(mode === 'precise' ? { anchor } : {}),
                ...(richReasons ? { richReasons: true } : {}),
                ...(seedTitles.length > 0 ? { seedTitles } : {}),
                ...(similarTo !== undefined ? { similarTo } : {}),
            },
        },
    };
}
/**
 * Read the `papers` array of a download request into typed picks.
 *
 * Shared by the one-shot and background routes so both accept exactly the same
 * shape (a validation tweak that reached only one of them would make the same
 * click behave differently depending on which route the build used).
 */
function parsePicks(payload) {
    const raw = (typeof payload === 'object' && payload !== null ? payload : {}).papers;
    if (!Array.isArray(raw))
        return null;
    return raw
        .filter((item) => typeof item === 'object' && item !== null && typeof item.pdfUrl === 'string')
        .map((item) => ({
        id: String(item.id ?? ''),
        source: String(item.source ?? ''),
        title: String(item.title ?? ''),
        authors: String(item.authors ?? ''),
        published: String(item.published ?? ''),
        url: String(item.url ?? ''),
        pdfUrl: String(item.pdfUrl ?? ''),
    }));
}
/** Write one job event as an SSE frame (the client parses `event:`/`data:`). */
function writeJobFrame(res, event) {
    res.write(`event: ${event.kind}\ndata: ${JSON.stringify(event)}\n\n`);
}
/** In-memory cache of the pdf.js worker bytes (lazy, loaded once). */
let workerBytes;
/** ETag for the cached worker, derived from the same stat that loaded it. */
let workerEtag;
/** Resolve and load the pdf.js module worker (null when unavailable). */
async function loadPdfWorker() {
    if (workerBytes !== undefined)
        return workerBytes;
    try {
        const require = createRequire(import.meta.url);
        const workerPath = require.resolve('pdfjs-dist/build/pdf.worker.min.mjs');
        const [buffer, info] = await Promise.all([readFile(workerPath), stat(workerPath)]);
        workerBytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
        workerEtag = etagOf(info.size, info.mtimeMs);
    }
    catch {
        workerBytes = null;
    }
    return workerBytes;
}
/** Reject asset names that could escape the pdfjs-dist directory. */
function isSafeAssetName(name) {
    return name !== '' && name !== '.' && name !== '..'
        && !name.includes('/') && !name.includes('\\') && !name.includes('\0');
}
/**
 * Read one pdf.js asset file (CMap or standard font) from the package root.
 * The browser bundle loses pdf.js's `import.meta.url` asset defaults, so the
 * host must serve them explicitly; without CMaps, CJK / symbol-encoded PDFs
 * render with missing glyphs.
 */
async function loadPdfAsset(dir, name) {
    if (!isSafeAssetName(name))
        return null;
    try {
        const require = createRequire(import.meta.url);
        const packageRoot = path.dirname(require.resolve('pdfjs-dist/package.json'));
        const buffer = await readFile(path.join(packageRoot, dir, name));
        return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    }
    catch {
        return null;
    }
}
/**
 * Build the `/dsh-reader/*` request handler for one library + notes + llm +
 * annotate + ocr service instance.
 *
 * The handler is host-neutral: it takes plain Node request/response objects and
 * every path it answers is already prefixed with `/dsh-reader`, so a host only
 * has to decide *where* to serve it (the dsh adapter registers it on the shared
 * webserver; the standalone server hands it to `http.createServer`).
 *
 * @param library - the gated library filesystem service.
 * @param notes - the gated summary service.
 * @param llm - the model service for the AI sidebar.
 * @param annotate - the in-place PDF annotation service.
 * @param ocr - the region-recognition service (vision models).
 * @param search - the whole-library content search service.
 * @param recommend - the article recommender (fetch/rank/download into tmp/).
 * @param recommendJobs - the background “find papers” run registry (a run must
 *   outlive the browser connection that started it).
 * @param progress - the per-workspace reading-progress store.
 * @param review - the review-index service behind 评价.md / 待读清单.md upkeep.
 * @param askJobs - the background AI-generation registry (a run must outlive the
 *   browser connection that started it).
 * @param rebuild - the build-alignment controller behind the toolbar button.
 * @returns the request handler.
 */
export function createReaderHandler(library, notes, llm, annotate, text, files, outline, ocr, search, recommend, recommendJobs, references, citations, citedBy, knowledge, glossary, progress, readtime, researchMap, researchTagging, researchSuggest, institutional, chats, review, askJobs, lookup, rebuild) {
    const handler = async (req, res) => {
        if (!isLoopbackRequest(req)) {
            forbidden(res);
            return;
        }
        const url = new URL(req.url ?? '/', 'http://x');
        const pathname = url.pathname;
        const cwd = url.searchParams.get('cwd');
        const path = url.searchParams.get('path');
        const pdf = url.searchParams.get('pdf');
        if (req.method === 'GET') {
            if (pathname === '/dsh-reader/pdf-worker') {
                const bytes = await loadPdfWorker();
                if (bytes === null) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                // 1.3 MB of JavaScript that only changes when pdfjs-dist is upgraded:
                // revalidate with an ETag so a returning reader gets a 304, and brotli
                // it so the first reader does not pull the whole thing over the tunnel.
                const etag = workerEtag ?? etagOf(bytes.byteLength, 0);
                const validators = {
                    'cache-control': 'no-cache',
                    etag,
                    'x-content-type-options': 'nosniff',
                    vary: 'accept-encoding',
                };
                if (ifNoneMatchHits(req.headers['if-none-match'], etag)) {
                    res.writeHead(304, validators);
                    res.end();
                    return;
                }
                const body = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
                const encoding = negotiateEncoding(req.headers['accept-encoding']);
                if (encoding === null) {
                    res.writeHead(200, { ...validators, 'content-type': 'text/javascript; charset=utf-8', 'content-length': body.byteLength });
                    res.end(body);
                    return;
                }
                const packed = await compressBody(`pdf-worker\0${etag}\0${encoding}`, body, encoding);
                res.writeHead(200, {
                    ...validators,
                    'content-type': 'text/javascript; charset=utf-8',
                    'content-encoding': encoding,
                    'content-length': packed.byteLength,
                });
                res.end(packed);
                return;
            }
            if (pathname.startsWith('/dsh-reader/assets/')) {
                const match = /^\/dsh-reader\/assets\/(cmaps|standard_fonts)\/([^/]+)$/.exec(pathname);
                if (match === null) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                const bytes = await loadPdfAsset(match[1], match[2]);
                if (bytes === null) {
                    res.writeHead(404);
                    res.end();
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'application/octet-stream',
                    'content-length': bytes.byteLength,
                    'cache-control': 'public, max-age=86400',
                    'x-content-type-options': 'nosniff',
                });
                res.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
                return;
            }
            if (pathname === '/dsh-reader/list') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await library.list(cwd, path ?? '');
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/file') {
                if (cwd === null || cwd === '' || path === null || path === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const opened = await library.openFile(cwd, path);
                if (!opened.ok) {
                    const status = opened.error.code === 'path-outside-root' || opened.error.code === 'is-directory' ? 403 : 404;
                    json(res, FAIL(opened.error), status);
                    return;
                }
                serveFileBytes(req, res, opened.value);
                return;
            }
            if (pathname === '/dsh-reader/annotations') {
                if (cwd === null || cwd === '' || pdf === null || pdf === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await annotate.list(cwd, pdf);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/models') {
                const models = await llm.listModels();
                json(res, OK(models));
                return;
            }
            if (pathname === '/dsh-reader/text') {
                // Accept both spellings: the client sends `pdf` (annotation-style),
                // while the sibling /file route uses `path`. Neither may be empty.
                const file = url.searchParams.get('pdf') ?? url.searchParams.get('path');
                if (cwd === null || cwd === '' || file === null || file === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const from = Number(url.searchParams.get('from') ?? '');
                const to = Number(url.searchParams.get('to') ?? '');
                if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || to < from) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await text.extract(cwd, file, from, to);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/outline-auto') {
                if (cwd === null || cwd === '' || pdf === null || pdf === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await outline.auto(cwd, pdf);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/references') {
                if (cwd === null || cwd === '' || pdf === null || pdf === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await references.extract(cwd, pdf);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/progress') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const items = await progress.list(cwd);
                json(res, OK(items));
                return;
            }
            if (pathname === '/dsh-reader/readtime') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const records = await readtime.list(cwd);
                json(res, OK({ records }));
                return;
            }
            if (pathname === '/dsh-reader/rebuild') {
                // No workspace gate: this is the reader PACKAGE's own source tree, not
                // library content. Nothing the caller sends reaches the command line —
                // the service runs two fixed `pnpm run` scripts.
                json(res, OK(await rebuild.status()));
                return;
            }
            if (pathname === '/dsh-reader/research-map') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const map = await researchMap.load(cwd);
                json(res, OK({ map }));
                return;
            }
            if (pathname === '/dsh-reader/research-suggest/worklist') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const rels = await researchSuggest.worklist(cwd);
                json(res, OK({ rels }));
                return;
            }
            if (pathname === '/dsh-reader/research-tagging/jobs') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const jobs = await researchTagging.list(cwd);
                json(res, OK({ jobs }));
                return;
            }
            if (pathname === '/dsh-reader/kb') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await knowledge.collect(cwd);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/glossary') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const items = await glossary.list(cwd);
                json(res, OK(items));
                return;
            }
            if (pathname === '/dsh-reader/chats') {
                // Stored AI ask threads. `id` fetches exactly one; `pdf` restricts the
                // list to one document's threads (what the sidebar shows while a paper
                // is open); neither returns the whole workspace, newest first.
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const id = url.searchParams.get('id');
                if (id !== null && id !== '') {
                    const thread = await chats.get(cwd, id);
                    json(res, OK({ thread }));
                    return;
                }
                const threads = await chats.list(cwd, pdf !== null && pdf !== '' ? pdf : undefined);
                json(res, OK({ threads }));
                return;
            }
            if (pathname === '/dsh-reader/citations') {
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await citations.build(cwd);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/cited-by') {
                // In-library reverse citations: who in the library cites this PDF.
                // Free / offline — reverse edges of the same graph the citations
                // panel renders.
                if (cwd === null || cwd === '' || pdf === null || pdf === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await citedBy.library(cwd, pdf);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/cited-by/online') {
                // Open-web reverse citations via OpenAlex (free, no key): locate the
                // work by title, then list the works that cite it. Network call.
                if (cwd === null || cwd === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const title = url.searchParams.get('title') ?? '';
                if (title.trim() === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await citedBy.online(cwd, title);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            res.writeHead(404);
            res.end();
            return;
        }
        if (req.method === 'POST') {
            const contentType = req.headers['content-type'] ?? '';
            if (!contentType.toLowerCase().startsWith('application/json')) {
                json(res, FAIL(BAD_REQUEST), 415);
                return;
            }
            const payload = await readJsonBody(req);
            if (payload === null) {
                json(res, FAIL(BAD_REQUEST));
                return;
            }
            if (pathname === '/dsh-reader/annotate') {
                const cwdField = strField(payload, 'cwd');
                const pdfField = strField(payload, 'pdf');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const page = typeof record.page === 'number' ? record.page : 0;
                const kind = record.kind === 'underline' || record.kind === 'comment' ? record.kind : 'highlight';
                const id = typeof record.id === 'string' && record.id !== '' ? record.id : `a-${Date.now()}`;
                const rect = Array.isArray(record.rect) && record.rect.length === 4 && record.rect.every((n) => typeof n === 'number')
                    ? [record.rect[0], record.rect[1], record.rect[2], record.rect[3]]
                    : [0, 0, 0, 0];
                const quadpoints = Array.isArray(record.quadpoints) ? record.quadpoints.filter((n) => typeof n === 'number') : undefined;
                const comment = typeof record.comment === 'string' ? record.comment : undefined;
                const quote = typeof record.quote === 'string' ? record.quote : undefined;
                const color = typeof record.color === 'string' ? record.color : undefined;
                if (cwdField === null || pdfField === null || page < 1) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await annotate.add(cwdField, pdfField, { page, kind, id, rect, quadpoints, comment, quote, color });
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/unannotate') {
                const cwdField = strField(payload, 'cwd');
                const pdfField = strField(payload, 'pdf');
                const id = strField(payload, 'id');
                if (cwdField === null || pdfField === null || id === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await annotate.remove(cwdField, pdfField, id);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/update') {
                const cwdField = strField(payload, 'cwd');
                const pdfField = strField(payload, 'pdf');
                const id = strField(payload, 'id');
                const content = strOrEmpty(payload, 'contents');
                if (cwdField === null || pdfField === null || id === null || content === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await annotate.update(cwdField, pdfField, id, content);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/export') {
                // POST { cwd, pdf } → write `<pdf>.annotations.md` with every annotation
                // listed page by page. Pure text assembly, no LLM call.
                const cwdField = strField(payload, 'cwd');
                const pdfField = strField(payload, 'pdf');
                if (cwdField === null || pdfField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const listResult = await annotate.list(cwdField, pdfField);
                if (!listResult.ok) {
                    json(res, FAIL(listResult.error));
                    return;
                }
                const basename = pdfField.split('/').pop() ?? pdfField;
                const markdown = buildAnnotationsMarkdown(basename, listResult.value);
                const saved = await notes.writeExport(cwdField, pdfField, markdown);
                json(res, saved.ok ? OK(saved.value) : FAIL(saved.error));
                return;
            }
            if (pathname === '/dsh-reader/progress') {
                // Update one file's reading progress (status / star / last page).
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const statusField = record.status;
                const status = statusField === 'todo' || statusField === 'reading' || statusField === 'done' ? statusField : undefined;
                const starred = typeof record.starred === 'boolean' ? record.starred : undefined;
                const page = typeof record.page === 'number' && Number.isFinite(record.page) && record.page >= 0 ? record.page : undefined;
                const backlog = typeof record.backlog === 'boolean' ? record.backlog : undefined;
                if (cwdField === null || rel === null || (status === undefined && starred === undefined && page === undefined && backlog === undefined)) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const updated = await progress.upsert(cwdField, rel, { status, starred, page, backlog });
                json(res, updated === null ? FAIL(BAD_REQUEST) : OK(updated));
                return;
            }
            if (pathname === '/dsh-reader/readtime') {
                // Append active-reading milliseconds to one file's day bucket.
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                const date = strField(payload, 'date');
                const ms = (typeof payload === 'object' && payload !== null ? payload.ms : undefined);
                if (cwdField === null || rel === null || date === null || typeof ms !== 'number' || !Number.isFinite(ms)) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = await readtime.add(cwdField, rel, date, ms);
                json(res, record === null ? FAIL(BAD_REQUEST) : OK(record));
                return;
            }
            if (pathname === '/dsh-reader/rebuild') {
                // Start the alignment run. The answer is immediate (started/reason +
                // the fresh status); the toolbar polls GET /rebuild while it runs, so a
                // multi-second build never holds this connection open.
                const result = await rebuild.start();
                json(res, OK(result));
                return;
            }
            if (pathname === '/dsh-reader/research-map') {
                // Replace the whole map (panel edits: question text, merges, anchors,
                // bulk tagging). The map is only a rel→question mapping; readtime data
                // is never rewritten by retagging.
                const cwdField = strField(payload, 'cwd');
                const mapPayload = (typeof payload === 'object' && payload !== null ? payload.map : undefined);
                if (cwdField === null || mapPayload === undefined) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const map = await researchMap.replace(cwdField, mapPayload);
                json(res, map === null ? FAIL(BAD_REQUEST) : OK({ map }));
                return;
            }
            if (pathname === '/dsh-reader/research-map/report') {
                // Render the weekly digest into library/研究地图/周报-<day>.md.
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await researchMap.writeWeeklyReport(cwdField, readtime);
                json(res, result.ok ? OK({ file: result.file }) : FAIL({ code: 'internal', message: result.message }), result.ok ? 200 : 500);
                return;
            }
            if (pathname === '/dsh-reader/research-tagging/start') {
                // Start an AI tagging run. The provider/model are the user's own choice
                // because this spends their quota (same contract as the recommend panel).
                const cwdField = strField(payload, 'cwd');
                const provider = strField(payload, 'provider');
                const model = strField(payload, 'model');
                if (cwdField === null || provider === null || model === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const job = await researchTagging.start(cwdField, provider, model);
                json(res, OK({ job }));
                return;
            }
            if (pathname === '/dsh-reader/research-tagging/stop') {
                const cwdField = strField(payload, 'cwd');
                const jobId = strField(payload, 'jobId');
                if (cwdField === null || jobId === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const stopped = researchTagging.stop(cwdField, jobId);
                json(res, OK({ stopped }));
                return;
            }
            if (pathname === '/dsh-reader/research-suggest') {
                // Propose questions for one paper. `attempt:false` = preview (does not
                // consume an ask credit); the automatic trigger uses the default.
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                if (cwdField === null || rel === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const provider = typeof record.provider === 'string' ? record.provider : undefined;
                const model = typeof record.model === 'string' ? record.model : undefined;
                const attempt = record.attempt !== false;
                const suggestion = await researchSuggest.suggestFor(cwdField, rel, {
                    attempt,
                    ...(provider !== undefined ? { provider } : {}),
                    ...(model !== undefined ? { model } : {}),
                });
                json(res, OK({ suggestion }));
                return;
            }
            if (pathname === '/dsh-reader/research-suggest/batch') {
                // Batch proposals for the worklist (map panel / manual trigger).
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const rawRels = Array.isArray(record.rels) ? record.rels.filter((r) => typeof r === 'string') : [];
                const rels = rawRels.length > 0 ? rawRels : await researchSuggest.worklist(cwdField);
                const provider = typeof record.provider === 'string' ? record.provider : undefined;
                const model = typeof record.model === 'string' ? record.model : undefined;
                const suggestions = await researchSuggest.suggestMany(cwdField, rels.slice(0, 40), {
                    ...(provider !== undefined ? { provider } : {}),
                    ...(model !== undefined ? { model } : {}),
                });
                json(res, OK({ suggestions }));
                return;
            }
            if (pathname === '/dsh-reader/research-suggest/record') {
                // The reader's verdict: accepted (tagged) or rejected (stop asking).
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                const accepted = (typeof payload === 'object' && payload !== null ? payload : {}).accepted;
                if (cwdField === null || rel === null || typeof accepted !== 'boolean') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const memory = await researchSuggest.record(cwdField, rel, accepted);
                json(res, OK({ memory }));
                return;
            }
            if (pathname === '/dsh-reader/research-map/question') {
                // Add (or find by exact text) a research question under an anchor.
                const cwdField = strField(payload, 'cwd');
                const anchor = strField(payload, 'anchor');
                const text = strField(payload, 'text');
                if (cwdField === null || anchor === null || text === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const today = new Date();
                const pad = (n) => String(n).padStart(2, '0');
                const day = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
                const added = await researchMap.addQuestion(cwdField, anchor, text, day);
                json(res, added === null ? FAIL(BAD_REQUEST) : OK(added));
                return;
            }
            if (pathname === '/dsh-reader/research-map/tag') {
                // Link one paper to one question (single-link edit from the tree or panel).
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                const questionId = strField(payload, 'questionId');
                const stance = strField(payload, 'stance');
                const source = strField(payload, 'source');
                if (cwdField === null || rel === null || questionId === null || stance === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                if (stance !== 'supports' && stance !== 'borrows' && stance !== 'background' && stance !== 'challenges') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const tagSource = source === 'manual' ? 'manual' : 'auto';
                const map = await researchMap.tag(cwdField, rel, questionId, stance, tagSource);
                json(res, map === null ? FAIL(BAD_REQUEST) : OK({ map }));
                return;
            }
            if (pathname === '/dsh-reader/ask') {
                // Legacy behaviour: this request IS the run's lifetime. The sidebar uses
                // /ask/start + /ask/stream instead, where the run outlives the socket.
                const parsed = parseAskRequest(payload);
                if (!parsed.ok) {
                    json(res, FAIL(parsed.error), 400);
                    return;
                }
                const request = parsed.value;
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                // Client abort (the sidebar's Stop button tears the fetch down) must
                // halt the model stream, not just stop reading the socket. The request
                // fires 'aborted'/'close' when the connection drops, so we surface it
                // as an AbortSignal to the LLM stream.
                const abort = new AbortController();
                const onClientClose = () => { if (!abort.signal.aborted)
                    abort.abort(); };
                req.on('close', onClientClose);
                res.on('close', onClientClose);
                try {
                    // `note` frames announce a transient upstream failure the service is
                    // retrying (and an empty completion it is re-asking), so the sidebar
                    // can show progress instead of an apparently dead "生成中…".
                    for await (const delta of llm.streamAsk(request, abort.signal, (note) => {
                        if (!abort.signal.aborted)
                            res.write(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
                    }, (text) => {
                        // Chain-of-thought: its own event, never a `delta` — the client
                        // must not append it to the answer.
                        if (!abort.signal.aborted)
                            res.write(`event: reasoning\ndata: ${JSON.stringify({ text })}\n\n`);
                    })) {
                        res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
                    }
                    res.write('event: done\ndata: {}\n\n');
                }
                catch (error) {
                    if (!abort.signal.aborted) {
                        res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
                    }
                }
                res.end();
                return;
            }
            if (pathname === '/dsh-reader/ask/start') {
                // Launch a generation as a BACKGROUND job and return at once. The run
                // belongs to the host, so closing the panel — or the whole window — no
                // longer stops it, and the panel re-attaches when it comes back.
                const parsed = parseAskStart(payload);
                if (!parsed.ok) {
                    json(res, FAIL(parsed.error), 400);
                    return;
                }
                json(res, OK({ job: await askJobs.start(parsed.value) }));
                return;
            }
            if (pathname === '/dsh-reader/ask/stream') {
                // A view of one run, not its lifetime: dropping this connection only
                // drops this subscriber (the contrast with the legacy /ask below).
                const jobId = strField(payload, 'jobId');
                if (jobId === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                // Kept in a holder: the terminal frame can arrive *inside* `subscribe`
                // (while it sends the snapshot) — before the unsubscribe handle exists.
                const stream = { closed: false, unsubscribe: null };
                const endStream = () => {
                    if (stream.closed)
                        return;
                    stream.closed = true;
                    stream.unsubscribe?.();
                    res.end();
                };
                const unsubscribe = askJobs.subscribe(jobId, (event) => {
                    if (stream.closed)
                        return;
                    writeAskJobFrame(res, event);
                    // Progress frames keep the stream open; terminal frames end it.
                    if (!isAskJobProgressFrame(event.kind))
                        endStream();
                });
                if (unsubscribe === null) {
                    res.write(`event: error\ndata: ${JSON.stringify({ kind: 'error', message: 'unknown job' })}\n\n`);
                    res.end();
                    return;
                }
                stream.unsubscribe = unsubscribe;
                req.on('close', endStream);
                res.on('close', endStream);
                if (stream.closed)
                    unsubscribe();
                return;
            }
            if (pathname === '/dsh-reader/ask/jobs') {
                // Every run of this workspace, newest first: what a re-opened panel
                // re-attaches to (and where a finished answer is waiting).
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                json(res, OK({ jobs: askJobs.list(cwdField) }));
                return;
            }
            if (pathname === '/dsh-reader/ask/stop') {
                const jobId = strField(payload, 'jobId');
                if (jobId === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                json(res, OK({ stopped: askJobs.stop(jobId) }));
                return;
            }
            if (pathname === '/dsh-reader/summarize/start') {
                // Same pre-processing as the legacy /summarize below, but the run is a
                // background job: the summary file is written by the settle hook, so it
                // lands whether or not the panel is still open.
                const parsed = parseSummarizeStart(payload);
                if (!parsed.ok) {
                    json(res, FAIL(parsed.error), 400);
                    return;
                }
                const { cwd: cwdField, pdf: pdfField, provider, model, reasoningEffort } = parsed.value;
                const listResult = await annotate.list(cwdField, pdfField);
                if (!listResult.ok) {
                    json(res, FAIL(listResult.error));
                    return;
                }
                if (listResult.value.length === 0) {
                    json(res, FAIL({ code: 'not-found', message: 'no annotations to summarize' }), 400);
                    return;
                }
                const notesText = listResult.value.map((annotation) => {
                    const label = annotation.kind === 'highlight' ? '高亮' : annotation.kind === 'underline' ? '划线' : '注释';
                    return `P${annotation.page} [${label}]${annotation.comment !== undefined ? ` ${annotation.comment}` : ''}`;
                }).join('\n');
                const job = await askJobs.start({
                    cwd: cwdField,
                    pdf: pdfField,
                    owner: { tab: 'single', kind: 'summarize' },
                    request: {
                        provider,
                        model,
                        mode: 'summarize',
                        text: notesText,
                        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
                    },
                });
                json(res, OK({ job }));
                return;
            }
            if (pathname === '/dsh-reader/summarize') {
                const cwdField = strField(payload, 'cwd');
                const pdfField = strField(payload, 'pdf');
                const provider = strField(payload, 'provider');
                const model = strField(payload, 'model');
                if (cwdField === null || pdfField === null || provider === null || model === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const listResult = await annotate.list(cwdField, pdfField);
                if (!listResult.ok) {
                    json(res, FAIL(listResult.error));
                    return;
                }
                if (listResult.value.length === 0) {
                    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
                    res.write('event: error\ndata: {"message":"no annotations to summarize"}\n\n');
                    res.end();
                    return;
                }
                const notesText = listResult.value.map((annotation) => {
                    const label = annotation.kind === 'highlight' ? '高亮' : annotation.kind === 'underline' ? '划线' : '注释';
                    return `P${annotation.page} [${label}]${annotation.comment !== undefined ? ` ${annotation.comment}` : ''}`;
                }).join('\n');
                const request = {
                    provider,
                    model,
                    mode: 'summarize',
                    text: notesText,
                    reasoningEffort: strOrEmpty(payload, 'reasoningEffort') ?? undefined,
                };
                res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
                let summary = '';
                try {
                    for await (const delta of llm.streamAsk(request, undefined, (note) => {
                        res.write(`event: note\ndata: ${JSON.stringify(note)}\n\n`);
                    }, (text) => {
                        res.write(`event: reasoning\ndata: ${JSON.stringify({ text })}\n\n`);
                    })) {
                        summary += delta;
                        res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
                    }
                    const saved = await notes.writeSummary(cwdField, pdfField, summary.trim());
                    if (saved.ok)
                        res.write(`event: done\ndata: ${JSON.stringify({ file: saved.value.file })}\n\n`);
                    else
                        res.write('event: error\ndata: {"message":"summary generated but write failed"}\n\n');
                }
                catch (error) {
                    res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
                }
                res.end();
                return;
            }
            if (pathname === '/dsh-reader/move') {
                const cwdField = strField(payload, 'cwd');
                const src = strField(payload, 'src');
                const dst = strField(payload, 'dst');
                if (cwdField === null || src === null || dst === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.move(cwdField, src, dst);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/copy') {
                const cwdField = strField(payload, 'cwd');
                const src = strField(payload, 'src');
                const dst = strField(payload, 'dst');
                if (cwdField === null || src === null || dst === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.copy(cwdField, src, dst);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/review/sync') {
                // Reconcile one directory's review index (正式/评价.md or tmp/待读清单.md):
                // adds an entry for every article that has none and drops the entries
                // whose article is gone, reporting both back to the panel.
                const cwdField = strField(payload, 'cwd');
                const dir = strOrEmpty(payload, 'dir') ?? '';
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await review.syncDirectory(cwdField, dir);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/remove') {
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                if (cwdField === null || rel === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.remove(cwdField, rel);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/promote') {
                // Promote a staging (tmp/) item into its own 正式/ article folder.
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                if (cwdField === null || rel === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.promote(cwdField, rel);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/expunge') {
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                if (cwdField === null || rel === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.expunge(cwdField, rel);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/write') {
                const cwdField = strField(payload, 'cwd');
                const rel = strField(payload, 'rel');
                const content = strOrEmpty(payload, 'content');
                if (cwdField === null || rel === null || content === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await files.writeText(cwdField, rel, content);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/ocr') {
                const task = (typeof payload === 'object' && payload !== null ? payload : {});
                const taskValue = task.task === 'formula' || task.task === 'content' ? task.task : null;
                const image = strField(payload, 'image');
                const model = strOrEmpty(payload, 'model');
                if (taskValue === null || image === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                try {
                    const result = await ocr.recognize(image, taskValue, model ?? undefined);
                    json(res, OK(result));
                }
                catch (error) {
                    json(res, FAIL({ code: 'internal', message: String(error) }));
                }
                return;
            }
            if (pathname === '/dsh-reader/search') {
                // Whole-library content search. Streams SSE frames: progress while the
                // index is lazily built (extraction + optional AI summaries), then a
                // result frame. Client abort cancels an in-flight index build.
                const cwdField = strField(payload, 'cwd');
                const query = strOrEmpty(payload, 'query');
                const provider = strField(payload, 'provider');
                const model = strField(payload, 'model');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const useAi = record.useAi !== false;
                if (cwdField === null || query === null || provider === null || model === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                const abort = new AbortController();
                const onClientClose = () => { if (!abort.signal.aborted)
                    abort.abort(); };
                req.on('close', onClientClose);
                res.on('close', onClientClose);
                try {
                    const result = await search.search(cwdField, {
                        query,
                        useAi,
                        provider,
                        model,
                        signal: abort.signal,
                        onProgress: (frame) => {
                            res.write(`event: progress\ndata: ${JSON.stringify(frame)}\n\n`);
                        },
                    });
                    res.write(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
                    res.write('event: done\ndata: {}\n\n');
                }
                catch (error) {
                    if (!abort.signal.aborted) {
                        res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
                    }
                }
                res.end();
                return;
            }
            if (pathname === '/dsh-reader/recommend/start') {
                // Launch a search in the BACKGROUND and answer at once with its job id.
                // The run is owned by the host from here on: closing the panel, changing
                // the reader view or reloading the page no longer touches it (that is
                // exactly what used to abort a search mid-flight).
                const parsed = parseRecommendRequest(payload);
                if (!parsed.ok) {
                    json(res, FAIL(parsed.error), 400);
                    return;
                }
                const sessionId = strOrEmpty(payload, 'sessionId') ?? '';
                const started = await recommendJobs.startSearch({
                    cwd: parsed.value.cwd,
                    sessionId,
                    config: parsed.value.config,
                    provider: parsed.value.provider,
                    model: parsed.value.model,
                    ...(effortField(payload) !== undefined ? { reasoningEffort: effortField(payload) } : {}),
                });
                if (!started.ok) {
                    json(res, FAIL({ code: 'internal', message: started.message }));
                    return;
                }
                json(res, OK({ job: started.job }));
                return;
            }
            if (pathname === '/dsh-reader/recommend/stream') {
                // Subscribe to one background job (SSE). This is a *view* of the run,
                // not its lifetime: dropping the connection only drops this subscriber.
                const jobId = strField(payload, 'jobId');
                if (jobId === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const from = typeof payload.from === 'number'
                    ? payload.from
                    : 0;
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                // One subscription's lifetime, kept in a holder because the terminal
                // event can arrive *inside* `subscribe` (while it replays the log) —
                // before the unsubscribe handle even exists.
                const stream = { closed: false, unsubscribe: null };
                const endStream = () => {
                    if (stream.closed)
                        return;
                    stream.closed = true;
                    stream.unsubscribe?.();
                    res.end();
                };
                const unsubscribe = recommendJobs.subscribe(jobId, from, (event) => {
                    if (stream.closed)
                        return;
                    writeJobFrame(res, event);
                    // A terminal event ends this subscription; the job itself stays
                    // parked, and its log is what a later re-attach replays.
                    if (event.kind !== 'progress')
                        endStream();
                });
                if (unsubscribe === null) {
                    // Unknown job (evicted, or the host restarted): tell the caller so it
                    // can fall back to a fresh search instead of waiting forever.
                    res.write(`event: error\ndata: ${JSON.stringify({ kind: 'error', message: 'unknown job' })}\n\n`);
                    res.end();
                    return;
                }
                stream.unsubscribe = unsubscribe;
                req.on('close', endStream);
                res.on('close', endStream);
                if (stream.closed)
                    unsubscribe();
                return;
            }
            if (pathname === '/dsh-reader/recommend/jobs') {
                // The workspace's background runs, newest first — how a re-opened panel
                // discovers a search that is still going (or finished while it was away).
                const cwdField = strOrEmpty(payload, 'cwd');
                if (cwdField === null || cwdField === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                json(res, OK({ jobs: recommendJobs.list(cwdField) }));
                return;
            }
            if (pathname === '/dsh-reader/recommend/seeds') {
                // The papers this workspace has READ, offered as search seeds. Read-only
                // and cheap: it is the same progress store the library badges use.
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                json(res, OK({ seeds: selectSeeds(await progress.list(cwdField)) }));
                return;
            }
            if (pathname === '/dsh-reader/recommend/stop') {
                const jobId = strField(payload, 'jobId');
                if (jobId === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                json(res, OK({ stopped: recommendJobs.stop(jobId) }));
                return;
            }
            if (pathname === '/dsh-reader/recommend') {
                // Fetch + rank candidates (no downloads). SSE: progress frames for
                // sources / ranking, then a result frame with the ranked candidates.
                // Setting `reset` clears the per-workspace recall instead.
                const cwdField = strField(payload, 'cwd');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                if (record.reset === true) {
                    if (cwdField === null) {
                        json(res, FAIL(BAD_REQUEST), 400);
                        return;
                    }
                    await recommend.resetRecall(cwdField);
                    json(res, OK({ reset: true }));
                    return;
                }
                // Kept for compatibility (older clients stream the run on this very
                // connection). The panel now uses /recommend/start + /recommend/stream,
                // where the run outlives the connection instead of being aborted by it.
                const parsed = parseRecommendRequest(payload);
                if (!parsed.ok) {
                    json(res, FAIL(parsed.error), 400);
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                const abort = new AbortController();
                const onClientClose = () => { if (!abort.signal.aborted)
                    abort.abort(); };
                req.on('close', onClientClose);
                res.on('close', onClientClose);
                try {
                    const result = await recommend.recommend(parsed.value.cwd, parsed.value.config, {
                        provider: parsed.value.provider,
                        model: parsed.value.model,
                        signal: abort.signal,
                        ...(effortField(payload) !== undefined ? { reasoningEffort: effortField(payload) } : {}),
                        onProgress: (frame) => {
                            res.write(`event: progress\ndata: ${JSON.stringify(frame)}\n\n`);
                        },
                    });
                    res.write(`event: result\ndata: ${JSON.stringify(result)}\n\n`);
                    res.write('event: done\ndata: {}\n\n');
                }
                catch (error) {
                    if (!abort.signal.aborted) {
                        res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
                    }
                }
                res.end();
                return;
            }
            if (pathname === '/dsh-reader/lookup') {
                // “I already know which paper this is”: title / arXiv id / DOI / author,
                // resolved against arXiv + Semantic Scholar + OpenAlex. No model spend —
                // the answer is indexed upstream, so ranking happens locally against the
                // parsed clues (`core/lookup.ts`). Cheap JSON reply, not SSE.
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const raw = typeof record.raw === 'string' ? record.raw : '';
                const overrides = {};
                if (typeof record.title === 'string')
                    overrides.title = record.title;
                if (typeof record.year === 'string')
                    overrides.year = record.year;
                if (typeof record.arxivId === 'string')
                    overrides.arxivId = record.arxivId;
                if (typeof record.doi === 'string')
                    overrides.doi = record.doi;
                // Authors arrive as a list from the form and as a single string from the
                // one-box mode; both are accepted, and the parser splits on separators.
                if (Array.isArray(record.authors)) {
                    overrides.authors = record.authors.filter((name) => typeof name === 'string');
                }
                else if (typeof record.authors === 'string') {
                    overrides.authors = record.authors.split(/[,，;；\n]/).map((name) => name.trim()).filter((name) => name !== '');
                }
                if (raw.trim() === '' && Object.keys(overrides).length === 0) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await lookup.lookup(cwdField, raw, overrides);
                json(res, result.ok ? OK(result.value) : FAIL(result.error), result.ok ? 200 : 400);
                return;
            }
            if (pathname === '/dsh-reader/recommend/locate') {
                // Precise-mode step 1: locate the exact referenced paper (verbatim
                // arXiv title query, no LLM). Cheap JSON reply, not SSE.
                const cwdField = strField(payload, 'cwd');
                const title = strField(payload, 'title');
                if (cwdField === null || title === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = await recommend.locate(cwdField, title);
                json(res, OK({ paper: record ?? null }));
                return;
            }
            if (pathname === '/dsh-reader/recommend/analyze') {
                // Precise-mode step 2: analyze the located paper along the reader's
                // template dimensions (background / motivation / ... / insights).
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const provider = strField(payload, 'provider');
                const model = strField(payload, 'model');
                const target = (typeof record.target === 'object' && record.target !== null ? record.target : {});
                const title = typeof target.title === 'string' ? target.title : '';
                const abstract = typeof target.abstract === 'string' ? target.abstract : '';
                if (provider === null || model === null || title === '' || abstract === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const template = typeof record.template === 'string' ? record.template : undefined;
                const result = await recommend.analyze({ title, abstract, published: typeof target.published === 'string' ? target.published : '' }, { provider, model, template, ...(effortField(payload) !== undefined ? { reasoningEffort: effortField(payload) } : {}) });
                json(res, OK(result));
                return;
            }
            if (pathname === '/dsh-reader/recommend/download/start') {
                // Launch a download batch in the BACKGROUND, exactly like a search: the
                // files keep coming down after the panel is closed, and each paper's
                // outcome arrives as its own `item` event.
                const cwdField = strField(payload, 'cwd');
                const picks = parsePicks(payload);
                if (cwdField === null || picks === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const after = parseDownloadAfter(payload);
                const started = await recommendJobs.startDownload({
                    cwd: cwdField,
                    sessionId: strOrEmpty(payload, 'sessionId') ?? '',
                    picks,
                    ...(after !== undefined ? { after } : {}),
                });
                if (!started.ok) {
                    json(res, FAIL({ code: 'internal', message: started.message }));
                    return;
                }
                json(res, OK({ job: started.job }));
                return;
            }
            if (pathname === '/dsh-reader/recommend/download') {
                // Download exactly the papers the user picked into library/tmp/.
                // Kept for compatibility; the panel uses the background route above.
                const cwdField = strField(payload, 'cwd');
                const picks = parsePicks(payload);
                if (cwdField === null || picks === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const results = await recommend.downloadPicks(cwdField, picks);
                json(res, OK({ items: results }));
                return;
            }
            if (pathname === '/dsh-reader/institutional/prepare') {
                // Half-auto institutional download, step 1: open the paper in the
                // user's real browser (their USTC CAS session) and stage downloads.
                const cwdField = strField(payload, 'cwd');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const target = (typeof record.target === 'object' && record.target !== null ? record.target : {});
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await institutional.prepare(cwdField, {
                    title: typeof target.title === 'string' ? target.title : '',
                    doi: typeof target.doi === 'string' ? target.doi : undefined,
                    url: typeof target.url === 'string' ? target.url : undefined,
                });
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/institutional/collect') {
                // Step 2: pick up the PDF the user just downloaded, validate + name +
                // move into library/tmp/.
                const cwdField = strField(payload, 'cwd');
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const target = (typeof record.target === 'object' && record.target !== null ? record.target : {});
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await institutional.collect(cwdField, {
                    title: typeof target.title === 'string' ? target.title : '',
                    source: typeof target.source === 'string' ? target.source : undefined,
                    // Prepare reports when the page was opened; only files downloaded
                    // after that count when we have to fall back to the browser's own
                    // (shared) download directory.
                    since: typeof target.since === 'number' ? target.since : undefined,
                });
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/references/download') {
                // Download one reference's PDF into library/tmp/ (when it has an arXiv id).
                const cwdField = strField(payload, 'cwd');
                const entryRaw = (typeof payload === 'object' && payload !== null ? payload : {}).entry;
                if (cwdField === null || typeof entryRaw !== 'object' || entryRaw === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const entry = entryRaw;
                const result = await references.downloadOne(cwdField, {
                    index: typeof entry.index === 'number' ? entry.index : 0,
                    raw: typeof entry.raw === 'string' ? entry.raw : '',
                    title: typeof entry.title === 'string' ? entry.title : '',
                    authors: typeof entry.authors === 'string' ? entry.authors : '',
                    year: typeof entry.year === 'string' ? entry.year : '',
                    venue: typeof entry.venue === 'string' ? entry.venue : '',
                });
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/kb/generate') {
                // Assemble every article's notes into 知识库/README.md and persist it.
                const cwdField = strField(payload, 'cwd');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const result = await knowledge.generate(cwdField);
                json(res, result.ok ? OK(result.value) : FAIL(result.error));
                return;
            }
            if (pathname === '/dsh-reader/kb/ask') {
                // Ask restricted to the read papers' notes. SSE stream like /ask.
                const cwdField = strField(payload, 'cwd');
                const provider = strField(payload, 'provider');
                const model = strField(payload, 'model');
                const question = strOrEmpty(payload, 'question');
                if (cwdField === null || provider === null || model === null || question === null || question.trim() === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const notes = await knowledge.readNotesText(cwdField);
                if (notes.text === '') {
                    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
                    res.write('event: error\ndata: {"message":"no read-paper notes to answer from"}\n\n');
                    res.end();
                    return;
                }
                res.writeHead(200, {
                    'content-type': 'text/event-stream; charset=utf-8',
                    'cache-control': 'no-cache',
                    connection: 'keep-alive',
                });
                const abort = new AbortController();
                const onClientClose = () => { if (!abort.signal.aborted)
                    abort.abort(); };
                req.on('close', onClientClose);
                res.on('close', onClientClose);
                try {
                    res.write(`event: progress\ndata: ${JSON.stringify({ message: `基于 ${notes.read} 篇已读论文的笔记作答` })}\n\n`);
                    for await (const delta of llm.streamKbAsk({ provider, model, question, notesText: notes.text, signal: abort.signal })) {
                        res.write(`event: delta\ndata: ${JSON.stringify({ text: delta })}\n\n`);
                    }
                    res.write('event: done\ndata: {}\n\n');
                }
                catch (error) {
                    if (!abort.signal.aborted) {
                        res.write(`event: error\ndata: ${JSON.stringify({ message: String(error) })}\n\n`);
                    }
                }
                res.end();
                return;
            }
            if (pathname === '/dsh-reader/chats') {
                // Upsert one ask thread (the client's save-on-change path). The thread
                // carries its own `id`, so a document may own several.
                const cwdField = strField(payload, 'cwd');
                const selected = strField(payload, 'selected');
                const id = strField(payload, 'id');
                if (cwdField === null || selected === null || selected === '' || id === null || id === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const rawTurns = Array.isArray(record.turns) ? record.turns : [];
                const parsed = parseThread({
                    id,
                    root: strOrEmpty(payload, 'root') ?? '',
                    selected,
                    modelKey: strOrEmpty(payload, 'modelKey') ?? '',
                    targetLang: record.targetLang === 'en' ? 'en' : 'zh',
                    reasoningEffort: strOrEmpty(payload, 'reasoningEffort') ?? undefined,
                    title: strOrEmpty(payload, 'title') ?? undefined,
                    turns: rawTurns,
                });
                if (parsed === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const stored = await chats.put(cwdField, parsed);
                json(res, OK({ thread: stored }));
                return;
            }
            if (pathname === '/dsh-reader/chats/rename') {
                const cwdField = strField(payload, 'cwd');
                const id = strField(payload, 'id');
                const title = strOrEmpty(payload, 'title');
                if (cwdField === null || id === null || title === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const thread = await chats.rename(cwdField, id, title);
                json(res, thread === null ? FAIL(BAD_REQUEST) : OK({ thread }));
                return;
            }
            if (pathname === '/dsh-reader/chats/remove') {
                // `id` drops one thread; `selected` (no id) drops every thread of one
                // document — used when a paper's whole history is cleared.
                const cwdField = strField(payload, 'cwd');
                const id = strOrEmpty(payload, 'id');
                const selected = strOrEmpty(payload, 'selected');
                if (cwdField === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                if (id !== null && id !== '') {
                    const removed = await chats.remove(cwdField, id);
                    json(res, OK({ removed: removed ? 1 : 0 }));
                    return;
                }
                if (selected !== null && selected !== '') {
                    const removed = await chats.removeForDocument(cwdField, selected);
                    json(res, OK({ removed }));
                    return;
                }
                json(res, FAIL(BAD_REQUEST), 400);
                return;
            }
            if (pathname === '/dsh-reader/glossary') {
                // Upsert one term (term + definition + optional aliases).
                const cwdField = strField(payload, 'cwd');
                const term = strField(payload, 'term');
                const definition = strOrEmpty(payload, 'definition');
                if (cwdField === null || term === null || definition === null || definition.trim() === '') {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const record = (typeof payload === 'object' && payload !== null ? payload : {});
                const aliases = Array.isArray(record.aliases)
                    ? record.aliases.filter((a) => typeof a === 'string')
                    : [];
                const entry = await glossary.upsert(cwdField, term, definition, aliases);
                json(res, entry === null ? FAIL(BAD_REQUEST) : OK(entry));
                return;
            }
            if (pathname === '/dsh-reader/glossary/remove') {
                const cwdField = strField(payload, 'cwd');
                const term = strField(payload, 'term');
                if (cwdField === null || term === null) {
                    json(res, FAIL(BAD_REQUEST), 400);
                    return;
                }
                const removed = await glossary.remove(cwdField, term);
                json(res, OK({ removed }));
                return;
            }
            res.writeHead(404);
            res.end();
            return;
        }
        res.writeHead(405);
        res.end();
    };
    return handler;
}
