/**
 * Semantic Scholar as a third paper source.
 *
 * Why a third source at all: arXiv is a *distribution* index (everything, sorted
 * by its own relevance) while S2 is a *citation-aware* one — it knows venues and
 * citation counts, and its relevance search is widely considered the best of the
 * free options. It is also the only source here that can answer “papers like this
 * one” for a specific paper, which is what the reader's “find similar” wants.
 *
 * Two constraints shape this adapter:
 *
 * - **The key is optional.** With `S2_API_KEY` set the requests carry an
 *   `x-api-key` header and get a much larger quota; without it they go to the
 *   public pool, which throttles hard (429 was observed within a handful of
 *   calls). Either way the calls are serialized onto a ≥1.1s grid and retried.
 * - **Ids must line up with arXiv's.** When S2 knows the arXiv id we use IT as the
 *   candidate id, so the funnel's de-duplication, the “already in the library”
 *   match and the per-candidate download state all see one paper once. Only papers
 *   with no arXiv id get an `s2:`-prefixed id.
 *
 * Type-only import of the recommender's records keeps this module free of a
 * runtime cycle: `recommend.ts` imports this file's function, and this file
 * imports nothing back at runtime.
 * @module dsh-reader/host/semantic-scholar
 */
import { describeFetchError } from "./net.js";
const S2_SEARCH_API = 'https://api.semanticscholar.org/graph/v1/paper/search';
/** Fields one search/recommendation call asks for (they must all be listed). */
const S2_FIELDS = 'title,abstract,authors,year,publicationDate,externalIds,url,venue,citationCount,openAccessPdf';
/** S2's own cap on `limit` per request. */
const S2_MAX_LIMIT = 100;
/** Attempts per request: 429 (public pool) and transient 5xx are both retried. */
const S2_MAX_ATTEMPTS = 3;
const S2_RETRY_BASE_MS = 1200;
/**
 * Minimum spacing between S2 calls.
 *
 * The public pool tolerates roughly one request per second; measured 429s came
 * back within a handful of rapid calls. With a key the ceiling is higher, but the
 * funnel only issues a few calls per run, so one grid for both is simpler and
 * slower by nothing that matters.
 */
const S2_MIN_INTERVAL_MS = 1100;
let s2NextSlot = 0;
/** Serialise S2 calls onto a ≥S2_MIN_INTERVAL_MS grid. */
async function s2Throttle() {
    const now = Date.now();
    const wait = Math.max(0, s2NextSlot - now);
    s2NextSlot = Math.max(now, s2NextSlot) + S2_MIN_INTERVAL_MS;
    if (wait > 0)
        await new Promise((resolve) => setTimeout(resolve, wait));
}
/**
 * Headers for one request. No key is a valid configuration — the public pool
 * answers, just slowly — so this never throws.
 */
export function semanticScholarHeaders(apiKey) {
    return apiKey === '' ? {} : { 'x-api-key': apiKey };
}
/** Where the API key comes from (empty = public pool). */
export function semanticScholarApiKey(env = process.env) {
    return (env.S2_API_KEY ?? '').trim();
}
/** One non-empty author name list, joined the way the cards expect. */
function authorsOf(value) {
    if (!Array.isArray(value))
        return '';
    return value
        .map((item) => {
        const record = (typeof item === 'object' && item !== null ? item : {});
        return typeof record.name === 'string' ? record.name.trim() : '';
    })
        .filter((name) => name !== '')
        .join(', ');
}
/**
 * Map one S2 paper record onto the recommender's shape; null when it carries no
 * usable identity (S2 sometimes returns stubs without a title or any id).
 */
