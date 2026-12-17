/**
 * Review-index maintenance (pure): keep a directory's markdown index in step
 * with the files beside it.
 *
 * Two hosts use this module:
 *
 * - `正式/评价.md` — the value index of the formal archive. One row per article
 *   in 价值总表 plus one `###` section per article in 详评.
 * - `tmp/待读清单.md` — the staging list. One row per freshly downloaded PDF,
 *   removed the moment the paper is filed into `正式/`.
 *
 * Why it exists: the index is what makes the archive useful ("which of these do
 * I actually want to read"), but keeping it in step by hand is exactly the kind
 * of chore that rots. Every file operation (download, promote, move, delete) is
 * a chance to forget. The surgery here is deliberately textual: the file is the
 * user's own document, so anything this module does not understand must survive
 * byte for byte.
 *
 * Identity is a link: each row/section carries the index entry as a Markdown
 * link to the item beside it (`[Title](./folder/)`). A link is machine-readable,
 * survives renames when rewritten, renders as a click-to-open affordance, and
 * never collides the way two similar titles do. Legacy rows written by hand
 * without a link are adopted on first match (normalized title containment) and
 * upgraded in place.
 *
 * No Node or DOM APIs — fully unit-testable.
 * @module dsh-reader/core/review-index
 */

import { normalizeTitle } from './references.ts'

/** The value-index file kept beside the formal archive's article folders. */
export const REVIEW_FILE_NAME = '评价.md'

/** The staging list kept beside the freshly downloaded PDFs. */
export const PENDING_FILE_NAME = '待读清单.md'

/** What the operator must still fill in on a freshly created entry. */
export const TODO_CELL = '待补'

/** Header text of the table column carrying the one-line verdict. */
export const SUMMARY_COLUMN = '一句话结论'

/** Bullet label of the same verdict inside a 详评 section. */
export const SUMMARY_BULLET = '一句话'

/**
 * Title-similarity bar for adopting a hand-written entry.
 *
 * Word overlap is the right measure here because the two spellings of one paper
 * differ by filler, not by subject: the folder
 * `Aligning-Cyber-Space-Embodied-AI-Survey` derives "aligning cyber space
 * embodied ai survey", while the operator wrote "Aligning Cyber Space with
 * Embodied AI" — six of six shared words, and "with" is the only difference.
 * Containment (the first rule this module used) fails that pair outright.
 */
const ADOPT_OVERLAP = 0.6

/**
 * Fewest shared words that may count as evidence. Four words is a subject, not
 * a coincidence: two unrelated papers in one archive rarely share four.
 */
const ADOPT_SHARED_WORDS = 4

/** One item the index describes. */
export interface ReviewEntry {
  /** Stable identity: the item's name directly under the index directory. */
  key: string
  /** Human title for the row and the section heading. */
  title: string
  /** Whether the item is a directory (link gets a trailing slash). */
  isDir: boolean
}

/** One parsed row of an index table. */
export interface ReviewTableRow {
  /** 0-based line index in the source text. */
  line: number
  /** The raw source line. */
  raw: string
  /** Split cell texts (trimmed), without the leading/trailing pipes. */
  cells: string[]
  /** Link key when the row carries one ('' otherwise). */
  key: string
}

/**
 * The `- **一句话**：…` bullet of a section, as `{ line, text }`.
 *
 * The bullet may wrap over several source lines (the operator's own entries do),
 * so the following indented continuation lines are folded into one value. Both
 * halves are needed: the line to rewrite in place, and the collapsed text to
 * copy into the table.
 */
