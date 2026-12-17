/**
 * ask-runner: the client half of the host's background AI generations.
 *
 * Background: a generation used to be owned by the component that started it.
 * Closing the reader (or switching documents, or reloading) aborted the model
 * mid-sentence, and a single shared "last run" slot meant running a template
 * wiped the ask tab's regenerate button. The host now runs generations as jobs
 * (`src/host/ask-jobs.ts`); this module is the client side of that deal:
 *
 * - it is a **module-level singleton**, so unmounting a panel never detaches the
 *   run (a component effect would be torn down with the component — the exact
 *   failure being fixed) and several modes may stream at the same time;
 * - every run lives in a **slot** (one ask thread, or one single-shot mode), so
 *   modes cannot clobber each other's progress, error, or regenerate target;
 * - it can **re-attach** to a run it never saw start (`resume`), which is what
 *   makes "close the window, come back later" recoverable — the first frame the
 *   host sends is the output so far.
 * @module dsh-reader/client/ask-runner
 */
import { type AskJobNote, type AskJobOwner, type AskJobRequest, type AskJobStatus } from '../core/ask-jobs.ts';
/** The live state of one slot. */
export interface AskSlotState {
    /** Host job id ('' while the start request is still in flight). */
    jobId: string;
    status: AskJobStatus;
    /** Output so far (the answer text, or a single-shot result). */
    text: string;
    /** Chain-of-thought so far (reasoning models); progress, never the answer. */
    reasoning: string;
    /** Newest progress note (retrying / re-asking), null when none. */
    note: AskJobNote | null;
    error: string | null;
    startedAt: number;
    /** Workspace + document the run belongs to (a re-run needs both). */
    cwd: string;
    pdf: string;
    owner: AskJobOwner;
    /** What started the run — kept so the slot can be re-run verbatim. */
    request: AskJobRequest;
}
/** Identify one slot: a document plus the mode that owns it. */
export declare function askSlotKey(cwd: string, pdf: string, owner: AskJobOwner): string;
/**
 * The reader's live generations, shared by every panel instance.
 *
 * Exported as a class so tests can build isolated instances; the app uses the
 * singleton below it.
 */
export declare class AskRunner {
    private readonly slots;
    /** Detach handles for live subscriptions, by slot. */
    private readonly detach;
    private readonly listeners;
    private readonly api;
    /** Bumped on every change; `useSyncExternalStore` needs a stable snapshot. */
    private version;
    /** Subscribe to any change (deltas included — streaming needs the renders). */
    subscribe: (listener: () => void) => (() => void);
    /** The snapshot React reads: a monotonic version, stable between changes. */
    getVersion: () => number;
    private bump;
    /** One slot's state (null when that slot has never run here). */
    slot(key: string): AskSlotState | null;
    /** How many generations are in flight (the toolbar badge). */
    runningCount(): number;
    /** Slots currently streaming (used by the toolbar and by tests). */
    runningSlots(): string[];
    private set;
    /**
     * Start (or re-run) one slot.
     *
     * The slot is registered optimistically as running so the panel shows progress
     * from the first click; the host replaces any run already in this slot, so a
     * re-run cannot race the previous one.
     */
    run(input: {
        cwd: string;
        pdf: string;
        owner: AskJobOwner;
        request: AskJobRequest;
    }): Promise<void>;
    /**
     * Start the whole-notes summarize for one document.
     *
     * Its request is built host-side from the PDF's own annotations and its file
     * is written when the run settles, so the client only names the document —
     * which is also why a regenerate simply asks again (the annotations may have
     * changed since).
     */
    runSummarize(input: {
        cwd: string;
        pdf: string;
        provider: string;
        model: string;
        reasoningEffort?: string;
    }): Promise<void>;
    /** Register a slot optimistically, ask the host to start it, attach. */
    private startSlot;
    /** Stop the run of one slot (a no-op once it settled). */
    stop(key: string): Promise<void>;
    /**
     * Re-attach every run of one document.
     *
     * Called when a panel opens. Finished runs restore their output and their
     * regenerate target — which is how "close the window mid-answer, come back
     * later" ends with the answer on screen instead of a lost button.
     */
    resume(cwd: string, pdf: string): Promise<void>;
    /** Follow one job's frames into its slot until it settles. */
    private attach;
    /** Fold one frame into its slot. Returns whether the stream is finished. */
    private apply;
}
/** The reader's single generation runner (module-level, so panels come and go). */
export declare const askRunner: AskRunner;
//# sourceMappingURL=ask-runner.d.ts.map