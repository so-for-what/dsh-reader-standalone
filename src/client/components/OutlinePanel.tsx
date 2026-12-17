/**
 * Outline panel: renders the PDF's document outline (bookmarks) from pdf.js
 * `getOutline()` and jumps to the target page on click. When the PDF carries
 * no embedded bookmarks (common for exported papers), it falls back to the
 * host's auto-outline route, which heuristically detects section headings from
 * font sizes — so navigation still works on bookmark-less PDFs. Page
 * navigation goes through the library store's `goToPage`, so the panel is
 * decoupled from the renderer (single-page or continuous-scroll).
 * @module dsh-reader/client/components/OutlinePanel
 */

import { useEffect, useState } from 'react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import { ReaderApi } from '../api.ts'
import type { AutoOutlineRow } from '../../core/types.ts'
import type { LibraryStore } from '../store.ts'
import { t } from '../locales.ts'
import css from '../styles/reader.module.css'

/** One resolved outline entry: a page-local title plus its 1-based page. */
interface OutlineRow {
  title: string
  /** 1-based destination page (undefined when the dest cannot be resolved). */
  page?: number
  depth: number
  children: OutlineRow[]
}

/** Minimal shape of pdf.js's OutlineNode we depend on. */
interface OutlineNode {
  title: string
  dest?: string | Array<unknown> | null
  items?: OutlineNode[]
}

/** Resolve one outline dest to a 1-based page, or undefined when impossible. */
async function resolvePage(doc: PDFDocumentProxy, dest: string | Array<unknown> | null): Promise<number | undefined> {
  if (dest === null || dest === undefined) return undefined
  try {
    // Named destination ("nameddest"): look it up from the document.
    const resolved = typeof dest === 'string' ? await doc.getDestination(dest) : dest
    if (resolved === null) return undefined
    const ref = Array.isArray(resolved) ? resolved[0] : resolved
    if (ref === null || ref === undefined || typeof ref !== 'object') return undefined
    const index = await doc.getPageIndex(ref as never)
    return index + 1
  } catch {
    return undefined
  }
}

/** Resolve a whole outline subtree into rows (parallel, shallow-first). */
async function resolveOutline(doc: PDFDocumentProxy, nodes: OutlineNode[], depth: number): Promise<OutlineRow[]> {
  const rows: OutlineRow[] = []
  for (const node of nodes) {
    const page = await resolvePage(doc, node.dest ?? null)
    const children = node.items === undefined || node.items.length === 0
      ? []
      : await resolveOutline(doc, node.items as OutlineNode[], depth + 1)
    rows.push({ title: node.title, page, depth, children })
  }
  return rows
}

/**
 * Build a nested tree from the host's flat auto-outline rows. Level 1 rows sit
 * at the top; deeper numbered levels (1.1, 1.2 …) nest under the preceding
 * shallower row.
 */
function buildAutoTree(rows: AutoOutlineRow[]): OutlineRow[] {
  const tree: OutlineRow[] = []
  const stack: Array<{ level: number; row: OutlineRow }> = []
  const ensureLevel = (level: number): number => Math.min(Math.max(level, 1), 6)
  for (const item of rows) {
    const level = ensureLevel(item.level)
    const row: OutlineRow = { title: item.title, page: item.page, depth: level - 1, children: [] }
    while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop()
    if (stack.length === 0) {
      tree.push(row)
    } else {
      stack[stack.length - 1].row.children.push(row)
    }
    stack.push({ level, row })
  }
  return tree
}

/** Clamp row depths so nested rows keep their real indentation level. */
function clampDepth(rows: OutlineRow[], depth: number): OutlineRow[] {
  return rows.map((row) => ({ ...row, depth, children: clampDepth(row.children, depth + 1) }))
}

export interface OutlinePanelProps {
  store: LibraryStore
  doc: PDFDocumentProxy
  /** Close the panel (parent owns the overlay state). */
  onClose: () => void
}

