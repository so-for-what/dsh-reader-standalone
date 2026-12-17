/**
 * Review-index surgery.
 *
 * The bar these tests hold: the index file is the user's own document, so every
 * byte this module does not understand must survive — while the entries it does
 * own (a row, a section) are added, relinked, and removed exactly once.
 * @module dsh-reader/tests/review-index
 */

import { describe, expect, it } from 'vitest'
import {
  TODO_CELL,
  collapseSummary,
  detectEditedSides,
  firstLinkTarget,
  titleOverlap,
  indexedKeys,
  keyOfLinkTarget,
  linkTargetOf,
  parseReviewIndex,
  pendingIndexTemplate,
  relinkReviewEntry,
  removePendingRow,
  removeReviewEntry,
  renderEntryLink,
  syncSummaries,
  upsertPendingRow,
  upsertReviewEntry,
  type ReviewEntry,
} from '../src/core/review-index.ts'

/** The real 正式/评价.md, verbatim (2026-10-02). */
const REAL_INDEX = [
  '# 正式库评价总览',
  '',
  '这里是 `正式/` 下所有精读文章的**价值索引**——回答一件事：正式库里哪些文章',
  '值得读、为什么。每精读一篇并归档后，在这里追加一行；文章越多，本表越长，',
  '但打开这一个文件即可扫完全局。',
  '',
  '## 价值总表',
  '',
  '> 评分：★★★ 核心必读 / ★★ 值得读 / ★ 一般；无星级 = 待补评价。',
  '> 归类：核心（与我的方向强相关）/ 相关 / 略读。',
  '',
  '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
  '|---|---|---|---|---|',
  '| Aligning Cyber Space with Embodied AI | ★★★ | 核心 | 具身智能与"对齐"叙事的系统性综述，值得作为方向地图通读 | 待定 |',
  '',
  '## 详评',
  '',
  '### Aligning Cyber Space with Embodied AI: A Survey',
  '',
  '- **一句话**：把 Cyber Space 与物理世界对齐作为具身智能的总纲，梳理了感知→',
  '  表示→推理→规划→控制全链路的对齐问题。',
  '- **为什么**：（待读后补充：解决了什么问题、方法/框架如何、实验/篇幅结构）',
  '- **跟我的关系**：（待补充：与感知/表示/推理方向的具体交集、可借鉴点）',
  '- **备注**：（待读后的待办或疑问）',
  '',
  '---',
  '',
  '## 如何维护',
  '',
  '1. 精读一篇并归档到 `正式/<文章名>/` 后，在「价值总表」加一行，在「详评」加一节。',
  '2. 评分是"值不值得读"判据，越久越有参考价值——**建议读完立即填**，避免遗忘。',
  '',
  '## 模板（新文章行）',
  '',
  '```markdown',
  '### <文章标题>',
  '```',
  '',
].join('\n')

const aligning: ReviewEntry = {
  key: 'Aligning-Cyber-Space-Embodied-AI-Survey',
  title: 'Aligning Cyber Space with Embodied AI: A Survey',
  isDir: true,
}

const touch: ReviewEntry = {
  key: 'toward-geometry-scalable-whole-body-touch-2608.02080v1',
  title: 'Toward Geometry-Scalable Whole-Body Touch',
  isDir: true,
}

