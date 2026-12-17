/**
 * Knowledge-base service: aggregates the notes of every library article
 * (`<base>.summary.md` / `<base>.annotations.md` / same-dir `评价.md`) into a
 * cohesive local markdown knowledge base (`library/知识库/README.md`), and
 * answers questions restricted to the notes of papers the user has actually
 * read (status reading/done). Generation writes through the same workspace
 * gate as the other /dsh-reader routes; the ask mode reuses the DSH LLM.
 * @module dsh-reader/host/knowledge
 */

import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { Dirent } from 'node:fs'
import {
  KNOWLEDGE_DIR,
  assembleKnowledgeBaseMarkdown,
  groupKbArticles,
  isReadStatus,
  type KbArticle,
  type KbCollection,
  type KbRawFile,
} from '../core/knowledge.ts'
import type { ReaderEnvelope, ReaderError, ReaderErrorCode } from '../core/types.ts'
import type { WorkspaceGate } from './gate.ts'
import { LIBRARY_DIR_NAME } from './library.ts'
import type { LlmService } from './llm.ts'
import type { ProgressService } from './progress.ts'

const fail = (code: ReaderErrorCode, message: string): ReaderEnvelope<never> => ({ ok: false, error: { code, message } })
const ok = <T,>(value: T): ReaderEnvelope<T> => ({ ok: true, value })

/** The notes payload handed to the model during a KB ask. */
const KB_ASK_TEXT_BUDGET = 80_000/** Lowercased extension of a rel path. */
function extOf(rel: string): string {
  const base = rel.split('/').pop() ?? rel
  const dot = base.lastIndexOf('.')
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : ''
}

/** Walk the library and read every md note + list every pdf. */
async function walkWithContent(libDir: string): Promise<KbRawFile[]> {
  const out: KbRawFile[] = []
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
      if (!dirent.isFile()) continue
      const ext = extOf(dirent.name)
      if (ext === 'md') {
        let content = ''
        try {
          content = await fs.readFile(abs, 'utf8')
        } catch {
          content = ''
        }
        out.push({ rel, name: dirent.name, kind: 'md', status: 'todo', content })
      } else if (ext === 'pdf') {
        out.push({ rel, name: dirent.name, kind: 'pdf', status: 'todo', content: '' })
      }
    }
  }
  await visit(libDir, '')
  return out
}

/** The collection shape lives in core/knowledge.ts (re-used here by import). */

/**
 * Workspace-gated knowledge-base service.
 */
export class KnowledgeService {
  constructor(
    private readonly gate: WorkspaceGate,
    private readonly progress: ProgressService,
    private readonly llm: LlmService,
  ) {}

  /** Resolve the gated library root for one workspace. */
  private async libRoot(cwd: string): Promise<string | { error: ReaderError }> {
    const verdict = await this.gate(cwd)
    if (!verdict.ok) return { error: verdict.error }
    return path.join(verdict.canonical, LIBRARY_DIR_NAME)
  }

  /** Collect every article + its notes (with the read status filled in). */
  async collect(cwd: string): Promise<ReaderEnvelope<KbCollection>> {
    const root = await this.libRoot(cwd)
    if (typeof root !== 'string') return fail(root.error.code, root.error.message)
    const files = await walkWithContent(root)
    const statuses = await this.progress.list(cwd)
    const withStatus = files.map((file) => ({
      ...file,
      status: (file.kind === 'pdf' ? statuses[file.rel]?.status : 'todo') ?? 'todo',
    }))
    const articles = groupKbArticles(withStatus)
    return ok({ articles })
  }

  /** Assemble the notes of every article into a knowledge-base md and write it. */
  async generate(cwd: string): Promise<ReaderEnvelope<{ file: string; savedAt: number; articles: number }>> {
    const collection = await this.collect(cwd)
    if (!collection.ok) return collection
    const root = await this.libRoot(cwd)
    if (typeof root !== 'string') return fail(root.error.code, root.error.message)
    const markdown = assembleKnowledgeBaseMarkdown(collection.value.articles)
    const kbDir = path.join(root, KNOWLEDGE_DIR)
    const target = path.join(kbDir, 'README.md')
    try {
      await fs.mkdir(kbDir, { recursive: true })
      // Atomic write: temp then rename.
      const tmp = `${target}.tmp-${Date.now()}`
      await fs.writeFile(tmp, markdown, 'utf8')
      await fs.rename(tmp, target)
    } catch (error) {
      return fail('internal', error instanceof Error ? error.message : 'knowledge base write failed')
    }
    return ok({
      file: `${KNOWLEDGE_DIR}/README.md`,
      savedAt: Date.now(),
      articles: collection.value.articles.length,
    })
  }

  /** Concatenate the notes of the user's read papers (status reading/done). */
  async readNotesText(cwd: string): Promise<{ text: string; read: number }> {
    const collection = await this.collect(cwd)
    if (!collection.ok) return { text: '', read: 0 }
    const read = collection.value.articles.filter((article) => isReadStatus(article.status))
    const blocks: string[] = []
    for (const article of read) {
      for (const note of article.notes) {
        blocks.push(`【${article.title} / ${note.name}】\n${note.content}`)
      }
    }
    let text = blocks.join('\n\n')
    if (text.length > KB_ASK_TEXT_BUDGET) {
      text = `${text.slice(0, KB_ASK_TEXT_BUDGET)}\n\n[…笔记过长，已截断……]`
    }
    return { text, read: read.length }
  }
}
