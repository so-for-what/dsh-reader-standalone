/**
 * Per-workspace chat-history store: every AI ask thread is kept long-term so a
 * conversation can be resumed in a later session (or a later day), and a
 * document may own several threads at once (a long survey thread plus a focused
 * one on a single equation, say). Records live in
 * `~/.dsh/storages/dsh-reader/chats-<hash>.json` — isolated per workspace, the
 * same scheme as progress / readtime / glossary, and durable across browser
 * cache clears and browsers (unlike the localStorage cache the client keeps as
 * an instant-fallback mirror).
 * @module dsh-reader/host/chats
 */
import { type ChatThread } from '../core/chat-history.ts';
import type { WorkspaceGate } from './gate.ts';
/** Workspace-gated chat-history store (many threads per document). */
export declare class ChatService {
    private readonly gate;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate: WorkspaceGate, storageDir?: string);
    private chatsPath;
    private load;
    private save;
    /** Run one read-modify-write cycle serialised against this workspace's file. */
    private update;
    /**
     * Stored threads of one workspace, most recently updated first. With
     * `selected` given, only that document's threads are returned — which is what
     * the sidebar shows while a paper is open.
     */
    list(cwd: string, selected?: string): Promise<ChatThread[]>;
    /** One thread by id, or null when there is none. */
    get(cwd: string, id: string): Promise<ChatThread | null>;
    /**
     * Insert or replace one thread (keyed by its own id, so a document may own
     * many). An empty thread (no turns) is a no-op that still clears an existing
     * record, so "delete this thread" leaves nothing behind.
     */
    put(cwd: string, thread: ChatThread): Promise<ChatThread | null>;
    /** Rename one thread; returns the updated record or null. */
    rename(cwd: string, id: string, title: string): Promise<ChatThread | null>;
    /** Drop one thread by id; returns whether one existed. */
    remove(cwd: string, id: string): Promise<boolean>;
    /** Drop every thread of one document; returns how many were removed. */
    removeForDocument(cwd: string, selected: string): Promise<number>;
}
//# sourceMappingURL=chats.d.ts.map