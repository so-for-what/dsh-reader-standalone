import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Citation graph panel: draws the library-wide "who cites whom" graph as an
 * SVG — papers as nodes on a circle, citation edges as chords (feature F). The
 * data comes from the host, which reads each PDF's reference text (no external
 * API). Clicking a node opens the paper in the reader; below the canvas an
 * edge list shows every citation.
 * @module dsh-reader/client/components/CitationGraphPanel
 */
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { citeStats, layoutCircle } from "../../core/citations.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
const VIEW_W = 760;
const VIEW_H = 520;
const RADIUS = 220;
/** SVG citation graph panel. */
export function CitationGraphPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const [graph, setGraph] = useState(null);
    const [error, setError] = useState(null);
    const [waitedMs, setWaitedMs] = useState(0);
    const dialogSizing = useDialogSizing('dsh-reader:citations-dialog-size');
    useEffect(() => {
        let cancelled = false;
        if (state.root === '')
            return undefined;
        // Building the graph parses every PDF in the library, which is seconds of
        // real work on the first open. Without a moving number the panel looks
        // frozen; a counted wait reads as "still working" and tells the user how
        // long it has actually been.
        const startedAt = Date.now();
        setWaitedMs(0);
        const ticker = window.setInterval(() => {
            if (!cancelled)
                setWaitedMs(Date.now() - startedAt);
        }, 1000);
        void new ReaderApi().citations(state.root).then((result) => {
            if (cancelled)
                return;
            if (result.ok)
                setGraph(result.value);
            else
                setError(result.error.message);
        }).catch((caught) => {
            if (!cancelled)
                setError(caught instanceof Error ? caught.message : String(caught));
        });
        return () => {
            cancelled = true;
            window.clearInterval(ticker);
        };
    }, [state.root]);
    const openPaper = useCallback((rel) => {
        store.openPdf(rel);
    }, [store]);
    const nodes = graph !== null ? layoutCircle(graph.papers, VIEW_W / 2, VIEW_H / 2, Math.min(RADIUS, VIEW_H / 2 - 40)) : [];
    const stats = graph !== null ? citeStats(graph) : { nodes: 0, edges: 0, citing: 0 };
    const nodeByRel = new Map(nodes.map((node) => [node.paper.rel, node]));
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.citationsDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('cite.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), error !== null && _jsx("div", { className: css.aiError, children: error }), graph === null && error === null && (_jsxs("div", { className: css.notesEmpty, children: [t('cite.building'), waitedMs >= 1000 && (_jsx("span", { className: css.aiMdHint, children: fill(t('cite.waited'), { s: Math.floor(waitedMs / 1000) }) }))] })), graph !== null && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.citeStats, children: [fill(t('cite.stats'), { nodes: stats.nodes, edges: stats.edges, citing: stats.citing }), _jsx("span", { className: css.aiMdHint, children: t('cite.hint') })] }), nodes.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('cite.empty') }), nodes.length > 0 && (_jsx("div", { className: css.citeCanvasWrap, children: _jsxs("svg", { viewBox: `0 0 ${VIEW_W} ${VIEW_H}`, className: css.citeSvg, role: "img", "aria-label": t('cite.title'), children: [graph.edges.map((edge, index) => {
                                        const from = nodeByRel.get(edge.source);
                                        const to = nodeByRel.get(edge.target);
                                        if (from === undefined || to === undefined)
                                            return null;
                                        return (_jsx("line", { className: css.citeEdge, x1: Math.round(from.x), y1: Math.round(from.y), x2: Math.round(to.x), y2: Math.round(to.y) }, `${edge.source}->${edge.target}-${index}`));
                                    }), nodes.map((node) => (_jsxs("g", { className: css.citeNode, onClick: () => openPaper(node.paper.rel), children: [_jsx("circle", { cx: Math.round(node.x), cy: Math.round(node.y), r: 14, className: css.citeNodeCircle }), _jsx("text", { x: Math.round(node.x), y: Math.round(node.y), textAnchor: "middle", dominantBaseline: "central", className: css.citeNodeGlyph, children: shortGlyph(node.paper.title) }), _jsx("text", { x: Math.round(node.x), y: Math.round(node.y) + 26, textAnchor: "middle", className: css.citeNodeLabel, children: shortLabel(node.paper.title) })] }, node.paper.rel)))] }) })), graph.edges.length > 0 && (_jsx("div", { className: css.citeEdgeList, children: graph.edges.map((edge, index) => (_jsxs("button", { type: "button", className: css.citeEdgeRow, onClick: () => openPaper(edge.target), children: [_jsx("span", { className: css.citeEdgeSrc, children: nodeLabel(graph, edge.source) }), _jsx("span", { className: css.citeEdgeArrow, children: '->' }), _jsx("span", { className: css.citeEdgeDst, children: nodeLabel(graph, edge.target) })] }, `${edge.source}-${edge.target}-${index}`))) }))] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
/** Short glyph for a node (a few leading letters). */
function shortGlyph(title) {
    const clean = title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '').toUpperCase();
    return clean.slice(0, 2) || '?';
}
/** Truncated node label. */
function shortLabel(title) {
    return title.length > 16 ? `${title.slice(0, 15)}…` : title;
}
/** Display name of a paper rel in the edge list. */
function nodeLabel(graph, rel) {
    const paper = graph.papers.find((item) => item.rel === rel);
    const title = paper?.title ?? rel;
    return title.length > 30 ? `${title.slice(0, 29)}…` : title;
}