/**
 * Every `###` / `##` heading in the document must be preceded by a blank line.
 *
 * This is what the parsed structure cannot see: the first end-to-end run against
 * the operator's real file glued the appended sections onto the line above and
 * dragged the closing `---` between two sections, which read as broken markdown
 * even though every parsed row and section was correct.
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
    // Headings inside a fenced block are sample text, not document structure.
    if (fenced || !/^#{2,3}\s/.test(line)) continue
    expect(lines[index - 1], `heading "${line}" must follow a blank line`).toBe('')
  }
}

describe('review index parsing', () => {
  it('finds the value table and the detail sections of the real file', () => {
    const view = parseReviewIndex(REAL_INDEX)
    expect(view.rows).toHaveLength(1)
    expect(view.rows[0]?.cells[0]).toBe('Aligning Cyber Space with Embodied AI')
    expect(view.rows[0]?.key).toBe('')
    expect(view.sections).toHaveLength(1)
    expect(view.sections[0]?.title).toBe('Aligning Cyber Space with Embodied AI: A Survey')
    expect(view.sections[0]?.key).toBe('')
  })

  it('does not mistake the maintenance template for a section', () => {
    // The template's `### <文章标题>` lives inside a fenced block, after the
    // detail region ends: it must never be adopted as an entry.
    const view = parseReviewIndex(REAL_INDEX)
    expect(view.sections.map((section) => section.title)).toEqual(['Aligning Cyber Space with Embodied AI: A Survey'])
  })

  it('reads link keys out of every link shape a row may hold', () => {
    expect(keyOfLinkTarget('./foo-bar/')).toBe('foo-bar')
    expect(keyOfLinkTarget('foo-bar')).toBe('foo-bar')
    expect(keyOfLinkTarget('<./with space/>')).toBe('with space')
    expect(keyOfLinkTarget('./%E4%B8%AD%E6%96%87/')).toBe('中文')
    expect(keyOfLinkTarget('https://arxiv.org/abs/2608.1')).toBe('')
    expect(firstLinkTarget('| [A Survey](./a-survey/) | ★ | 核心 | x | 2026-10-02 |')).toBe('a-survey')
    expect(firstLinkTarget('| plain title | ★ | 核心 | x | 2026-10-02 |')).toBe('')
  })

  it('wraps a destination that would break the link grammar', () => {
    expect(linkTargetOf({ key: 'plain-key', isDir: true })).toBe('./plain-key/')
    expect(linkTargetOf({ key: 'plain-file.pdf', isDir: false })).toBe('./plain-file.pdf')
    expect(linkTargetOf({ key: 'with space', isDir: true })).toBe('<./with space/>')
  })
})

describe('upsertReviewEntry', () => {
  it('adopts a hand-written entry instead of duplicating it', () => {
    const result = upsertReviewEntry(REAL_INDEX, aligning, '2026-10-02')
    const view = parseReviewIndex(result.text)
    expect(view.rows).toHaveLength(1)
    expect(view.sections).toHaveLength(1)
    expect(view.rows[0]?.key).toBe(aligning.key)
    expect(view.sections[0]?.key).toBe(aligning.key)
    // The hand-written evaluation text is untouched.
    expect(result.text).toContain('把 Cyber Space 与物理世界对齐作为具身智能的总纲')
    expect(result.text).toContain('| ★★★ | 核心 | 具身智能与"对齐"叙事')
    expect(result.adopted).toBe(true)
    // The operator's own wording survives adoption: only the link is added.
    expect(result.text).toContain('[Aligning Cyber Space with Embodied AI](./Aligning-Cyber-Space-Embodied-AI-Survey/)')
    expect(result.text).toContain('### [Aligning Cyber Space with Embodied AI: A Survey](./Aligning-Cyber-Space-Embodied-AI-Survey/)')
  })

  it('is idempotent once the entry is linked', () => {
    const once = upsertReviewEntry(REAL_INDEX, aligning, '2026-10-02')
    const twice = upsertReviewEntry(once.text, aligning, '2026-10-02')
    expect(twice.changed).toBe(false)
    expect(twice.text).toBe(once.text)
  })

  it('adds a row and a section for a new article without touching the rest', () => {
    const result = upsertReviewEntry(REAL_INDEX, touch, '2026-10-02')
    const view = parseReviewIndex(result.text)
    // The hand-written entry stays exactly as it was (it was not the one asked
    // about); the new article gets its own row and its own section after it.
    expect(view.rows).toHaveLength(2)
    expect(view.rows[1]?.key).toBe(touch.key)
    expect(view.sections).toHaveLength(2)
    expect(view.sections[1]?.key).toBe(touch.key)
    // The new section sits inside 详评, before the trailing separator.
    expect(result.text.indexOf('### [Toward Geometry')).toBeLessThan(result.text.indexOf('## 如何维护'))
    assertHeadingSpacing(result.text)
    // The operator's closing rule still closes the detail region.
    expect(result.text).toMatch(/---\n\n## 如何维护/)
    expect(result.text).not.toMatch(/---\n### /)
    // Every other region survives verbatim.
    expect(result.text).toContain('## 如何维护')
    expect(result.text).toContain('## 模板（新文章行）')
    expect(result.text).toContain('- **备注**：（待读后的待办或疑问）')
  })

  it('keeps the markdown shape when several sections are appended in a row', () => {
    const third: ReviewEntry = { key: 'a-third-paper-2601.00007', title: 'A Third Paper', isDir: true }
    const once = upsertReviewEntry(REAL_INDEX, touch, '2026-10-02').text
    const twice = upsertReviewEntry(once, third, '2026-10-03').text
    assertHeadingSpacing(twice)
    assertHeadingSpacing(upsertReviewEntry(REAL_INDEX, touch, '2026-10-02').text)
    // Sections stay separated from each other, and none is glued to a rule.
    expect(twice).not.toMatch(/\n### [^\n]*\n### /)
    expect(twice).not.toMatch(/---\n### /)
    expect(twice).toMatch(/---\n\n## 如何维护/)
  })

  it('fills in the standard skeleton for a new section', () => {
    const result = upsertReviewEntry(REAL_INDEX, touch, '2026-10-02')
    expect(result.text).toContain('### [Toward Geometry-Scalable Whole-Body Touch](./toward-geometry-scalable-whole-body-touch-2608.02080v1/)')
    expect(result.text).toContain('- **一句话**：（待补）')
    expect(result.text).toContain('- **跟我的关系**：（待补）')
    expect(result.text).toContain('| [Toward Geometry-Scalable Whole-Body Touch](./toward-geometry-scalable-whole-body-touch-2608.02080v1/) | 待补 | 待补 | 待补 | 2026-10-02 |')
  })

  it('creates the table and the detail region when the file has neither', () => {
    const result = upsertReviewEntry('# 我的评价\n\n随手写的笔记。\n', touch, '2026-10-02')
    const view = parseReviewIndex(result.text)
    expect(view.rows).toHaveLength(1)
    expect(view.sections).toHaveLength(1)
    expect(result.text).toContain('随手写的笔记。')
    expect(result.text).toContain('## 详评')
    expect(result.text).toContain('## 价值总表')
  })

  it('tolerates an empty file', () => {
    const result = upsertReviewEntry('', aligning, '2026-10-02')
    const view = parseReviewIndex(result.text)
    expect(view.rows).toHaveLength(1)
    expect(view.sections).toHaveLength(1)
  })
})

describe('removeReviewEntry', () => {
  it('drops both the row and the whole section of the real file', () => {
    const result = removeReviewEntry(REAL_INDEX, { key: aligning.key, title: aligning.title })
    expect(result.changed).toBe(true)
    expect(result.text).not.toContain('Aligning Cyber Space with Embodied AI')
    expect(result.text).not.toContain('把 Cyber Space 与物理世界对齐')
    // The document furniture stays.
    expect(result.text).toContain('## 价值总表')
    expect(result.text).toContain('## 如何维护')
    expect(result.text).toContain('## 模板（新文章行）')
    expect(result.text).toContain('| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |')
  })

  it('removes only the entry it was asked about', () => {
    const adopted = upsertReviewEntry(REAL_INDEX, aligning, '2026-10-02').text
    const withTwo = upsertReviewEntry(adopted, touch, '2026-10-02').text
    const result = removeReviewEntry(withTwo, { key: touch.key, title: touch.title })
    const view = parseReviewIndex(result.text)
    expect(view.rows.map((row) => row.key)).toEqual([aligning.key])
    expect(view.sections.map((section) => section.key)).toEqual([aligning.key])
    expect(result.text).toContain('把 Cyber Space 与物理世界对齐')
  })

  it('reports no change when the entry is absent, then is idempotent', () => {
    expect(removeReviewEntry(REAL_INDEX, { key: 'nope', title: 'nope' }).changed).toBe(false)
    const once = removeReviewEntry(REAL_INDEX, { key: aligning.key, title: aligning.title })
    expect(removeReviewEntry(once.text, { key: aligning.key, title: aligning.title }).changed).toBe(false)
  })
})

describe('relinkReviewEntry', () => {
  it('rewrites the row and the heading after a rename', () => {
    const linked = upsertReviewEntry(REAL_INDEX, aligning, '2026-10-02').text
    const renamed: ReviewEntry = { key: 'aligning-cyber-space', title: 'Aligning Cyber Space', isDir: true }
    const result = relinkReviewEntry(linked, { key: aligning.key, title: aligning.title }, renamed)
    const view = parseReviewIndex(result.text)
    expect(view.rows[0]?.key).toBe('aligning-cyber-space')
    expect(view.sections[0]?.key).toBe('aligning-cyber-space')
    expect(result.text).toContain('| ★★★ | 核心 | 具身智能与"对齐"叙事')
  })
})

describe('pending list (tmp/待读清单.md)', () => {
  const paper: ReviewEntry = { key: 'n0-twam-scaling-2607.23783.pdf', title: 'N0-TWAM: Scaling Tactile-Native World Models', isDir: false }

  it('creates the file and one row on the first download', () => {
    const result = upsertPendingRow('', paper, 'arXiv', '2026-10-02')
    expect(result.text).toContain('# tmp 待读清单')
    expect(result.text).toContain('| 文章 | 来源 | 下载日期 |')
    expect(result.text).toContain(`| ${renderEntryLink(paper)} | arXiv | 2026-10-02 |`)
  })

  it('appends a second row and never duplicates a key', () => {
    const once = upsertPendingRow('', paper, 'arXiv', '2026-10-02')
    const other: ReviewEntry = { key: 'another-paper-2601.00001.pdf', title: 'Another Paper', isDir: false }
    const two = upsertPendingRow(once.text, other, 'HF Daily', '2026-10-03')
    expect(parseReviewIndex(two.text).rows).toHaveLength(2)
    const again = upsertPendingRow(two.text, paper, 'arXiv', '2026-10-02')
    expect(again.changed).toBe(false)
    expect(parseReviewIndex(again.text).rows).toHaveLength(2)
  })

  it('refreshes the row when the same paper is downloaded again later', () => {
    const once = upsertPendingRow('', paper, 'arXiv', '2026-10-02')
    const again = upsertPendingRow(once.text, paper, 'Semantic Scholar', '2026-10-09')
    expect(again.changed).toBe(true)
    expect(parseReviewIndex(again.text).rows).toHaveLength(1)
    expect(again.text).toContain('| Semantic Scholar | 2026-10-09 |')
  })

  it('drops the row once the paper is filed into 正式/', () => {
    const once = upsertPendingRow('', paper, 'arXiv', '2026-10-02')
    const gone = removePendingRow(once.text, paper)
    expect(parseReviewIndex(gone.text).rows).toHaveLength(0)
    expect(removePendingRow(gone.text, paper).changed).toBe(false)
  })

  it('keeps the template stable', () => {
    expect(pendingIndexTemplate()).toContain('| 文章 | 来源 | 下载日期 |')
    expect(indexedKeys(pendingIndexTemplate())).toEqual([])
  })
})

describe('adoption by title', () => {
  it('matches across the filler words a folder name drops', () => {
    // The real pair: folder-derived "aligning cyber space embodied ai survey"
    // against the hand-written "Aligning Cyber Space with Embodied AI".
    const { ratio, shared } = titleOverlap('Aligning Cyber Space Embodied AI Survey', 'Aligning Cyber Space with Embodied AI')
    expect(shared).toBeGreaterThanOrEqual(4)
    expect(ratio).toBeGreaterThan(0.6)
  })

  it('refuses to adopt on a thin or unrelated overlap', () => {
    expect(titleOverlap('A Survey', 'Aligning Cyber Space with Embodied AI').shared).toBe(0)
    expect(titleOverlap('Tactile Sensing', 'Whole-Body Touch Geometry').shared).toBe(0)
    expect(titleOverlap('', 'anything').ratio).toBe(0)
  })

  it('still adopts on that evidence in the index itself', () => {
    const row = upsertReviewEntry(REAL_INDEX, { key: 'Aligning-Cyber-Space-Embodied-AI-Survey', title: 'Aligning Cyber Space Embodied AI Survey', isDir: true }, '2026-10-02')
    expect(row.adopted).toBe(true)
    expect(parseReviewIndex(row.text).rows).toHaveLength(1)
  })
})

describe('indexedKeys', () => {
  it('lists the keys an index already describes', () => {
    const linked = upsertReviewEntry(REAL_INDEX, aligning, '2026-10-02').text
    const both = upsertReviewEntry(linked, touch, '2026-10-02').text
    expect(indexedKeys(both)).toEqual([aligning.key, touch.key])
  })
})

// ─── 一句话 verdict sync ──────────────────────────────────────────────────
//
// The 价值总表 cell and the 详评 bullet are two copies of one verdict. The bug
// this covers: the operator wrote the verdict under 详评 (where the reasoning
// lives) and the table, which he scans, kept saying 待补 forever.

/** One linked entry with a full 详评 section, as the reader writes it. */
function indexWith(bullet: string, cell: string): string {
  return [
    '## 价值总表',
    '',
    '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
    '|---|---|---|---|---|',
    `| [Tacforcing](./tacforcing/) | 待补 | 待补 | ${cell} | 2026-10-10 |`,
    '',
    '## 详评',
    '',
    '### [Tacforcing](./tacforcing/)',
    '',
    `- **一句话**：${bullet}`,
    '- **为什么**：（待补）',
    '- **跟我的关系**：（待补）',
    '- **备注**：（待补）',
    '',
    '---',
    '',
  ].join('\n')
}

