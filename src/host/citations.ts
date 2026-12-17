/**
 * Citation graph service: walks every PDF in the workspace library, extracts
 * each one's reference list (the same ReferencesService the references panel
 * uses), and matches references against the other in-library papers' titles
 * to draw a "who cites whom" graph. No network calls — the data comes straight
 * from the PDF reference text (feature F).
 * @module dsh-reader/host/citations
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Dirent } from 'node:fs'
import type { CiteGraph, CitePaperRefs } from '../core/citations.ts'
import { buildCitationGraph } from '../core/citations.ts'
import type { ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import type { WorkspaceGate } from './gate.ts'
import { LIBRARY_DIR_NAME } from './library.ts'
import type { ReferencesService } from './references.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/**
 * How many PDFs are parsed at once while building the graph.
 *
 * pdf.js extraction is CPU-bound in this process, so an unbounded fan-out just
 * thrashes; four keeps every core busy on a laptop without starving the event
 * loop that has to keep serving the rest of the UI.
 */
const PARSE_CONCURRENCY = 4

/** Lowercased extension of a path. */
function extOf(path: string): string {
  const base = path.split('/').pop() ?? path
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Basename without extension. */
function titleOf(path: string): string {
  const base = path.split('/').pop() ?? path
  return base.replace(/\.pdf$/i, '')
}

/**
 * Workspace-gated citation graph.
 */
export class CitationService {
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly references: ReferencesService,
  ) {}

  /** Recursively list every PDF under a library root. */
  private async walkPdfs(libDir: string): Promise<string[]> {
    const out: string[] = []
    const visit = async (dirAbs: string, relPrefix: string): Promise<void> => {
      let dirents: Dirent<string>[] = []
      try {
        dirents = await fs.readdir(dirAbs, { withFileTypes: true }) as Dirent<string>[]
      } catch {
        return
      }
      for (const dirent of dirents) {
        if (dirent.name.startsWith('.trash')) continue
        const rel = relPrefix === '' ? dirent.name : `${relPrefix}/${dirent.name}`
        const abs = path.join(dirAbs, dirent.name)
        if (dirent.isDirectory()) {
          await visit(abs, rel)
          continue
        }
        if (dirent.isFile() && extOf(dirent.name) === 'pdf') out.push(rel)
      }
    }
    await visit(libDir, '')
    return out
  }

  /** Build the whole-library citation graph (best-effort per PDF). */
  async build(cwd: string): Promise<ReaderEnvelope<CiteGraph>> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return fail(verdict.error.code, verdict.error.message)
    const libDir = path.join(verdict.canonical, LIBRARY_DIR_NAME)
    const rels = await this.walkPdfs(libDir)
    // Parse with a bounded pool instead of a serial loop: extraction dominates
    // this call (a serial pass measured 3.4-15.4 s on a 13-paper library).
    // Results are placed by index so the graph keeps the walk's stable order
    // regardless of which PDF finishes first.
    const slots: Array<CitePaperRefs | undefined> = new Array(rels.length)
    let cursor = 0
    const worker = async (): Promise<void> => {
      while (true) {
        const index = cursor
        cursor += 1
        if (index >= rels.length) return
        const rel = rels[index] as string
        const paper = { rel, title: titleOf(rel) }
        try {
          const extracted = await this.references.extract(cwd, rel)
          if (extracted.ok) {
            slots[index] = {
              paper,
              refs: extracted.value.entries.map((entry) => entry.raw).filter((ref) => ref !== ''),
            }
          } else {
            slots[index] = { paper, refs: [] }
          }
        } catch {
          slots[index] = { paper, refs: [] }
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARSE_CONCURRENCY, rels.length) }, worker))
    const papersWithRefs = slots.filter((slot): slot is CitePaperRefs => slot !== undefined)
    return ok(buildCitationGraph(papersWithRefs))
  }
}
