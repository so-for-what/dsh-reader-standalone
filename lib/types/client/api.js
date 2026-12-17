/**
 * Browser client for the host /dsh-reader routes: typed JSON envelope calls
 * plus the raw PDF byte URL. Same-origin relative fetch (the page and the
 * routes share the webserver).
 * @module dsh-reader/client/api
 */
/** Transport failure (fetch threw or the response was not JSON). */
const TRANSPORT_ERROR = { code: 'internal', message: 'reader route unavailable' };
/** Decode a JSON envelope response; never throws. */
async function decodeEnvelope(response) {
    try {
        const envelope = await response.json();
        if (typeof envelope !== 'object' || envelope === null)
            return { ok: false, error: TRANSPORT_ERROR };
        const record = envelope;
        if (record.ok === true)
            return { ok: true, value: record.value };
        return { ok: false, error: record.error ?? TRANSPORT_ERROR };
    }
    catch {
        return { ok: false, error: TRANSPORT_ERROR };
    }
}
/** The raw PDF byte URL for one library file (no byte fetching here). */
export function fileUrl(cwd, path) {
    return `/dsh-reader/file?${new URLSearchParams({ cwd, path }).toString()}`;
}
/** Parse one SSE frame (the host writes `event:<name>` + `data:<json>`). */
function parseSseFrame(frame) {
    let event = '';
    let data = '';
    for (const line of frame.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:'))
            event = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:'))
            data += trimmed.slice(5).trim();
    }
    let parsed = null;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        parsed = null;
    }
    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {});
    if (event === 'delta')
        return { kind: 'delta', text: typeof record.text === 'string' ? record.text : '' };
    if (event === 'note') {
        const round = (value) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
        return {
            kind: 'note',
            note: {
                kind: record.kind === 'empty' ? 'empty' : 'retry',
                attempt: round(record.attempt),
                total: round(record.total),
                reason: typeof record.reason === 'string' ? record.reason : '',
            },
        };
    }
    if (event === 'done')
        return { kind: 'done' };
    if (event === 'error')
        return { kind: 'error', message: typeof record.message === 'string' ? record.message : 'ask failed' };
    return null;
}
/** Parse one search SSE frame (progress / result / done / error). */
function parseSearchFrame(frame) {
    let event = '';
    let data = '';
    for (const line of frame.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:'))
            event = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:'))
            data += trimmed.slice(5).trim();
    }
    if (event === 'done')
        return { kind: 'done' };
    if (event === 'error') {
        let message = 'search failed';
        try {
            const parsed = JSON.parse(data);
            if (typeof parsed.message === 'string')
                message = parsed.message;
        }
        catch { /* keep fallback */ }
        return { kind: 'error', message };
    }
    let parsed = null;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return null;
    }
    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {});
    if (event === 'progress') {
        const stage = record.stage === 'scan' || record.stage === 'extract' || record.stage === 'ai' ? record.stage : null;
        if (stage === null)
            return null;
        return {
            kind: 'progress',
            stage,
            done: typeof record.done === 'number' ? record.done : 0,
            total: typeof record.total === 'number' ? record.total : 0,
            message: typeof record.message === 'string' ? record.message : '',
        };
    }
    if (event === 'result')
        return { kind: 'result', result: record };
    return null;
}
/** POST one search request and yield its SSE events. */
async function* searchSse(payload, signal) {
    let response;
    try {
        response = await fetch('/dsh-reader/search', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
        });
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        yield { kind: 'error', message: TRANSPORT_ERROR.message };
        return;
    }
    if (!response.ok || response.body === null) {
        yield { kind: 'error', message: `search failed: ${response.status}` };
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const event = parseSearchFrame(frame);
                if (event !== null)
                    yield event;
            }
        }
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        throw caught;
    }
    finally {
        reader.releaseLock();
    }
}
/** POST a JSON payload to one SSE route and yield its parsed events. */
async function* postSse(path, payload, signal) {
    let response;
    try {
        response = await fetch(path, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
        });
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        yield { kind: 'error', message: TRANSPORT_ERROR.message };
        return;
    }
    if (!response.ok || response.body === null) {
        yield { kind: 'error', message: `request failed: ${response.status}` };
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const event = parseSseFrame(frame);
                if (event !== null)
                    yield event;
            }
        }
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        throw caught;
    }
    finally {
        reader.releaseLock();
    }
}
/** Typed reader operations over the wire. */
export class ReaderApi {
    /** List one library directory (rel path; '' = library root). */
    async list(cwd, path = '') {
        let response;
        try {
            response = await fetch(`/dsh-reader/list?${new URLSearchParams({ cwd, path }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Fetch a PDF's bytes (rejects on HTTP error; caller handles). */
    async fetchPdf(cwd, path) {
        const response = await fetch(fileUrl(cwd, path));
        if (!response.ok)
            throw new Error(`pdf fetch failed: ${response.status}`);
        return response.arrayBuffer();
    }
    /**
     * Does one library-relative path still exist?
     *
     * `candidate.inLibrary` is a snapshot taken when the paper was *located* and
     * it is persisted with the result, so a file the reader later deleted (or
     * moved to the trash) keeps advertising “already in the library” and hides
     * the download button for a paper that is no longer there. Ask the host,
     * which stats the file, and only trust the marker when this says yes.
     */
    async fileExists(cwd, path) {
        try {
            // The route only serves GET, so ask with GET and drop the body: the
            // envelope is decided by the status code alone.
            const response = await fetch(`/dsh-reader/file?${new URLSearchParams({ cwd, path }).toString()}`);
            void response.body?.cancel().catch(() => undefined);
            return response.ok;
        }
        catch {
            // A transport failure must not turn a real copy into “missing”: that
            // would offer a duplicate download for a file the library has.
            return true;
        }
    }
    /** Fetch a markdown file's text (rejects on HTTP error; caller handles). */
    async fetchText(cwd, path) {
        const response = await fetch(fileUrl(cwd, path));
        if (!response.ok)
            throw new Error(`text fetch failed: ${response.status}`);
        return response.text();
    }
    /** List the in-place PDF annotations. */
    async listAnnotations(cwd, pdf) {
        let response;
        try {
            response = await fetch(`/dsh-reader/annotations?${new URLSearchParams({ cwd, pdf }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Write one annotation directly into the PDF. */
    async addAnnotation(cwd, pdf, input) {
        let response;
        try {
            response = await fetch('/dsh-reader/annotate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, pdf, ...input }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Remove one annotation from the PDF. */
    async removeAnnotation(cwd, pdf, id) {
        let response;
        try {
            response = await fetch('/dsh-reader/unannotate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, pdf, id }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Update one annotation's /Contents text. */
    async updateAnnotation(cwd, pdf, id, contents) {
        let response;
        try {
            response = await fetch('/dsh-reader/update', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, pdf, id, contents }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** List selectable provider/model pairs for the AI sidebar. */
    async listModels() {
        let response;
        try {
            response = await fetch('/dsh-reader/models');
        }
        catch {
            return [];
        }
        const envelope = await decodeEnvelope(response);
        return envelope.ok ? envelope.value : [];
    }
    /** Stream one AI ask (translate/elaborate/question/template) as SSE events. */
    async *ask(payload, signal) {
        yield* postSse('/dsh-reader/ask', payload, signal);
    }
    /** Stream a whole-notes summary into `<pdf>.summary.md`. */
    async *summarize(payload, signal) {
        yield* postSse('/dsh-reader/summarize', payload, signal);
    }
    /** Extract a continuous page range's plain text via the host (pdf.js). */
    async extractText(cwd, pdf, from, to) {
        let response;
        try {
            response = await fetch(`/dsh-reader/text?${new URLSearchParams({ cwd, pdf, from: String(from), to: String(to) }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Recognize one captured PDF region via the host's vision model. */
    async recognize(imageDataUrl, task, model) {
        let response;
        try {
            response = await fetch('/dsh-reader/ocr', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ image: imageDataUrl, task, model }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Stream one whole-library content search (SSE: progress → result). */
    async *searchLibrary(payload, signal) {
        yield* searchSse(payload, signal);
    }
    /** Stream one “find & download papers into tmp/” round (SSE: progress → result). */
    async *recommend(payload, signal) {
        yield* recommendSse(payload, signal);
    }
    /**
     * Launch a search as a BACKGROUND job and return at once.
     *
     * Preferred over `recommend()`: the run belongs to the host, so closing the
     * panel (or reloading the page) no longer stops it. Follow it with
     * `streamRecommendJob`, and re-attach later with `listRecommendJobs`.
     */
    async startRecommendJob(payload) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/start', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Launch a download batch as a BACKGROUND job and return at once.
     *
     * Preferred over `downloadPicks()` for the same reason `startRecommendJob` is
     * preferred over `recommend()`: the files keep landing with the panel closed,
     * and several batches (or single papers) may be in flight at the same time.
     */
    async startRecommendDownload(payload) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/download/start', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Subscribe to one background job from sequence `from` (0 = full replay).
     * Aborting the signal only detaches this subscriber — the run keeps going.
     */
    async *streamRecommendJob(jobId, from, signal) {
        yield* recommendJobSse(jobId, from, signal);
    }
    /** The workspace's background runs, newest first. */
    async listRecommendJobs(cwd) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/jobs', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * The papers this workspace has READ, as candidate search seeds.
     *
     * Titles come from the file names (paper-inbox convention), so the caller
     * treats them as fuzzy hints, not as citable metadata.
     */
    async listRecommendSeeds(cwd) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/seeds', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Stop a background run (no-op when it already finished). */
    async stopRecommendJob(jobId) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/stop', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jobId }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Clear the per-workspace recommend recall (previously seen papers return). */
    async resetRecall(cwd) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, reset: true }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Download exactly the picked papers into library/tmp/. */
    async downloadPicks(cwd, picks) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/download', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, papers: picks }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Look a paper up by clue(s): title / arXiv id / DOI / author.
     *
     * Unlike `locatePaper` this is not anchored on a single verbatim title — it
     * queries arXiv + Semantic Scholar + OpenAlex and ranks what comes back
     * against the parsed clues. No model call is made, so it costs nothing.
     */
    async lookupPaper(cwd, request) {
        let response;
        try {
            response = await fetch('/dsh-reader/lookup', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, ...request }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Precise-mode step 1: locate the exact referenced paper (no LLM, cheap). */
    async locatePaper(cwd, title) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/locate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, title }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Precise-mode step 2: analyze the located paper along template dimensions. */
    async analyzePaper(target, opts) {
        let response;
        try {
            response = await fetch('/dsh-reader/recommend/analyze', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ target, provider: opts.provider, model: opts.model, template: opts.template, reasoningEffort: opts.reasoningEffort }),
                signal: opts.signal,
            });
        }
        catch (caught) {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Institutional half-auto download, step 1: open in browser + stage. */
    async instPrepare(cwd, target) {
        let response;
        try {
            response = await fetch('/dsh-reader/institutional/prepare', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, target }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Institutional half-auto download, step 2: collect + rename into tmp/. */
    async instCollect(cwd, target) {
        let response;
        try {
            response = await fetch('/dsh-reader/institutional/collect', {
                method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ cwd, target }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Auto-extract a document outline (host heuristic) when the PDF has none. */
    async autoOutline(cwd, pdf) {
        let response;
        try {
            response = await fetch(`/dsh-reader/outline-auto?${new URLSearchParams({ cwd, pdf }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Extract the reference list of a library PDF (host-side text parsing). */
    async references(cwd, pdf) {
        let response;
        try {
            response = await fetch(`/dsh-reader/references?${new URLSearchParams({ cwd, pdf }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Download one reference's PDF into library/tmp/ (when it has an arXiv id). */
    async downloadReference(cwd, entry) {
        let response;
        try {
            response = await fetch('/dsh-reader/references/download', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, entry }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Collect every article + its notes for the knowledge-base view. */
    async kbCollect(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/kb?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Assemble + write the knowledge-base markdown into library/知识库/. */
    async kbGenerate(cwd) {
        let response;
        try {
            response = await fetch('/dsh-reader/kb/generate', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Stream an answer restricted to the read papers' notes (KB ask mode). */
    async *kbAsk(payload, signal) {
        yield* postSse('/dsh-reader/kb/ask', payload, signal);
    }
    /** List every glossary entry of one workspace. */
    async glossaryList(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/glossary?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Insert or update one glossary term. */
    async glossaryUpsert(cwd, term, definition, aliases = []) {
        let response;
        try {
            response = await fetch('/dsh-reader/glossary', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, term, definition, aliases }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Remove one glossary term. */
    async glossaryRemove(cwd, term) {
        let response;
        try {
            response = await fetch('/dsh-reader/glossary/remove', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, term }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Build the library-wide citation graph (host: PDF reference text). */
    async citations(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/citations?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** In-library reverse citations: who cites the given PDF (free, offline). */
    async citedByLibrary(cwd, pdf) {
        let response;
        try {
            response = await fetch(`/dsh-reader/cited-by?${new URLSearchParams({ cwd, pdf }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Open-web reverse citations via OpenAlex: locate by title, list citing works. */
    async citedByOnline(cwd, title) {
        let response;
        try {
            response = await fetch(`/dsh-reader/cited-by/online?${new URLSearchParams({ cwd, title }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * List the stored ask threads of one document, most recently updated first —
     * a document may own several (see the session picker in the AI sidebar).
     */
    async chatList(cwd, selected) {
        let response;
        try {
            const params = selected === undefined || selected === ''
                ? { cwd }
                : { cwd, pdf: selected };
            response = await fetch(`/dsh-reader/chats?${new URLSearchParams(params).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Read exactly one stored ask thread by id. */
    async chatGet(cwd, id) {
        let response;
        try {
            response = await fetch(`/dsh-reader/chats?${new URLSearchParams({ cwd, id }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Persist one ask thread (upsert by its own id). */
    async chatSave(cwd, thread) {
        let response;
        try {
            response = await fetch('/dsh-reader/chats', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, ...thread }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Rename one stored ask thread. */
    async chatRename(cwd, id, title) {
        let response;
        try {
            response = await fetch('/dsh-reader/chats/rename', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, id, title }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Drop stored ask threads: one by `id`, or every thread of a document when
     * only `selected` is given.
     */
    async chatRemove(cwd, target) {
        let response;
        try {
            response = await fetch('/dsh-reader/chats/remove', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, ...target }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Read all per-workspace reading progress records. */
    async listProgress(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/progress?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Update one file's reading progress (any subset of status / star / page). */
    async setProgress(cwd, rel, patch) {
        let response;
        try {
            response = await fetch('/dsh-reader/progress', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, rel, ...patch }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Read every per-workspace reading-time record. */
    async readtimeList(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/readtime?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Append active-reading ms to one file's calendar-day bucket. */
    async addReadtime(cwd, rel, date, ms) {
        let response;
        try {
            response = await fetch('/dsh-reader/readtime', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, rel, date, ms }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Reconcile one directory's review index (正式/评价.md, tmp/待读清单.md).
     *
     * Adds an entry for every article that has none and drops the entries whose
     * article is gone.
     */
    async reviewSync(cwd, dir) {
        return this.postEnvelope('/dsh-reader/review/sync', { cwd, dir });
    }
    /** Current build-alignment status (staleness of lib/ and web/ against src/). */
    async rebuildStatus() {
        let response;
        try {
            response = await fetch('/dsh-reader/rebuild');
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Start a rebuild of whichever side is behind; returns at once. */
    async rebuildStart() {
        return this.postEnvelope('/dsh-reader/rebuild', {});
    }
    // ─── background AI generation (ask jobs) ──────────────────────────────────
    /**
     * Launch a generation as a BACKGROUND job and return at once.
     *
     * Preferred over `ask()`: the run belongs to the host, so closing the panel
     * (or reloading the page) no longer aborts it. Follow it with
     * `streamAskJob`, and re-attach later with `listAskJobs`.
     */
    async startAskJob(payload) {
        let response;
        try {
            response = await fetch('/dsh-reader/ask/start', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Launch the whole-notes summarize as a BACKGROUND job.
     *
     * Its own entry point because the host builds the request from the PDF's
     * annotations (the client never sees that text), and the summary file is
     * written by the host when the run settles.
     */
    async startSummarizeJob(payload) {
        let response;
        try {
            response = await fetch('/dsh-reader/summarize/start', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /**
     * Watch one background run (SSE). The first frame carries the output so far,
     * so attaching late never loses text. Aborting the signal only detaches this
     * subscriber — the run keeps going.
     */
    async *streamAskJob(jobId, signal) {
        yield* askJobSse(jobId, signal);
    }
    /** This workspace's runs, newest first (what a re-opened panel resumes from). */
    async listAskJobs(cwd) {
        let response;
        try {
            response = await fetch('/dsh-reader/ask/jobs', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Stop a background run (no-op when it already finished). */
    async stopAskJob(jobId) {
        let response;
        try {
            response = await fetch('/dsh-reader/ask/stop', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ jobId }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Move a file/directory into another library directory. */
    async move(cwd, src, dst) {
        return this.postEnvelope('/dsh-reader/move', { cwd, src, dst });
    }
    /** Copy a file/directory into another library directory. */
    async copy(cwd, src, dst) {
        return this.postEnvelope('/dsh-reader/copy', { cwd, src, dst });
    }
    /** Promote a staging-area (tmp/) item into its own 正式/ article folder. */
    async promote(cwd, rel) {
        return this.postEnvelope('/dsh-reader/promote', { cwd, rel });
    }
    /** Move a file/directory into the library recycle bin (soft delete). */
    async remove(cwd, rel) {
        return this.postEnvelope('/dsh-reader/remove', { cwd, rel });
    }
    /** Permanently delete a trashed file/directory (trash-only). */
    async expunge(cwd, rel) {
        return this.postEnvelope('/dsh-reader/expunge', { cwd, rel });
    }
    /** Write markdown text into a library .md file. */
    async writeMarkdown(cwd, rel, content) {
        return this.postEnvelope('/dsh-reader/write', { cwd, rel, content });
    }
    /** Export the current PDF's annotations to `<pdf>.annotations.md`. */
    async exportAnnotations(cwd, pdf) {
        let response;
        try {
            response = await fetch('/dsh-reader/export', {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ cwd, pdf }),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        const result = await decodeEnvelope(response);
        return result;
    }
    /** POST a JSON body and decode the envelope (never throws). */
    /** POST one JSON payload and decode the standard envelope (default `{path}`). */
    async postEnvelope(path, payload) {
        let response;
        try {
            response = await fetch(path, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Load the workspace's research map (three-level 领域追溯 layer). */
    async researchMapGet(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/research-map?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Replace the whole map (question edits, merges, anchor label changes). */
    async researchMapReplace(cwd, map) {
        return this.postEnvelope('/dsh-reader/research-map', { cwd, map });
    }
    /** Add (or find by exact text) a research question under an anchor. */
    async researchMapAddQuestion(cwd, anchor, text) {
        return this.postEnvelope('/dsh-reader/research-map/question', { cwd, anchor, text });
    }
    /** Link one paper to one question. */
    async researchMapTag(cwd, rel, questionId, stance) {
        return this.postEnvelope('/dsh-reader/research-map/tag', { cwd, rel, questionId, stance, source: 'manual' });
    }
    /** Render the weekly digest into library/研究地图/周报-<day>.md. */
    async researchMapReport(cwd) {
        return this.postEnvelope('/dsh-reader/research-map/report', { cwd });
    }
    /** Start an AI tagging run over read-but-untagged papers. */
    async researchTaggingStart(cwd, provider, model) {
        return this.postEnvelope('/dsh-reader/research-tagging/start', { cwd, provider, model });
    }
    /** List this workspace's tagging jobs. */
    async researchTaggingJobs(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/research-tagging/jobs?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Propose research questions for one paper (lexical first, model if undecided). */
    async researchSuggest(cwd, rel, options = {}) {
        return this.postEnvelope('/dsh-reader/research-suggest', { cwd, rel, ...options });
    }
    /** Batch proposals for the worklist. */
    async researchSuggestBatch(cwd, rels, options = {}) {
        return this.postEnvelope('/dsh-reader/research-suggest/batch', { cwd, rels, ...options });
    }
    /** Read-but-untagged papers worth asking about. */
    async researchSuggestWorklist(cwd) {
        let response;
        try {
            response = await fetch(`/dsh-reader/research-suggest/worklist?${new URLSearchParams({ cwd }).toString()}`);
        }
        catch {
            return { ok: false, error: TRANSPORT_ERROR };
        }
        return decodeEnvelope(response);
    }
    /** Record the reader's verdict on a suggestion. */
    async researchSuggestRecord(cwd, rel, accepted) {
        return this.postEnvelope('/dsh-reader/research-suggest/record', { cwd, rel, accepted });
    }
    /** Stop one running tagging job. */
    async researchTaggingStop(cwd, jobId) {
        return this.postEnvelope('/dsh-reader/research-tagging/stop', { cwd, jobId });
    }
}
const PROGRESS_STAGES = ['translate', 'fetch', 'rank', 'supplement', 'finalize'];
/** Parse one recommend SSE frame (progress / result / done / error). */
function parseRecommendFrame(frame) {
    let event = '';
    let data = '';
    for (const line of frame.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('event:'))
            event = trimmed.slice(6).trim();
        else if (trimmed.startsWith('data:'))
            data += trimmed.slice(5).trim();
    }
    if (event === 'done')
        return { kind: 'done' };
    if (event === 'error') {
        let message = 'recommend failed';
        try {
            const parsed = JSON.parse(data);
            if (typeof parsed.message === 'string')
                message = parsed.message;
        }
        catch { /* keep fallback */ }
        return { kind: 'error', message };
    }
    let parsed = null;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return null;
    }
    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {});
    if (event === 'progress') {
        // Unknown stages degrade to 'fetch' instead of dropping the frame: the
        // message is the part the user actually needs to see.
        const raw = typeof record.stage === 'string' ? record.stage : '';
        const stage = (PROGRESS_STAGES.includes(raw) ? raw : 'fetch');
        return {
            kind: 'progress',
            stage,
            message: typeof record.message === 'string' ? record.message : '',
            round: typeof record.round === 'number' ? record.round : undefined,
            done: typeof record.done === 'number' ? record.done : undefined,
            total: typeof record.total === 'number' ? record.total : undefined,
        };
    }
    if (event === 'result') {
        return { kind: 'result', result: record };
    }
    return null;
}
/**
 * Parse one background-job SSE frame. The host writes the whole event object as
 * `data`, so an unknown/older frame shape is dropped rather than guessed at.
 */
function parseJobFrame(frame) {
    let data = '';
    for (const line of frame.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:'))
            data += trimmed.slice(5).trim();
    }
    if (data === '')
        return null;
    let parsed;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return null;
    }
    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {});
    const seq = typeof record.seq === 'number' ? record.seq : 0;
    if (seq <= 0)
        return null;
    if (record.kind === 'result' && typeof record.result === 'object' && record.result !== null) {
        return { seq, kind: 'result', result: record.result };
    }
    // One paper of a download batch finished. Dropping this frame (as an early
    // version did) silently loses every saved file's outcome.
    if (record.kind === 'item' && typeof record.item === 'object' && record.item !== null) {
        return { seq, kind: 'item', item: record.item };
    }
    if (record.kind === 'error') {
        return { seq, kind: 'error', message: typeof record.message === 'string' ? record.message : 'recommend failed' };
    }
    if (record.kind === 'stopped')
        return { seq, kind: 'stopped' };
    if (record.kind === 'done')
        return { seq, kind: 'done' };
    if (record.kind === 'progress') {
        const raw = (typeof record.progress === 'object' && record.progress !== null ? record.progress : {});
        return {
            seq,
            kind: 'progress',
            progress: {
                stage: typeof raw.stage === 'string' ? raw.stage : 'fetch',
                message: typeof raw.message === 'string' ? raw.message : '',
                ...(typeof raw.round === 'number' ? { round: raw.round } : {}),
                ...(typeof raw.completed === 'number' ? { completed: raw.completed } : {}),
                ...(typeof raw.done === 'number' ? { done: raw.done } : {}),
                ...(typeof raw.total === 'number' ? { total: raw.total } : {}),
            },
        };
    }
    return null;
}
/**
 * Subscribe to one background job. Breaking this stream (panel closed, page
 * reloaded) detaches the subscriber only: the host keeps running and the next
 * subscription replays the log from `from`.
 */
async function* recommendJobSse(jobId, from, signal) {
    let response;
    try {
        response = await fetch('/dsh-reader/recommend/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jobId, from }),
            signal,
        });
    }
    catch {
        // An aborted fetch is a normal detach, not a failure worth reporting.
        if (signal !== undefined && signal.aborted)
            return;
        throw new Error(TRANSPORT_ERROR.message);
    }
    if (!response.ok || response.body === null)
        throw new Error(`recommend stream failed: ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const event = parseJobFrame(frame);
                if (event !== null)
                    yield event;
            }
        }
    }
    finally {
        reader.releaseLock();
    }
}
/** Parse one ask-job frame (the host writes `event:<name>` + `data:<json>`). */
function parseAskJobFrame(frame) {
    let data = '';
    for (const line of frame.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.startsWith('data:'))
            data += trimmed.slice(5).trim();
    }
    if (data === '')
        return null;
    let parsed;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return null;
    }
    const record = (typeof parsed === 'object' && parsed !== null ? parsed : {});
    const seq = typeof record.seq === 'number' ? record.seq : 0;
    if (seq <= 0)
        return null;
    switch (record.kind) {
        case 'text':
            return {
                kind: 'text',
                seq,
                text: typeof record.text === 'string' ? record.text : '',
                // The snapshot frame also carries the thinking accumulated so far.
                ...(typeof record.reasoning === 'string' ? { reasoning: record.reasoning } : {}),
            };
        case 'delta':
            return { kind: 'delta', seq, text: typeof record.text === 'string' ? record.text : '' };
        case 'reasoning':
            return { kind: 'reasoning', seq, text: typeof record.text === 'string' ? record.text : '' };
        case 'note': {
            const note = (typeof record.note === 'object' && record.note !== null ? record.note : {});
            if (note.kind !== 'retry' && note.kind !== 'empty')
                return null;
            return {
                kind: 'note',
                seq,
                note: {
                    kind: note.kind,
                    attempt: typeof note.attempt === 'number' ? note.attempt : 0,
                    total: typeof note.total === 'number' ? note.total : 0,
                    reason: typeof note.reason === 'string' ? note.reason : '',
                },
            };
        }
        case 'done':
            return { kind: 'done', seq };
        case 'stopped':
            return { kind: 'stopped', seq };
        case 'error':
            return { kind: 'error', seq, message: typeof record.message === 'string' ? record.message : 'generation failed' };
        default:
            return null;
    }
}
/** Stream one background ask job (SSE: snapshot → deltas → terminal frame). */
async function* askJobSse(jobId, signal) {
    let response;
    try {
        response = await fetch('/dsh-reader/ask/stream', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ jobId }),
            signal,
        });
    }
    catch {
        // An aborted fetch is a normal detach, not a failure worth reporting.
        if (signal !== undefined && signal.aborted)
            return;
        throw new Error(TRANSPORT_ERROR.message);
    }
    if (!response.ok || response.body === null)
        throw new Error(`ask stream failed: ${response.status}`);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const event = parseAskJobFrame(frame);
                if (event !== null)
                    yield event;
            }
        }
    }
    finally {
        reader.releaseLock();
    }
}
/** POST one recommend request and yield its SSE events. */
async function* recommendSse(payload, signal) {
    let response;
    try {
        response = await fetch('/dsh-reader/recommend', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
            signal,
        });
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        yield { kind: 'error', message: TRANSPORT_ERROR.message };
        return;
    }
    if (!response.ok || response.body === null) {
        yield { kind: 'error', message: `recommend failed: ${response.status}` };
        return;
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        while (true) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            let sep;
            while ((sep = buffer.indexOf('\n\n')) >= 0) {
                const frame = buffer.slice(0, sep);
                buffer = buffer.slice(sep + 2);
                const event = parseRecommendFrame(frame);
                if (event !== null)
                    yield event;
            }
        }
    }
    catch (caught) {
        if (signal !== undefined && signal.aborted) {
            yield { kind: 'done' };
            return;
        }
        throw caught;
    }
    finally {
        reader.releaseLock();
    }
}