/** The verdict cell of the first row. */
function cellOf(text: string): string {
  const view = parseReviewIndex(text)
  const column = view.summaryColumn ?? -1
  return column < 0 ? '<no column>' : (view.rows[0]?.cells[column] ?? '')
}

/** The verdict bullet of the first section. */
function bulletOf(text: string): string {
  return parseReviewIndex(text).sections[0]?.summaryText ?? '<no bullet>'
}

describe('summary sync (价值总表 ↔ 详评)', () => {
  it('finds the verdict column by its header, not by position', () => {
    const reordered = indexWith('甲', '乙').replace(
      '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
      '| 一句话结论 | 文章 | 评分 | 归类 | 精读日期 |',
    ).replace(
      '|---|---|---|---|---|',
      '|---|---|---|---|---|',
    ).replace(
      '| [Tacforcing](./tacforcing/) | 待补 | 待补 | 乙 | 2026-10-10 |',
      '| 乙 | [Tacforcing](./tacforcing/) | 待补 | 待补 | 2026-10-10 |',
    )
    expect(parseReviewIndex(reordered).summaryColumn).toBe(0)
  })

  it('fills an empty cell from the section, leaving the section alone', () => {
    // The user's real state: verdict under 详评, 待补 in the table.
    const synced = syncSummaries(indexWith('把 gap 用更小的 chunk 缓解', TODO_CELL))
    expect(synced.changed).toBe(true)
    expect(synced.synced).toBe(1)
    expect(cellOf(synced.text)).toBe('把 gap 用更小的 chunk 缓解')
    expect(bulletOf(synced.text)).toBe('把 gap 用更小的 chunk 缓解')
  })

  it('is idempotent: a second pass changes nothing', () => {
    const once = syncSummaries(indexWith('甲', TODO_CELL))
    const twice = syncSummaries(once.text)
    expect(twice.changed).toBe(false)
    expect(twice.text).toBe(once.text)
  })

  it('never overwrites a verdict when it has no author (automatic pass)', () => {
    // Two real, different verdicts and nobody just typed: leave both alone.
    const both = indexWith('详评里的说法', '总表里的说法')
    const synced = syncSummaries(both)
    expect(synced.changed).toBe(false)
  })

  it('resolves a real conflict toward the side the save came from', () => {
    const both = indexWith('旧说法', '新说法')
    const fromTable = syncSummaries(both, 'table')
    expect(bulletOf(fromTable.text)).toBe('新说法')
    const fromDetail = syncSummaries(both, 'detail')
    expect(cellOf(fromDetail.text)).toBe('旧说法')
  })

  it('always fills a placeholder, whichever side was edited', () => {
    // Writing the table must not erase the section's verdict into 待补.
    const filled = syncSummaries(indexWith('已有结论', TODO_CELL), 'table')
    expect(bulletOf(filled.text)).toBe('已有结论')
    expect(cellOf(filled.text)).toBe('已有结论')
  })

  it('folds a wrapped bullet into the cell as one line (a table cell cannot hold a newline)', () => {
    const wrapped = [
      '## 价值总表',
      '',
      '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
      '|---|---|---|---|---|',
      '| [Retouch](./retouch/) | 待补 | 待补 | 待补 | 2026-10-10 |',
      '',
      '## 详评',
      '',
      '### [Retouch](./retouch/)',
      '',
      '- **一句话**：在执行过程中动态刷新触觉预测，',
      '  并用刷新后的预测同步修正剩余动作。',
      '- **为什么**：（待补）',
      '',
    ].join('\n')
    const synced = syncSummaries(wrapped)
    expect(cellOf(synced.text)).toBe('在执行过程中动态刷新触觉预测， 并用刷新后的预测同步修正剩余动作。')
    expect(synced.text.split('\n').filter((line) => line.startsWith('|'))).toHaveLength(3)
  })

  it('escapes a pipe so the operator cannot break the table', () => {
    const piped = indexWith('A | B 两种做法', TODO_CELL)
    const synced = syncSummaries(piped)
    expect(parseReviewIndex(synced.text).rows[0]?.cells).toHaveLength(5)
    expect(cellOf(synced.text)).toBe('A \\| B 两种做法')
  })

  it('treats the template placeholder （待补） as empty on both sides', () => {
    const template = indexWith(`（${TODO_CELL}）`, TODO_CELL)
    expect(syncSummaries(template).changed).toBe(false)
    expect(syncSummaries(indexWith('真实结论', `（${TODO_CELL}）`)).text).toContain('| 真实结论 |')
  })

  it('leaves a hand-written entry without a link key untouched', () => {
    const handWritten = [
      '## 价值总表',
      '',
      '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
      '|---|---|---|---|---|',
      '| 我手写的一行 | ★★ | 相关 | 待补 | 2026-10-10 |',
      '',
    ].join('\n')
    expect(syncSummaries(handWritten).changed).toBe(false)
  })

  it('ignores an entry that exists on only one side (nothing to copy from)', () => {
    const rowOnly = [
      '## 价值总表',
      '',
      '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
      '|---|---|---|---|---|',
      '| [Solo](./solo/) | 待补 | 待补 | 只有总表 | 2026-10-10 |',
      '',
    ].join('\n')
    expect(syncSummaries(rowOnly).changed).toBe(false)
  })
})

