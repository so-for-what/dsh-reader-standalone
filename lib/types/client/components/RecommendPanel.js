import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * “Find papers” panel: enter a research need, the recommender pulls candidates
 * from the configured sources (arXiv + Hugging Face Daily Papers), ranks them
 * with a score + one-line Chinese reason each, and you pick exactly which ones
 * get downloaded into `library/tmp/`. The English search phrases are editable
 * above the sources — when they are present they override the auto-translation,
 * so a manual phrase like “tactile representation learning” can pin down the
 * core sub-topic the automatic translation misses. Sources, arXiv categories,
 * time window, candidate count and the auto-translate toggle are configurable
 * here; “another batch” re-runs with the same config but skips every paper
 * already surfaced. Each candidate shows its score, the AI reason, an online
 * arXiv link, and a per-item download button; the footer downloads every
 * checked candidate at once.
 *
 * Two model-facing knobs sit side by side: the scoring model (grouped by
 * provider, because `deepseek-flash` exists on both the school gateway and the
 * official API) and its thinking intensity when the model exposes one.
 *
 * The panel is a **multi-session scratch pad**: several searches stay parked
 * side by side with their own query, config, model and results, so a search
 * that stalls can be stopped and revisited instead of being overwritten. The
 * session store's rules live in `recommend-sessions.ts`; this file is the view.
 * @module dsh-reader/client/components/RecommendPanel
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
import { useDialogSizing } from "../use-dialog-size.js";
import { useCollapsible } from "../use-collapsible.js";
import { coupledModelSelect, groupModelsByProvider, MODEL_KEY_SEP, modelKeyOf, modelLabel, preferredModelKey, providerLabel, splitModelKey } from "../model-select.js";
import { effortChoices, effortFromChoice, selectedEffortValue, supportsEffort } from "../effort-select.js";
import { activeSession, ARXIV_CATEGORIES, createSession, dismissCandidate, patchSession, removeSession, renameSession, POOL_SIZES, restoreDismissed, SHOW_COUNTS, TIME_WINDOW_DAYS, sessionTitle, setActiveSession, upsertSession, } from "../recommend-sessions.js";
import { LookupBox } from "./LookupBox.js";
import { MarkdownRenderer } from "./MarkdownRenderer.js";
import { CANDIDATE_EXPORT_FORMATS, exportCandidates, exportFileName } from "../../core/recommend-export.js";
import { SESSIONS_SAVE_DEBOUNCE_MS, loadStoredSessions, writeStoredSessions } from "../recommend-store.js";
import { downloadKey, recommendRunner } from "../recommend-runner.js";
/** Verdict → badge style, kept next to the labels it renders. */
const VERDICT_CLASS = {
    high: css.recommendVerdictHigh,
    medium: css.recommendVerdictMedium,
    low: css.recommendVerdictLow,
};
/** Locale key per offered time window (the values themselves live in the store). */
const TIME_WINDOW_LABELS = {
    7: 'recommend.days7',
    30: 'recommend.days30',
    90: 'recommend.days90',
    365: 'recommend.days365',
    0: 'recommend.daysAny',
};
/** The paper sources the panel offers, in display order. */
const SOURCES = ['arxiv', 'hf-daily', 'semantic-scholar'];
/** Locale key per export format (kept literal-typed for `t`). */
const EXPORT_LABEL_KEY = {
    markdown: 'recommend.exportMarkdown',
    csv: 'recommend.exportCsv',
    bibtex: 'recommend.exportBibtex',
};
/** Split a comma/line separated phrases textarea into trimmed non-empty phrases. */
export function splitPhrases(text) {
    return text.split(/[,，\n]/).map((s) => s.trim()).filter((s) => s !== '');
}
/** Map one ranked candidate to a download pick (the metadata the host echoes back). */
export function toPick(cand) {
    return { id: cand.id, source: cand.source, title: cand.title, authors: cand.authors, published: cand.published, url: cand.url, pdfUrl: cand.pdfUrl };
}
/** Article recommender + picker panel (fetch/rank here; download on demand). */
export function RecommendPanel({ store, onClose, seed }) {
    const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
    // A seeded run opens as its OWN parked session so it never clobbers a search
    // the user already had waiting. The seeded session's id is recorded next to it
    // because precise mode is a property of THAT session — reading it from a
    // component-level ref leaked it into every other session in the panel.
    const [initial] = useState(() => {
        const base = loadStoredSessions();
        if (seed === undefined)
            return { sessions: base, seeded: null };
        const created = createSession(Date.now(), { query: seed.title });
        return {
            sessions: { ...upsertSession(base, created), activeId: created.id },
            seeded: { id: created.id, mode: seed.mode === 'precise' ? 'precise' : 'search' },
        };
    });
    const [sessions, setSessions] = useState(initial.sessions);
    // The active session is the single source of truth for every editable field:
    // keeping a second draft copy in component state is what makes “switch
    // sessions” write the previous session's text into the next one.
    const session = activeSession(sessions) ?? sessions.sessions[0];
    const activeId = session.id;
    /** Which session a seed created (null for a plain, unseeded panel). */
    const [seeded, setSeeded] = useState(initial.seeded);
    /**
     * Precise mode — one focused round against an exact citation title. True only
     * while the SEEDED session is the one on screen: switching to (or creating)
     * another session must fall back to a normal multi-round keyword search,
     * otherwise that session's query would be sent as a verbatim anchor title with
     * `maxRounds: 1` and no translation.
     */
    const precise = seeded !== null && seeded.mode === 'precise' && seeded.id === activeId;
    const [advanced, setAdvanced] = useState(false);
    /** Whether the “use read papers as seeds” lookup is in flight. */
    const [seedBusy, setSeedBusy] = useState(false);
    const [models, setModels] = useState([]);
    /**
     * True once the model list came back empty. “No models yet” and “the model
     * service is down” look identical in `models`, but they need different advice —
     * and either way a run button that silently does nothing is a bug.
     */
    const [modelsUnavailable, setModelsUnavailable] = useState(false);
    const [renaming, setRenaming] = useState(false);
    const [renameText, setRenameText] = useState('');
    /** Cards whose original abstract is expanded, keyed by `${source}-${id}`. */
    const [expanded, setExpanded] = useState({});
    const dialogSizing = useDialogSizing('dsh-reader:recommend-dialog-size');
    // Precise mode, step 1: the located exact paper (its own card, no LLM).
    const [target, setTarget] = useState(null);
    const [locating, setLocating] = useState(false);
    // Precise mode, step 2: template-dimension analysis of the target paper.
    const [analysis, setAnalysis] = useState(null);
    const [analyzing, setAnalyzing] = useState(false);
    const analyzeAbortRef = useRef(null);
    // Institutional (non-arXiv) half-auto download: prepare → wait user → collect.
    const [instBusy, setInstBusy] = useState(false);
    const [instStatus, setInstStatus] = useState(null);
    const [instSaved, setInstSaved] = useState(null);
    // When the paper page was opened — collect only accepts files downloaded
    // after this, so an unrelated older PDF in the browser's Downloads is never
    // mistaken for the one the user just saved.
    const [instSince, setInstSince] = useState(null);
    /** Whether the query/config blocks are expanded; collapsed → the candidate
     *  list gets the dialog's whole height (space saver). */
    const { open: configOpen, toggle: toggleConfig } = useCollapsible('dsh.reader.recommendConfigOpen', true);
    /**
     * Which of the two entry points is showing.
     *
     * They answer different questions — “what should I read about X?” versus
     * “where is this exact paper?” — and stacking them vertically made the second
     * one read as a sub-box of the search session above it (`未命名搜索 · 0 篇`
     * followed immediately by `按线索查`). A tab makes the two peers, which is what
     * they are. The mode is view state, not search config: the parked sessions
     * belong to semantic search, so it must not be written into them.
     */
    const [mode, setMode] = useState('search');
    // Running state is per SESSION and comes from the runner, not from a single
    // component field: with one shared `runningId`, starting a second session's
    // search made the first one look stopped (no progress, no stop button) even
    // though its host job was still going — which reads as “only one can run”.
    const runnerState = useSyncExternalStore(recommendRunner.subscribe, recommendRunner.getSnapshot);
    const running = runnerState.running[activeId] !== undefined;
    /** Candidate ids whose file is being fetched right now (per card, not global). */
    const downloadingIds = runnerState.downloading;
    /** One-off status line of a non-search action (e.g. “seen list reset”). */
    const [notice, setNotice] = useState(null);
    const progressText = running
        ? runnerState.running[activeId] ?? ''
        : notice !== null && notice.id === activeId ? notice.message : '';
    // ─── session store plumbing ───────────────────────────────────────────────
    /** Patch one session by id, deriving the change from its latest record. */
    const patchById = useCallback((id, patch) => {
        setSessions((prev) => {
            const current = prev.sessions.find((item) => item.id === id);
            if (current === undefined)
                return prev;
            const changes = typeof patch === 'function' ? patch(current) : patch;
            return patchSession(prev, id, { ...changes, updatedAt: Date.now() });
        });
    }, []);
    /** Patch the session the user is looking at. */
    const patchActive = useCallback((patch) => {
        patchById(activeId, patch);
    }, [activeId, patchById]);
    const storeRef = useRef(sessions);
    storeRef.current = sessions;
    // Persist the parked sessions (debounced), and flush once on unmount so a
    // change made in the last 400ms is not lost when the panel closes.
    useEffect(() => {
        const timer = window.setTimeout(() => writeStoredSessions(sessions), SESSIONS_SAVE_DEBOUNCE_MS);
        return () => window.clearTimeout(timer);
    }, [sessions]);
    useEffect(() => () => writeStoredSessions(storeRef.current), []);
    // ─── a second “find similar” while the panel is already open ───────────────
    //
    // The first seed is handled by the state initialiser above; a LATER one
    // (another reference or the per-PDF “find similar”) arrives as a new `token`
    // and must park its own session. Doing this with an effect — instead of
    // re-keying the panel — is what keeps the debounced store single-writer:
    // a remount would read localStorage during render, before the outgoing
    // instance's unmount flush, and then overwrite that flush with stale data
    // (silently losing the last few hundred ms of edits).
    const seedTokenRef = useRef(seed?.token);
    useEffect(() => {
        if (seed === undefined || seed.token === undefined || seed.token === seedTokenRef.current)
            return;
        seedTokenRef.current = seed.token;
        const created = createSession(Date.now(), { query: seed.title });
        setSessions((prev) => ({ ...upsertSession(prev, created), activeId: created.id }));
        setSeeded({ id: created.id, mode: seed.mode === 'precise' ? 'precise' : 'search' });
        // The precise-mode scratch state belongs to the seed being replaced.
        setTarget(null);
        setAnalysis(null);
        setLocating(false);
        setRenaming(false);
        setNotice(null);
    }, [seed]);
    // A session can also disappear WITHOUT an explicit delete: `capSessions`
    // silently evicts the least recently touched one past MAX_SESSIONS. Its
    // background runs have to stop too, or they keep spending model quota with no
    // row left to stop them from (and the toolbar counts a search nobody can see).
    const knownSessionIdsRef = useRef(new Set(initial.sessions.sessions.map((item) => item.id)));
    useEffect(() => {
        const current = new Set(sessions.sessions.map((item) => item.id));
        for (const id of knownSessionIdsRef.current) {
            if (!current.has(id))
                recommendRunner.abandon(id);
        }
        knownSessionIdsRef.current = current;
    }, [sessions]);
    // ─── background runs: the search outlives this panel ──────────────────────
    //
    // The runner is a module-level singleton holding the SSE subscription, so
    // unmounting this panel does not interrupt a running search (a component
    // effect would be torn down with it — the exact bug this replaces). All this
    // panel does is hand the runner a sink that renders into React state, and
    // re-attach to anything the host is still running.
    useEffect(() => {
        const sink = {
            patch: (id, changes) => patchById(id, changes),
        };
        recommendRunner.setSink(sink);
        // Re-attach: after a reload (or after the panel was closed mid-search) this
        // is the only way back to a run that is still spending model quota.
        void recommendRunner.resume(state.root, storeRef.current.sessions);
        return () => {
            // Drop only the sink. The subscription — and the host-side run — go on.
            recommendRunner.setSink(null);
        };
    }, [state.root, patchById]);
    // ─── model + thinking intensity ───────────────────────────────────────────
    /** In flight state, so the “retry” control can show that it is working. */
    const [modelsLoading, setModelsLoading] = useState(true);
    /**
     * Load (or reload) the model list.
     *
     * Split out of the effect because an empty list is recoverable: the model
     * service can be briefly unavailable, and without a retry the only way back
     * was to close and re-open the panel.
     */
    const loadModels = useCallback(async () => {
        setModelsLoading(true);
        try {
            const list = await new ReaderApi().listModels();
            setModels(list);
            setModelsUnavailable(list.length === 0);
        }
        catch {
            setModelsUnavailable(true);
        }
        finally {
            setModelsLoading(false);
        }
    }, []);
    useEffect(() => { void loadModels(); }, [loadModels]);
    // Keep the ACTIVE session's model valid: a stored key whose provider/model
    // disappeared upstream must not silently break the run button.
    useEffect(() => {
        if (models.length === 0)
            return;
        setSessions((prev) => {
            const current = activeSession(prev);
            if (current === null)
                return prev;
            const available = new Set(models.map(modelKeyOf));
            if (available.has(current.modelKey))
                return prev;
            return patchSession(prev, current.id, { modelKey: preferredModelKey(models), updatedAt: Date.now() });
        });
    }, [models, activeId]);
    const currentModel = models.find((model) => modelKeyOf(model) === session.modelKey);
    const reasoning = currentModel?.reasoning;
    const supportedEffort = session.effort !== '' && reasoning !== undefined
        && (reasoning.efforts.some((effort) => effort.id === session.effort) || reasoning.defaultEffort === session.effort)
        ? session.effort
        : undefined;
    const effortSupported = supportsEffort(currentModel);
    const effortOptions = effortChoices(reasoning, t('ai.effort.default'));
    // A stored effort must belong to the current model's own menu — a pick made
    // on another model must never leak into a request.
    useEffect(() => {
        if (models.length === 0 || session.effort === '')
            return;
        if (supportedEffort !== undefined)
            return;
        patchById(activeId, { effort: '' });
    }, [models, activeId, session.effort, supportedEffort, patchById]);
    /** The effort actually forwarded for one session (its pick, else the model default). */
    const effortFor = useCallback((target) => {
        const model = models.find((item) => modelKeyOf(item) === target.modelKey);
        const picked = target.effort !== '' && model?.reasoning !== undefined
            && (model.reasoning.efforts.some((effort) => effort.id === target.effort) || model.reasoning.defaultEffort === target.effort)
            ? target.effort
            : undefined;
        return effortFromChoice(selectedEffortValue(model?.reasoning, picked));
    }, [models]);
    /** Models grouped by provider so both `ustc` and `deepseek` rows are readable. */
    const modelGroups = useMemo(() => groupModelsByProvider(models), [models]);
    /** The coupled provider→model selects derive from the session's persisted key. */
    const modelCoupling = useMemo(() => coupledModelSelect(models, session.modelKey), [models, session.modelKey]);
    // ─── actions ──────────────────────────────────────────────────────────────
    /**
     * Run one search for `target` (the session snapshot taken at click time, so a
     * switch mid-run can never land the result in the wrong session).
     *
     * The run is handed to the host as a **background job** (via the runner): this
     * panel is a viewer from here on, so closing it — Esc, another reader view, a
     * reload — no longer aborts the search. Re-opening re-attaches and replays.
     *
     * `mode: 'neighbours'` is precise-mode step 3 — broad recall seeded by the
     * located title, rich per-candidate notes, both sources, up to 2 rounds.
     */
    const runSearch = useCallback((target, mode, anchor) => {
        const q = target.query.trim();
        const split = splitModelKey(target.modelKey);
        if (q === '' || state.root === '' || split === null) {
            // These buttons are ENABLED, so returning silently reads as “the button is
            // broken” — which is exactly how it was reported. Say which precondition is
            // missing instead (the footer already renders `session.error`).
            patchById(target.id, {
                error: q === ''
                    ? t('recommend.needQuery')
                    : state.root === ''
                        ? t('recommend.needWorkspace')
                        : modelsUnavailable ? t('recommend.modelsUnavailable') : t('recommend.needModel'),
            });
            return;
        }
        const { provider, model } = split;
        const manualPhrases = splitPhrases(target.phrasesText);
        const exclude = splitPhrases(target.cfg.exclude);
        const neighbours = mode === 'neighbours';
        const config = neighbours
            ? {
                query: q,
                // “Find similar” keeps the citation-aware source on: its
                // recommendations are what make the neighbours actually similar.
                sources: ['arxiv', 'hf-daily', 'semantic-scholar'],
                categories: target.cfg.categories,
                timeWindowDays: target.cfg.timeWindowDays,
                showCount: target.cfg.showCount,
                autoTranslate: false,
                phrases: [q],
                mode: 'search',
                richReasons: true,
                maxRounds: 2,
                poolSize: target.cfg.poolSize,
                supplementTarget: Math.min(target.cfg.showCount, 12),
                ...(target.cfg.bias !== 'balanced' ? { bias: target.cfg.bias } : {}),
                ...(exclude.length > 0 ? { exclude } : {}),
                ...(target.seedTitles.length > 0 ? { seedTitles: target.seedTitles } : {}),
                // The paper itself as an anchor: Semantic Scholar reads it as “papers
                // citing / cited by this one”, not as one more keyword.
                ...(anchor !== undefined && anchor.id !== '' ? { similarTo: anchor } : {}),
            }
            : {
                query: q,
                sources: target.cfg.sources,
                categories: target.cfg.categories,
                timeWindowDays: target.cfg.timeWindowDays,
                showCount: target.cfg.showCount,
                autoTranslate: precise ? false : target.cfg.autoTranslate,
                // Precise seed: use the title verbatim as THE phrase, single round.
                phrases: precise ? [q] : (manualPhrases.length > 0 ? manualPhrases : undefined),
                mode: precise ? 'precise' : undefined,
                anchor: precise ? true : undefined,
                maxRounds: precise ? 1 : undefined,
                poolSize: target.cfg.poolSize,
                ...(target.cfg.bias !== 'balanced' ? { bias: target.cfg.bias } : {}),
                ...(exclude.length > 0 ? { exclude } : {}),
                ...(target.seedTitles.length > 0 ? { seedTitles: target.seedTitles } : {}),
            };
        const effort = effortFor(target);
        // A stale one-off notice (“seen list reset”) must not sit under a new run.
        setNotice(null);
        // Clearing the previous result is intentional: a stopped or failed attempt
        // must not keep looking like a finished one. It stays recoverable because
        // it lives in this session until the new run produces its own.
        //
        // Download outcomes (`statuses`) are deliberately NOT cleared: they are keyed
        // by candidate id, so they cannot leak onto a different paper, and wiping
        // them made every already-downloaded card flip back to a “download” button
        // after a re-run or a neighbours search (which even keeps the old result).
        patchById(target.id, {
            phase: 'running',
            error: null,
            ...(neighbours ? {} : { result: null, selected: [] }),
        });
        // Starting a run for the same session supersedes the previous one: the host
        // stops the older job, so two searches can never race into one session.
        void recommendRunner.start({
            cwd: state.root,
            sessionId: target.id,
            config,
            provider,
            model,
            ...(effort !== undefined ? { reasoningEffort: effort } : {}),
        });
    }, [state.root, effortFor, patchById, precise, modelsUnavailable]);
    /** Stop the running search (it stays parked, re-runnable with 重新生成). */
    const stopRun = useCallback(() => {
        if (!recommendRunner.isRunning(activeId))
            return;
        // This stops the host-side run too — a background search must not keep
        // spending model quota after the user asked it to stop.
        recommendRunner.stop(activeId);
    }, [activeId]);
    /** Re-run the active session's own search exactly as configured. */
    const regenerate = useCallback(() => {
        void runSearch(session, 'search');
    }, [runSearch, session]);
    /**
     * Hand a download batch to the runner (a host-side background job).
     *
     * Nothing is awaited and nothing is locked: starting a second paper's download
     * while the first is still coming down is the normal case, and each card is
     * tracked by candidate id, so one slow file never greys out the others.
     */
    const download = useCallback((picks) => {
        if (state.root === '' || picks.length === 0)
            return;
        // The session's “after download” switches travel with the batch: the host
        // applies them per paper as it lands, so they also hold when the panel is
        // already closed.
        const after = {
            ...(session.cfg.afterBacklog ? { backlog: true } : {}),
            ...(session.cfg.afterPromote ? { promote: true } : {}),
        };
        void recommendRunner.startDownload({
            cwd: state.root,
            sessionId: session.id,
            picks,
            ...(Object.keys(after).length > 0 ? { after } : {}),
        });
    }, [state.root, session]);
    const downloadSelected = useCallback(() => {
        const result = session.result;
        if (result === null)
            return;
        download(result.candidates.filter((cand) => session.selected.includes(cand.id)).map(toPick));
    }, [session, download]);
    /**
     * Hand the visible batch out in the chosen format.
     *
     * Markdown / BibTeX go to the clipboard (they are pasted into a report or a
     * `.bib`); CSV is saved as a file with a BOM, because that is what makes Excel
     * read the Chinese columns as UTF-8 instead of mojibake.
     */
    const exportBatch = useCallback(async (format) => {
        const candidates = session.result?.candidates.filter((cand) => !session.dismissed.includes(cand.id)) ?? [];
        if (candidates.length === 0)
            return;
        const text = exportCandidates(candidates, format);
        const label = t(EXPORT_LABEL_KEY[format]);
        if (format === 'csv') {
            try {
                const blob = new Blob([`\uFEFF${text}`], { type: 'text/csv;charset=utf-8' });
                const url = URL.createObjectURL(blob);
                const anchor = document.createElement('a');
                anchor.href = url;
                anchor.download = exportFileName(format);
                anchor.click();
                URL.revokeObjectURL(url);
                setNotice({ id: session.id, message: fill(t('recommend.exportSaved'), { format: label }) });
            }
            catch {
                patchActive({ error: t('recommend.exportFailed') });
            }
            return;
        }
        try {
            await navigator.clipboard.writeText(text);
            setNotice({ id: session.id, message: fill(t('recommend.exportCopied'), { format: label }) });
        }
        catch {
            // Clipboard access is not always granted (insecure origin, denied
            // permission): say so instead of pretending the copy happened.
            patchActive({ error: t('recommend.exportFailed') });
        }
    }, [session, patchActive]);
    /**
     * Seed the next search with the papers this workspace has read.
     *
     * The titles are derived from file names on the host, so they are hints, not
     * exact titles — the count plus the tooltip are what keep that honest.
     */
    const loadSeeds = useCallback(async () => {
        if (state.root === '')
            return;
        setSeedBusy(true);
        try {
            const result = await new ReaderApi().listRecommendSeeds(state.root);
            if (!result.ok) {
                patchActive({ error: result.error.message });
                return;
            }
            if (result.value.seeds.length === 0) {
                patchActive({ error: t('recommend.seedsEmpty') });
                return;
            }
            patchActive({ seedTitles: result.value.seeds.map((seed) => seed.title) });
        }
        catch (caught) {
            patchActive({ error: caught instanceof Error ? caught.message : String(caught) });
        }
        finally {
            setSeedBusy(false);
        }
    }, [state.root, patchActive]);
    const resetRecall = useCallback(async () => {
        if (state.root === '')
            return;
        const result = await new ReaderApi().resetRecall(state.root);
        if (result.ok)
            setNotice({ id: session.id, message: t('recommend.recallCleared') });
    }, [state.root, session.id]);
    // ─── session bar handlers ────────────────────────────────────────────────
    const newSession = useCallback(() => {
        // Carry the model + thinking intensity over: a brand-new session that
        // silently dropped them left the search button disabled until the model
        // list effect caught up.
        const created = createSession(Date.now(), { cfg: session.cfg, modelKey: session.modelKey, effort: session.effort });
        setSessions((prev) => ({ ...upsertSession(prev, created), activeId: created.id }));
        setRenaming(false);
    }, [session.cfg, session.modelKey, session.effort]);
    /** Delete the active session, stopping its background runs first. */
    const deleteSession = useCallback(() => {
        // A deleted session must not leave a host job spending model quota with no
        // row left to stop it (nor a ghost entry in the toolbar's running badge).
        recommendRunner.abandon(activeId);
        setSessions((prev) => removeSession(prev, activeId, Date.now()));
        setRenaming(false);
    }, [activeId]);
    const commitRename = useCallback(() => {
        setSessions((prev) => renameSession(prev, activeId, renameText));
        setRenaming(false);
    }, [activeId, renameText]);
    // Precise mode, step 1: locate the exact paper cheaply (no LLM) as soon as
    // the workspace is ready. This is the "get the definite paper first" step —
    // finding neighbours is a separate explicit action below.
    useEffect(() => {
        // Bound to the seeded session: `precise` is only true while that session is
        // the active one, so switching away both hides the target card and stops
        // this lookup from re-running for an unrelated query.
        if (!precise)
            return;
        if (state.root === '' || session.query.trim() === '')
            return;
        let cancelled = false;
        setLocating(true);
        void new ReaderApi().locatePaper(state.root, session.query.trim()).then((result) => {
            if (cancelled)
                return;
            setLocating(false);
            if (result.ok)
                setTarget(result.value.paper);
            else
                setTarget(null);
        }).catch(() => { if (!cancelled)
            setLocating(false); });
        return () => { cancelled = true; };
    }, [precise, state.root]); /* eslint-disable-line react-hooks/exhaustive-deps -- query is the seed title */
    const analyzeTarget = useCallback(async () => {
        if (target === null || target.abstract === undefined || session.modelKey === '')
            return;
        const split = splitModelKey(session.modelKey);
        if (split === null)
            return;
        analyzeAbortRef.current?.abort();
        const controller = new AbortController();
        analyzeAbortRef.current = controller;
        const effort = effortFor(session);
        setAnalyzing(true);
        setAnalysis(null);
        patchActive({ error: null });
        try {
            const result = await new ReaderApi().analyzePaper({ title: target.title, abstract: target.abstract, published: target.published }, { provider: split.provider, model: split.model, signal: controller.signal, ...(effort !== undefined ? { reasoningEffort: effort } : {}) });
            if (result.ok)
                setAnalysis(result.value.text);
            else if (!controller.signal.aborted)
                patchActive({ error: result.error.message });
        }
        catch (caught) {
            if (!controller.signal.aborted)
                patchActive({ error: caught instanceof Error ? caught.message : String(caught) });
        }
        finally {
            if (analyzeAbortRef.current === controller)
                analyzeAbortRef.current = null;
            setAnalyzing(false);
        }
    }, [target, session, effortFor, patchActive]);
    const stopAnalyze = useCallback(() => {
        analyzeAbortRef.current?.abort();
    }, []);
    /** Institutional step 1: open the paper in the user's browser + stage. */
    const instPrepare = useCallback(async () => {
        if (state.root === '' || session.query.trim() === '' || instBusy)
            return;
        setInstBusy(true);
        setInstSaved(null);
        patchActive({ error: null });
        try {
            const result = await new ReaderApi().instPrepare(state.root, { title: session.query.trim(), ...(target !== null && target !== undefined && target.url !== '' ? { url: target.url } : {}) });
            if (result.ok) {
                setInstSince(result.value.openedAt);
                setInstStatus(result.value.instruction);
                window.setTimeout(() => setInstStatus(null), 20000);
            }
            else {
                patchActive({ error: result.error.message });
            }
        }
        catch (caught) {
            patchActive({ error: caught instanceof Error ? caught.message : String(caught) });
        }
        finally {
            setInstBusy(false);
        }
    }, [state.root, session.query, target, instBusy, patchActive]);
    /** Institutional step 2: collect the PDF the user just downloaded. */
    const instCollect = useCallback(async () => {
        if (state.root === '' || session.query.trim() === '' || instBusy)
            return;
        setInstBusy(true);
        patchActive({ error: null });
        try {
            const result = await new ReaderApi().instCollect(state.root, {
                title: session.query.trim(),
                source: 'inst',
                ...(instSince !== null ? { since: instSince } : {}),
            });
            if (result.ok) {
                setInstSaved(result.value.downloadedPath);
                setInstStatus(null);
            }
            else {
                patchActive({ error: result.error.message });
            }
        }
        catch (caught) {
            patchActive({ error: caught instanceof Error ? caught.message : String(caught) });
        }
        finally {
            setInstBusy(false);
        }
    }, [state.root, session.query, instBusy, instSince, patchActive]);
    // A seeded 'search' panel (“find similar” from the whole article) fires the
    // search once the preferred model has loaded, without further interaction.
    //
    // The flag is a ONE-SHOT that must be consumed as soon as it can be judged —
    // including when the judgement is “don't run”. The old version only cleared it
    // on the run path, so a seed opened while another search was in the background
    // stayed armed and fired later, the moment that background count returned to
    // zero — wiping the results the user was reading and spending quota again.
    const [autoRunArmed, setAutoRunArmed] = useState(seed !== undefined && seed.mode !== 'precise');
    useEffect(() => {
        if (seeded === null || seeded.mode !== 'search')
            return;
        setAutoRunArmed(true);
    }, [seeded]);
    useEffect(() => {
        if (!autoRunArmed)
            return;
        if (seeded === null || session.id !== seeded.id)
            return;
        // Wait for the model list; until a model is chosen there is nothing to run.
        if (session.modelKey === '')
            return;
        setAutoRunArmed(false);
        // Several sessions may run side by side by design, but the seed must not
        // start a SECOND search on top of one that is already spending quota.
        if (runnerState.count > 0)
            return;
        void runSearch(session, 'search');
    }, [autoRunArmed, seeded, session, runnerState.count, runSearch]);
    /** Open a downloaded paper in the reader (from its tmp/ rel path). */
    const openDownloaded = (path) => {
        store.openPdf(path);
    };
    const result = session.result;
    const searching = running;
    /**
     * What the list actually shows: a candidate marked “不对口” is hidden (but
     * remembered in the session, so a re-run does not put it back on top).
     */
    const visible = result === null ? [] : result.candidates.filter((cand) => !session.dismissed.includes(cand.id));
    return (_jsx("div", { className: css.aiOverlay, "data-ai-overlay": "", onMouseDown: (event) => { if (event.target === event.currentTarget)
            onClose(); }, children: _jsxs("div", { className: `${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.recommendDialog}`, ref: dialogSizing.dialogRef, style: dialogSizing.dialogStyle, children: [_jsxs("div", { className: css.aiDialogHeader, ...dialogSizing.headerDragProps, children: [_jsx("span", { className: css.aiTitle, children: t('recommend.title') }), _jsxs("span", { className: css.aiHeaderActions, children: [_jsx("button", { type: "button", className: css.aiClose, onClick: dialogSizing.toggleFullscreen, title: dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint'), children: dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen') }), _jsx("button", { type: "button", className: css.aiClose, onClick: onClose, children: t('ai.close') })] })] }), _jsxs("div", { className: css.recommendModeBar, children: [_jsx("button", { type: "button", className: `${css.recommendModeTab} ${mode === 'search' ? css.recommendModeTabActive : ''}`, onClick: () => setMode('search'), children: t('recommend.modeSearch') }), _jsx("button", { type: "button", className: `${css.recommendModeTab} ${mode === 'lookup' ? css.recommendModeTabActive : ''}`, onClick: () => setMode('lookup'), children: t('recommend.modeLookup') }), _jsx("span", { className: css.recommendModeHint, children: mode === 'search' ? t('recommend.modeSearchHint') : t('recommend.modeLookupHint') })] }), mode === 'lookup' ? (_jsx(LookupBox, { root: state.root, onDownload: (cand) => download([toPick(cand)]), onFindSimilar: (cand) => { store.requestSimilar(cand.title); }, onOpenLocal: openDownloaded, isDownloading: (candidateId) => downloadingIds[downloadKey(activeId, candidateId)] === true, onStopDownload: (candidateId) => recommendRunner.stopDownload(activeId, candidateId), statusOf: (candidateId) => session.statuses[candidateId] })) : (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.aiSessionBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.session') }), _jsx("select", { className: css.aiSelect, value: activeId, title: t('recommend.sessionHint'), onChange: (event) => { setSessions((prev) => setActiveSession(prev, event.target.value)); setRenaming(false); }, children: sessions.sessions.map((item) => (_jsx("option", { value: item.id, children: fill(t('recommend.sessionRow'), {
                                            // Flag the sessions that are running in the background right
                                            // now: several can run at once, and the dropdown is the only
                                            // place that shows all of them at a glance.
                                            title: `${sessionTitle(item) || t('recommend.sessionUntitled')}${runnerState.running[item.id] !== undefined ? ` · ${t('recommend.sessionRunning')}` : ''}`,
                                            n: item.result?.candidates.length ?? 0,
                                        }) }, item.id))) }), renaming ? (_jsxs(_Fragment, { children: [_jsx("input", { className: css.aiSessionRename, value: renameText, autoFocus: true, spellCheck: false, onChange: (event) => setRenameText(event.target.value), onKeyDown: (event) => {
                                                if (event.key === 'Enter')
                                                    commitRename();
                                                else if (event.key === 'Escape')
                                                    setRenaming(false);
                                            } }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: commitRename, children: t('recommend.sessionRenameSave') })] })) : (_jsx("button", { type: "button", className: css.aiCopyBtn, onClick: () => { setRenameText(sessionTitle(session)); setRenaming(true); }, children: t('recommend.sessionRename') })), _jsx("button", { type: "button", className: css.aiCopyBtn, title: t('recommend.sessionDeleteHint'), onClick: deleteSession, children: t('recommend.sessionDelete') }), _jsx("button", { type: "button", className: css.aiCopyBtn, onClick: newSession, children: t('recommend.sessionNew') }), _jsx("span", { className: css.aiSessionCount, children: fill(t('recommend.sessionCount'), { n: sessions.sessions.length }) })] }), precise && (_jsxs("div", { className: css.recommendTargetCard, children: [_jsx("div", { className: css.recommendTargetCardTitle, children: t('recommend.targetStep') }), locating ? (_jsx("div", { className: css.recommendProgress, children: t('recommend.locating') })) : target !== null ? (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.recommendTargetPaper, children: [_jsx("span", { className: css.recommendTargetBadge, children: t('recommend.targetBadge') }), _jsx("span", { className: css.recommendItemTitle, children: target.title }), _jsx("span", { className: css.recommendItemScore, children: target.source === 'arxiv' ? 'arXiv' : 'HF' })] }), _jsxs("div", { className: css.recommendItemMeta, children: [target.published, target.authors !== '' ? ` · ${target.authors.slice(0, 120)}` : ''] }), (() => {
                                            const targetAbstract = target.abstract;
                                            if (targetAbstract === undefined || targetAbstract.trim() === '')
                                                return null;
                                            const open = expanded[`target-${target.id}`] === true;
                                            return (_jsxs(_Fragment, { children: [open && _jsx("div", { className: css.recommendAbstract, children: targetAbstract }), _jsx("div", { className: css.aiBar, children: _jsx("button", { type: "button", className: css.pageBtn, onClick: () => setExpanded((prev) => ({ ...prev, [`target-${target.id}`]: !open })), children: open ? t('recommend.abstractHide') : t('recommend.abstractShow') }) })] }));
                                        })(), _jsxs("div", { className: css.aiBar, children: [_jsx("a", { className: css.recommendOpen, href: target.url, target: "_blank", rel: "noreferrer", children: t('recommend.openOnline') }), (() => {
                                                    const st = session.statuses[target.id];
                                                    if (st !== undefined && st.downloadedPath !== null) {
                                                        return (_jsxs("button", { type: "button", className: css.aiRunBtn, onClick: () => openDownloaded(st.downloadedPath), children: [t('recommend.saved'), ": ", st.downloadedPath] }));
                                                    }
                                                    return (_jsx("button", { type: "button", className: css.aiRunBtn, disabled: state.root === '' || runnerState.downloading[downloadKey(activeId, target.id)] === true, onClick: () => download([toPick(target)]), children: t('refs.download') }));
                                                })()] }), _jsx("div", { className: css.recommendStepTitle, children: t('recommend.analyzeStep') }), analysis === null ? (_jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: analyzing || session.modelKey === '' || target.abstract === undefined, onClick: () => void analyzeTarget(), children: analyzing ? t('recommend.analyzing') : t('recommend.analyze') }), analyzing && (_jsx("button", { type: "button", className: css.pageBtn, onClick: stopAnalyze, children: t('recommend.stop') }))] })) : (_jsxs(_Fragment, { children: [_jsx("div", { className: css.aiBar, children: _jsx("button", { type: "button", className: css.pageBtn, onClick: () => void analyzeTarget(), children: t('recommend.redo') }) }), _jsx("div", { className: css.recommendAnalysis, children: _jsx(MarkdownRenderer, { markdown: analysis }) })] })), _jsx("div", { className: css.recommendStepTitle, children: t('recommend.neighboursStep') }), _jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.aiRunBtn, disabled: searching || state.root === '' || session.modelKey === '', onClick: () => void runSearch(session, 'neighbours', target !== null ? { id: target.id, title: target.title } : undefined), children: searching ? t('recommend.working') : (result !== null ? t('recommend.redo') : t('recommend.findNeighbours')) }), searching && (_jsx("button", { type: "button", className: css.aiRunBtn, onClick: stopRun, children: t('recommend.stop') })), !searching && session.phase !== 'idle' && (_jsx("button", { type: "button", className: css.pageBtn, disabled: session.modelKey === '' || session.query.trim() === '', title: session.modelKey === '' ? t('recommend.needModel') : t('recommend.regenerateHint'), onClick: () => void runSearch(session, 'neighbours', target !== null ? { id: target.id, title: target.title } : undefined), children: t('recommend.regenerate') }))] })] })) : (_jsx("div", { className: css.recommendEmpty, children: t('recommend.targetNotFound') })), !locating && (_jsxs(_Fragment, { children: [_jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.pageBtn, disabled: instBusy, onClick: () => void instPrepare(), children: t('recommend.instDownload') }), (instStatus !== null || instSaved !== null) && (_jsx("button", { type: "button", className: css.pageBtn, disabled: instBusy, onClick: () => void instCollect(), children: t('recommend.instCollect') }))] }), instStatus !== null && _jsx("div", { className: css.recommendInstHint, children: instStatus }), instSaved !== null && (_jsxs("button", { type: "button", className: css.pageBtn, onClick: () => openDownloaded(instSaved), children: [t('recommend.saved'), ": ", instSaved] }))] }))] })), configOpen ? (_jsxs(_Fragment, { children: [_jsx("div", { className: css.aiBar, children: _jsx("button", { type: "button", className: css.pageBtn, onClick: toggleConfig, children: t('recommend.hideConfigInputs') }) }), _jsx("textarea", { className: css.recommendQuery, "data-recommend-query": "", value: session.query, onChange: (event) => patchActive({ query: event.target.value }), placeholder: t('recommend.placeholder'), spellCheck: false }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.phrases') }), _jsx("input", { className: css.recommendPhrases, value: session.phrasesText, onChange: (event) => patchActive({ phrasesText: event.target.value }), placeholder: t('recommend.phrasesHint'), spellCheck: false })] }), _jsxs("div", { className: css.aiBar, title: t('recommend.seedsHint'), children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.seeds') }), session.seedTitles.length > 0 ? (_jsxs(_Fragment, { children: [_jsx("span", { className: css.recommendProgress, title: session.seedTitles.join('；'), children: fill(t('recommend.seedsOn'), { n: session.seedTitles.length }) }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => patchActive({ seedTitles: [] }), children: t('recommend.seedsClear') })] })) : (_jsx("button", { type: "button", className: css.pageBtn, disabled: seedBusy || state.root === '', onClick: () => void loadSeeds(), children: seedBusy ? t('recommend.seedsLoading') : t('recommend.seedsUse') }))] }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.model') }), _jsx("select", { className: css.aiSelect, value: modelCoupling.provider, disabled: models.length === 0, onChange: (event) => patchActive({ modelKey: coupledModelSelect(models, `${event.target.value}${MODEL_KEY_SEP}`).effectiveKey, effort: '' }), title: t('recommend.modelHint'), children: modelGroups.map(([provider, groupModels]) => (_jsx("option", { value: provider, children: providerLabel(provider, groupModels) }, provider))) }), _jsx("select", { className: css.aiSelect, value: session.modelKey, disabled: models.length === 0, onChange: (event) => patchActive({ modelKey: event.target.value, effort: '' }), title: t('recommend.modelHint'), children: modelCoupling.models.map((model) => (_jsx("option", { value: modelKeyOf(model), children: modelLabel(model) }, modelKeyOf(model)))) }), modelsUnavailable && (_jsx("button", { type: "button", className: css.pageBtn, disabled: modelsLoading, title: t('recommend.modelsUnavailable'), onClick: () => void loadModels(), children: modelsLoading ? t('recommend.modelsLoading') : t('recommend.modelsRetry') })), effortSupported && (_jsxs(_Fragment, { children: [_jsx("span", { className: css.aiScopeLabel, children: t('ai.effort') }), _jsx("select", { className: css.aiSelect, title: t('ai.effort.hint'), value: selectedEffortValue(reasoning, supportedEffort), onChange: (event) => patchActive({ effort: effortFromChoice(event.target.value) ?? '' }), children: effortOptions.map((option) => (_jsx("option", { value: option.value, children: option.label }, option.value))) })] }))] }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.sources') }), SOURCES.map((id) => (_jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: session.cfg.sources.includes(id), onChange: () => patchActive((current) => ({
                                                        cfg: {
                                                            ...current.cfg,
                                                            sources: current.cfg.sources.includes(id)
                                                                ? current.cfg.sources.filter((s) => s !== id)
                                                                : [...current.cfg.sources, id],
                                                        },
                                                    })) }), _jsx("span", { title: id === 'semantic-scholar' ? t('recommend.sourceS2Hint') : undefined, children: id === 'arxiv' ? 'arXiv' : id === 'hf-daily' ? t('recommend.sourceHf') : t('recommend.sourceS2') })] }, id)))] }), _jsxs("div", { className: css.aiBar, children: [_jsx("button", { type: "button", className: css.pageBtn, onClick: () => setAdvanced((v) => !v), children: advanced ? t('recommend.hideConfig') : t('recommend.showConfig') }), searching && _jsx("span", { className: css.recommendProgress, children: progressText || t('recommend.working') })] }), advanced && (_jsxs("div", { className: css.recommendAdvanced, children: [_jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.categories') }), ARXIV_CATEGORIES.map((cat) => (_jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: session.cfg.categories.includes(cat), onChange: () => patchActive((current) => ({
                                                                cfg: {
                                                                    ...current.cfg,
                                                                    categories: current.cfg.categories.includes(cat)
                                                                        ? current.cfg.categories.filter((c) => c !== cat)
                                                                        : [...current.cfg.categories, cat],
                                                                },
                                                            })) }), _jsx("span", { children: cat })] }, cat)))] }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, title: t('recommend.timeWindowHint'), children: t('recommend.timeWindow') }), _jsx("select", { className: css.aiSelect, title: t('recommend.timeWindowHint'), value: session.cfg.timeWindowDays, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, timeWindowDays: Number(event.target.value) } })), children: TIME_WINDOW_DAYS.map((days) => (_jsx("option", { value: days, children: t(TIME_WINDOW_LABELS[days]) }, days))) }), _jsx("span", { className: css.aiScopeLabel, title: t('recommend.poolHint'), children: t('recommend.pool') }), _jsx("select", { className: css.aiSelect, title: t('recommend.poolHint'), value: session.cfg.poolSize, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, poolSize: Number(event.target.value) } })), children: POOL_SIZES.map((size) => (_jsx("option", { value: size, children: fill(t('recommend.poolOption'), { n: size }) }, size))) }), _jsx("span", { className: css.aiScopeLabel, children: t('recommend.showCount') }), _jsx("select", { className: css.aiSelect, value: session.cfg.showCount, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, showCount: Number(event.target.value) } })), children: SHOW_COUNTS.map((n) => _jsx("option", { value: n, children: n }, n)) }), _jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: session.cfg.autoTranslate, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, autoTranslate: event.target.checked } })) }), _jsx("span", { children: t('recommend.autoTranslate') })] }), _jsx("button", { type: "button", className: css.pageBtn, onClick: () => void resetRecall(), children: t('recommend.resetRecall') })] }), _jsxs("div", { className: css.aiBar, title: t('recommend.biasHint'), children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.bias') }), ['recent', 'balanced', 'classic'].map((b) => (_jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "radio", name: "recommend-bias", checked: session.cfg.bias === b, onChange: () => patchActive((current) => ({ cfg: { ...current.cfg, bias: b } })) }), _jsx("span", { children: t(`recommend.bias.${b}`) })] }, b)))] }), _jsxs("div", { className: css.aiBar, children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.exclude') }), _jsx("input", { className: css.recommendPhrases, value: session.cfg.exclude, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, exclude: event.target.value } })), placeholder: t('recommend.excludeHint'), spellCheck: false })] }), _jsxs("div", { className: css.aiBar, title: t('recommend.afterHint'), children: [_jsx("span", { className: css.aiScopeLabel, children: t('recommend.after') }), _jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: session.cfg.afterBacklog, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, afterBacklog: event.target.checked } })) }), _jsx("span", { children: t('recommend.afterBacklog') })] }), _jsxs("label", { className: css.recommendCheck, children: [_jsx("input", { type: "checkbox", checked: session.cfg.afterPromote, onChange: (event) => patchActive((current) => ({ cfg: { ...current.cfg, afterPromote: event.target.checked } })) }), _jsx("span", { children: t('recommend.afterPromote') })] })] }), _jsx("div", { className: css.aiMdHint, children: t('recommend.quotaHint') })] }))] })) : (_jsx(_Fragment, { children: _jsxs("div", { className: css.aiComposerBar, children: [_jsx("button", { type: "button", className: css.aiComposerBtn, onClick: toggleConfig, children: t('recommend.expandConfig') }), result !== null && (_jsx("span", { className: css.recommendProgress, children: result.phrases.map((phrase) => `"${phrase}"`).join(' · ') }))] }) })), _jsxs("div", { className: css.aiActions, children: [_jsx("button", { type: "button", className: css.aiRunBtn, disabled: searching || session.query.trim() === '' || state.root === '' || session.modelKey === '', onClick: () => void runSearch(session, 'search'), children: searching ? t('recommend.working') : result !== null ? t('recommend.anotherBatch') : t('recommend.search') }), searching && (_jsx("button", { type: "button", className: css.aiRunBtn, onClick: stopRun, children: t('recommend.stop') })), !searching && session.phase !== 'idle' && (_jsx("button", { type: "button", className: css.pageBtn, disabled: session.modelKey === '' || session.query.trim() === '', title: session.modelKey === '' ? t('recommend.needModel') : t('recommend.regenerateHint'), onClick: regenerate, children: t('recommend.regenerate') })), searching && progressText !== '' && _jsx("span", { className: css.recommendProgress, children: progressText }), !searching && session.phase === 'stopped' && (_jsx("span", { className: css.recommendProgress, children: t('recommend.stopped') })), !searching && session.phase !== 'stopped' && progressText !== '' && (_jsx("span", { className: css.recommendProgress, children: progressText }))] }), session.error !== null && _jsx("div", { className: css.aiError, children: session.error }), result !== null && (_jsxs(_Fragment, { children: [visible.length === 0 && (_jsx("div", { className: css.recommendEmpty, children: result.candidates.length > 0
                                        ? fill(t('recommend.allDismissed'), { n: result.candidates.length })
                                        : result.unscored !== undefined && result.unscored > 0 ? t('recommend.unscoredOnly') : t('recommend.empty') })), visible.length === 0 && session.dismissed.length > 0 && (_jsx("div", { className: css.aiActions, children: _jsx("button", { type: "button", className: css.pageBtn, onClick: () => setSessions((prev) => restoreDismissed(prev, activeId)), children: fill(t('recommend.restoreDismissed'), { n: session.dismissed.length }) }) })), result.phrases.length > 0 && (_jsxs("div", { className: css.recommendSearched, children: [t('recommend.searched'), ": ", result.phrases.map((phrase) => `"${phrase}"`).join(' · ')] })), _jsxs("div", { className: css.recommendStats, children: [result.pooled !== undefined && (_jsxs("span", { children: [' · ', fill(t('recommend.funnel'), {
                                                    pooled: result.pooled,
                                                    ...(result.titlePicked !== undefined ? { picked: result.titlePicked } : { picked: '-' }),
                                                    shown: visible.length,
                                                })] })), fill(t('recommend.stats'), {
                                            scanned: result.scanned,
                                            dropped: result.dropped,
                                            shown: visible.length,
                                        }), result.rounds > 1 && (_jsxs("span", { children: [' · ', fill(t('recommend.rounds'), { n: result.rounds })] })), result.failed.length > 0 && (_jsxs("span", { className: css.recommendWarn, children: [' · ', fill(t('recommend.sourceFailed'), { sources: result.failed.join(' / ') })] })), result.unscored !== undefined && result.unscored > 0 && (_jsxs("span", { className: css.recommendWarn, children: [' · ', fill(t('recommend.unscored'), { n: result.unscored })] }))] }), visible.length > 0 && (_jsxs(_Fragment, { children: [_jsx("div", { className: css.recommendResults, children: visible.map((cand) => {
                                                const status = session.statuses[cand.id];
                                                const checked = session.selected.includes(cand.id);
                                                const key = `${cand.source}-${cand.id}`;
                                                // Checking a candidate is the “I'm interested” gesture, so it
                                                // opens the full card (overview + original abstract) by
                                                // itself; the toggle below still overrides it either way.
                                                const abstractOpen = expanded[key] ?? checked;
                                                const hasAbstract = cand.abstract !== undefined && cand.abstract.trim() !== '';
                                                return (_jsxs("div", { className: `${css.recommendItem} ${checked ? css.recommendItemSelected : ''} ${cand.isTarget === true ? css.recommendItemTarget : ''}`, children: [_jsxs("div", { className: css.recommendItemHead, children: [_jsx("label", { className: css.recommendCheck, children: _jsx("input", { type: "checkbox", checked: checked, onChange: () => patchActive((current) => ({
                                                                            selected: current.selected.includes(cand.id)
                                                                                ? current.selected.filter((id) => id !== cand.id)
                                                                                : [...current.selected, cand.id],
                                                                        })) }) }), _jsx("span", { className: css.searchLibBadge, children: cand.source === 'arxiv' ? 'arXiv' : 'HF' }), cand.isTarget === true && _jsx("span", { className: css.recommendTargetBadge, children: t('recommend.targetBadge') }), cand.inLibrary !== undefined && cand.inLibrary !== '' && (_jsx("span", { className: css.recommendInLibraryBadge, title: cand.inLibrary, children: t('recommend.inLibrary') })), _jsx("span", { className: css.recommendItemTitle, children: cand.title }), cand.verdict !== undefined && (_jsx("span", { className: `${css.recommendVerdict} ${VERDICT_CLASS[cand.verdict]}`, children: t(`recommend.verdict.${cand.verdict}`) })), _jsx("span", { className: css.recommendItemScore, children: cand.score })] }), _jsxs("div", { className: css.recommendItemMeta, children: [cand.published, cand.authors !== '' ? ` · ${cand.authors.slice(0, 80)}` : '', cand.venue !== undefined && cand.venue !== '' ? ` · ${cand.venue}` : '', cand.citationCount !== undefined ? ` · ${fill(t('recommend.citations'), { n: cand.citationCount })}` : ''] }), cand.summary !== undefined && cand.summary !== '' && (_jsxs("div", { className: css.recommendSummary, children: [_jsx("span", { className: css.recommendFieldLabel, children: t('recommend.fieldSummary') }), cand.summary] })), cand.reason !== '' && (_jsxs("div", { className: css.recommendItemReason, children: [_jsx("span", { className: css.recommendFieldLabel, children: t('recommend.fieldFit') }), cand.reason] })), abstractOpen && hasAbstract && (_jsx("div", { className: css.recommendAbstract, children: cand.abstract })), _jsxs("div", { className: css.aiBar, children: [downloadingIds[downloadKey(activeId, cand.id)] === true ? (_jsxs(_Fragment, { children: [_jsx("span", { className: css.recommendProgress, children: t('recommend.downloading') }), _jsx("button", { type: "button", className: css.pageBtn, title: t('recommend.downloadStopHint'), onClick: () => recommendRunner.stopDownload(activeId, cand.id), children: t('recommend.downloadStop') })] })) : status !== undefined && status.downloadedPath !== null ? (_jsxs("button", { type: "button", className: css.pageBtn, onClick: () => openDownloaded(status.downloadedPath), children: [t('recommend.saved'), ": ", status.downloadedPath] })) : status !== undefined && status.skippedReason !== null ? (
                                                                // Keep a retry next to the reason: a failed attempt used
                                                                // to replace the whole action row, leaving the card with
                                                                // no way to try again after a single timeout.
                                                                _jsxs("span", { className: css.recommendSkipped, children: [status.skippedReason, _jsx("button", { type: "button", className: css.pageBtn, onClick: () => download([toPick(cand)]), children: t('recommend.downloadRetry') })] })) : cand.inLibrary !== undefined ? (
                                                                // Already owned: open the copy that is on disk instead of
                                                                // offering a download that would only land a duplicate.
                                                                _jsx("button", { type: "button", className: css.pageBtn, title: cand.inLibrary, onClick: () => openDownloaded(cand.inLibrary), children: t('recommend.inLibraryOpen') })) : (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => download([toPick(cand)]), children: t('recommend.downloadOne') })), hasAbstract && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => setExpanded((prev) => ({ ...prev, [key]: !abstractOpen })), children: abstractOpen ? t('recommend.abstractHide') : t('recommend.abstractShow') })), _jsx("button", { type: "button", className: css.pageBtn, title: t('recommend.dismissHint'), onClick: () => setSessions((prev) => dismissCandidate(prev, activeId, cand.id)), children: t('recommend.dismiss') }), _jsx("a", { className: css.recommendOpen, href: cand.url, target: "_blank", rel: "noreferrer", children: t('recommend.openOnline') })] })] }, key));
                                            }) }), _jsxs("div", { className: css.aiActions, children: [_jsxs("button", { type: "button", className: css.aiRunBtn, disabled: session.selected.length === 0
                                                        || session.selected.some((id) => downloadingIds[downloadKey(activeId, id)] === true), onClick: downloadSelected, children: [t('recommend.downloadSelected'), " (", session.selected.length, ")"] }), session.dismissed.length > 0 && (_jsx("button", { type: "button", className: css.pageBtn, onClick: () => setSessions((prev) => restoreDismissed(prev, activeId)), children: fill(t('recommend.restoreDismissed'), { n: session.dismissed.length }) })), CANDIDATE_EXPORT_FORMATS.map((format) => (_jsx("button", { type: "button", className: css.pageBtn, title: t('recommend.exportHint'), onClick: () => void exportBatch(format), children: fill(t('recommend.export'), { format: t(EXPORT_LABEL_KEY[format]) }) }, format)))] })] }))] }))] })), _jsx("div", { className: css.aiResize, ...dialogSizing.resizeHandleProps })] }) }));
}
