/**
 * Chat-history pure helpers (shared by the host store and the client cache).
 *
 * Conversations are preserved **per document, and a document may hold several
 * of them**: asking about paper B never overwrites the thread you built on
 * paper A, and within one paper you can keep a long survey thread alongside a
 * focused thread on one equation — each resumable days later.
 *
 * A thread is keyed by its own stable `id` (not by the document path), which is
 * what lets one document own many threads. Every thread still carries the
 * `selected` document it belongs to, so the sidebar can show just the threads
 * of the paper currently open. Files written by an earlier version (one thread
 * per document, keyed by the document path, without an `id`) are upgraded on
 * read — their existing key becomes the thread id, so nothing is lost.
 *
 * Everything here is pure (ids are injected, not generated) so it is
 * unit-testable without a DOM.
 * @module dsh-reader/core/chat-history
 */
/** A single chat turn (source quote, question, or streamed answer). */
export interface AiChatTurn {
    id: string;
    kind: 'scope' | 'question' | 'answer';
    text: string;
}
/**
 * One persisted ask thread, belonging to one document of one workspace. A
 * document may own several threads; `id` distinguishes them.
 */
export interface ChatThread {
    /** Stable unique thread id (the file's map key). */
    id: string;
    /** workspace root the thread belongs to. */
    root: string;
    /** the document (relative path) the thread was asked about. */
    selected: string;
    /** selected model key ("provider\0model"); restored when still available. */
    modelKey: string;
    /** translation target language. */
    targetLang: 'zh' | 'en';
    /** the conversation turns, in order. */
    turns: AiChatTurn[];
    /**
     * The "thinking intensity" (reasoning effort) chosen for this thread, when
     * one was picked; absent = the model/provider default. Restored with the
     * thread so a reopen keeps the same depth setting.
     */
    reasoningEffort?: string;
    /** Epoch ms of the last write (set by the store; used to sort the list). */
    updatedAt?: number;
    /** User-given name; when absent the list falls back to `threadTitle`. */
    title?: string;
}
/**
 * The persisted per-workspace chat file: threads keyed by their own id, so a
 * single document may own any number of them.
 */
export interface ChatFile {
    threads: Record<string, ChatThread>;
}
/** Cap on how many complete turns a thread keeps when it grows very large. */
export declare const CHAT_TURN_CAP = 200;
/** Guard: total thread chars above this are folded to recent turns. */
export declare const CHAT_MAX_CHARS = 2000000;
/** Cap on how many threads one workspace may keep in total. */
export declare const CHAT_THREAD_CAP = 500;
/** Cap on how many threads a single document may keep. */
export declare const CHAT_DOC_THREAD_CAP = 50;
/**
 * Mint a stable thread id. Pure: the clock and randomness are injected so tests
 * can assert on the exact shape.
 */
export declare function newThreadId(nowMs: number, rand: number): string;
/**
 * Keep only the tail of a thread when it would exceed the budget: the source
 * quote turns are dropped first (heaviest, least needed for follow-ups), then
 * the oldest turns — always keeping the recent Q/A rounds so a follow-up asked
 * months later still has context. Returns the input unchanged when it fits.
 */
export declare function trimThread(thread: ChatThread): ChatThread;
/**
 * Parse one stored thread; malformed / wrong shape → null. `fallbackId` is the
 * map key the thread was stored under — a legacy file has no `id` field, and its
 * key (the document path) is adopted as the id so old archives keep working.
 */
export declare function parseThread(value: unknown, fallbackId?: string): ChatThread | null;
/** Parse the persisted chat file; unreadable / malformed → an empty file. */
export declare function parseChatFile(raw: string | null): ChatFile;
/**
 * Insert or replace one thread (by id), enforcing both caps: the per-document
 * cap and the per-workspace cap drop the least recently updated entries. Pure.
 */
export declare function upsertThread(file: ChatFile, thread: ChatThread, nowMs: number): ChatFile;
/** Remove one thread by id; returns the next file and whether it existed. */
export declare function removeThread(file: ChatFile, id: string): {
    file: ChatFile;
    removed: boolean;
};
/** Remove every thread of one document; returns the next file and the count. */
export declare function removeThreadsForDocument(file: ChatFile, selected: string): {
    file: ChatFile;
    removed: number;
};
/** Every thread, or only one document's, most recently updated first. */
export declare function listThreads(file: ChatFile, selected?: string): ChatThread[];
/**
 * A short single-line title for a thread: the user's own name when they gave
 * one, else its first question (or first answer), so a stored conversation is
 * recognizable without opening it.
 */
export declare function threadTitle(thread: ChatThread, maxLen?: number): string;
/** How many Q/A rounds a thread holds (drives the “已恢复 N 轮对话” hint). */
export declare function countRounds(thread: ChatThread): number;
/** One ask round as it arrives from a background run. */
export interface AskRunRound {
    /** The answer turn the deltas belong to (minted by the client when it ran). */
    answerTurnId: string;
    /** Source text the round was asked about (the scope turn's body). */
    text: string;
    /** The user's question, when the round asked one. */
    question?: string;
    /** The answer so far (still growing while the run streams). */
    answer: string;
}
/**
 * Fold one background ask run into a thread's turns.
 *
 * Two shapes matter: the common one is a round the panel already committed (the
 * answer turn exists and only its text grows), and the recovered one is a run
 * that finished while the panel was closed — its round was never saved, so the
 * turns have to be reconstructed from the run itself (the request carries the
 * source text and the question).
 *
 * Returns the *same* array when nothing changed, so the caller can hand it to
 * React state without triggering a render per identical frame.
 */
export declare function mergeAskRun(turns: readonly AiChatTurn[], round: AskRunRound, mintId: () => string): AiChatTurn[];
/** What the newest round of a thread needs to be run again. */
export interface RecoverableRound {
    /** The answer turn the round produced (re-streamed in place). */
    answerTurnId: string;
    /** The passage the round was asked about. */
    text: string;
    /** The user's question, when the round asked one. */
    question?: string;
    mode: 'elaborate' | 'question';
}
/**
 * Recover the newest round of a thread from the turns themselves.
 *
 * This is what makes 重新生成 work for a conversation the host has no record of:
 * rounds from before the run became a job, and rounds whose run never started
 * (a rejected request). The passage and the question are both in the thread; the
 * original *scope label* is not, so a re-run asks with the passage itself and no
 * scope wording — the text is the same either way.
 *
 * Returns null when the thread has no round to repeat.
 */
export declare function lastRoundOf(turns: readonly AiChatTurn[]): RecoverableRound | null;
/**
 * The source passage of the newest round in a thread ('' when there is none).
 *
 * A follow-up question in an existing conversation is a question about the same
 * passage — the one the previous round was asked on. Keeping that passage
 * recoverable is what lets "选段" survive reopening the panel (the live in-page
 * selection is long gone by then), instead of leaving the run button disabled
 * with nothing to explain itself.
 */
export declare function lastRoundText(turns: readonly AiChatTurn[]): string;
//# sourceMappingURL=chat-history.d.ts.map