/** Recursive row renderer. */
function OutlineRows({ rows, store, onClose }: { rows: OutlineRow[]; store: LibraryStore; onClose: () => void }): JSX.Element | null {
  const [open, setOpen] = useState<Record<string, boolean>>({})
  if (rows.length === 0) return null

  const toggle = (key: string): void => setOpen((prev) => ({ ...prev, [key]: !prev[key] }))

  return (
    <>
      {rows.map((row, index) => {
        const key = `${row.depth}-${index}-${row.title}`
        const hasChildren = row.children.length > 0
        const expanded = open[key] !== false
        return (
          <div key={key}>
            <button
              type="button"
              className={css.outlineRow}
              style={{ paddingLeft: `${8 + row.depth * 14}px` }}
              disabled={row.page === undefined}
              title={row.page === undefined ? t('outline.noDest') : `${t('stage.page')} ...`}
              onClick={() => {
                if (row.page === undefined) return
                onClose()
                store.goToPage(row.page)
              }}
            >
              {hasChildren
                ? <span className={css.treeCaret} onClick={(event) => { event.stopPropagation(); toggle(key) }}>{expanded ? 'v' : '>'}</span>
                : <span className={css.treeCaret} />}
              <span className={css.treeName}>{row.title}</span>
              {row.page !== undefined && <span className={css.outlinePage}>P{row.page}</span>}
            </button>
            {hasChildren && expanded && (
              <OutlineRows rows={row.children} store={store} onClose={onClose} />
            )}
          </div>
        )
      })}
    </>
  )
}

/** The document-outline viewer (embedded bookmarks, then auto-extraction). */
export function OutlinePanel({ store, doc, onClose }: OutlinePanelProps): JSX.Element {
  const [rows, setRows] = useState<OutlineRow[] | null>(null)
  const [auto, setAuto] = useState(false)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let cancelled = false
    setRows(null)
    setFailed(false)
    setAuto(false)

    const loadAuto = (): void => {
      const snapshot = store.getSnapshot()
      if (snapshot.root === '' || snapshot.selected === null) {
        if (!cancelled) setRows([])
        return
      }
      new ReaderApi().autoOutline(snapshot.root, snapshot.selected).then((result) => {
        if (cancelled) return
        if (!result.ok || result.value.rows.length === 0) {
          setRows([])
          return
        }
        setRows(clampDepth(buildAutoTree(result.value.rows), 0))
        setAuto(true)
      }).catch(() => {
        if (!cancelled) setRows([])
      })
    }

    doc.getOutline().then(async (outline) => {
      if (cancelled) return
      const nodes = (outline ?? []) as OutlineNode[]
      if (nodes.length === 0) {
        setAuto(true)
        loadAuto()
        return
      }
      setRows(await resolveOutline(doc, nodes, 0))
    }).catch(() => {
      if (!cancelled) {
        setFailed(true)
        loadAuto()
      }
    })
    return () => { cancelled = true }
  }, [doc, store])

  return (
    <div className={css.outlinePanel} onClick={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div className={css.outlineBox}>
        <div className={css.outlineHeader}>
          <span>{t('outline.title')}</span>
          {auto && <span className={css.outlineAutoTag}>{t('outline.auto')}</span>}
          <button type="button" className={css.treeMenuBtnDummy} onClick={onClose}>{t('ai.close')}</button>
        </div>
        <div className={css.outlineBody}>
          {failed
            ? <div className={css.notesEmpty}>{t('outline.failed')}</div>
            : rows === null
              ? <div className={css.treeEmpty}>{t('tree.loading')}</div>
              : rows.length === 0
                ? <div className={css.notesEmpty}>{auto ? t('outline.autoEmpty') : t('outline.empty')}</div>
                : <OutlineRows rows={rows} store={store} onClose={onClose} />}
        </div>
      </div>
    </div>
  )
}