function summaryBullet(lines: string[], start: number, end: number): { line: number; text: string } | undefined {
  const pattern = new RegExp(`^\\s*[-*]\\s*\\*\\*${SUMMARY_BULLET}\\*\\*\\s*[:：]\\s*(.*)$`)
  for (let index = start; index < end; index += 1) {
    const match = pattern.exec(lines[index] ?? '')
    if (match === null) continue
    const parts: string[] = [match[1] ?? '']
    // Continuation lines: indented, not a new bullet, not a heading. Anything
    // else ends the bullet — a blank line, a sibling bullet, a heading.
    let cursor = index + 1
    while (cursor < end) {
      const line = lines[cursor] ?? ''
      if (line.trim() === '' || /^\s*[-*]\s/.test(line) || /^#{1,6}\s/.test(line)) break
      if (!/^\s+\S/.test(line)) break
      parts.push(line)
      cursor += 1
    }
    return { line: index, text: collapseSummary(parts.join(' ')) }
  }
  return undefined
}

/**
 * One verdict as a single line of markdown.
 *
 * Newlines are what the sync must never introduce: a raw newline inside a table
 * cell breaks the table, so wrapped prose is folded back into one line. The
 * operator's own `（待补）` / `待补` placeholder collapses to the empty string so
 * it reads as "not filled in yet" rather than as content.
 */
export function collapseSummary(text: string): string {
  const folded = text.replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim()
  const bare = folded.replace(/^（\s*|\s*）$/g, '').trim()
  return bare === TODO_CELL ? '' : folded
}

/** Whether a verdict cell holds nothing the operator wrote (empty or 待补). */
export function isSummaryEmpty(value: string): boolean {
  return value.trim() === '' || value.replace(/^（\s*|\s*）$/g, '').trim() === TODO_CELL
}

/** One `###` section of the detail region. */
export interface ReviewSection {
  /** 0-based line index of the heading. */
  headingLine: number
  /** 0-based inclusive first line of the section (the heading). */
  start: number
  /** 0-based exclusive end of the section. */
  end: number
  /** Heading text with the link markup stripped. */
  title: string
  /** Link key when the heading carries one ('' otherwise). */
  key: string
  /** 0-based line index of the `- **一句话**：` bullet (undefined when absent). */
  summaryLine?: number
  /** Collapsed verdict text of that bullet (undefined when it has no bullet). */
  summaryText?: string
}

/** The structural view of one index file. */
export interface ReviewIndexView {
  lines: string[]
  /** 价值总表's data rows (empty when the file has no table). */
  rows: ReviewTableRow[]
  /** Detail-region sections in source order. */
  sections: ReviewSection[]
  /** Heading line index whose text contains 总表 (undefined when absent). */
  tableHeadingLine?: number
  /** Line index of the table's `| … |` header row (undefined when no table). */
  tableHeaderLine?: number
  /** Line index of the table's `|---|` separator row (undefined when no table). */
  tableSeparatorLine?: number
  /** Heading line index whose text contains 详评 (undefined when absent). */
  detailHeadingLine?: number
  /** Column index of the verdict cell in 价值总表 (undefined when no such column). */
  summaryColumn?: number
}

/** The outcome of one index mutation. */
export interface ReviewMutation {
  text: string
  /** Whether the text differs from the input. */
  changed: boolean
  /** Whether a legacy (link-less) entry was adopted by title match. */
  adopted?: boolean
}

/** The outcome of a one-line-verdict sync, with a count for the caller. */
export interface SummarySync extends ReviewMutation {
  /** How many entries had one side rewritten. */
  synced: number
}

// ─── links ────────────────────────────────────────────────────────────────

/** Characters that make a bare Markdown link destination ambiguous. */
const LINK_UNSAFE = /[ ()<>#?]/

/** The link destination for one entry (`./<key>` plus a slash for folders). */
export function linkTargetOf(entry: Pick<ReviewEntry, 'key' | 'isDir'>): string {
  const destination = `./${entry.key}${entry.isDir ? '/' : ''}`
  return LINK_UNSAFE.test(destination) ? `<${destination}>` : destination
}

/**
 * The key carried by a Markdown link destination, or '' when there is none.
 *
 * Accepts the shapes a hand-written or generated row may hold: bare,
 * angle-bracketed, percent-encoded, with or without a `./` prefix and a
 * trailing slash (which only marks a directory).
 */
export function keyOfLinkTarget(destination: string): string {
  let value = destination.trim()
  if (value.startsWith('<') && value.endsWith('>')) value = value.slice(1, -1).trim()
  value = value.replace(/^\.\//, '').replace(/\/+$/, '')
  if (value.includes(':')) return '' // absolute URL or mailto: never an entry key
  try {
    value = decodeURIComponent(value)
  } catch {
    // A stray `%` is not worth failing over: keep the raw text.
  }
  return value.replace(/\/+$/, '')
}

/** The first link destination in one line of markdown, or ''. */
export function firstLinkTarget(line: string): string {
  // `[label](destination)`, destination optionally wrapped in angle brackets.
  const match = /\[[^\]]*\]\(\s*(<[^>]*>|[^)\s]*)/.exec(line)
  if (match?.[1] === undefined) return ''
  return keyOfLinkTarget(match[1])
}

/** The first link label in one line of markdown, or ''. */
export function firstLinkLabel(line: string): string {
  const match = /\[([^\]]*)\]\(/.exec(line)
  return match?.[1]?.trim() ?? ''
}

// ─── parsing ──────────────────────────────────────────────────────────────

/**
 * Split a table row into its cells ('' for a non-row line).
 *
 * `\|` is a literal pipe in GFM (the only way a cell can contain one), so the
 * split must not break there — otherwise writing an escaped pipe back into a
 * cell would quietly turn one cell into two on the next read.
 */
function splitRow(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed.startsWith('|')) return []
  const cells: string[] = []
  let current = ''
  const body = trimmed.replace(/^\|/, '').replace(/\|$/, '')
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index] ?? ''
    if (char === '\\' && body[index + 1] === '|') {
      current += '\\|'
      index += 1
      continue
    }
    if (char === '|') {
      cells.push(current.trim())
      current = ''
      continue
    }
    current += char
  }
  cells.push(current.trim())
  return cells
}

