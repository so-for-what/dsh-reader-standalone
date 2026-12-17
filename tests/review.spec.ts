/**
 * ReviewIndexService behavior: 正式/评价.md and tmp/待读清单.md stay in step with
 * the files beside them — on download, on promote/move, and on delete.
 *
 * The bar is the same as the pure module's: the operator's own prose survives,
 * entries are never duplicated, and a pass that changes nothing writes nothing.
 */

import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { FileOpsService } from '../src/host/files.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'
import { ReviewIndexService } from '../src/host/review.ts'
import { TODO_CELL, indexedKeys, parseReviewIndex } from '../src/core/review-index.ts'

let tmp: string
const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })

beforeEach(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), 'dsh-reader-review-'))
})

afterEach(async () => {
  await rm(tmp, { recursive: true, force: true })
})

/** The library path of the current test workspace. */
function lib(...parts: string[]): string {
  return path.join(tmp, 'library', ...parts)
}

/** Read the formal value index. */
async function readReview(): Promise<string> {
  return readFile(lib('正式', '评价.md'), 'utf8')
}

/**
 * Every heading must be preceded by a blank line.
 *
 * The parsed structure cannot see this: the first run against the operator's
 * real file glued appended sections onto the line above.
 */
function assertHeadingSpacing(text: string): void {
  const lines = text.split('\n')
  let fenced = false
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (/^\s*```/.test(line)) {
      fenced = !fenced
      continue
    }
    if (fenced || !/^#{2,3}\s/.test(line)) continue
    expect(lines[index - 1], `heading "${line}" must follow a blank line`).toBe('')
  }
}

/** Read the staging list. */
async function readPending(): Promise<string> {
  return readFile(lib('tmp', '待读清单.md'), 'utf8')
}

/** Create a workspace whose 正式/ already carries the real hand-written index. */
async function setupFormal(): Promise<ReviewIndexService> {
  await mkdir(lib('正式', 'Aligning-Cyber-Space-Embodied-AI-Survey'), { recursive: true })
  await writeFile(lib('正式', 'Aligning-Cyber-Space-Embodied-AI-Survey', 'Aligning-Cyber-Space-Embodied-AI-Survey.pdf'), '%PDF-1.4 fake')
  await mkdir(lib('正式', 'learning-physical-interaction-a-survey-of-2608.07558v1'), { recursive: true })
  await writeFile(lib('正式', 'learning-physical-interaction-a-survey-of-2608.07558v1', 'x.pdf'), '%PDF-1.4 fake')
  await writeFile(lib('正式', '评价.md'), [
    '# 正式库评价总览',
    '',
    '## 价值总表',
    '',
    '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
    '|---|---|---|---|---|',
    '| Aligning Cyber Space with Embodied AI | ★★★ | 核心 | 方向地图 | 待定 |',
    '',
    '## 详评',
    '',
    '### Aligning Cyber Space with Embodied AI: A Survey',
    '',
    '- **一句话**：把 Cyber Space 与物理世界对齐作为总纲。',
    '',
    '---',
    '',
    '## 如何维护',
    '',
    '1. 精读后在这里加一行。',
    '',
  ].join('\n'))
  return new ReviewIndexService(gate)
}

describe('ReviewIndexService.syncDirectory', () => {
  it('backfills the articles the hand-written index missed and adopts the one it has', async () => {
    const review = await setupFormal()
    const result = await review.syncDirectory(tmp, '正式')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    // The hand-written entry is adopted (not duplicated), the other folder is added.
    expect(result.value.added).toContain('learning-physical-interaction-a-survey-of-2608.07558v1')

    const text = await readReview()
    const view = parseReviewIndex(text)
    expect(view.rows).toHaveLength(2)
    expect(view.sections).toHaveLength(2)
    expect(indexedKeys(text)).toEqual([
      'Aligning-Cyber-Space-Embodied-AI-Survey',
      'learning-physical-interaction-a-survey-of-2608.07558v1',
    ])
    // The operator's prose, score and layout survive untouched.
    expect(text).toContain('| ★★★ | 核心 | 方向地图 | 待定 |')
    expect(text).toContain('把 Cyber Space 与物理世界对齐作为总纲。')
    expect(text).toContain('## 如何维护')
    expect(text).toContain('1. 精读后在这里加一行。')
    // The appended sections are well-formed markdown (blank line before each
    // heading) and the operator's closing rule still closes 详评.
    assertHeadingSpacing(text)
    expect(text).toMatch(/---\n\n## 如何维护/)
  })

  it('is idempotent: a second pass changes nothing', async () => {
    const review = await setupFormal()
    await review.syncDirectory(tmp, '正式')
    const before = await readReview()
    const again = await review.syncDirectory(tmp, '正式')
    expect(again.ok).toBe(true)
    if (!again.ok) return
    expect(again.value.changed).toBe(false)
    expect(again.value.added).toEqual([])
    expect(await readReview()).toBe(before)
  })

  it('drops the entry of an article that is no longer there, and reports it', async () => {
    const review = await setupFormal()
    await review.syncDirectory(tmp, '正式')
    await rm(lib('正式', 'learning-physical-interaction-a-survey-of-2608.07558v1'), { recursive: true, force: true })
    const result = await review.syncDirectory(tmp, '正式')
    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.value.removed).toEqual(['learning-physical-interaction-a-survey-of-2608.07558v1'])
    expect(await readReview()).not.toContain('learning-physical-interaction')
  })

  it('refuses a directory that has no index', async () => {
    await setupFormal()
    await mkdir(lib('随手放的'), { recursive: true })
    const review = new ReviewIndexService(gate)
    const result = await review.syncDirectory(tmp, '随手放的')
    expect(result.ok).toBe(false)
    if (result.ok) return
    expect(result.error.message).toContain('no review index in 随手放的')
  })

  it('creates the value index when 正式/ has none yet', async () => {
    await mkdir(lib('正式', 'brand-new-paper-2601.00001'), { recursive: true })
    const review = new ReviewIndexService(gate)
    const result = await review.syncDirectory(tmp, '正式')
    expect(result.ok).toBe(true)
    expect(existsSync(lib('正式', '评价.md'))).toBe(true)
    const view = parseReviewIndex(await readReview())
    expect(view.rows.map((row) => row.key)).toEqual(['brand-new-paper-2601.00001'])
    expect(await readReview()).toContain('## 如何维护')
  })
})

describe('ReviewIndexService downloads and file operations', () => {
  /** A workspace with the staging area and a helper service pair. */
  async function setupOps(): Promise<{ review: ReviewIndexService; files: FileOpsService }> {
    await mkdir(lib('tmp'), { recursive: true })
    await mkdir(lib('正式'), { recursive: true })
    const review = new ReviewIndexService(gate)
    return { review, files: new FileOpsService(gate, review.observer(), review.transformer()) }
  }

  it('lists a downloaded paper in tmp with its real title and source', async () => {
    const { review } = await setupOps()
    await writeFile(lib('tmp', 'n0-twam-2607.23783.pdf'), '%PDF-1.4 fake')
    await review.recordDownload(tmp, 'tmp/n0-twam-2607.23783.pdf', {
      title: 'N0-TWAM: Scaling Tactile-Native World Models',
      source: 'arXiv',
    })
    const text = await readPending()
    expect(text).toContain('[N0-TWAM: Scaling Tactile-Native World Models](./n0-twam-2607.23783.pdf)')
    expect(text).toContain('| arXiv |')
    expect(parseReviewIndex(text).rows).toHaveLength(1)
  })

  it('does not duplicate the row when the same paper lands twice', async () => {
    const { review } = await setupOps()
    await writeFile(lib('tmp', 'n0-twam-2607.23783.pdf'), '%PDF-1.4 fake')
    await review.recordDownload(tmp, 'tmp/n0-twam-2607.23783.pdf', { title: 'N0-TWAM', source: 'arXiv' })
    await review.recordDownload(tmp, 'tmp/n0-twam-2607.23783.pdf', { title: 'N0-TWAM', source: 'arXiv' })
    expect(parseReviewIndex(await readPending()).rows).toHaveLength(1)
  })

  it('dates a backfilled staging row from the file, not from the sync day', async () => {
    const { review } = await setupOps()
    const file = lib('tmp', 'old-download-2601.00004.pdf')
    await writeFile(file, '%PDF-1.4 fake')
    // Pretend the paper was downloaded three months ago.
    const longAgo = new Date('2026-01-15T12:00:00')
    await utimes(file, longAgo, longAgo)

    await review.syncDirectory(tmp, 'tmp')
    const text = await readPending()
    expect(text).toContain('| 2026-01-15 |')
    expect(text).not.toContain('| 2026-10-03 |')
  })

  it('moves a promoted paper from the staging list into the value index', async () => {
    const { review, files } = await setupOps()
    await writeFile(lib('tmp', 'n0-twam-2607.23783.pdf'), '%PDF-1.4 fake')
    await review.recordDownload(tmp, 'tmp/n0-twam-2607.23783.pdf', { title: 'N0-TWAM', source: 'arXiv' })
    expect(parseReviewIndex(await readPending()).rows).toHaveLength(1)

    const promoted = await files.promote(tmp, 'tmp/n0-twam-2607.23783.pdf')
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    // The staging row is gone (the file is not in tmp/ any more) ...
    expect(parseReviewIndex(await readPending()).rows).toHaveLength(0)
    // ... and the formal index gained the entry, keyed by the article folder.
    const view = parseReviewIndex(await readReview())
    expect(view.rows.map((row) => row.key)).toEqual(['n0-twam-2607.23783'])
    expect(await readReview()).toContain('（待补）')
  })

  it('replaces the filename-derived title with the real one after promotion', async () => {
    const { review, files } = await setupOps()
    await writeFile(lib('tmp', 'n0-twam-2607.23783.pdf'), '%PDF-1.4 fake')
    const promoted = await files.promote(tmp, 'tmp/n0-twam-2607.23783.pdf')
    expect(promoted.ok).toBe(true)
    if (!promoted.ok) return
    // The file operation only knows the folder name: an id-stripped placeholder.
    expect(await readReview()).toContain('[n0 twam](./n0-twam-2607.23783/)')

    await review.retitle(tmp, promoted.value.path, 'N0-TWAM: Scaling Tactile-Native World Models')
    const text = await readReview()
    expect(text).toContain('[N0-TWAM: Scaling Tactile-Native World Models](./n0-twam-2607.23783/)')
    expect(text).not.toContain('[n0 twam]')
    // Identity is the link, so the key never moved.
    expect(indexedKeys(text)).toEqual(['n0-twam-2607.23783'])
  })

  it('drops the entry when the article folder is recycled', async () => {
    const { review, files } = await setupOps()
    await mkdir(lib('正式', 'doomed-paper-2601.00002'), { recursive: true })
    await writeFile(lib('正式', 'doomed-paper-2601.00002', 'doomed-paper-2601.00002.pdf'), '%PDF-1.4 fake')
    await review.syncDirectory(tmp, '正式')
    expect(indexedKeys(await readReview())).toEqual(['doomed-paper-2601.00002'])

    const trashed = await files.remove(tmp, '正式/doomed-paper-2601.00002')
    expect(trashed.ok).toBe(true)
    const text = await readReview()
    expect(indexedKeys(text)).toEqual([])
    expect(text).not.toContain('doomed')
    // The document's furniture is still there for the next article.
    expect(text).toContain('## 价值总表')
    expect(text).toContain('## 详评')
  })

  it('follows a manual move out of tmp into 正式 as well', async () => {
    const { review, files } = await setupOps()
    await writeFile(lib('tmp', 'manual-move-2601.00003.pdf'), '%PDF-1.4 fake')
    await review.recordDownload(tmp, 'tmp/manual-move-2601.00003.pdf', { title: 'Manual Move', source: 'arXiv' })
    const moved = await files.move(tmp, 'tmp/manual-move-2601.00003.pdf', '正式')
    expect(moved.ok).toBe(true)
    // 正式/ has no article folder yet: the file itself is the entry.
    expect(indexedKeys(await readReview())).toEqual(['manual-move-2601.00003.pdf'])
    expect(parseReviewIndex(await readPending()).rows).toHaveLength(0)
  })

  it('never lets a broken index write fail the file operation', async () => {
    const files = new FileOpsService(gate, {
      changed: () => {
        throw new Error('index exploded')
      },
    })
    await mkdir(lib('正式'), { recursive: true })
    await mkdir(lib('tmp'), { recursive: true })
    await writeFile(lib('tmp', 'resilient.pdf'), '%PDF-1.4 fake')
    const trashed = await files.remove(tmp, 'tmp/resilient.pdf')
    expect(trashed.ok).toBe(true)
    expect(existsSync(lib('tmp', 'resilient.pdf'))).toBe(false)
  })
})

// ─── the one-line verdict, synced on save ────────────────────────────────
//
// The two halves of 评价.md (the 价值总表 cell and the 详评 bullet) hold the same
// verdict. Before this, the operator wrote it under 详评 and the table kept
// showing 待补: nothing was broken, the two were simply never read into each
// other. The copy now happens *during* the save, so re-reading the file shows
// the synced version rather than a surprise on the next pass.

describe('ReviewIndexService verdict sync on save', () => {
  /** A workspace with one filed article and the reader's own index text. */
  async function setupSync(): Promise<{ review: ReviewIndexService; files: FileOpsService; seeded: string }> {
    await mkdir(lib('正式', 'tacforcing'), { recursive: true })
    await writeFile(lib('正式', 'tacforcing', 'paper.pdf'), '%PDF-1.4 fake')
    const review = new ReviewIndexService(gate)
    const files = new FileOpsService(gate, review.observer(), review.transformer())
    await review.syncDirectory(tmp, '正式')
    const seeded = await readReview()
    return { review, files, seeded }
  }

  /** The verdict cell of the single row. */
  function cellOf(text: string): string {
    const view = parseReviewIndex(text)
    const column = view.summaryColumn ?? -1
    return column < 0 ? '<no column>' : (view.rows[0]?.cells[column] ?? '')
  }

  /** The verdict bullet of the single section. */
  function bulletOf(text: string): string {
    return parseReviewIndex(text).sections[0]?.summaryText ?? '<no bullet>'
  }

  it('copies a verdict typed under 详评 into the table on the same save', async () => {
    const { files, seeded } = await setupSync()
    expect(cellOf(seeded)).toBe(TODO_CELL)
    const edited = seeded.replace(
      `- **一句话**：（${TODO_CELL}）`,
      '- **一句话**：用更小的 action chunk 缓解决策延时与触觉变化的 gap',
    )
    const written = await files.writeText(tmp, '正式/评价.md', edited)
    expect(written.ok).toBe(true)
    // The bytes on disk are already synced: no follow-up pass required.
    expect(cellOf(await readReview())).toBe('用更小的 action chunk 缓解决策延时与触觉变化的 gap')
    expect(bulletOf(await readReview())).toBe('用更小的 action chunk 缓解决策延时与触觉变化的 gap')
  })

  it('copies a verdict typed in the table down into 详评', async () => {
    const { files, seeded } = await setupSync()
    const edited = seeded.replace('| 待补 | 待补 | 待补 |', '| 待补 | 待补 | 原生基模，高度相关 |')
    await files.writeText(tmp, '正式/评价.md', edited)
    expect(bulletOf(await readReview())).toBe('原生基模，高度相关')
  })

  it('does not erase the side that was already written (a placeholder is not an opinion)', async () => {
    const { files, seeded } = await setupSync()
    // Verdict already in the section; saving the table must keep it.
    const withVerdict = seeded.replace(`- **一句话**：（${TODO_CELL}）`, '- **一句话**：已有结论')
    await files.writeText(tmp, '正式/评价.md', withVerdict)
    const afterFirst = await readReview()
    expect(cellOf(afterFirst)).toBe('已有结论')
    // Now save again, changing an unrelated line (the 归类 cell of the row).
    const touched = afterFirst.replace('| 待补 | 待补 | 已有结论 |', '| ★★★ | 核心 | 已有结论 |')
    await files.writeText(tmp, '正式/评价.md', touched)
    expect(bulletOf(await readReview())).toBe('已有结论')
  })

  it('passes a non-index markdown file through untouched', async () => {
    const { files } = await setupSync()
    const notes = lib('正式', 'tacforcing', 'notes.md')
    await mkdir(path.dirname(notes), { recursive: true })
    const body = '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |\n|---|---|---|---|---|\n| x | 待补 | 待补 | 待补 | 待补 |\n'
    await files.writeText(tmp, '正式/tacforcing/notes.md', body)
    expect(await readFile(notes, 'utf8')).toBe(body)
  })

  it('fills leftover placeholders during a reconcile pass', async () => {
    const { review, seeded } = await setupSync()
    // A section with a verdict but a 待补 cell, written outside the reader.
    await writeFile(lib('正式', '评价.md'), seeded.replace(`- **一句话**：（${TODO_CELL}）`, '- **一句话**：只写在详评里'))
    const report = await review.syncDirectory(tmp, '正式')
    expect(report.ok).toBe(true)
    expect(cellOf(await readReview())).toBe('只写在详评里')
    expect(report.ok && report.value.synced).toBe(1)
  })

  it('leaves two genuinely different verdicts alone when nobody just typed', async () => {
    const { files, review, seeded } = await setupSync()
    const both = seeded
      .replace('| 待补 | 待补 | 待补 |', '| 待补 | 待补 | 总表的说法 |')
      .replace(`- **一句话**：（${TODO_CELL}）`, '- **一句话**：详评的说法')
    await writeFile(lib('正式', '评价.md'), both)
    const report = await review.syncDirectory(tmp, '正式')
    expect(report.ok && report.value.synced).toBe(0)
    expect(await readFile(lib('正式', '评价.md'), 'utf8')).toBe(both)
    // And the file is still writable through the same path.
    expect((await files.writeText(tmp, '正式/评价.md', both)).ok).toBe(true)
  })
})
