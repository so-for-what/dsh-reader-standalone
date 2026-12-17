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
/**
 * Render the header's alignment control plus its one-line result note.
 *
 * @returns the button (with a transient note row beneath the header).
 */
export declare function RebuildButton(): JSX.Element;
//# sourceMappingURL=RebuildButton.d.ts.map