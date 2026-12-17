import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Clue lookup: “I already know which paper this is.”
 *
 * The recommend panel's main box answers the fuzzy question (“what should I
 * read about X?”) and spends model quota doing it. This box answers the exact
 * question — a title fragment, an arXiv id, a DOI, an author, or a whole
 * reference line pasted from a PDF — and spends none, because the answer is
 * already indexed upstream.
 *
 * The design commitment that shapes the whole component: **the box shows what
 * it understood, live**. Pasting a bibliography line is the fastest way to use
 * this, and it only works if the user can see that `Chi, Xu, Koltun. Learning
 * to See in the Dark. 2018` became “authors + title + year” rather than one
 * long title string. The parsed chips under the input are that contract, and
 * the expanded form lets the user correct one field without re-typing the rest.
 *
 * Parsing/scoring rules live in `core/lookup.ts` (pure, unit-tested); this file
 * is only the view plus the one request.
 * @module dsh-reader/client/components/LookupBox
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { parseLookupClues, hasAnyClue } from "../../core/lookup.js";
/**
 * Where the last lookup is parked.
 *
 * A lookup is a *finding*, not a scratch pad: closing the panel and reopening it
 * to re-read the abstract you just located is normal, and the search sessions'
 * storage does not apply here (they are semantic-search drafts). Kept per
 * browser, like the session store, because it is UI state rather than library
 * data — the library itself lives on the host.
 */
const LOOKUP_STORE_KEY = 'dsh.reader.lookupResult';
/** Read the parked lookup (null when absent or unusable — never throws). */
function loadStoredLookup() {
    let raw = null;
    try {
        raw = window.localStorage.getItem(LOOKUP_STORE_KEY);
    }
    catch {
        return null;
    }
    if (raw === null || raw === '')
        return null;
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed !== 'object' || parsed === null)
            return null;
        const record = parsed;
        const candidates = Array.isArray(record.candidates)
            ? record.candidates.filter((item) => typeof item === 'object' && item !== null && typeof item.id === 'string')
            : [];
        const clues = (typeof record.clues === 'object' && record.clues !== null ? record.clues : {});
        return {
            raw: typeof record.raw === 'string' ? record.raw : '',
            candidates,
            usedSources: Array.isArray(record.usedSources) ? record.usedSources.filter((s) => typeof s === 'string') : [],
            failedSources: Array.isArray(record.failedSources) ? record.failedSources.filter((s) => typeof s === 'string') : [],
            clues: {
                arxivId: typeof clues.arxivId === 'string' ? clues.arxivId : '',
                doi: typeof clues.doi === 'string' ? clues.doi : '',
                title: typeof clues.title === 'string' ? clues.title : '',
                authors: Array.isArray(clues.authors) ? clues.authors.filter((a) => typeof a === 'string') : [],
                year: typeof clues.year === 'string' ? clues.year : '',
            },
            fetched: typeof record.fetched === 'number' ? record.fetched : 0,
            ...(record.emptyReason === 'cjk-only' ? { emptyReason: 'cjk-only' } : {}),
        };
    }
    catch {
        return null;
    }
}
/** Best-effort write (a quota / private-mode failure must never break the view). */
function saveStoredLookup(value) {
    try {
        if (value === null)
            window.localStorage.removeItem(LOOKUP_STORE_KEY);
        else
            window.localStorage.setItem(LOOKUP_STORE_KEY, JSON.stringify(value));
    }
    catch { /* quota / private mode */ }
}
/** Source id → the label shown on a result card's badge. */
const SOURCE_LABEL = {
    arxiv: 'arXiv',
    'semantic-scholar': 'S2',
    openalex: 'OpenAlex',
};
/** One parsed clue rendered as a chip ('' when there is nothing to show). */
function clueChips(clues) {
    const chips = [];
    if (clues.arxivId !== '')
        chips.push(fill(t('recommend.lookupClueId'), { id: clues.arxivId }));
    if (clues.doi !== '')
        chips.push(fill(t('recommend.lookupClueDoi'), { doi: clues.doi }));
    if (clues.title !== '') {
        const short = clues.title.length > 60 ? `${clues.title.slice(0, 60)}…` : clues.title;
        chips.push(fill(t('recommend.lookupClueTitle'), { title: short }));
    }
    if (clues.authors.length > 0)
        chips.push(fill(t('recommend.lookupClueAuthors'), { authors: clues.authors.join(', ') }));
    if (clues.year !== '')
        chips.push(fill(t('recommend.lookupClueYear'), { year: clues.year }));
    return chips;
}
/**
 * The clue lookup block: one smart box, an expandable field form, and the
 * result list. Results reuse the panel's candidate card styling but NOT its
 * download/selection machinery — a lookup returns “this is the paper”, usually
 * one row, so per-row actions (download / find similar / open) are what matter.
 */