export function mapSemanticScholarPaper(raw) {
    const record = (typeof raw === 'object' && raw !== null ? raw : {});
    const title = typeof record.title === 'string' ? record.title.trim() : '';
    if (title === '')
        return null;
    const external = (typeof record.externalIds === 'object' && record.externalIds !== null
        ? record.externalIds
        : {});
    const arxiv = typeof external.ArXiv === 'string' ? external.ArXiv.trim() : '';
    const paperId = typeof record.paperId === 'string' ? record.paperId.trim() : '';
    // Prefer the arXiv id: it is the id space the rest of the pipeline speaks.
    const id = arxiv !== '' ? arxiv : paperId !== '' ? `s2:${paperId}` : '';
    if (id === '')
        return null;
    const openPdf = (typeof record.openAccessPdf === 'object' && record.openAccessPdf !== null
        ? record.openAccessPdf
        : {});
    const openPdfUrl = typeof openPdf.url === 'string' ? openPdf.url.trim() : '';
    const year = typeof record.year === 'number' ? String(record.year) : '';
    const published = typeof record.publicationDate === 'string' && record.publicationDate !== ''
        ? record.publicationDate.slice(0, 10)
        : year !== '' ? `${year}-01-01` : '';
    return {
        id,
        source: 'semantic-scholar',
        title,
        authors: authorsOf(record.authors),
        published,
        abstract: typeof record.abstract === 'string' ? record.abstract : '',
        absUrl: typeof record.url === 'string' && record.url !== ''
            ? record.url
            : arxiv !== '' ? `https://arxiv.org/abs/${arxiv}` : '',
        pdfUrl: arxiv !== '' ? `https://arxiv.org/pdf/${arxiv}` : openPdfUrl,
        ...(typeof record.venue === 'string' && record.venue.trim() !== '' ? { venue: record.venue.trim() } : {}),
        ...(typeof record.citationCount === 'number' && Number.isFinite(record.citationCount)
            ? { citationCount: Math.max(0, Math.floor(record.citationCount)) }
            : {}),
    };
}
/** S2's `year` range clause for a time window ('' when unbounded). */
export function semanticScholarYearRange(days, now = Date.now()) {
    if (!Number.isFinite(days) || days <= 0)
        return '';
    const from = new Date(now - days * 86_400_000).getFullYear();
    if (!Number.isFinite(from))
        return '';
    return `${from}-`;
}
/** Run one S2 search/recommendation URL and map its `data` array. */
async function s2Request(url, apiKey, signal, fetchImpl) {
    let lastFailure = '';
    for (let attempt = 1; attempt <= S2_MAX_ATTEMPTS; attempt += 1) {
        await s2Throttle();
        try {
            const response = await fetchImpl(url.toString(), {
                signal,
                headers: semanticScholarHeaders(apiKey),
            });
            if (response.status === 429 || response.status >= 500) {
                lastFailure = response.status === 429
                    ? 'Semantic Scholar 公共池限流（429，配置 S2_API_KEY 可提高配额）'
                    : `semantic scholar api ${response.status}`;
                if (attempt < S2_MAX_ATTEMPTS) {
                    await new Promise((resolve) => setTimeout(resolve, S2_RETRY_BASE_MS * attempt));
                    continue;
                }
                throw new Error(lastFailure);
            }
            if (!response.ok)
                throw new Error(`semantic scholar api ${response.status}`);
            const payload = (await response.json());
            const data = (typeof payload === 'object' && payload !== null
                ? payload.data
                : undefined);
            if (!Array.isArray(data))
                return [];
            return data
                .map(mapSemanticScholarPaper)
                .filter((record) => record !== null);
        }
        catch (error) {
            // A real abort propagates immediately; anything else gets a retry.
            if (signal?.aborted === true)
                throw error;
            if (attempt >= S2_MAX_ATTEMPTS)
                throw error;
            lastFailure = describeFetchError(error, 'semantic scholar');
            await new Promise((resolve) => setTimeout(resolve, S2_RETRY_BASE_MS * attempt));
        }
    }
    throw new Error(lastFailure === '' ? 'semantic scholar 无响应' : lastFailure);
}
/**
 * Fetch S2 candidates for one query.
 *
 * Each topic phrase is its own relevance query (the same sub-topic-per-call shape
 * the arXiv source uses, so a multi-class need keeps quota per category); a
 * `preciseTitle` is looked up first and flagged `isTarget`.
 */
export async function fetchSemanticScholarCandidates(query, signal, fetchImpl = fetch) {
    const apiKey = semanticScholarApiKey();
    const byId = new Map();
    if (query.preciseTitle !== undefined && query.preciseTitle.trim() !== '') {
        const anchor = new URL(S2_SEARCH_API);
        anchor.searchParams.set('query', query.preciseTitle.trim());
        anchor.searchParams.set('limit', String(Math.min(query.maxCandidates, 5)));
        anchor.searchParams.set('fields', S2_FIELDS);
        for (const record of await s2Request(anchor, apiKey, signal, fetchImpl)) {
            byId.set(record.id, { ...record, isTarget: true });
        }
    }
    const phrases = (query.phrases ?? []).map((phrase) => phrase.trim()).filter((phrase) => phrase !== '');
    if (phrases.length === 0)
        return [...byId.values()].slice(0, query.maxCandidates);
    const remaining = query.maxCandidates - byId.size;
    if (remaining <= 0)
        return [...byId.values()].slice(0, query.maxCandidates);
    const perTopic = Math.max(4, Math.ceil(remaining / phrases.length));
    const year = semanticScholarYearRange(query.timeWindowDays);
    for (const phrase of phrases) {
        const url = new URL(S2_SEARCH_API);
        url.searchParams.set('query', phrase);
        url.searchParams.set('limit', String(Math.min(perTopic, S2_MAX_LIMIT)));
        url.searchParams.set('fields', S2_FIELDS);
        // The window is a hard filter here too (the panel says “时间窗”, and arXiv's
        // implementation treats it the same way).
        if (year !== '')
            url.searchParams.set('year', year);
        // A survey ask becomes S2's own publication-type filter; unlike arXiv it is a
        // separate parameter rather than a title-field expression.
        if (query.typeFilter === true)
            url.searchParams.set('publicationTypes', 'Review');
        for (const record of await s2Request(url, apiKey, signal, fetchImpl)) {
            if (!byId.has(record.id))
                byId.set(record.id, record);
        }
    }
    return [...byId.values()].slice(0, query.maxCandidates);
}
/**
 * Papers S2 considers similar to one it can identify.
 *
 * This is the source's distinctive trick and the reason “find similar” quality
 * jumps when it is enabled: the candidate pool is built from the citation graph
 * rather than from keyword overlap.
 */
export async function fetchSemanticScholarSimilar(paper, limit, signal, fetchImpl = fetch) {
    const apiKey = semanticScholarApiKey();
    // S2 addresses arXiv papers by `ARXIV:<id>`; an `s2:`-prefixed id is already
    // an S2 paper id.
    const arxiv = /^\d{4}\.\d{4,5}(v\d+)?$/.test(paper.id) ? paper.id : '';
    const lookup = arxiv !== ''
        ? `ARXIV:${arxiv}`
        : paper.id.startsWith('s2:') ? paper.id.slice(3) : '';
    if (lookup === '')
        return [];
    const url = new URL(`https://api.semanticscholar.org/graph/v1/paper/${encodeURIComponent(lookup)}/recommendations`);
    url.searchParams.set('limit', String(Math.min(Math.max(1, limit), S2_MAX_LIMIT)));
    url.searchParams.set('fields', S2_FIELDS);
    return await s2Request(url, apiKey, signal, fetchImpl);
}
