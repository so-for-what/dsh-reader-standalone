import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * Build-alignment button: the manual trigger for what `scripts/autobuild.sh`
 * does on a timer.
 *
 * Why a button and not just the timer. One source tree produces two front ends
 * — `lib/` (the dsh plugin half on 3080) and `web/` (the standalone UI on 3847)
 * — and running only one build makes them disagree. The daily timer catches
 * that window within 24h, which is far too slow while you are actually editing
 * the reader: you rebuild `lib/`, look at 3847, and the feature you just wrote
 * is not there. So the drift is judged from disk and shown in the header, and
 * one click rebuilds exactly the stale side.
 *
 * Three UI rules, all deliberate:
 * - **It states the fact before the action.** The label carries the verdict
 *   (`产物落后` / `两侧已对齐`), so the button is informative even if never
 *   clicked — the previous arrangement made a two-day-old 3847 build look
 *   like a bug in the reader.
 * - **No modal, no navigation.** A run happens on the host; clicking closes
 *   nothing and the header simply shows the step in flight. A build that stole
 *   the viewport would be worse than the drift.
 * - **The restart warning is on the button, not in a doc.** A rebuilt `lib/`
 *   does nothing until `dsh web` is restarted, and that is precisely the thing
 *   everyone forgets; the badge says so once the run settles.
 *
 * @module dsh-reader/client/components/RebuildButton
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ReaderApi } from "../api.js";
import { fill, t } from "../locales.js";
import css from '../styles/reader.module.css';
/** Poll interval while a run is in flight (ms). */
const POLL_MS = 700;
/** How long a success note stays before it fades out (ms). */
const NOTE_MS = 6_000;
/**
 * Render the header's alignment control plus its one-line result note.
 *
 * @returns the button (with a transient note row beneath the header).
 */
export function RebuildButton() {
    const [status, setStatus] = useState(null);
    const [note, setNote] = useState('');
    const [showLog, setShowLog] = useState(false);
    /** Guards against a poll landing after unmount. */
    const alive = useRef(true);
    useEffect(() => {
        alive.current = true;
        return () => { alive.current = false; };
    }, []);
    const refresh = useCallback(async () => {
        const result = await new ReaderApi().rebuildStatus();
        if (!alive.current)
            return null;
        if (!result.ok)
            return null;
        setStatus(result.value);
        return result.value;
    }, []);
    // Read the verdict on mount: that is what turns the button from "an action"
    // into "a statement about this checkout".
    useEffect(() => { void refresh(); }, [refresh]);
    const running = status?.state === 'running';
    // Poll only while a run is in flight. A settled status is stable until a
    // build happens, so an always-on interval would be pure idle traffic.
    useEffect(() => {
        if (!running)
            return;
        const timer = window.setInterval(() => { void refresh(); }, POLL_MS);
        return () => window.clearInterval(timer);
    }, [running, refresh]);
    // Announce the settled outcome once per run (a `done` that happened while the
    // header was unmounted is not news either — `finishedAt` guards the repeat).
    const announcedRef = useRef(null);
    /** True while the current note is a success (auto-dismisses; failures persist). */
    const [autoDismiss, setAutoDismiss] = useState(false);
    useEffect(() => {
        if (status === null)
            return;
        if (status.finishedAt === null || status.finishedAt === announcedRef.current)
            return;
        announcedRef.current = status.finishedAt;
        if (status.state === 'failed') {
            setAutoDismiss(false);
            setNote(fill(t('rebuild.failed'), { message: status.message }));
            return;
        }
        // Which sides were rebuilt decides what the user must do:
        //   lib  → restart dsh web (the process holds the old bundle in memory)
        //   web  → refresh this page (vite rewrote the asset hashes, so chunks this
        //          page has not loaded yet no longer exist on disk)
        // Saying only "done" for a web rebuild would be actively misleading: the
        // open page keeps running the previous build.
        const lib = status.rebuilt.includes('lib');
        const web = status.rebuilt.includes('web');
        setAutoDismiss(true);
        setNote(lib && web
            ? t('rebuild.restartAndReload')
            : lib
                ? t('rebuild.restart')
                : web
                    ? t('rebuild.reload')
                    : t('rebuild.done'));
    }, [status]);
    // A success note is confirmation, not a destination: it fades after a few
    // seconds so it does not sit on top of the library tree. A failure or a
    // refusal stays until dismissed — that one is information the user came for.
    useEffect(() => {
        if (!autoDismiss || note === '')
            return;
        const timer = window.setTimeout(() => { setNote(''); setShowLog(false); }, NOTE_MS);
        return () => window.clearTimeout(timer);
    }, [autoDismiss, note]);
    const start = useCallback(async () => {
        setShowLog(false);
        const result = await new ReaderApi().rebuildStart();
        if (!alive.current)
            return;
        if (!result.ok) {
            setAutoDismiss(false);
            setNote(t('rebuild.failed').replace('{message}', result.error.message));
            return;
        }
        setStatus(result.value.status);
        if (result.value.started) {
            setNote('');
            return;
        }
        const reason = result.value.reason;
        // Refusals are answers to a click, so they persist; "aligned" is a no-op the
        // user can also see on the button itself, so it may fade.
        setAutoDismiss(reason === 'aligned');
        setNote(reason === 'aligned'
            ? t('rebuild.alignedNoop')
            : reason === 'running'
                ? t('rebuild.runningNoop')
                : reason === 'locked'
                    ? t('rebuild.lockedNoop')
                    : reason === 'disabled'
                        ? t('rebuild.disabledNoop')
                        : t('rebuild.noPackageNoop'));
    }, []);
    const stale = status?.stale;
    const label = running
        ? fill(t('rebuild.running'), { step: t(status?.step === 'web' ? 'rebuild.stepWeb' : 'rebuild.stepLib') })
        : stale === undefined
            ? t('rebuild.label')
            : stale.lib || stale.web
                ? t('rebuild.stale')
                : t('rebuild.aligned');
    const hint = stale !== undefined && !stale.lib && !stale.web ? t('rebuild.hintAligned') : t('rebuild.hint');
    const behind = stale !== undefined && (stale.lib || stale.web);
    const bad = status?.state === 'failed';
    const log = status?.log ?? '';
    // The note floats at the bottom-left of the overlay (the suggestion strip owns
    // the bottom-right), so it never reflows the header's button row.
    const showNote = note !== '' || log !== '';
    return (_jsxs(_Fragment, { children: [_jsx("button", { type: "button", className: `${css.treeToggleBtn} ${behind ? css.rebuildStale : ''} ${bad ? css.rebuildFailed : ''}`, title: hint, "aria-label": hint, disabled: running, "data-rebuild-state": status?.state ?? 'unknown', onClick: () => { void start(); }, children: label }), showNote ? (_jsxs("div", { className: css.rebuildNote, role: "status", "aria-live": "polite", children: [note !== '' ? _jsx("span", { className: css.rebuildNoteText, children: note }) : null, log !== '' ? (_jsx("button", { type: "button", className: css.rebuildNoteToggle, onClick: () => setShowLog((v) => !v), children: t('rebuild.log') })) : null, showLog && log !== '' ? _jsx("pre", { className: css.rebuildLog, children: log }) : null] })) : null] }));
}