describe('detectEditedSides', () => {
  it('reports the table as edited when only the cell moved', () => {
    const before = indexWith('旧', '待补')
    const after = indexWith('旧', '新结论')
    expect(detectEditedSides(before, after).get('tacforcing')).toBe('table')
  })

  it('reports the section as edited when only the bullet moved', () => {
    const before = indexWith('待补', '待补')
    const after = indexWith('新结论', '待补')
    expect(detectEditedSides(before, after).get('tacforcing')).toBe('detail')
  })

  it('claims no ownership when both sides moved at once', () => {
    // That is the sync's own output being re-detected, not an edit of one side.
    const before = indexWith('甲', '乙')
    const after = indexWith('丙', '丁')
    expect(detectEditedSides(before, after).has('tacforcing')).toBe(false)
  })

  it('is per entry, so one save can carry several papers', () => {
    const one = '| [A](./a/) | 待补 | 待补 | 待补 | 2026-10-10 |'
    const two = '| [B](./b/) | 待补 | 待补 | 待补 | 2026-10-10 |'
    const before = `## 价值总表\n\n| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |\n|---|---|---|---|---|\n${one}\n${two}\n`
    const after = before.replace('| [A](./a/) | 待补 | 待补 | 待补 |', '| [A](./a/) | 待补 | 待补 | 甲 |')
    expect(detectEditedSides(before, after).get('a')).toBe('table')
    expect(detectEditedSides(before, after).has('b')).toBe(false)
  })
})