/** Whether a table line is the `|---|---|` separator. */
function isSeparatorRow(line: string): boolean {
  const cells = splitRow(line)
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.replace(/\s/g, '')))
}

/** Whether a line is a heading at or above the given level. */
function headingLevel(line: string): number {
  const match = /^(#{1,6})\s+/.exec(line)
  return match?.[1]?.length ?? 0
}

/**
 * Structure one index file. Everything the module later edits is located here
 * once, so the mutators never have to re-guess the layout.
 */
export function parseReviewIndex(text: string): ReviewIndexView {
  const lines = text.split('\n')
  const view: ReviewIndexView = { lines, rows: [], sections: [] }

  let tableHeadingLine: number | undefined
  let detailHeadingLine: number | undefined
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? ''
    if (headingLevel(line) === 2) {
      const heading = line.replace(/^#{1,6}\s+/, '')
      if (tableHeadingLine === undefined && heading.includes('总表')) tableHeadingLine = index
      if (detailHeadingLine === undefined && heading.includes('详评')) detailHeadingLine = index
    }
  }

  // 价值总表 rows: the first table at or after the 总表 heading (or the first
  // table in the file when the heading is absent).
  const tableScanFrom = tableHeadingLine ?? 0
  for (let index = tableScanFrom; index < lines.length; index += 1) {
    const header = splitRow(lines[index] ?? '')
    const separator = splitRow(lines[index + 1] ?? '')
    if (header.length === 0 || separator.length === 0 || !isSeparatorRow(lines[index + 1] ?? '')) continue
    view.tableHeaderLine = index
    view.tableSeparatorLine = index + 1
    // The verdict column is located once, from the header text, so a table whose
    // columns the operator reordered keeps syncing the right cell.
    const column = header.findIndex((cell) => cell.includes(SUMMARY_COLUMN))
    if (column >= 0) view.summaryColumn = column
    let cursor = index + 2
    while (cursor < lines.length && splitRow(lines[cursor] ?? '').length > 0) {
      const raw = lines[cursor] ?? ''
      const cells = splitRow(raw)
      view.rows.push({ line: cursor, raw, cells, key: firstLinkTarget(cells[0] ?? '') })
      cursor += 1
    }
    break
  }

  // 详评 sections: `###` headings inside the detail region (up to the next
  // level-2 heading). Without a 详评 heading the region is "every `###`".
  const detailStart = detailHeadingLine !== undefined
    ? detailHeadingLine + 1
    : view.rows.length > 0
      ? (view.rows[view.rows.length - 1]?.line ?? 0) + 1
      : 0
  let regionEnd = lines.length
  for (let index = detailStart; index < lines.length; index += 1) {
    if (headingLevel(lines[index] ?? '') === 2 && index !== detailHeadingLine) {
      regionEnd = index
      break
    }
  }
  const headingLines: number[] = []
  for (let index = detailStart; index < regionEnd; index += 1) {
    if (headingLevel(lines[index] ?? '') === 3) headingLines.push(index)
  }
  for (let index = 0; index < headingLines.length; index += 1) {
    const start = headingLines[index]!
    const end = headingLines[index + 1] ?? regionEnd
    const raw = lines[start] ?? ''
    const bullet = summaryBullet(lines, start, end)
    view.sections.push({
      headingLine: start,
      start,
      end,
      title: (firstLinkLabel(raw) !== '' ? firstLinkLabel(raw) : raw.replace(/^#{1,6}\s+/, '')).trim(),
      key: firstLinkTarget(raw),
      ...(bullet === undefined ? {} : { summaryLine: bullet.line, summaryText: bullet.text }),
    })
  }

  view.tableHeadingLine = tableHeadingLine
  view.detailHeadingLine = detailHeadingLine
  return view
}

/** The words of a normalized title (empty strings removed). */
function words(title: string): string[] {
  return normalizeTitle(title).split(' ').filter((word) => word !== '')
}

/**
 * How much two titles overlap: shared words over the shorter title's length.
 *
 * The shorter title is the denominator so that a long full title still matches
 * its short folder name (`… Survey` vs `… Embodied AI`).
 */
export function titleOverlap(a: string, b: string): { ratio: number; shared: number } {
  const left = new Set(words(a))
  const right = new Set(words(b))
  if (left.size === 0 || right.size === 0) return { ratio: 0, shared: 0 }
  let shared = 0
  for (const word of left) if (right.has(word)) shared += 1
  return { ratio: shared / Math.min(left.size, right.size), shared }
}

/**
 * Whether a row/section belongs to `key`, directly or by adopted title.
 *
 * A linked row is matched by its key and nothing else, so two similar titles
 * can never cross-match. Only a hand-written, link-less entry falls back to the
 * title, and then only on strong evidence.
 */
function matchesEntry(key: string, entryKey: string, rowTitle: string, entryTitle: string): boolean {
  if (key !== '') return key === entryKey
  const { ratio, shared } = titleOverlap(rowTitle, entryTitle)
  return shared >= ADOPT_SHARED_WORDS && ratio >= ADOPT_OVERLAP
}

// ─── rendering ────────────────────────────────────────────────────────────

/** The `[Title](./key/)` cell. */
export function renderEntryLink(entry: ReviewEntry): string {
  return renderLink(entry.title, entry)
}

/** One `[label](./key/)` link, with the caller choosing the visible label. */
function renderLink(label: string, entry: ReviewEntry): string {
  return `[${label.trim() === '' ? entry.title : label.trim()}](${linkTargetOf(entry)})`
}

/** One 价值总表 row: title link, then the cells the operator fills in later. */
export function renderReviewRow(entry: ReviewEntry, date: string): string {
  return `| ${renderEntryLink(entry)} | ${TODO_CELL} | ${TODO_CELL} | ${TODO_CELL} | ${date} |`
}

/** One 详评 section, mirroring the template the index file documents. */
export function renderReviewSection(entry: ReviewEntry): string {
  return [
    `### ${renderEntryLink(entry)}`,
    '',
    `- **一句话**：（${TODO_CELL}）`,
    `- **为什么**：（${TODO_CELL}）`,
    `- **跟我的关系**：（${TODO_CELL}）`,
    `- **备注**：（${TODO_CELL}）`,
  ].join('\n')
}

/** One 待读清单 row: title link, source, download date. */
export function renderPendingRow(entry: ReviewEntry, source: string, date: string): string {
  return `| ${renderEntryLink(entry)} | ${source === '' ? TODO_CELL : source} | ${date} |`
}

/** The whole-file template for a 待读清单 that does not exist yet. */
export function pendingIndexTemplate(): string {
  return [
    '# tmp 待读清单',
    '',
    '这里是 `tmp/` 里**待决定去留**的论文：由阅读器在下载落地时自动登记，',
    '入库到 `正式/` 后自动移除（同时在 `正式/评价.md` 建好待填条目）。',
    '',
    '## 待读',
    '',
    '| 文章 | 来源 | 下载日期 |',
    '|---|---|---|',
    '',
  ].join('\n')
}

/** The whole-file template for a value index that does not exist yet. */
export function reviewIndexTemplate(): string {
  return [
    '# 正式库评价总览',
    '',
    '这里是 `正式/` 下所有精读文章的**价值索引**——回答一件事：正式库里哪些文章',
    '值得读、为什么。阅读器会在文章入库时自动追加一行与一节，精读后把 `待补` 填上。',
    '',
    '## 价值总表',
    '',
    '> 评分：★★★ 核心必读 / ★★ 值得读 / ★ 一般；无星级 = 待补评价。',
    '> 归类：核心（与我的方向强相关）/ 相关 / 略读。',
    '',
    '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
    '|---|---|---|---|---|',
    '',
    '## 详评',
    '',
    '## 如何维护',
    '',
    '1. 阅读器在文章入库（`tmp/` → `正式/`）时自动追加一行与一节，精读后把 `待补` 填上。',
    '2. 条目以「文章名 → 文件夹」的链接为标识：**不要删掉链接**，改名后它会跟着更新。',
    '3. 文章文件夹被删除（进回收站）时，对应条目会一并移除；`⋯ → 同步评价.md` 可随时对账。',
    '',
  ].join('\n')
}

// ─── mutation ─────────────────────────────────────────────────────────────

/** Drop trailing blank lines. */
function trimTrailingBlank(lines: string[]): string[] {
  const out = lines.slice()
  while (out.length > 0 && (out[out.length - 1] ?? '').trim() === '') out.pop()
  return out
}

/** Collapse the runs of blank lines a removal can leave behind. */
function collapseBlankRuns(text: string): string {
  return text.replace(/\n{3,}/g, '\n\n')
}

/** Rebuild one table row with its first cell replaced (keeps the other cells). */
function replaceFirstCell(raw: string, cell: string): string {
  const rest = splitRow(raw).slice(1)
  return `| ${[cell, ...rest].join(' | ')} |`.replace(/ \| \|$/, ' |')
}

/** Insert lines so that the block sits directly after the line at `at`. */
function insertAfter(lines: string[], at: number, block: string[]): string[] {
  return [...lines.slice(0, at + 1), ...block, ...lines.slice(at + 1)]
}

/**
 * Insert a block at the end of the detail region, before its closing rule.
 *
 * Backing up over the blank lines and a trailing `---` keeps two things true
 * that a naive append breaks: the appended section stays separated from the one
 * above it by exactly one blank line, and the operator's horizontal rule keeps
 * closing the whole 详评 region instead of landing between two sections.
 */
function insertBeforeRegionEnd(lines: string[], at: number, block: string[]): string[] {
  let cursor = at
  while (cursor > 0 && (lines[cursor - 1] ?? '').trim() === '') cursor -= 1
  if (cursor > 0 && (lines[cursor - 1] ?? '').trim() === '---') cursor -= 1
  while (cursor > 0 && (lines[cursor - 1] ?? '').trim() === '') cursor -= 1
  return [...lines.slice(0, cursor), ...block, ...lines.slice(cursor)]
}

/** The row of a view that belongs to `entry` (linked exactly, or adopted). */
function findRow(view: ReviewIndexView, entry: ReviewEntry): ReviewTableRow | undefined {
  return view.rows.find((row) => matchesEntry(row.key, entry.key, row.cells[0] ?? '', entry.title))
}

/** The section of a view that belongs to `entry` (linked exactly, or adopted). */
function findSection(view: ReviewIndexView, entry: ReviewEntry): ReviewSection | undefined {
  return view.sections.find((section) => matchesEntry(section.key, entry.key, section.title, entry.title))
}

/** Whether the detail region needs the `## 详评` heading created for it. */
function detailInsertPoint(view: ReviewIndexView): number {
  const last = view.sections[view.sections.length - 1]
  if (last !== undefined) return last.end
  return view.detailHeadingLine !== undefined ? view.detailHeadingLine + 1 : view.lines.length
}

/**
 * Add one entry to a value index: a 价值总表 row plus a 详评 section.
 *
 * Idempotent by key. A hand-written entry without a link is adopted by
 * normalized-title containment and relinked in place, so the archive's history
 * keeps its place in the file instead of being duplicated at the bottom.
 */
export function upsertReviewEntry(text: string, entry: ReviewEntry, date: string): ReviewMutation {
  const view = parseReviewIndex(text)
  const row = findRow(view, entry)
  const section = findSection(view, entry)
  if (row?.key === entry.key && section?.key === entry.key) return { text, changed: false }

  const adopted = (row !== undefined && row.key === '') || (section !== undefined && section.key === '')
  let lines = view.lines.slice()

  // Adoption keeps the operator's own wording and only adds the link: a title
  // they typed ("… with Embodied AI") is better than anything derived from a
  // folder name ("… embodied ai survey"), and it is the link that carries
  // identity anyway.
  if (row !== undefined && row.key === '') {
    lines[row.line] = replaceFirstCell(lines[row.line] ?? '', renderLink(row.cells[0] ?? entry.title, entry))
  }
  if (section !== undefined && section.key === '') {
    lines[section.headingLine] = `### ${renderLink(section.title, entry)}`
  }

  if (row === undefined) {
    const current = parseReviewIndex(lines.join('\n'))
    if (current.rows.length > 0) {
      const last = current.rows[current.rows.length - 1]!
      lines = insertAfter(current.lines, last.line, [renderReviewRow(entry, date)])
    } else if (current.tableSeparatorLine !== undefined) {
      // A table exists but holds no rows yet (a fresh template): the new row
      // goes under its separator, never between the heading and the header.
      lines = insertAfter(current.lines, current.tableSeparatorLine, [renderReviewRow(entry, date)])
    } else if (current.tableHeadingLine !== undefined) {
      lines = insertAfter(current.lines, current.tableHeadingLine, [
        '',
        '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
        '|---|---|---|---|---|',
        renderReviewRow(entry, date),
      ])
    } else {
      // A bare file (no table, no 总表/详评 headings): append the standard
      // structure instead of rewriting what the operator already wrote.
      lines = [
        ...trimTrailingBlank(current.lines),
        '',
        '## 价值总表',
        '',
        '| 文章 | 评分 | 归类 | 一句话结论 | 精读日期 |',
        '|---|---|---|---|---|',
        renderReviewRow(entry, date),
        '',
        '## 详评',
        '',
      ]
    }
  }

  const afterRow = parseReviewIndex(lines.join('\n'))
  if (findSection(afterRow, entry) === undefined) {
    // A section is always preceded and followed by a blank line, and the 详评
    // heading is created when the file does not carry one yet.
    const heading = afterRow.sections.length === 0 && afterRow.detailHeadingLine === undefined ? ['', '## 详评'] : []
    const block = [...heading, '', ...renderReviewSection(entry).split('\n'), '']
    lines = insertBeforeRegionEnd(afterRow.lines, detailInsertPoint(afterRow), block)
  }

  return { text: collapseBlankRuns(lines.join('\n')), changed: true, ...(adopted ? { adopted: true } : {}) }
}

/**
 * Remove one entry from a value index: its table row and its whole 详评 section.
 *
 * A deleted article must not linger in the value index — the file answers
 * "which of these do I want to read", and a paper that is gone is not an answer.
 */
export function removeReviewEntry(text: string, entry: Pick<ReviewEntry, 'key' | 'title'>): ReviewMutation {
  const view = parseReviewIndex(text)
  const target = entry as ReviewEntry
  const row = findRow(view, target)
  const section = findSection(view, target)
  if (row === undefined && section === undefined) return { text, changed: false }

  const drop = new Set<number>()
  if (row !== undefined) drop.add(row.line)
  if (section !== undefined) {
    for (let index = section.start; index < section.end; index += 1) drop.add(index)
    // Swallow the blank lines the section left between its neighbours.
    let index = section.end
    while (index < view.lines.length && (view.lines[index] ?? '').trim() === '') {
      drop.add(index)
      index += 1
    }
  }
  return { text: collapseBlankRuns(view.lines.filter((_, index) => !drop.has(index)).join('\n')), changed: true }
}

/** Relink one entry (a rename, or a move that keeps it in the same index). */
export function relinkReviewEntry(
  text: string,
  from: Pick<ReviewEntry, 'key' | 'title'>,
  to: ReviewEntry,
): ReviewMutation {
  const view = parseReviewIndex(text)
  const source = from as ReviewEntry
  const row = findRow(view, source)
  const section = findSection(view, source)
  if (row === undefined && section === undefined) return { text, changed: false }
  const lines = view.lines.slice()
  if (row !== undefined) lines[row.line] = replaceFirstCell(lines[row.line] ?? '', renderEntryLink(to))
  if (section !== undefined) lines[section.headingLine] = `### ${renderEntryLink(to)}`
  return { text: lines.join('\n'), changed: true }
}

/** Add or refresh one row of the staging list (idempotent by key). */
export function upsertPendingRow(text: string, entry: ReviewEntry, source: string, date: string): ReviewMutation {
  const base = text === '' ? pendingIndexTemplate() : text
  const view = parseReviewIndex(base)
  const row = findRow(view, entry)
  const line = renderPendingRow(entry, source, date)
  if (row !== undefined) {
    if (row.key === entry.key && row.raw === line) return { text: base, changed: false }
    const lines = view.lines.slice()
    lines[row.line] = line
    return { text: lines.join('\n'), changed: true, ...(row.key === '' ? { adopted: true } : {}) }
  }
  if (view.rows.length > 0) {
    const last = view.rows[view.rows.length - 1]!
    return { text: insertAfter(view.lines, last.line, [line]).join('\n'), changed: true }
  }
  return { text: `${trimTrailingBlank(base.split('\n')).join('\n')}\n${line}\n`, changed: true }
}

/** Remove one row from the staging list (the paper has been filed elsewhere). */
export function removePendingRow(text: string, entry: Pick<ReviewEntry, 'key' | 'title'>): ReviewMutation {
  const view = parseReviewIndex(text)
  const row = findRow(view, entry as ReviewEntry)
  if (row === undefined) return { text, changed: false }
  return { text: view.lines.filter((_, index) => index !== row.line).join('\n'), changed: true }
}

/** The keys an index file already describes, in source order. */
export function indexedKeys(text: string): string[] {
  const view = parseReviewIndex(text)
  const keys: string[] = []
  for (const row of view.rows) if (row.key !== '' && !keys.includes(row.key)) keys.push(row.key)
  for (const section of view.sections) if (section.key !== '' && !keys.includes(section.key)) keys.push(section.key)
  return keys
}

// ─── one-line verdict sync ────────────────────────────────────────────────

/**
 * Which side of the index the caller just edited.
 *
 * This is the whole conflict rule, and it is deliberately an *input* rather than
 * something the module infers: two places hold the same verdict (the 价值总表
 * cell and the 详评 bullet), so when they disagree someone has to decide which
 * one is the news. That someone is the caller, because only it knows which text
 * the save came from — the module sees two files' worth of state and no history.
 *
 * @see syncSummaries
 */
export type SummarySide = 'table' | 'detail'

/** One entry's two verdict texts, as found in the file. */
interface SummaryPair {
  /** The 价值总表 cell (undefined when the entry has no row / no such column). */
  cell?: { line: number; value: string }
  /** The 详评 bullet (undefined when the entry has no section / no bullet). */
  bullet?: { line: number; value: string }
}

/** Rewrite the verdict cell of one table row, keeping every other cell. */
function writeCell(raw: string, column: number, value: string): string {
  const cells = splitRow(raw)
  if (column < 0 || column >= cells.length) return raw
  const next = cells.slice()
  next[column] = value === '' ? TODO_CELL : value.replace(/\|/g, '\\|')
  return `| ${next.join(' | ')} |`
}

/**
 * Rewrite the `- **一句话**：` bullet of a section, keeping every other line.
 *
 * A wrapped bullet is collapsed to one line here rather than left wrapped: the
 * value may have just been copied out of the table (where it can only be one
 * line), and a bullet that is *sometimes* wrapped and sometimes not makes every
 * later diff noisy.
 */
function writeBullet(text: string, bullet: { line: number; value: string }, value: string): string {
  const lines = text.split('\n')
  const current = lines[bullet.line] ?? ''
  const prefix = /^(\s*[-*]\s*\*\*[^*]+\*\*\s*[:：]\s*)/.exec(current)?.[1] ?? `- **${SUMMARY_BULLET}**：`
  // Swallow the continuation lines the folded value replaces.
  let dropTo = bullet.line + 1
  let cursor = bullet.line + 1
  while (cursor < lines.length) {
    const line = lines[cursor] ?? ''
    if (line.trim() === '' || /^\s*[-*]\s/.test(line) || /^#{1,6}\s/.test(line)) break
    if (!/^\s+\S/.test(line)) break
    cursor += 1
    dropTo = cursor
  }
  const next = value === '' ? `（${TODO_CELL}）` : value
  return [...lines.slice(0, bullet.line), `${prefix}${next}`, ...lines.slice(dropTo)].join('\n')
}

/** The two verdict locations of one entry, matched by link key (never by title). */
function summaryPairOf(view: ReviewIndexView, key: string): SummaryPair {
  const pair: SummaryPair = {}
  const column = view.summaryColumn
  if (column !== undefined) {
    const row = view.rows.find((candidate) => candidate.key === key)
    if (row !== undefined) pair.cell = { line: row.line, value: row.cells[column] ?? '' }
  }
  const section = view.sections.find((candidate) => candidate.key === key)
  if (section !== undefined && section.summaryLine !== undefined) {
    pair.bullet = { line: section.summaryLine, value: section.summaryText ?? '' }
  }
  return pair
}

/**
 * Which side of the index a whole-file save changed, per entry.
 *
 * A textarea save carries only the new text, so the edited side has to be
 * *derived* — by comparing against what was on disk. Without this the sync has
 * to guess, and guessing wrong means overwriting the half the operator just
 * typed. The comparison is per entry and per side, which is what makes a save
 * that touches several papers work at once.
 *
 * Entries are identified by link key (never by title), so a table row and a
 * 详评 section are matched the same way the rest of this module matches them.
 */
export function detectEditedSides(previous: string, next: string): Map<string, SummarySide> {
  const edited = new Map<string, SummarySide>()
  const before = parseReviewIndex(previous)
  const after = parseReviewIndex(next)
  const keyOfCell = (view: ReviewIndexView): Map<string, string> => {
    const map = new Map<string, string>()
    const column = view.summaryColumn
    if (column === undefined) return map
    for (const row of view.rows) if (row.key !== '') map.set(row.key, collapseSummary(row.cells[column] ?? ''))
    return map
  }
  const keyOfBullet = (view: ReviewIndexView): Map<string, string> => {
    const map = new Map<string, string>()
    for (const section of view.sections) {
      if (section.key !== '') map.set(section.key, collapseSummary(section.summaryText ?? ''))
    }
    return map
  }
  const cellsBefore = keyOfCell(before)
  const cellsAfter = keyOfCell(after)
  const bulletsBefore = keyOfBullet(before)
  const bulletsAfter = keyOfBullet(after)
  const keys = new Set([...cellsAfter.keys(), ...bulletsAfter.keys()])
  for (const key of keys) {
    const cellChanged = (cellsBefore.get(key) ?? '') !== (cellsAfter.get(key) ?? '')
    const bulletChanged = (bulletsBefore.get(key) ?? '') !== (bulletsAfter.get(key) ?? '')
    // Both changed is not an edit of one side (that is usually the sync's own
    // output being re-detected); it carries no ownership information, so the
    // entry is left to the placeholder-only rule.
    if (cellChanged && !bulletChanged) edited.set(key, 'table')
    else if (bulletChanged && !cellChanged) edited.set(key, 'detail')
  }
  return edited
}

/**
 * Keep one entry's 价值总表 verdict and 详评 verdict in step.
 *
 * Both places answer the same question ("what is this paper's one-line verdict"),
 * and until this existed they were two independent texts: the operator wrote the
 * verdict under 详评, where the reasoning lives, and the table — the thing he
 * scans — kept showing `待补` forever. Nothing was broken; the module simply
 * never read one into the other.
 *
 * The rule, in order:
 *
 * 1. **Identical → nothing.** (The common case once synced.)
 * 2. **The side the caller did NOT just edit is authoritative for the copy.**
 *    That is what makes a write to the file idempotent: the save that carries a
 *    new verdict copies it across, and running again copies the same value.
 * 3. **An empty/待补 side is always filled**, whichever side was edited: a
 *    placeholder is not an opinion, so filling it can never destroy one. This is
 *    the clause that fills eleven `待补` cells from verdicts already written
 *    under 详评, without touching a single word the operator wrote.
 * 4. **Two different non-empty verdicts with the edited side empty on paper**
 *    cannot happen (that is case 3); two *different* non-empty verdicts with the
 *    edited side given resolve to the edited side — the most recent intent.
 *
 * Never introduces a newline into a table cell, and never touches a row/section
 * that has no link key (a hand-written entry this module does not own).
 *
 * @param text - the whole index file.
 * @param edited - which side the save came from. Either one side for the whole
 *   file (a targeted write), a per-entry map (`detectEditedSides` on a whole-file
 *   save), or `undefined` for "no edit" (an automatic reconcile pass, which may
 *   only fill placeholders).
 * @returns the possibly rewritten file plus how many entries changed.
 */
export function syncSummaries(
  text: string,
  edited?: SummarySide | ReadonlyMap<string, SummarySide>,
): SummarySync {
  const view = parseReviewIndex(text)
  const keys: string[] = []
  if (view.summaryColumn !== undefined) {
    for (const row of view.rows) if (row.key !== '' && !keys.includes(row.key)) keys.push(row.key)
  }
  for (const section of view.sections) if (section.key !== '' && !keys.includes(section.key)) keys.push(section.key)

  const sideOf = (key: string): SummarySide | undefined => (
    typeof edited === 'string' ? edited : edited?.get(key)
  )

  let out = text
  let synced = 0
  for (const key of keys) {
    const pair = summaryPairOf(parseReviewIndex(out), key)
    if (pair.cell === undefined || pair.bullet === undefined) continue

    const cell = collapseSummary(pair.cell.value)
    const bullet = collapseSummary(pair.bullet.value)
    if (cell === bullet) continue

    // Whose text wins. `undefined` (an automatic pass) has no author, so it may
    // only fill a placeholder — never overwrite a verdict the operator wrote.
    const editedSide = sideOf(key)
    let source: SummarySide
    if (isSummaryEmpty(cell)) source = 'detail'
    else if (isSummaryEmpty(bullet)) source = 'table'
    else if (editedSide !== undefined) source = editedSide
    else continue // two real verdicts, no author to break the tie: leave both

    let changed = false
    if (source === 'detail' && cell !== bullet) {
      const current = summaryPairOf(parseReviewIndex(out), key)
      if (current.cell !== undefined) {
        out = out.split('\n').map((line, index) => (
          index === current.cell!.line ? writeCell(line, view.summaryColumn!, bullet) : line
        )).join('\n')
        changed = true
      }
    } else if (source === 'table' && bullet !== cell) {
      const current = summaryPairOf(parseReviewIndex(out), key)
      if (current.bullet !== undefined) {
        out = writeBullet(out, current.bullet, cell)
        changed = true
      }
    }
    if (changed) synced += 1
  }
  return { text: out, changed: out !== text, synced }
}
