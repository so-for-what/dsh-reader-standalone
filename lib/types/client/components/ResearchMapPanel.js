import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
/**
 * Research map panel (领域追溯): the "what did my reading time go INTO" view.
 *
 * Three blocks, all derived from the same two stores at render time — the
 * readtime file (per-document per-day ms) joined with the research-map file
 * (rel→question links). Nothing here mutates reading history; retagging only
 * rewrites the mapping, so the timeline can always be recomputed.
 *
 * - **Timeline**: weekly minutes per fixed anchor (SVG stacked bars). Anchors
 *   never churn, so the rows stay comparable across months.
 * - **Leaderboard**: one row per research question with total time, paper
 *   count, supports share and a cooldown badge (21 days without reading).
 * - **Migration**: last 30d vs the prior 30d per anchor — "which direction did
 *   I drift away from".
 * Plus drill-down (a question's papers, most-read first) and a tagging form so
 * a paper can be linked to a question without touching the JSON by hand.
 * @module dsh-reader/client/components/ResearchMapPanel
 */
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
import { aggregateQuestions, migrationTable, questionPapers, questionTimeline, mergeQuestions, readDocumentRels, QUESTION_IDLE_DAYS, } from "../../core/research-map.js";
import { aggregateReadtime } from "../../core/readtime.js";
/** Palette per anchor row (cycled when the user adds anchors later). */
const ANCHOR_COLORS = ['#4c8bd8', '#d8834c', '#4cb08b', '#a86fd4', '#d4b04c', '#d44c7f', '#4c9dd4', '#8bd44c'];
/** Minutes from ms, rounded for display. */
function minutes(ms) {
    return Math.round(ms / 60_000);
}
/** Localised stance label. */
function stanceLabel(stance) {
    switch (stance) {
        case 'supports': return t('map.stanceSupports');
        case 'borrows': return t('map.stanceBorrows');
        case 'challenges': return t('map.stanceChallenges');
        default: return t('map.stanceBackground');
    }
}
/**
 * What the stance MEANS, for the hover tooltip.
 *
 * The four words alone are not self-explanatory — "借用" ("borrows") especially,
 * which reads like taking something for free. The distinction that actually
 * matters is whether you can *take a component away* from the paper: if yes it is
 * a usable method, if no it is background. Spelling that out in the UI beats
 * hoping the reader guesses.
 */
