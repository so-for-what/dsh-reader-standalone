/**
 * Glossary service: a per-workspace term→definition table (cross-article, so
 * one concept is defined once and reused everywhere). Lives in
 * `~/.dsh/storages/dsh-reader/glossary-<hash>.json` (isolated per workspace,
 * same scheme as progress / recommend recall), gated exactly like the other
 * /dsh-reader routes.
 * @module dsh-reader/host/glossary
 */

import { createHash } from 'node:crypto'
import path from 'node:path'
import { normalizeTerm, type GlossaryEntry, type GlossaryFile } from '../core/glossary.ts'
import type { WorkspaceGate } from './gate.ts'
import { readJsonFile, serializeWrite, writeJsonFile } from './atomic.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

/**
 * Workspace-gated glossary store.
 */
export class GlossaryService {
  /**
   * @param gate - the root gate every call is checked against.
   * @param storageDir - directory holding the per-root JSON files.
   */
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly storageDir: string = defaultReaderStorageDir(),
  ) {}

  private glossaryPath(canonicalCwd: string): string {
    const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12)
    return path.join(this.storageDir, `glossary-${hash}.json`)
  }

  private async load(canonicalCwd: string): Promise<GlossaryFile> {
    const parsed = await readJsonFile(this.glossaryPath(canonicalCwd)) as Partial<GlossaryFile> | null
    return { terms: typeof parsed?.terms === 'object' && parsed.terms !== null ? parsed.terms : {} }
  }

  private save(canonicalCwd: string, file: GlossaryFile): Promise<void> {
    // best-effort: glossary must never break reading
    return writeJsonFile(this.glossaryPath(canonicalCwd), file).catch(() => {})
  }

  /** Run one read-modify-write cycle serialised against this workspace's file. */
  private update<T>(canonicalCwd: string, mutate: (file: GlossaryFile) => T | Promise<T>): Promise<T> {
    return serializeWrite(this.glossaryPath(canonicalCwd), async () => {
      const file = await this.load(canonicalCwd)
      const result = await mutate(file)
      await this.save(canonicalCwd, file)
      return result
    })
  }

  /** List every glossary entry of one workspace (insertion order). */
  async list(cwd: string): Promise<GlossaryEntry[]> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return []
    const file = await this.load(verdict.canonical)
    return Object.values(file.terms)
  }

  /** Insert or replace one term; aliases are normalized. */
  async upsert(cwd: string, term: string, definition: string, aliases: readonly string[] = []): Promise<GlossaryEntry | null> {
    const verdict = await this.gate(cwd)
    const key = normalizeTerm(term)
    if (!verdict.ok || key === '' || definition.trim() === '') return null
    return this.update(verdict.canonical, (file) => {
      const entry: GlossaryEntry = {
        term: term.trim(),
        definition: definition.trim(),
        aliases: aliases.filter((alias) => normalizeTerm(alias) !== '').map((alias) => alias.trim()),
        updatedAt: Date.now(),
      }
      file.terms[key] = entry
      return entry
    })
  }

  /** Remove one term; returns whether it existed. */
  async remove(cwd: string, term: string): Promise<boolean> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return false
    return this.update(verdict.canonical, (file) => {
      const key = normalizeTerm(term)
      const existed = file.terms[key] !== undefined
      delete file.terms[key]
      return existed
    })
  }
}
