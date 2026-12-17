/**
 * Research-map service: persists the rel→question mapping (three-level
 * 领域追溯 layer) to a per-workspace store
 * (`~/.dsh/storages/dsh-reader/research-map-<hash>.json`), same scheme as
 * readtime / progress. The file holds ONLY the mapping; reading time stays in
 * the readtime store and the two are joined at query time, so retagging never
 * rewrites historical durations.
 * @module dsh-reader/host/research-map
 */

import { createHash } from 'node:crypto'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  addQuestion,
  emptyResearchMap,
  parseResearchMapFile,
  tagPaper,
  type ResearchMapFile,
  type ResearchQuestion,
  type ResearchStance,
  type TagSource,
} from '../core/research-map.ts'
import { weeklyReport } from '../core/research-tagging.ts'
import { dayKey } from '../core/readtime.ts'
import { LIBRARY_DIR_NAME } from '../core/library-layout.ts'
import type { WorkspaceGate } from './gate.ts'
import type { ReadtimeService } from './readtime.ts'
import { defaultReaderStorageDir } from './storage-dir.ts'

/** Where weekly reports land inside the library. */
export const RESEARCH_REPORT_DIR = '研究地图'

/**
 * Workspace-gated research-map store.
 */
export class ResearchMapService {
  /**
   * @param gate - the root gate every call is checked against.
   * @param storageDir - directory holding the per-root JSON files.
   */
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly storageDir: string = defaultReaderStorageDir(),
  ) {}

  private mapPath(canonicalCwd: string): string {
    const hash = createHash('sha1').update(canonicalCwd).digest('hex').slice(0, 12)
    return path.join(this.storageDir, `research-map-${hash}.json`)
  }

  /** Load one workspace's map; missing/corrupt files seed with anchors. */
  async load(cwd: string): Promise<ResearchMapFile> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return emptyResearchMap()
    return this.loadCanonical(verdict.canonical)
  }

  private async loadCanonical(canonicalCwd: string): Promise<ResearchMapFile> {
    try {
      const raw = await fs.readFile(this.mapPath(canonicalCwd), 'utf8')
      const parsed = parseResearchMapFile(JSON.parse(raw))
      if (parsed !== null) return parsed
    } catch {
      // fall through to a seeded map
    }
    return emptyResearchMap()
  }

  /** Persist one workspace's map (best-effort: tracking never breaks reading). */
  async save(cwd: string, map: ResearchMapFile): Promise<void> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return
    await this.saveCanonical(verdict.canonical, map)
  }

  private async saveCanonical(canonicalCwd: string, map: ResearchMapFile): Promise<void> {
    const target = this.mapPath(canonicalCwd)
    try {
      await fs.mkdir(path.dirname(target), { recursive: true })
      await fs.writeFile(target, JSON.stringify(map), 'utf8')
    } catch {
      // best-effort
    }
  }

  /**
   * Add (or find by exact text) a question under an anchor and persist.
   * Returns the updated map plus the question, or null on gate rejection /
   * unknown anchor / non-actionable text.
   */
  async addQuestion(
    cwd: string,
    anchor: string,
    text: string,
    day: string,
  ): Promise<{ map: ResearchMapFile; question: ResearchQuestion } | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return null
    const map = await this.loadCanonical(verdict.canonical)
    const question = addQuestion(map, anchor, text, day, Date.now())
    if (question === null) return null
    await this.saveCanonical(verdict.canonical, map)
    return { map, question }
  }

  /**
   * Link one paper to one question. Returns the updated map, or null when the
   * question does not exist / the rel is empty / the gate rejects the cwd.
   */
  async tag(
    cwd: string,
    rel: string,
    questionId: string,
    stance: ResearchStance,
    source: TagSource,
  ): Promise<ResearchMapFile | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok || rel === '') return null
    const map = await this.loadCanonical(verdict.canonical)
    if (tagPaper(map, rel, questionId, stance, source, Date.now()) === null) return null
    await this.saveCanonical(verdict.canonical, map)
    return map
  }

  /** Replace the whole map (panel edits: question text, merges, anchors). */
  async replace(cwd: string, raw: unknown): Promise<ResearchMapFile | null> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return null
    const parsed = parseResearchMapFile(raw)
    if (parsed === null) return null
    await this.saveCanonical(verdict.canonical, parsed)
    return parsed
  }

  /**
   * Render the weekly report and write it to `library/研究地图/周报-<day>.md`.
   *
   * Writing into the library (rather than returning the string) is the point:
   * the report has to be readable/greppable later, and the library is already
   * version-controlled by the user.
   */
  async writeWeeklyReport(
    cwd: string,
    readtime: ReadtimeService,
    days = 7,
  ): Promise<{ ok: true; file: string } | { ok: false; message: string }> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { ok: false, message: 'path is not inside a registered workspace' }
    const map = await this.loadCanonical(verdict.canonical)
    const records = await readtime.list(cwd)
    const now = Date.now()
    const markdown = weeklyReport(map, records, now, days)
    const dir = path.join(verdict.canonical, LIBRARY_DIR_NAME, RESEARCH_REPORT_DIR)
    const target = path.join(dir, `周报-${dayKey(now)}.md`)
    try {
      await fs.mkdir(dir, { recursive: true })
      // Atomic write: temp then rename (same as the knowledge base generator).
      const tmp = `${target}.tmp-${Date.now()}`
      await fs.writeFile(tmp, markdown, 'utf8')
      await fs.rename(tmp, target)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'report write failed' }
    }
    return { ok: true, file: `${LIBRARY_DIR_NAME}/${RESEARCH_REPORT_DIR}/周报-${dayKey(now)}.md` }
  }
}
