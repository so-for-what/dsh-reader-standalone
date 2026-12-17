/**
 * ai-chat-persist: the client half of ask-thread persistence.
 *
 * Two layers, deliberately:
 *
 * 1. **Host store (authoritative, long-term).** `ChatService` keeps threads in
 *    `~/.dsh/storages/dsh-reader/chats-<hash>.json`, so a conversation survives
 *    a browser-cache clear, a different browser, and months of not opening the
 *    paper — and a document may own **several** threads at once. The async
 *    helpers here talk to it through `/dsh-reader/chats`.
 * 2. **localStorage mirror (instant, best-effort).** The same threads are also
 *    written locally, so opening a dialog paints the previous conversation
 *    immediately (before the host round-trip lands) and a failed request still
 *    leaves the threads recoverable on this machine. The mirror also remembers
 *    *which* thread of a document was last active.
 *
 * The pure parse/trim helpers stay exported and DOM-free so vitest can exercise
 * the size policy without a browser.
 * @module dsh-reader/client/ai-chat-persist
 */
import type { ChatThread } from '../core/chat-history.ts';
/** One persisted ask thread (kept as an alias for existing call sites/tests). */
export type AiChatDraft = ChatThread;
export type { AiChatTurn } from '../core/chat-history.ts';
/** localStorage key of the legacy single-slot snapshot (upgrade compatibility). */
export declare const AI_CHAT_DRAFT_KEY = "dsh.reader.aiChatDraft";
/** localStorage key prefix of the legacy per-document single-thread mirror. */
export declare const AI_CHAT_MIRROR_PREFIX = "dsh.reader.aiChat.";
/** localStorage key prefix of one mirrored thread, by thread id. */
export declare const AI_CHAT_THREAD_PREFIX = "dsh.reader.aiChatThread.";
/** localStorage key prefix of one document's thread index (ids + active id). */
export declare const AI_CHAT_INDEX_PREFIX = "dsh.reader.aiChatIndex.";
/**
 * Ownership sentinel for the sidebar's `ownedThreadRef`: a document switch has
 * just cleared the visible turns, so any turns the save effect still sees in
 * the same render batch are the *previous* paper's leftovers and must not be
 * re-claimed by the newly selected document. A real document key is
 * `<root>\0<selected>`, so this value can never collide with one.
 */
export declare const THREAD_SWITCHED = "\0switched";
/**
 * Ownership sentinel meaning "these turns are a brand-new conversation that has
 * not been given an id yet". The sidebar commits the round first (so the user
 * sees their own words while the model works) and mints the id at that moment;
 * until then the turns are not addressable in the store.
 */
export declare const THREAD_UNSAVED = "\0unsaved";
/** Keep only the tail of a thread when it exceeds the size budget. */
export declare function trimDraft(draft: AiChatDraft): AiChatDraft;
/** Parse a stored thread; malformed / wrong shape → null. */
export declare function parseAiChatDraft(raw: string | null, fallbackId?: string): AiChatDraft | null;
/** The localStorage key of one document's thread index. */
export declare function indexKey(root: string, selected: string): string;
/** The legacy per-document mirror key (single thread, pre-multi-thread builds). */
export declare function mirrorKey(root: string, selected: string): string;
/** The localStorage key of one mirrored thread. */
export declare function threadMirrorKey(id: string): string;
/**
 * Every thread mirrored for one document, plus the id that was active. Falls
 * back to the legacy single-thread keys so an upgrade keeps the conversation
 * the user already had.
 */
export declare function loadMirror(root: string, selected: string): {
    threads: ChatThread[];
    activeId: string;
};
/** Write one thread to the local mirror and record it in its document index. */
export declare function saveMirrorThread(thread: ChatThread): void;
/** Remember which thread of one document is active. */
export declare function saveMirrorActive(root: string, selected: string, id: string): void;
/** Drop one thread from the local mirror. */
export declare function clearMirrorThread(root: string, selected: string, id: string): void;
/** Drop every mirrored thread of one document (and its legacy keys). */
export declare function clearMirrorDocument(root: string, selected: string): void;
/**
 * Legacy-compatible single-thread accessors (kept so older call sites and tests
 * keep working): they read / write the document's active mirrored thread.
 */
export declare function loadAiChatDraft(root?: string, selected?: string): AiChatDraft | null;
/** Persist one thread to the instant mirror (best-effort). */
export declare function saveAiChatDraft(draft: AiChatDraft): void;
/** Drop one document's mirrored threads (“reset context”). */
export declare function clearAiChatDraft(root?: string, selected?: string): void;
/**
 * The slice of ReaderApi this module needs. Structural (not the class itself) so
 * tests can pass a fake without constructing a real transport.
 */
export interface ChatHostApi {
    chatList: (cwd: string, selected?: string) => Promise<{
        ok: boolean;
        value?: {
            threads: ChatThread[];
        };
    }>;
    chatSave: (cwd: string, thread: ChatThread) => Promise<{
        ok: boolean;
        value?: {
            thread: ChatThread | null;
        };
    }>;
    chatRename?: (cwd: string, id: string, title: string) => Promise<{
        ok: boolean;
        value?: {
            thread: ChatThread | null;
        };
    }>;
    chatRemove?: (cwd: string, target: {
        id?: string;
        selected?: string;
    }) => Promise<{
        ok: boolean;
        value?: {
            removed: number;
        };
    }>;
}
/** One document's threads plus which one was active, and where they came from. */
export interface LoadedThreads {
    threads: ChatThread[];
    activeId: string;
    source: 'host' | 'mirror' | 'none';
}
/**
 * Load one document's threads: host first (long-term, shared across browsers)
 * and the local mirror as a fallback. The host answer refreshes the mirror, and
 * the previously active thread is preferred so reopening lands the user back in
 * the conversation they were in.
 */
export declare function loadThreads(api: ChatHostApi, cwd: string, selected: string): Promise<LoadedThreads>;
/**
 * Persist one thread to the host store (the mirror is written separately, and
 * synchronously, on every change). Returns whether the host accepted the write —
 * a `false` means the thread is only in this browser, which the UI surfaces so a
 * "valuable conversation" is never silently believed to be safe.
 *
 * Network-side and therefore **not** meant to run per streamed chunk: the
 * sidebar debounces this call (see the save effect in `AiSidebar`) because a
 * streaming answer mutates the thread dozens of times a second.
 */
export declare function saveThreadHost(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<boolean>;
/** Persist one thread to both layers. */
export declare function saveThread(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<boolean>;
/** Rename one thread in both layers. */
export declare function renameThread(api: ChatHostApi, cwd: string, thread: ChatThread, title: string): Promise<boolean>;
/** Drop one thread from both layers. */
export declare function removeThreadEverywhere(api: ChatHostApi, cwd: string, thread: ChatThread): Promise<void>;
/** Drop every thread of one document from both layers. */
export declare function removeDocumentThreads(api: ChatHostApi, cwd: string, selected: string): Promise<void>;
//# sourceMappingURL=ai-chat-persist.d.ts.map