export function LookupBox(props) {
    const { root, onDownload, onFindSimilar, onOpenLocal } = props;
    // Restored once, on mount: reopening the panel must show the paper you just
    // located instead of an empty box.
    const restored = useRef(null);
    if (restored.current === null)
        restored.current = loadStoredLookup();
    const [raw, setRaw] = useState(restored.current?.raw ?? '');
    /** Field overrides from the expanded form; '' means “use the parsed value”. */
    const [form, setForm] = useState({
        title: '', authors: '', year: '', arxivId: '', doi: '',
    });
    const [formOpen, setFormOpen] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const [result, setResult] = useState(restored.current);
    const [expanded, setExpanded] = useState({});
    // The parsed preview must come from the SAME function the host calls, or the
    // user would be told one thing and searched another.
    const parsed = useMemo(() => parseLookupClues(raw), [raw]);
    // A field the user typed wins; otherwise show what parsing found.
    const effective = useMemo(() => ({
        arxivId: form.arxivId.trim() !== '' ? form.arxivId.trim() : parsed.arxivId,
        doi: form.doi.trim() !== '' ? form.doi.trim() : parsed.doi,
        title: form.title.trim() !== '' ? form.title.trim() : parsed.title,
        authors: form.authors.trim() !== ''
            ? form.authors.split(/[,，;；]/).map((name) => name.trim()).filter((name) => name !== '')
            : parsed.authors,
        year: form.year.trim() !== '' ? form.year.trim() : parsed.year,
    }), [form, parsed]);
    const ready = hasAnyClue(effective);
    const chips = clueChips(effective);
    const run = useCallback(async () => {
        if (busy || !ready || root === '')
            return;
        setBusy(true);
        setError(null);
        // Send BOTH the raw paste and the resolved fields: the host re-parses the
        // raw text for anything the form did not override, so a later parser
        // improvement applies without the user re-typing.
        const api = new ReaderApi();
        const response = await api.lookupPaper(root, {
            raw,
            ...(effective.title !== '' ? { title: effective.title } : {}),
            ...(effective.authors.length > 0 ? { authors: effective.authors } : {}),
            ...(effective.year !== '' ? { year: effective.year } : {}),
            ...(effective.arxivId !== '' ? { arxivId: effective.arxivId } : {}),
            ...(effective.doi !== '' ? { doi: effective.doi } : {}),
        });
        setBusy(false);
        if (!response.ok) {
            setError(response.error.message);
            setResult(null);
            saveStoredLookup(null);
            return;
        }
        const stored = { raw, ...response.value };
        setResult(stored);
        // Park the finding so closing the panel does not lose it (see LOOKUP_STORE_KEY).
        saveStoredLookup(stored);
        // One hit needs no click to reveal: a lookup's whole point is “this is it”.
        if (response.value.candidates.length === 1) {
            setExpanded({ [response.value.candidates[0].id]: true });
        }
    }, [busy, ready, root, raw, effective]);
    /**
     * Re-check the “already in the library” markers against the disk.
     *
     * `inLibrary` is decided when the paper is *located* and then persisted with
     * the result, so deleting the file (or letting it go to the trash) left the
     * card still claiming a local copy — which hides the download button entirely,
     * because that branch wins over `pdfUrl`. Verified per mount and per new
     * result; a path that has gone missing simply stops counting as on-disk.
     */
    const [vanished, setVanished] = useState({});
    useEffect(() => {
        const candidates = result?.candidates ?? [];
        const marked = candidates.filter((cand) => cand.inLibrary !== undefined && cand.inLibrary !== '');
        if (root === '' || marked.length === 0)
            return;
        let cancelled = false;
        const api = new ReaderApi();
        void (async () => {
            const gone = {};
            for (const cand of marked) {
                const exists = await api.fileExists(root, cand.inLibrary);
                if (!exists)
                    gone[cand.id] = true;
            }
            if (!cancelled && Object.keys(gone).length > 0)
                setVanished(gone);
        })();
        return () => { cancelled = true; };
    }, [root, result]);
    /** A marker only counts when the file is still on disk (see the effect above). */
    const inLibraryOf = (candidate) => {
        if (vanished[candidate.id] === true)
            return '';
        return candidate.inLibrary ?? '';
    };
    return (_jsxs("div", { className: css.lookupBox, children: [_jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.lookup') }), _jsx("span", { className: css.lookupMeta, children: t('recommend.lookupHint') })] }), _jsx("textarea", { className: css.lookupInput, "data-lookup-input": "", value: raw, placeholder: t('recommend.lookupPlaceholder'), spellCheck: false, onChange: (event) => { setRaw(event.target.value); setError(null); } }), chips.length > 0 && (_jsxs("div", { className: css.lookupParsed, children: [t('recommend.lookupRecognized'), _jsx("span", { className: css.lookupParsedChip, children: chips.join(' · ') })] })), _jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.aiRunBtn, disabled: busy || !ready || root === '', onClick: () => void run(), children: busy ? t('recommend.lookupRunning') : t('recommend.lookupRun') }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => setFormOpen((open) => !open), children: formOpen ? t('recommend.lookupToggleHide') : t('recommend.lookupToggle') })] }), formOpen && (_jsxs("div", { className: css.lookupFieldRow, children: [_jsxs("label", { className: css.lookupField, children: [_jsx("span", { className: css.lookupFieldLabel, children: t('recommend.lookupTitle') }), _jsx("input", { className: css.lookupFieldInput, value: form.title, placeholder: parsed.title !== '' ? parsed.title : t('recommend.lookupTitleHint'), onChange: (event) => setForm((prev) => ({ ...prev, title: event.target.value })) })] }), _jsxs("label", { className: css.lookupField, children: [_jsx("span", { className: css.lookupFieldLabel, children: t('recommend.lookupAuthors') }), _jsx("input", { className: css.lookupFieldInput, value: form.authors, placeholder: parsed.authors.length > 0 ? parsed.authors.join(', ') : t('recommend.lookupAuthorsHint'), onChange: (event) => setForm((prev) => ({ ...prev, authors: event.target.value })) })] }), _jsxs("label", { className: css.lookupField, children: [_jsx("span", { className: css.lookupFieldLabel, children: t('recommend.lookupYear') }), _jsx("input", { className: css.lookupFieldInput, value: form.year, placeholder: parsed.year !== '' ? parsed.year : t('recommend.lookupYearHint'), onChange: (event) => setForm((prev) => ({ ...prev, year: event.target.value })) })] }), _jsxs("label", { className: css.lookupField, children: [_jsx("span", { className: css.lookupFieldLabel, children: t('recommend.lookupArxivId') }), _jsx("input", { className: css.lookupFieldInput, value: form.arxivId, placeholder: parsed.arxivId !== '' ? parsed.arxivId : t('recommend.lookupArxivIdHint'), onChange: (event) => setForm((prev) => ({ ...prev, arxivId: event.target.value })) })] }), _jsxs("label", { className: css.lookupField, children: [_jsx("span", { className: css.lookupFieldLabel, children: t('recommend.lookupDoi') }), _jsx("input", { className: css.lookupFieldInput, value: form.doi, placeholder: parsed.doi !== '' ? parsed.doi : t('recommend.lookupDoiHint'), onChange: (event) => setForm((prev) => ({ ...prev, doi: event.target.value })) })] })] })), error !== null && _jsx("div", { className: css.lookupWarn, children: error }), result !== null && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.lookupMeta, children: [result.usedSources.length > 0 && `${fill(t('recommend.lookupSources'), { sources: result.usedSources.join(' / ') })}`, result.usedSources.length > 0 && ' · ', fill(t('recommend.lookupFetched'), { n: result.fetched })] }), result.failedSources.length > 0 && (_jsx("div", { className: css.lookupWarn, children: fill(t('recommend.lookupFailed'), { sources: result.failedSources.join('；') }) })), result.candidates.length === 0 && (_jsx("div", { className: css.recommendEmpty, children: result.emptyReason === 'cjk-only' ? t('recommend.lookupCjkOnly') : t('recommend.lookupEmpty') })), result.candidates.map((candidate) => {
                        const status = props.statusOf(candidate.id);
                        const downloading = props.isDownloading(candidate.id);
                        const open = expanded[candidate.id] === true;
                        const hasAbstract = (candidate.abstract ?? '').trim() !== '';
                        return (_jsxs("div", { className: css.recommendItem, children: [_jsxs("div", { className: css.recommendItemHead, children: [_jsx("span", { className: css.searchLibBadge, children: SOURCE_LABEL[candidate.source] ?? candidate.source }), inLibraryOf(candidate) !== '' && (_jsx("span", { className: css.recommendInLibraryBadge, title: inLibraryOf(candidate), children: t('recommend.inLibrary') })), _jsx("span", { className: css.recommendItemTitle, children: candidate.title }), candidate.verdict !== undefined && (_jsx("span", { className: `${css.recommendVerdict} ${candidate.verdict === 'high' ? css.recommendVerdictHigh : candidate.verdict === 'medium' ? css.recommendVerdictMedium : css.recommendVerdictLow}`, children: t(`recommend.verdict.${candidate.verdict}`) })), _jsx("span", { className: css.recommendItemScore, children: candidate.score })] }), _jsxs("div", { className: css.recommendItemMeta, children: [candidate.published, candidate.authors !== '' ? ` · ${candidate.authors.slice(0, 90)}` : '', candidate.venue !== undefined && candidate.venue !== '' ? ` · ${candidate.venue}` : '', candidate.citationCount !== undefined
                                            ? ` · ${fill(t('recommend.citations'), { n: candidate.citationCount })}`
                                            : ''] }), candidate.reason !== '' && _jsx("div", { className: css.lookupEvidence, children: candidate.reason }), open && hasAbstract && _jsx("div", { className: css.recommendAbstract, children: candidate.abstract }), _jsxs("div", { className: css.aiBar, children: [downloading ? (_jsxs(_Fragment, { children: [_jsx("span", { className: css.recommendProgress, children: t('recommend.downloading') }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => props.onStopDownload(candidate.id), children: t('recommend.downloadStop') })] })) : status !== undefined && status.downloadedPath !== null ? (_jsxs("button", { type: "button", className: css.pageBtn, onClick: () => props.onOpenLocal(status.downloadedPath), children: [t('recommend.saved'), ": ", status.downloadedPath] })) : status !== undefined && status.skippedReason !== null ? (
                                        // A failed attempt must keep a way to try again. This branch
                                        // used to render the reason *instead of* any button, so one
                                        // timeout left the card permanently without a download
                                        // affordance — the only way out was to clear the session.
                                        _jsxs("span", { className: css.recommendSkipped, children: [status.skippedReason, candidate.pdfUrl !== '' && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => onDownload(candidate), children: t('recommend.downloadRetry') }))] })) : inLibraryOf(candidate) !== '' ? (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => props.onOpenLocal(inLibraryOf(candidate)), children: t('recommend.inLibraryOpen') })) : candidate.pdfUrl !== '' ? (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => onDownload(candidate), children: t('recommend.downloadOne') })) : (
                                        // OpenAlex resolves the identity, not the file: say so
                                        // instead of offering a download the host would refuse.
                                        _jsx("span", { className: css.recommendSkipped, children: t('recommend.lookupNoDownload') })), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => onFindSimilar(candidate), children: t('recommend.findNeighbours') }), hasAbstract && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => setExpanded((prev) => ({ ...prev, [candidate.id]: !open })), children: open ? t('recommend.abstractHide') : t('recommend.abstractShow') })), candidate.url !== '' && (_jsx("a", { className: css.recommendOpen, href: candidate.url, target: "_blank", rel: "noreferrer", children: t('recommend.openOnline') }))] })] }, `lookup-${candidate.id}`));
                    })] }))] }));
}
