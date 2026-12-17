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

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  listThreads,
  parseChatFile,
  removeThread,
  removeThreadsForDocument,
  trimThread,
  upsertThread,
  type ChatFile,
  type ChatThread,
} from '../core/chat-history.ts'
import type { WorkspaceGate } from './gate.ts'
import { readJsonFile, serializeWrite, writeJsonFile } from './atomic.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

/** Workspace-gated chat-history store (many threads per document). */
export class ChatService {
  /**
   * @param gate - the root gate every call is checked against.
   * @param storageDir - directory holding the per-root JSON files.
   */
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly storageDir: string = defaultReaderStorageDir(),
  ) {}

  private chatsPath(canonicalCwd: string): string {
    const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12)
    return path.join(this.storageDir, `chats-${hash}.json`)
  }

  private async load(canonicalCwd: string): Promise<ChatFile> {
    try {
      const raw = await fs.readFile(this.chatsPath(canonicalCwd), 'utf8')
      return parseChatFile(raw)
    } catch {
      return { threads: {} }
    }
  }

  private save(canonicalCwd: string, file: ChatFile): Promise<void> {
    // best-effort: chat history must never break reading
    return writeJsonFile(this.chatsPath(canonicalCwd), file).catch(() => {})
  }

  /** Run one read-modify-write cycle serialised against this workspace's file. */
  private update<T>(canonicalCwd: string, mutate: (file: ChatFile) => { file: ChatFile; out: T }): Promise<T> {
    return serializeWrite(this.chatsPath(canonicalCwd), async () => {
      const loaded = await this.load(canonicalCwd)
      const { file, out } = mutate(loaded)
      await this.save(canonicalCwd, file)
      return out
    })
  }

  /**
   * Stored threads of one workspace, most recently updated first. With
   * `selected` given, only that document's threads are returned — which is what
   * the sidebar shows while a paper is open.
   */
  async list(cwd: string, selected?: string): Promise<ChatThread[]> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return []
    const file = await this.load(verdict.canonical)
    return listThreads(file, selected)
  }

  /** One thread by id, or null when there is none. */
  async get(cwd: string, id: string): Promise<ChatThread | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || id === '') return null
    const file = await this.load(verdict.canonical)
    return file.threads[id] ?? null
  }

  /**
   * Insert or replace one thread (keyed by its own id, so a document may own
   * many). An empty thread (no turns) is a no-op that still clears an existing
   * record, so "delete this thread" leaves nothing behind.
   */
  async put(cwd: string, thread: ChatThread): Promise<ChatThread | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || thread.selected === '' || thread.id === '') return null
    const root = thread.root !== '' ? thread.root : verdict.canonical
    return this.update(verdict.canonical, (file) => {
      if (thread.turns.length === 0) {
        const { file: next } = removeThread(file, thread.id)
        return { file: next, out: null }
      }
      const next = upsertThread(file, trimThread({ ...thread, root }), Date.now())
      return { file: next, out: next.threads[thread.id] ?? null }
    })
  }

  /** Rename one thread; returns the updated record or null. */
  async rename(cwd: string, id: string, title: string): Promise<ChatThread | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || id === '') return null
    return this.update(verdict.canonical, (file) => {
      const existing = file.threads[id]
      if (existing === undefined) return { file, out: null }
      const next = upsertThread(file, { ...existing, title: title.trim() }, existing.updatedAt ?? Date.now())
      return { file: next, out: next.threads[id] ?? null }
    })
  }

  /** Drop one thread by id; returns whether one existed. */
  async remove(cwd: string, id: string): Promise<boolean> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || id === '') return false
    return this.update(verdict.canonical, (file) => {
      const { file: next, removed } = removeThread(file, id)
      return { file: next, out: removed }
    })
  }

  /** Drop every thread of one document; returns how many were removed. */
  async removeForDocument(cwd: string, selected: string): Promise<number> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || selected === '') return 0
    return this.update(verdict.canonical, (file) => {
      const { file: next, removed } = removeThreadsForDocument(file, selected)
      return { file: next, out: removed }
    })
  }
}
