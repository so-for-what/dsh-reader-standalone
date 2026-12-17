/**
 * Citation graph panel: draws the library-wide "who cites whom" graph as an
 * SVG — papers as nodes on a circle, citation edges as chords (feature F). The
 * data comes from the host, which reads each PDF's reference text (no external
 * API). Clicking a node opens the paper in the reader; below the canvas an
 * edge list shows every citation.
 * @module dsh-reader/client/components/CitationGraphPanel
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import { citeStats, layoutCircle, type CiteGraph } from '../../core/citations.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'

const VIEW_W = 760
const VIEW_H = 520
const RADIUS = 220

export interface CitationGraphPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** SVG citation graph panel. */
export function CitationGraphPanel({ store, onClose }: CitationGraphPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const [graph, setGraph] = useState<CiteGraph | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [waitedMs, setWaitedMs] = useState(0)
  const dialogSizing = useDialogSizing('dsh-reader:citations-dialog-size')

  useEffect(() => {
    let cancelled = false
    if (state.root === '') return undefined
    // Building the graph parses every PDF in the library, which is seconds of
    // real work on the first open. Without a moving number the panel looks
    // frozen; a counted wait reads as "still working" and tells the user how
    // long it has actually been.
    const startedAt = Date.now()
    setWaitedMs(0)
    const ticker = window.setInterval(() => {
      if (!cancelled) setWaitedMs(Date.now() - startedAt)
    }, 1000)
    void new ReaderApi().citations(state.root).then((result) => {
      if (cancelled) return
      if (result.ok) setGraph(result.value)
      else setError(result.error.message)
    }).catch((caught) => {
      if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught))
    })
    return () => {
      cancelled = true
      window.clearInterval(ticker)
    }
  }, [state.root])

  const openPaper = useCallback((rel: string): void => {
    store.openPdf(rel)
  }, [store])

  const nodes = graph !== null ? layoutCircle(graph.papers, VIEW_W / 2, VIEW_H / 2, Math.min(RADIUS, VIEW_H / 2 - 40)) : []
  const stats = graph !== null ? citeStats(graph) : { nodes: 0, edges: 0, citing: 0 }
  const nodeByRel = new Map(nodes.map((node) => [node.paper.rel, node]))

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.citationsDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle}>{t('cite.title')}</span>
          <span className={css.aiHeaderActions}>
            <button
              type="button"
              className={css.aiClose}
              onClick={dialogSizing.toggleFullscreen}
              title={dialogSizing.fullscreen ? t('ai.restoreHint') : t('ai.fullscreenHint')}
            >
              {dialogSizing.fullscreen ? t('ai.restore') : t('ai.fullscreen')}
            </button>
            <button type="button" className={css.aiClose} onClick={onClose}>{t('ai.close')}</button>
          </span>
        </div>
        {error !== null && <div className={css.aiError}>{error}</div>}
        {graph === null && error === null && (
          <div className={css.notesEmpty}>
            {t('cite.building')}
            {waitedMs >= 1000 && (
              <span className={css.aiMdHint}>{fill(t('cite.waited'), { s: Math.floor(waitedMs / 1000) })}</span>
            )}
          </div>
        )}
        {graph !== null && (
          <>
            <div className={css.citeStats}>
              {fill(t('cite.stats'), { nodes: stats.nodes, edges: stats.edges, citing: stats.citing })}
              <span className={css.aiMdHint}>{t('cite.hint')}</span>
            </div>
            {nodes.length === 0 && <div className={css.notesEmpty}>{t('cite.empty')}</div>}
            {nodes.length > 0 && (
              <div className={css.citeCanvasWrap}>
                <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} className={css.citeSvg} role="img" aria-label={t('cite.title')}>
                  {graph!.edges.map((edge, index) => {
                    const from = nodeByRel.get(edge.source)
                    const to = nodeByRel.get(edge.target)
                    if (from === undefined || to === undefined) return null
                    return (
                      <line
                        key={`${edge.source}->${edge.target}-${index}`}
                        className={css.citeEdge}
                        x1={Math.round(from.x)}
                        y1={Math.round(from.y)}
                        x2={Math.round(to.x)}
                        y2={Math.round(to.y)}
                      />
                    )
                  })}
                  {nodes.map((node) => (
                    <g key={node.paper.rel} className={css.citeNode} onClick={() => openPaper(node.paper.rel)}>
                      <circle cx={Math.round(node.x)} cy={Math.round(node.y)} r={14} className={css.citeNodeCircle} />
                      <text x={Math.round(node.x)} y={Math.round(node.y)} textAnchor="middle" dominantBaseline="central" className={css.citeNodeGlyph}>
                        {shortGlyph(node.paper.title)}
                      </text>
                      <text x={Math.round(node.x)} y={Math.round(node.y) + 26} textAnchor="middle" className={css.citeNodeLabel}>
                        {shortLabel(node.paper.title)}
                      </text>
                    </g>
                  ))}
                </svg>
              </div>
            )}
            {graph!.edges.length > 0 && (
              <div className={css.citeEdgeList}>
                {graph!.edges.map((edge, index) => (
                  <button key={`${edge.source}-${edge.target}-${index}`} type="button" className={css.citeEdgeRow} onClick={() => openPaper(edge.target)}>
                    <span className={css.citeEdgeSrc}>{nodeLabel(graph!, edge.source)}</span>
                    <span className={css.citeEdgeArrow}>{'->'}</span>
                    <span className={css.citeEdgeDst}>{nodeLabel(graph!, edge.target)}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}

/** Short glyph for a node (a few leading letters). */
function shortGlyph(title: string): string {
  const clean = title.replace(/[^a-zA-Z0-9\u4e00-\u9fff]/g, '').toUpperCase()
  return clean.slice(0, 2) || '?'
}

/** Truncated node label. */
function shortLabel(title: string): string {
  return title.length > 16 ? `${title.slice(0, 15)}…` : title
}

/** Display name of a paper rel in the edge list. */
function nodeLabel(graph: CiteGraph, rel: string): string {
  const paper = graph.papers.find((item) => item.rel === rel)
  const title = paper?.title ?? rel
  return title.length > 30 ? `${title.slice(0, 29)}…` : title
}
