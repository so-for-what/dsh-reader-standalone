import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Full-text search panel: queries the host-extracted text of the whole PDF
 * (the same /dsh-reader/text route the AI sidebar uses) and lists every match
 * with a short context snippet and its page. Clicking a result (or the
 * previous / next buttons) focuses the hit through the store's `focusSearch`:
 * the stage jumps to the page and highlights the keyword, so navigating a deep
 * paper feels like the browser's find-in-page. The panel stays open while you
 * walk through the hits.
 * @module dsh-reader/client/components/SearchPanel
 */
import { useCallback, useState } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
/** Clip a context window around a hit, trimming on word boundaries. */
function clip(text, start, end, radius = 48) {
    const left = Math.max(0, start - radius);
    const right = Math.min(text.length, end + radius);
    let before = text.slice(left, start);
    let after = text.slice(end, right);
    if (left > 0)
        before = `…${before}`;
    if (right < text.length)
        after = `${after}…`;
    return { before, hit: text.slice(start, end), after };
}
/** Case-insensitive full-text search over the page-splitted plain text. */
function matchAll(pageText, needle) {
    const lower = pageText.toLowerCase();
    const key = needle.toLowerCase();
    const hits = [];
    let index = 0;
    while (index < lower.length) {
        const at = lower.indexOf(key, index);
        if (at === -1)
            break;
        const { before, hit, after } = clip(pageText, at, at + needle.length);
        hits.push({ page: 0, before, hit, after });
        index = at + needle.length;
    }
    return hits;
}
/** Split the host extraction (`--- Page N ---` blocks) into per-page text. */
function splitPageBlocks(fullText) {
    const blocks = [];
    const matcher = /--- Page (\d+) ---/g;
    let lastMatch = null;
    let lastIndex = 0;
    let scan;
    while ((scan = matcher.exec(fullText)) !== null) {
        if (lastMatch !== null) {
            const body = fullText.slice(lastIndex, scan.index).trim();
            blocks.push({ page: Number(lastMatch[1]), text: body });
        }
        lastMatch = scan;
        lastIndex = matcher.lastIndex;
    }
    if (lastMatch !== null) {
        const body = fullText.slice(lastIndex).trim();
        blocks.push({ page: Number(lastMatch[1]), text: body });
    }
    return blocks;
}
/** The full-text search overlay. */
export function SearchPanel({ store, totalPages, onClose }) {
    const [query, setQuery] = useState('');
    const [hits, setHits] = useState(null);
    const [activeIndex, setActiveIndex] = useState(0);
    const [searching, setSearching] = useState(false);
    const [failed, setFailed] = useState(false);
    const run = useCallback(async () => {
        const keyword = query.trim();
        if (keyword === '')
            return;
        const snapshot = store.getSnapshot();
        if (snapshot.root === '' || snapshot.selected === null)
            return;
        setSearching(true);
        setFailed(false);
        try {
            const api = new ReaderApi();
            const result = await api.extractText(snapshot.root, snapshot.selected, 1, Math.max(totalPages, 1));
            if (!result.ok) {
                setFailed(true);
                return;
            }
            const blocks = splitPageBlocks(result.value.text);
            const found = [];
            for (const block of blocks) {
                for (const hit of matchAll(block.text, keyword)) {
                    found.push({ ...hit, page: block.page });
                }
            }
            setHits(found);
            setActiveIndex(found.length > 0 ? 0 : -1);
        }
        catch {
            setFailed(true);
        }
        finally {
            setSearching(false);
        }
    }, [query, store, totalPages]);
    // Focus one hit: jump to its page and highlight the (page-local) occurrence.
    // The panel stays open so previous / next keep working.
    const focusHit = useCallback((rawIndex) => {
        const list = hits;
        if (list === null || list.length === 0)
            return;
        const index = ((rawIndex % list.length) + list.length) % list.length;
        const hit = list[index];
        if (hit === undefined)
            return;
        setActiveIndex(index);
        const occurrence = list.slice(0, index).filter((other) => other.page === hit.page).length;
        store.focusSearch(hit.page, query.trim(), occurrence);
    }, [hits, query, store]);
    const choose = useCallback((index) => {
        focusHit(index);
    }, [focusHit]);
    const focusPrevious = useCallback(() => {
        focusHit((activeIndex >= 0 ? activeIndex : 0) - 1);
    }, [focusHit, activeIndex]);
    const focusNext = useCallback(() => {
        focusHit((activeIndex >= 0 ? activeIndex : -1) + 1);
    }, [focusHit, activeIndex]);
    const hasHits = hits !== null && hits.length > 0;
    return (_jsx("div", { className: css.searchPanel, onClick: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: css.searchBox, children: [_jsxs("div", { className: css.searchHeader, children: [_jsx("input", { className: css.searchInput, value: query, autoFocus: true, placeholder: t('search.placeholder'), onChange: (event) => { setQuery(event.target.value); setHits(null); setActiveIndex(0); }, onKeyDown: (event) => {
                                if (event.key === 'Enter')
                                    void run();
                                else if (event.key === 'Escape')
                                    onClose();
                            } }), _jsx("button", { type: "button", className: css.searchRunBtn, disabled: searching || query.trim() === '', onClick: () => void run(), children: searching ? t('ai.running') : t('search.run') }), _jsx("button", { type: "button", className: css.treeMenuBtnDummy, onClick: onClose, children: t('ai.close') })] }), _jsx("div", { className: css.searchCountRow, children: failed
                        ? _jsx("span", { className: css.searchResultCount, children: t('search.failed') })
                        : hits !== null && (_jsxs(_Fragment, { children: [_jsx("span", { className: css.searchResultCount, children: hits.length === 0 ? t('search.empty') : fill(t('search.count'), { n: hits.length }) }), hasHits && (_jsxs("span", { className: css.searchNav, children: [_jsx("span", { className: css.searchPosition, children: fill(t('search.position'), { index: activeIndex + 1, total: hits.length }) }), _jsx("button", { type: "button", className: css.searchNavBtn, onClick: focusPrevious, title: t('search.prev'), children: '←' }), _jsx("button", { type: "button", className: css.searchNavBtn, onClick: focusNext, title: t('search.next'), children: '→' })] }))] })) }), hasHits && (_jsx("div", { className: css.searchResults, children: hits.map((hit, index) => (_jsxs("button", { type: "button", className: `${css.searchResultItem} ${index === activeIndex ? css.searchResultItemActive : ''}`, onClick: () => choose(index), children: [_jsxs("div", { className: css.searchResultPage, children: [t('stage.page'), "\u2026 P", hit.page] }), _jsxs("div", { className: css.searchResultText, children: [hit.before, _jsx("mark", { children: hit.hit }), hit.after] })] }, `${hit.page}-${index}`))) })), hits === null && !failed && (_jsxs("div", { className: css.notesEmpty, style: { padding: '12px 14px' }, children: [t('stage.page'), "\u2026 ", totalPages, " \u00B7 ", t('search.title')] }))] }) }));
}