function stanceHint(stance) {
    switch (stance) {
        case 'supports': return t('map.stanceSupports.hint');
        case 'borrows': return t('map.stanceBorrows.hint');
        case 'challenges': return t('map.stanceChallenges.hint');
        default: return t('map.stanceBackground.hint');
    }
}
/** Research map: field timeline + question leaderboard + attention shift. */
export function ResearchMapPanel({ store, onClose }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    const dialogSizing = useDialogSizing('dsh-reader:research-map-dialog-size');
    const [map, setMap] = useState(null);
    const [records, setRecords] = useState({});
    const [error, setError] = useState(null);
    const [drill, setDrill] = useState(null);
    const [mergeFrom, setMergeFrom] = useState(null);
    // Batch suggestions produced on demand (never written to the map automatically).
    const [batch, setBatch] = useState([]);
    const [batchBusy, setBatchBusy] = useState(false);
    const [tagRel, setTagRel] = useState('');
    const [tagQuestion, setTagQuestion] = useState('');
    const [tagStance, setTagStance] = useState('supports');
    const [newQuestion, setNewQuestion] = useState('');
    const [newAnchor, setNewAnchor] = useState('a1');
    const [notice, setNotice] = useState(null);
    const [models, setModels] = useState([]);
    const [modelKey, setModelKey] = useState('');
    const [tagJob, setTagJob] = useState(null);
    const root = state.root;
    /**
     * Fetch both stores. Kept as ONE implementation used by both the mount effect
     * and every mutation (tag / merge / delete / AI run): two copies would drift,
     * and the panel would disagree with itself about what it just wrote.
     *
     * `shouldApply` lets the effect drop a response that arrives after unmount.
     */
    const load = useCallback(async (target, shouldApply) => {
        if (target === '')
            return;
        const api = new ReaderApi();
        const [mapResult, timeResult] = await Promise.all([api.researchMapGet(target), api.readtimeList(target)]);
        if (!shouldApply())
            return;
        if (mapResult.ok)
            setMap(mapResult.value.map);
        else
            setError(mapResult.error.message);
        if (timeResult.ok)
            setRecords(timeResult.value.records);
    }, []);
    useEffect(() => {
        let cancelled = false;
        if (root === '')
            return undefined;
        void load(root, () => !cancelled);
        // The tagging run needs a model the user is willing to spend quota on; the
        // first available one is a sane default, an empty list just disables the button.
        void (async () => {
            const list = await new ReaderApi().listModels();
            // Defensive: an unexpected envelope shape must not crash the panel.
            if (cancelled || !Array.isArray(list) || list.length === 0)
                return;
            setModels(list);
            setModelKey((current) => current !== '' ? current : `${list[0].provider}\u0000${list[0].id}`);
        })();
        return () => { cancelled = true; };
    }, [root, load]);
    // `Date.now()` on every render would be a new identity each time, defeating
    // every useMemo below it (the whole panel re-aggregated on every keystroke).
    // Bucket it to the day: the views are day-granular anyway, so this is exact
    // where it matters and stable where it does not.
    const now = useMemo(() => {
        const date = new Date();
        date.setHours(12, 0, 0, 0);
        return date.getTime();
    }, [records, map]);
    const questions = useMemo(() => (map === null ? [] : aggregateQuestions(map, records, now)), [map, records, now]);
    const timeline = useMemo(() => (map === null ? null : questionTimeline(map, records, now, 12)), [map, records, now]);
    const migration = useMemo(() => (map === null ? [] : migrationTable(map, records, now, 30)), [map, records, now]);
    const totals = useMemo(() => (Object.keys(records).length === 0 ? null : aggregateReadtime(records, now)), [records, now]);
    // Papers that have reading time but no tag yet — the tagging worklist.
    // `.trash/` entries are excluded on purpose: a deleted paper keeps its hours
    // but is not something you are still working on.
    const tagged = map === null ? new Set() : new Set(Object.keys(map.papers));
    const untagged = readDocumentRels(records).filter((rel) => !tagged.has(rel));
    const anchorLabel = (id) => map?.anchors.find((a) => a.id === id)?.label ?? id;
    const drilled = drill === null || map === null ? null : {
        question: map.questions.find((q) => q.id === drill) ?? null,
        papers: questionPapers(map, records, drill),
    };
    const chartMax = timeline === null
        ? 0
        : Math.max(1, ...timeline.rows.flatMap((row) => row.buckets));
    const submitQuestion = async () => {
        if (root === '' || newQuestion.trim() === '')
            return;
        const result = await new ReaderApi().researchMapAddQuestion(root, newAnchor, newQuestion.trim());
        if (!result.ok) {
            setNotice(t('map.questionRejected'));
            return;
        }
        setNotice(null);
        setNewQuestion('');
        await load(root, () => true);
    };
    const submitTag = async () => {
        if (root === '' || tagRel === '' || tagQuestion === '')
            return;
        const result = await new ReaderApi().researchMapTag(root, tagRel, tagQuestion, tagStance);
        if (!result.ok) {
            setError(result.error.message);
            return;
        }
        setNotice(t('map.tagDone'));
        await load(root, () => true);
    };
    /** Merge one question into another (synonyms / duplicates). */
    const mergeQuestion = async (fromId, toId) => {
        if (root === '' || map === null || fromId === toId)
            return;
        const next = JSON.parse(JSON.stringify(map));
        if (!mergeQuestions(next, fromId, toId))
            return;
        const saved = await new ReaderApi().researchMapReplace(root, next);
        if (!saved.ok) {
            setError(saved.error.message);
            return;
        }
        setMergeFrom(null);
        setNotice(t('map.merged'));
        await load(root, () => true);
    };
    /** Delete a question and all its paper links (never touches papers or time). */
    const deleteQuestion = async (questionId) => {
        if (root === '' || map === null)
            return;
        const next = JSON.parse(JSON.stringify(map));
        next.questions = next.questions.filter((question) => question.id !== questionId);
        for (const [rel, paper] of Object.entries(next.papers)) {
            paper.tags = paper.tags.filter((tag) => tag.q !== questionId);
            if (paper.tags.length === 0)
                delete next.papers[rel];
        }
        const saved = await new ReaderApi().researchMapReplace(root, next);
        if (!saved.ok) {
            setError(saved.error.message);
            return;
        }
        if (drill === questionId)
            setDrill(null);
        setNotice(t('map.deleted'));
        await load(root, () => true);
    };
    /**
     * Ask for suggestions across every read-but-untagged paper.
     *
     * Preview only: nothing is written. Each row has its own confirm button, so the
     * reader stays the one making the judgement — the same rule the automatic
     * trigger follows.
     */
    const runBatchSuggest = async () => {
        if (root === '')
            return;
        setBatchBusy(true);
        try {
            const [provider, model] = modelKey === '' ? [undefined, undefined] : modelKey.split('\u0000');
            const result = await new ReaderApi().researchSuggestBatch(root, [], {
                ...(provider !== undefined ? { provider } : {}),
                ...(model !== undefined ? { model } : {}),
            });
            if (!result.ok) {
                setError(result.error.message);
                return;
            }
            setBatch(result.value.suggestions.map((s) => ({
                rel: s.rel,
                suggestions: s.suggestions.map((row) => ({ questionId: row.questionId, text: row.text, score: row.score })),
            })));
            if (result.value.suggestions.length === 0)
                setNotice(t('suggest.nothing'));
        }
        finally {
            setBatchBusy(false);
        }
    };
    /** Confirm one batch row: tag, then clear it from the list. */
    const acceptBatchRow = async (rel, questionId) => {
        if (root === '')
            return;
        const saved = await new ReaderApi().researchMapTag(root, rel, questionId, 'borrows');
        if (!saved.ok) {
            setError(saved.error.message);
            return;
        }
        setBatch((rows) => rows.filter((row) => row.rel !== rel));
        setNotice(fill(t('suggest.accepted'), { q: map?.questions.find((q) => q.id === questionId)?.text ?? '' }));
        await load(root, () => true);
    };
    /** Run the AI tagger and poll its job until it settles. */
    const runAiTag = async () => {
        if (root === '' || modelKey === '') {
            setNotice(t('map.aiTagNeedModel'));
            return;
        }
        const [provider, model] = modelKey.split('\u0000');
        const started = await new ReaderApi().researchTaggingStart(root, provider, model);
        if (!started.ok) {
            setError(started.error.message);
            return;
        }
        let job = started.value.job;
        setTagJob({ id: job.id, done: job.done, total: job.total, status: job.status });
        // The run is detached on the host; polling is enough for a seconds-long job
        // and avoids a second SSE plumbing path just for progress dots.
        while (job.status === 'running') {
            await new Promise((resolve) => setTimeout(resolve, 700));
            const listed = await new ReaderApi().researchTaggingJobs(root);
            if (!listed.ok)
                break;
            const fresh = listed.value.jobs.find((item) => item.id === job.id);
            if (fresh === undefined)
                break;
            job = fresh;
            setTagJob({ id: job.id, done: job.done, total: job.total, status: job.status });
        }
        setTagJob(null);
        setNotice(job.status === 'done'
            ? fill(t('map.aiTagDone'), { tagged: job.tagged, skipped: job.skipped })
            : job.status === 'failed' ? `${t('map.aiTagFailed')}: ${job.error ?? ''}` : null);
        await load(root, () => true);
    };
    /** Stop the running tagging job (the only path that aborts it). */
    const stopAiTag = async () => {
        if (root === '' || tagJob === null)
            return;
        await new ReaderApi().researchTaggingStop(root, tagJob.id);
        // The polling loop observes the terminal state and clears the button itself.
    };
    const writeReport = async () => {
        if (root === '')
            return;
        const result = await new ReaderApi().researchMapReport(root);
        if (!result.ok) {
            setError(`${t('map.reportFailed')}: ${result.error.message}`);
            return;
        }
        setNotice(fill(t('map.reportDone'), { file: result.value.file }));
    };
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.mapDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, title: t('map.titleHint'), children: t('map.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), _jsxs("div", { className: css.mapBody, children: [error !== null && _jsx("div", { className: css.mapError, children: error }), notice !== null && _jsx("div", { className: css.mapNotice, children: notice }), totals !== null && (_jsxs("div", { className: css.kbStats, children: [fill(t('map.totalMs'), { n: minutes(totals.totalMs) }), " \u00B7 ", fill(t('map.untagged'), { n: untagged.length })] })), map !== null && questions.length === 0 && (_jsx("div", { className: css.notesEmpty, children: t('map.empty') })), map !== null && questions.length > 0 && totals !== null && totals.totalMs === 0 && (_jsx("div", { className: css.notesEmpty, children: t('map.noReadtime') })), timeline !== null && questions.length > 0 && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.timeline'), _jsx("span", { className: css.statsSub, children: t('map.timelineHint') })] }), _jsxs("div", { className: css.mapTimeline, children: [timeline.rows.map((row, rowIndex) => (_jsxs("div", { className: css.mapTimelineRow, children: [_jsx("span", { className: css.mapAnchorLabel, title: row.anchor.label, children: row.anchor.label }), _jsx("span", { className: css.mapBars, children: row.buckets.map((ms, index) => {
                                                        const ratio = chartMax > 0 ? ms / chartMax : 0;
                                                        return (_jsx("span", { className: css.mapBarSlot, title: `${timeline.labels[index]} · ${minutes(ms)} min`, children: _jsx("span", { className: css.mapBarFill, style: {
                                                                    height: `${Math.max(ratio * 100, ms > 0 ? 4 : 0)}%`,
                                                                    background: ANCHOR_COLORS[rowIndex % ANCHOR_COLORS.length],
                                                                } }) }, index));
                                                    }) }), _jsx("span", { className: css.mapAnchorTotal, children: minutes(row.totalMs) })] }, row.anchor.id))), _jsxs("div", { className: css.mapAxisRow, children: [_jsx("span", { className: css.mapAnchorLabel }), _jsx("span", { className: css.mapBars, children: timeline.labels.map((label, index) => (_jsx("span", { className: css.mapAxisTick, children: index % 2 === 0 ? label : '' }, index))) }), _jsx("span", { className: css.mapAnchorTotal })] })] })] })), questions.length > 0 && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.questions'), _jsxs("span", { className: css.statsSub, children: [t('map.colTime'), " / ", t('map.colPapers'), " / ", t('map.colSupports'), " / ", t('map.colIdle')] })] }), _jsx("table", { className: css.mapTable, children: _jsx("tbody", { children: questions.map((row) => {
                                            const cooling = row.idleDays >= QUESTION_IDLE_DAYS;
                                            return (_jsxs("tr", { className: `${css.mapRow} ${drill === row.questionId ? css.mapRowActive : ''}`, onClick: () => setDrill(drill === row.questionId ? null : row.questionId), children: [_jsxs("td", { className: css.mapQuestionCell, children: [_jsx("span", { className: css.mapAnchorTag, children: anchorLabel(row.anchorId) }), row.text] }), _jsx("td", { className: css.mapNum, children: minutes(row.totalMs) }), _jsx("td", { className: css.mapNum, children: row.paperCount }), _jsx("td", { className: css.mapNum, children: row.supportsCount }), _jsx("td", { className: css.mapIdleCell, children: row.idleDays === Infinity
                                                            ? _jsx("span", { className: css.mapIdle, children: t('map.idleNever') })
                                                            : cooling
                                                                ? _jsx("span", { className: css.mapIdle, children: fill(t('map.idleDays'), { n: row.idleDays }) })
                                                                : _jsx("span", { className: css.mapActive, children: t('map.active') }) }), _jsxs("td", { className: css.mapIdleCell, children: [_jsx("button", { type: "button", className: css.noteDelete, title: t('map.mergeHint'), onClick: (event) => { event.stopPropagation(); setMergeFrom(mergeFrom === row.questionId ? null : row.questionId); }, children: t('map.merge') }), _jsx("button", { type: "button", className: css.noteDelete, title: t('map.deleteQuestionHint'), onClick: (event) => { event.stopPropagation(); void deleteQuestion(row.questionId); }, children: t('map.deleteQuestion') })] })] }, row.questionId));
                                        }) }) })] })), mergeFrom !== null && map !== null && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.mergeInto'), _jsx("span", { className: css.statsSub, children: t('map.mergeHint') })] }), _jsxs("div", { className: css.mapForm, children: [_jsxs("select", { className: css.mapSelect, defaultValue: "", onChange: (event) => { if (event.target.value !== '')
                                                void mergeQuestion(mergeFrom, event.target.value); }, children: [_jsx("option", { value: "", children: t('map.pickQuestion') }), map.questions.filter((question) => question.id !== mergeFrom).map((question) => (_jsx("option", { value: question.id, children: question.text }, question.id)))] }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => setMergeFrom(null), children: t('map.cancel') })] })] })), drilled !== null && drilled.question !== null && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.drillTitle'), _jsxs("span", { className: css.statsSub, children: [t('map.stance.col'), "\uFF1A", stanceLabel('supports'), " \uFF0F ", stanceLabel('borrows'), " \uFF0F ", stanceLabel('background'), " \uFF0F ", stanceLabel('challenges')] })] }), drilled.papers.length === 0 && _jsx("div", { className: css.notesEmpty, children: t('map.idleNever') }), drilled.papers.map((paper) => {
                                    const name = paper.rel.split('/').pop() ?? paper.rel;
                                    return (_jsxs("div", { className: css.backlogItem, children: [_jsxs("div", { className: css.backlogItemMain, children: [_jsx("span", { className: css.backlogItemName, title: paper.rel, onClick: () => store.openPdf(paper.rel), children: name }), _jsx("span", { className: css.backlogItemRel, children: paper.rel }), _jsx("span", { className: css.mapStance, title: stanceHint(paper.stance), children: stanceLabel(paper.stance) })] }), _jsxs("div", { className: css.backlogItemActions, children: [_jsxs("span", { className: css.kbStats, children: [minutes(paper.totalMs), " min"] }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => store.openPdf(paper.rel), children: t('map.openPaper') })] })] }, paper.rel));
                                })] })), migration.length > 0 && questions.length > 0 && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.migration'), _jsx("span", { className: css.statsSub, children: t('map.migrationHint') })] }), _jsxs("table", { className: css.mapTable, children: [_jsx("thead", { children: _jsxs("tr", { children: [_jsx("th", { className: css.mapQuestionCell }), _jsx("th", { className: css.mapNum, children: t('map.previous') }), _jsx("th", { className: css.mapNum, children: t('map.recent') }), _jsx("th", { className: css.mapNum, children: t('map.delta') })] }) }), _jsx("tbody", { children: migration.map((row) => (_jsxs("tr", { className: css.mapRow, children: [_jsx("td", { className: css.mapQuestionCell, children: row.anchor.label }), _jsx("td", { className: css.mapNum, children: minutes(row.previousMs) }), _jsx("td", { className: css.mapNum, children: minutes(row.recentMs) }), _jsx("td", { className: `${css.mapNum} ${row.deltaMs > 0 ? css.mapUp : row.deltaMs < 0 ? css.mapDown : ''}`, children: row.deltaMs === 0 ? '—' : `${row.deltaMs > 0 ? '↑' : '↓'} ${minutes(Math.abs(row.deltaMs))}` })] }, row.anchor.id))) })] })] })), batch.length > 0 && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('suggest.batch'), _jsx("span", { className: css.statsSub, children: t('suggest.askNowHint') })] }), batch.map((row) => (_jsxs("div", { className: css.backlogItem, children: [_jsx("div", { className: css.backlogItemMain, children: _jsx("span", { className: css.backlogItemName, title: row.rel, children: (row.rel.split('/').pop() ?? row.rel).replace(/\.pdf$/i, '') }) }), _jsx("div", { className: css.backlogItemActions, children: row.suggestions.slice(0, 2).map((s) => (_jsx("button", { type: "button", className: css.pageBtn, title: `${Math.round(s.score * 100)}`, onClick: () => void acceptBatchRow(row.rel, s.questionId), children: s.text }, s.questionId))) })] }, row.rel)))] })), map !== null && (_jsxs("div", { className: css.statsSection, children: [_jsxs("div", { className: css.statsSectionTitle, children: [t('map.untaggedPapers'), _jsx("span", { className: css.statsSub, children: t('map.untaggedHint') })] }), _jsxs("div", { className: css.mapForm, children: [_jsxs("select", { className: css.mapSelect, value: tagRel, onChange: (event) => setTagRel(event.target.value), children: [_jsx("option", { value: "", children: t('map.pickPaper') }), untagged.map((rel) => (_jsx("option", { value: rel, children: rel.split('/').pop() ?? rel }, rel)))] }), _jsxs("select", { className: css.mapSelect, value: tagQuestion, onChange: (event) => setTagQuestion(event.target.value), children: [_jsx("option", { value: "", children: t('map.pickQuestion') }), map.questions.map((question) => (_jsx("option", { value: question.id, children: question.text }, question.id)))] }), _jsxs("select", { className: css.mapSelect, value: tagStance, title: stanceHint(tagStance), onChange: (event) => setTagStance(event.target.value), children: [_jsx("option", { value: "supports", children: stanceLabel('supports') }), _jsx("option", { value: "borrows", children: stanceLabel('borrows') }), _jsx("option", { value: "background", children: stanceLabel('background') }), _jsx("option", { value: "challenges", children: stanceLabel('challenges') })] }), _jsx("button", { type: "button", className: css.pageBtn, disabled: tagRel === '' || tagQuestion === '', onClick: () => void submitTag(), children: t('map.tagSubmit') })] }), _jsxs("div", { className: css.mapForm, children: [_jsx("select", { className: css.mapSelect, value: newAnchor, onChange: (event) => setNewAnchor(event.target.value), children: map.anchors.map((anchor) => (_jsx("option", { value: anchor.id, children: anchor.label }, anchor.id))) }), _jsx("input", { className: css.mapInput, value: newQuestion, placeholder: t('map.addQuestionHint'), onChange: (event) => setNewQuestion(event.target.value) }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => void submitQuestion(), children: t('map.addQuestion') })] }), _jsxs("div", { className: css.mapForm, children: [models.length > 0 && (_jsx("select", { className: css.mapSelect, value: modelKey, onChange: (event) => setModelKey(event.target.value), children: models.map((model) => (_jsxs("option", { value: `${model.provider}\u0000${model.id}`, children: [model.provider, " / ", model.name ?? model.id] }, `${model.provider}\u0000${model.id}`))) })), _jsx("button", { type: "button", className: css.pageBtn, title: tagJob !== null ? t('map.aiTagStop') : t('map.aiTagHint'), disabled: tagJob === null && (untagged.length === 0 || map.questions.length === 0), onClick: () => { if (tagJob !== null)
                                                void stopAiTag();
                                            else
                                                void runAiTag(); }, children: tagJob !== null
                                                ? `${fill(t('map.aiTagRunning'), { done: tagJob.done, total: tagJob.total })} · ${t('map.aiTagStop')}`
                                                : t('map.aiTag') }), _jsx("button", { type: "button", className: css.pageBtn, title: t('suggest.batchHint'), disabled: batchBusy || untagged.length === 0 || map.questions.length === 0, onClick: () => void runBatchSuggest(), children: batchBusy ? t('suggest.batch') + '…' : t('suggest.batch') }), _jsx("button", { type: "button", className: css.pageBtn, title: t('map.reportHint'), onClick: () => void writeReport(), children: t('map.report') })] })] }))] }), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
