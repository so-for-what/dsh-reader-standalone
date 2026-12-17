/**
 * Research map panel (领域追溯): the "what did my reading time go INTO" view.
 *
 * Three blocks, all derived from the same two stores at render time — the
 * readtime file (per-document per-day ms) joined with the research-map file
 * (rel→question links). Nothing here mutates reading history; retagging only
 * rewrites the mapping, so the timeline can always be recomputed.
 *
 * - **Timeline**: weekly minutes per fixed anchor (SVG stacked bars). Anchors
 *   never churn, so the rows stay comparable across months.
 * - **Leaderboard**: one row per research question with total time, paper
 *   count, supports share and a cooldown badge (21 days without reading).
 * - **Migration**: last 30d vs the prior 30d per anchor — "which direction did
 *   I drift away from".
 * Plus drill-down (a question's papers, most-read first) and a tagging form so
 * a paper can be linked to a question without touching the JSON by hand.
 * @module dsh-reader/client/components/ResearchMapPanel
 */

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { ReaderApi } from '../api.ts'
import type { LibraryStore } from '../store.ts'
import { fill, t } from '../locales.ts'
import css from '../styles/reader.module.css'
import { useDialogSizing } from '../use-dialog-size.ts'
import {
  aggregateQuestions,
  migrationTable,
  questionPapers,
  questionTimeline,
  mergeQuestions,
  readDocumentRels,
  QUESTION_IDLE_DAYS,
  type ResearchMapFile,
  type ResearchStance,
} from '../../core/research-map.ts'
import type { ReadtimeRecord } from '../../core/readtime.ts'
import type { ReadtimeAggregate } from '../../core/readtime.ts'
import { aggregateReadtime } from '../../core/readtime.ts'

/** Palette per anchor row (cycled when the user adds anchors later). */
const ANCHOR_COLORS = ['#4c8bd8', '#d8834c', '#4cb08b', '#a86fd4', '#d4b04c', '#d44c7f', '#4c9dd4', '#8bd44c']

/** Minutes from ms, rounded for display. */
function minutes(ms: number): number {
  return Math.round(ms / 60_000)
}

/** Localised stance label. */
function stanceLabel(stance: ResearchStance): string {
  switch (stance) {
    case 'supports': return t('map.stanceSupports')
    case 'borrows': return t('map.stanceBorrows')
    case 'challenges': return t('map.stanceChallenges')
    default: return t('map.stanceBackground')
  }
}

/**
 * What the stance MEANS, for the hover tooltip.
 *
 * The four words alone are not self-explanatory — "借用" ("borrows") especially,
 * which reads like taking something for free. The distinction that actually
 * matters is whether you can *take a component away* from the paper: if yes it is
 * a usable method, if no it is background. Spelling that out in the UI beats
 * hoping the reader guesses.
 */
function stanceHint(stance: ResearchStance): string {
  switch (stance) {
    case 'supports': return t('map.stanceSupports.hint')
    case 'borrows': return t('map.stanceBorrows.hint')
    case 'challenges': return t('map.stanceChallenges.hint')
    default: return t('map.stanceBackground.hint')
  }
}

export interface ResearchMapPanelProps {
  store: LibraryStore
  onClose: () => void
}

/** Research map: field timeline + question leaderboard + attention shift. */
export function ResearchMapPanel({ store, onClose }: ResearchMapPanelProps): JSX.Element {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot)
  const dialogSizing = useDialogSizing('dsh-reader:research-map-dialog-size')
  const [map, setMap] = useState<ResearchMapFile | null>(null)
  const [records, setRecords] = useState<Record<string, ReadtimeRecord>>({})
  const [error, setError] = useState<string | null>(null)
  const [drill, setDrill] = useState<string | null>(null)
  const [mergeFrom, setMergeFrom] = useState<string | null>(null)
  // Batch suggestions produced on demand (never written to the map automatically).
  const [batch, setBatch] = useState<Array<{ rel: string; suggestions: Array<{ questionId: string; text: string; score: number }> }>>([])
  const [batchBusy, setBatchBusy] = useState(false)
  const [tagRel, setTagRel] = useState('')
  const [tagQuestion, setTagQuestion] = useState('')
  const [tagStance, setTagStance] = useState<ResearchStance>('supports')
  const [newQuestion, setNewQuestion] = useState('')
  const [newAnchor, setNewAnchor] = useState('a1')
  const [notice, setNotice] = useState<string | null>(null)
  const [models, setModels] = useState<Array<{ provider: string; id: string; name?: string }>>([])
  const [modelKey, setModelKey] = useState('')
  const [tagJob, setTagJob] = useState<{ id: string; done: number; total: number; status: string } | null>(null)

  const root = state.root

  /**
   * Fetch both stores. Kept as ONE implementation used by both the mount effect
   * and every mutation (tag / merge / delete / AI run): two copies would drift,
   * and the panel would disagree with itself about what it just wrote.
   *
   * `shouldApply` lets the effect drop a response that arrives after unmount.
   */
  const load = useCallback(async (target: string, shouldApply: () => boolean): Promise<void> => {
    if (target === '') return
    const api = new ReaderApi()
    const [mapResult, timeResult] = await Promise.all([api.researchMapGet(target), api.readtimeList(target)])
    if (!shouldApply()) return
    if (mapResult.ok) setMap(mapResult.value.map)
    else setError(mapResult.error.message)
    if (timeResult.ok) setRecords(timeResult.value.records)
  }, [])

  useEffect(() => {
    let cancelled = false
    if (root === '') return undefined
    void load(root, () => !cancelled)
    // The tagging run needs a model the user is willing to spend quota on; the
    // first available one is a sane default, an empty list just disables the button.
    void (async () => {
      const list = await new ReaderApi().listModels()
      // Defensive: an unexpected envelope shape must not crash the panel.
      if (cancelled || !Array.isArray(list) || list.length === 0) return
      setModels(list)
      setModelKey((current) => current !== '' ? current : `${list[0].provider}\u0000${list[0].id}`)
    })()
    return () => { cancelled = true }
  }, [root, load])

  // `Date.now()` on every render would be a new identity each time, defeating
  // every useMemo below it (the whole panel re-aggregated on every keystroke).
  // Bucket it to the day: the views are day-granular anyway, so this is exact
  // where it matters and stable where it does not.
  const now = useMemo(() => {
    const date = new Date()
    date.setHours(12, 0, 0, 0)
    return date.getTime()
  }, [records, map])
  const questions = useMemo(() => (map === null ? [] : aggregateQuestions(map, records, now)), [map, records, now])
  const timeline = useMemo(() => (map === null ? null : questionTimeline(map, records, now, 12)), [map, records, now])
  const migration = useMemo(() => (map === null ? [] : migrationTable(map, records, now, 30)), [map, records, now])
  const totals: ReadtimeAggregate | null = useMemo(
    () => (Object.keys(records).length === 0 ? null : aggregateReadtime(records, now)),
    [records, now],
  )

  // Papers that have reading time but no tag yet — the tagging worklist.
  // `.trash/` entries are excluded on purpose: a deleted paper keeps its hours
  // but is not something you are still working on.
  const tagged = map === null ? new Set<string>() : new Set(Object.keys(map.papers))
  const untagged = readDocumentRels(records).filter((rel) => !tagged.has(rel))

  const anchorLabel = (id: string): string => map?.anchors.find((a) => a.id === id)?.label ?? id
  const drilled = drill === null || map === null ? null : {
    question: map.questions.find((q) => q.id === drill) ?? null,
    papers: questionPapers(map, records, drill),
  }

  const chartMax = timeline === null
    ? 0
    : Math.max(1, ...timeline.rows.flatMap((row) => row.buckets))

  const submitQuestion = async (): Promise<void> => {
    if (root === '' || newQuestion.trim() === '') return
    const result = await new ReaderApi().researchMapAddQuestion(root, newAnchor, newQuestion.trim())
    if (!result.ok) {
      setNotice(t('map.questionRejected'))
      return
    }
    setNotice(null)
    setNewQuestion('')
    await load(root, () => true)
  }

  const submitTag = async (): Promise<void> => {
    if (root === '' || tagRel === '' || tagQuestion === '') return
    const result = await new ReaderApi().researchMapTag(root, tagRel, tagQuestion, tagStance)
    if (!result.ok) {
      setError(result.error.message)
      return
    }
    setNotice(t('map.tagDone'))
    await load(root, () => true)
  }

  /** Merge one question into another (synonyms / duplicates). */
  const mergeQuestion = async (fromId: string, toId: string): Promise<void> => {
    if (root === '' || map === null || fromId === toId) return
    const next: ResearchMapFile = JSON.parse(JSON.stringify(map)) as ResearchMapFile
    if (!mergeQuestions(next, fromId, toId)) return
    const saved = await new ReaderApi().researchMapReplace(root, next)
    if (!saved.ok) { setError(saved.error.message); return }
    setMergeFrom(null)
    setNotice(t('map.merged'))
    await load(root, () => true)
  }

  /** Delete a question and all its paper links (never touches papers or time). */
  const deleteQuestion = async (questionId: string): Promise<void> => {
    if (root === '' || map === null) return
    const next: ResearchMapFile = JSON.parse(JSON.stringify(map)) as ResearchMapFile
    next.questions = next.questions.filter((question) => question.id !== questionId)
    for (const [rel, paper] of Object.entries(next.papers)) {
      paper.tags = paper.tags.filter((tag) => tag.q !== questionId)
      if (paper.tags.length === 0) delete next.papers[rel]
    }
    const saved = await new ReaderApi().researchMapReplace(root, next)
    if (!saved.ok) { setError(saved.error.message); return }
    if (drill === questionId) setDrill(null)
    setNotice(t('map.deleted'))
    await load(root, () => true)
  }

  /**
   * Ask for suggestions across every read-but-untagged paper.
   *
   * Preview only: nothing is written. Each row has its own confirm button, so the
   * reader stays the one making the judgement — the same rule the automatic
   * trigger follows.
   */
  const runBatchSuggest = async (): Promise<void> => {
    if (root === '') return
    setBatchBusy(true)
    try {
      const [provider, model] = modelKey === '' ? [undefined, undefined] : modelKey.split('\u0000')
      const result = await new ReaderApi().researchSuggestBatch(root, [], {
        ...(provider !== undefined ? { provider } : {}),
        ...(model !== undefined ? { model } : {}),
      })
      if (!result.ok) { setError(result.error.message); return }
      setBatch(result.value.suggestions.map((s) => ({
        rel: s.rel,
        suggestions: s.suggestions.map((row) => ({ questionId: row.questionId, text: row.text, score: row.score })),
      })))
      if (result.value.suggestions.length === 0) setNotice(t('suggest.nothing'))
    } finally {
      setBatchBusy(false)
    }
  }

  /** Confirm one batch row: tag, then clear it from the list. */
  const acceptBatchRow = async (rel: string, questionId: string): Promise<void> => {
    if (root === '') return
    const saved = await new ReaderApi().researchMapTag(root, rel, questionId, 'borrows')
    if (!saved.ok) { setError(saved.error.message); return }
    setBatch((rows) => rows.filter((row) => row.rel !== rel))
    setNotice(fill(t('suggest.accepted'), { q: map?.questions.find((q) => q.id === questionId)?.text ?? '' }))
    await load(root, () => true)
  }

  /** Run the AI tagger and poll its job until it settles. */
  const runAiTag = async (): Promise<void> => {
    if (root === '' || modelKey === '') {
      setNotice(t('map.aiTagNeedModel'))
      return
    }
    const [provider, model] = modelKey.split('\u0000')
    const started = await new ReaderApi().researchTaggingStart(root, provider, model)
    if (!started.ok) {
      setError(started.error.message)
      return
    }
    let job = started.value.job
    setTagJob({ id: job.id, done: job.done, total: job.total, status: job.status })
    // The run is detached on the host; polling is enough for a seconds-long job
    // and avoids a second SSE plumbing path just for progress dots.
    while (job.status === 'running') {
      await new Promise((resolve) => setTimeout(resolve, 700))
      const listed = await new ReaderApi().researchTaggingJobs(root)
      if (!listed.ok) break
      const fresh = listed.value.jobs.find((item) => item.id === job.id)
      if (fresh === undefined) break
      job = fresh
      setTagJob({ id: job.id, done: job.done, total: job.total, status: job.status })
    }
    setTagJob(null)
    setNotice(job.status === 'done'
      ? fill(t('map.aiTagDone'), { tagged: job.tagged, skipped: job.skipped })
      : job.status === 'failed' ? `${t('map.aiTagFailed')}: ${job.error ?? ''}` : null)
    await load(root, () => true)
  }

  /** Stop the running tagging job (the only path that aborts it). */
  const stopAiTag = async (): Promise<void> => {
    if (root === '' || tagJob === null) return
    await new ReaderApi().researchTaggingStop(root, tagJob.id)
    // The polling loop observes the terminal state and clears the button itself.
  }

  const writeReport = async (): Promise<void> => {
    if (root === '') return
    const result = await new ReaderApi().researchMapReport(root)
    if (!result.ok) {
      setError(`${t('map.reportFailed')}: ${result.error.message}`)
      return
    }
    setNotice(fill(t('map.reportDone'), { file: result.value.file }))
  }

  return (
    <div className={css.aiOverlay} data-ai-overlay="" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose() }}>
      <div
        className={`${css.aiDialog} ${dialogSizing.fullscreen ? css.aiDialogFullscreen : ''} ${css.mapDialog}`}
        ref={dialogSizing.dialogRef}
        style={dialogSizing.dialogStyle}
      >
        <div className={css.aiDialogHeader} {...dialogSizing.headerDragProps}>
          <span className={css.aiTitle} title={t('map.titleHint')}>{t('map.title')}</span>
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

        <div className={css.mapBody}>
          {error !== null && <div className={css.mapError}>{error}</div>}
          {notice !== null && <div className={css.mapNotice}>{notice}</div>}
          {totals !== null && (
            <div className={css.kbStats}>
              {fill(t('map.totalMs'), { n: minutes(totals.totalMs) })} · {fill(t('map.untagged'), { n: untagged.length })}
            </div>
          )}

          {map !== null && questions.length === 0 && (
            <div className={css.notesEmpty}>{t('map.empty')}</div>
          )}
          {map !== null && questions.length > 0 && totals !== null && totals.totalMs === 0 && (
            <div className={css.notesEmpty}>{t('map.noReadtime')}</div>
          )}

          {/* ── Timeline: weekly minutes per anchor ─────────────────────── */}
          {timeline !== null && questions.length > 0 && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.timeline')}
                <span className={css.statsSub}>{t('map.timelineHint')}</span>
              </div>
              <div className={css.mapTimeline}>
                {timeline.rows.map((row, rowIndex) => (
                  <div key={row.anchor.id} className={css.mapTimelineRow}>
                    <span className={css.mapAnchorLabel} title={row.anchor.label}>
                      {row.anchor.label}
                    </span>
                    <span className={css.mapBars}>
                      {row.buckets.map((ms, index) => {
                        const ratio = chartMax > 0 ? ms / chartMax : 0
                        return (
                          <span
                            key={index}
                            className={css.mapBarSlot}
                            title={`${timeline.labels[index]} · ${minutes(ms)} min`}
                          >
                            <span
                              className={css.mapBarFill}
                              style={{
                                height: `${Math.max(ratio * 100, ms > 0 ? 4 : 0)}%`,
                                background: ANCHOR_COLORS[rowIndex % ANCHOR_COLORS.length],
                              }}
                            />
                          </span>
                        )
                      })}
                    </span>
                    <span className={css.mapAnchorTotal}>{minutes(row.totalMs)}</span>
                  </div>
                ))}
                <div className={css.mapAxisRow}>
                  <span className={css.mapAnchorLabel} />
                  <span className={css.mapBars}>
                    {timeline.labels.map((label, index) => (
                      <span key={index} className={css.mapAxisTick}>{index % 2 === 0 ? label : ''}</span>
                    ))}
                  </span>
                  <span className={css.mapAnchorTotal} />
                </div>
              </div>
            </div>
          )}

          {/* ── Leaderboard: one row per research question ──────────────── */}
          {questions.length > 0 && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.questions')}
                <span className={css.statsSub}>{t('map.colTime')} / {t('map.colPapers')} / {t('map.colSupports')} / {t('map.colIdle')}</span>
              </div>
              <table className={css.mapTable}>
                <tbody>
                  {questions.map((row) => {
                    const cooling = row.idleDays >= QUESTION_IDLE_DAYS
                    return (
                      <tr
                        key={row.questionId}
                        className={`${css.mapRow} ${drill === row.questionId ? css.mapRowActive : ''}`}
                        onClick={() => setDrill(drill === row.questionId ? null : row.questionId)}
                      >
                        <td className={css.mapQuestionCell}>
                          <span className={css.mapAnchorTag}>{anchorLabel(row.anchorId)}</span>
                          {row.text}
                        </td>
                        <td className={css.mapNum}>{minutes(row.totalMs)}</td>
                        <td className={css.mapNum}>{row.paperCount}</td>
                        <td className={css.mapNum}>{row.supportsCount}</td>
                        <td className={css.mapIdleCell}>
                          {row.idleDays === Infinity
                            ? <span className={css.mapIdle}>{t('map.idleNever')}</span>
                            : cooling
                              ? <span className={css.mapIdle}>{fill(t('map.idleDays'), { n: row.idleDays })}</span>
                              : <span className={css.mapActive}>{t('map.active')}</span>}
                        </td>
                        <td className={css.mapIdleCell}>
                          <button
                            type="button"
                            className={css.noteDelete}
                            title={t('map.mergeHint')}
                            onClick={(event) => { event.stopPropagation(); setMergeFrom(mergeFrom === row.questionId ? null : row.questionId) }}
                          >
                            {t('map.merge')}
                          </button>
                          <button
                            type="button"
                            className={css.noteDelete}
                            title={t('map.deleteQuestionHint')}
                            onClick={(event) => { event.stopPropagation(); void deleteQuestion(row.questionId) }}
                          >
                            {t('map.deleteQuestion')}
                          </button>
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* ── Merge target picker (opened from a row's 合并… button) ───── */}
          {mergeFrom !== null && map !== null && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.mergeInto')}
                <span className={css.statsSub}>{t('map.mergeHint')}</span>
              </div>
              <div className={css.mapForm}>
                <select
                  className={css.mapSelect}
                  defaultValue=""
                  onChange={(event) => { if (event.target.value !== '') void mergeQuestion(mergeFrom, event.target.value) }}
                >
                  <option value="">{t('map.pickQuestion')}</option>
                  {map.questions.filter((question) => question.id !== mergeFrom).map((question) => (
                    <option key={question.id} value={question.id}>{question.text}</option>
                  ))}
                </select>
                <button type="button" className={css.pageBtn} onClick={() => setMergeFrom(null)}>{t('map.cancel')}</button>
              </div>
            </div>
          )}

          {/* ── Drill-down: papers behind one question ─────────────────── */}
          {drilled !== null && drilled.question !== null && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.drillTitle')}
                {/* One-line legend instead of four tooltips the reader must discover
                    by hovering each badge. The "can you take something away from it"
                    distinction is the whole point of this column. */}
                <span className={css.statsSub}>{t('map.stance.col')}：{stanceLabel('supports')} ／ {stanceLabel('borrows')} ／ {stanceLabel('background')} ／ {stanceLabel('challenges')}</span>
              </div>
              {drilled.papers.length === 0 && <div className={css.notesEmpty}>{t('map.idleNever')}</div>}
              {drilled.papers.map((paper) => {
                const name = paper.rel.split('/').pop() ?? paper.rel
                return (
                  <div key={paper.rel} className={css.backlogItem}>
                    <div className={css.backlogItemMain}>
                      <span className={css.backlogItemName} title={paper.rel} onClick={() => store.openPdf(paper.rel)}>
                        {name}
                      </span>
                      <span className={css.backlogItemRel}>{paper.rel}</span>
                      <span className={css.mapStance} title={stanceHint(paper.stance)}>{stanceLabel(paper.stance)}</span>
                    </div>
                    <div className={css.backlogItemActions}>
                      <span className={css.kbStats}>{minutes(paper.totalMs)} min</span>
                      <button type="button" className={css.pageBtn} onClick={() => store.openPdf(paper.rel)}>
                        {t('map.openPaper')}
                      </button>
                    </div>
                  </div>
                )
              })}
            </div>
          )}

          {/* ── Migration: last 30d vs prior 30d ───────────────────────── */}
          {migration.length > 0 && questions.length > 0 && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.migration')}
                <span className={css.statsSub}>{t('map.migrationHint')}</span>
              </div>
              <table className={css.mapTable}>
                <thead>
                  <tr>
                    <th className={css.mapQuestionCell} />
                    <th className={css.mapNum}>{t('map.previous')}</th>
                    <th className={css.mapNum}>{t('map.recent')}</th>
                    <th className={css.mapNum}>{t('map.delta')}</th>
                  </tr>
                </thead>
                <tbody>
                  {migration.map((row) => (
                    <tr key={row.anchor.id} className={css.mapRow}>
                      <td className={css.mapQuestionCell}>{row.anchor.label}</td>
                      <td className={css.mapNum}>{minutes(row.previousMs)}</td>
                      <td className={css.mapNum}>{minutes(row.recentMs)}</td>
                      <td className={`${css.mapNum} ${row.deltaMs > 0 ? css.mapUp : row.deltaMs < 0 ? css.mapDown : ''}`}>
                        {row.deltaMs === 0 ? '—' : `${row.deltaMs > 0 ? '↑' : '↓'} ${minutes(Math.abs(row.deltaMs))}`}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* ── Batch suggestions (preview; each row confirmed by hand) ─── */}
          {batch.length > 0 && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('suggest.batch')}
                <span className={css.statsSub}>{t('suggest.askNowHint')}</span>
              </div>
              {batch.map((row) => (
                <div key={row.rel} className={css.backlogItem}>
                  <div className={css.backlogItemMain}>
                    <span className={css.backlogItemName} title={row.rel}>
                      {(row.rel.split('/').pop() ?? row.rel).replace(/\.pdf$/i, '')}
                    </span>
                  </div>
                  <div className={css.backlogItemActions}>
                    {row.suggestions.slice(0, 2).map((s) => (
                      <button
                        key={s.questionId}
                        type="button"
                        className={css.pageBtn}
                        title={`${Math.round(s.score * 100)}`}
                        onClick={() => void acceptBatchRow(row.rel, s.questionId)}
                      >
                        {s.text}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* ── Manual tagging: link a read paper to a question ────────── */}
          {map !== null && (
            <div className={css.statsSection}>
              <div className={css.statsSectionTitle}>
                {t('map.untaggedPapers')}
                <span className={css.statsSub}>{t('map.untaggedHint')}</span>
              </div>
              <div className={css.mapForm}>
                <select className={css.mapSelect} value={tagRel} onChange={(event) => setTagRel(event.target.value)}>
                  <option value="">{t('map.pickPaper')}</option>
                  {untagged.map((rel) => (
                    <option key={rel} value={rel}>{rel.split('/').pop() ?? rel}</option>
                  ))}
                </select>
                <select className={css.mapSelect} value={tagQuestion} onChange={(event) => setTagQuestion(event.target.value)}>
                  <option value="">{t('map.pickQuestion')}</option>
                  {map.questions.map((question) => (
                    <option key={question.id} value={question.id}>{question.text}</option>
                  ))}
                </select>
                <select
                  className={css.mapSelect}
                  value={tagStance}
                  title={stanceHint(tagStance)}
                  onChange={(event) => setTagStance(event.target.value as ResearchStance)}
                >
                  <option value="supports">{stanceLabel('supports')}</option>
                  <option value="borrows">{stanceLabel('borrows')}</option>
                  <option value="background">{stanceLabel('background')}</option>
                  <option value="challenges">{stanceLabel('challenges')}</option>
                </select>
                <button
                  type="button"
                  className={css.pageBtn}
                  disabled={tagRel === '' || tagQuestion === ''}
                  onClick={() => void submitTag()}
                >
                  {t('map.tagSubmit')}
                </button>
              </div>

              <div className={css.mapForm}>
                <select className={css.mapSelect} value={newAnchor} onChange={(event) => setNewAnchor(event.target.value)}>
                  {map.anchors.map((anchor) => (
                    <option key={anchor.id} value={anchor.id}>{anchor.label}</option>
                  ))}
                </select>
                <input
                  className={css.mapInput}
                  value={newQuestion}
                  placeholder={t('map.addQuestionHint')}
                  onChange={(event) => setNewQuestion(event.target.value)}
                />
                <button type="button" className={css.pageBtn} onClick={() => void submitQuestion()}>
                  {t('map.addQuestion')}
                </button>
              </div>

              {/* ── AI tagging + weekly report ─────────────────────────── */}
              <div className={css.mapForm}>
                {models.length > 0 && (
                  <select className={css.mapSelect} value={modelKey} onChange={(event) => setModelKey(event.target.value)}>
                    {models.map((model) => (
                      <option key={`${model.provider}\u0000${model.id}`} value={`${model.provider}\u0000${model.id}`}>
                        {model.provider} / {model.name ?? model.id}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  className={css.pageBtn}
                  title={tagJob !== null ? t('map.aiTagStop') : t('map.aiTagHint')}
                  disabled={tagJob === null && (untagged.length === 0 || map.questions.length === 0)}
                  onClick={() => { if (tagJob !== null) void stopAiTag(); else void runAiTag() }}
                >
                  {tagJob !== null
                    ? `${fill(t('map.aiTagRunning'), { done: tagJob.done, total: tagJob.total })} · ${t('map.aiTagStop')}`
                    : t('map.aiTag')}
                </button>
                <button
                  type="button"
                  className={css.pageBtn}
                  title={t('suggest.batchHint')}
                  disabled={batchBusy || untagged.length === 0 || map.questions.length === 0}
                  onClick={() => void runBatchSuggest()}
                >
                  {batchBusy ? t('suggest.batch') + '…' : t('suggest.batch')}
                </button>
                <button type="button" className={css.pageBtn} title={t('map.reportHint')} onClick={() => void writeReport()}>
                  {t('map.report')}
                </button>
              </div>
            </div>
          )}
        </div>
        <div className={css.aiResize} {...dialogSizing.resizeHandleProps} />
      </div>
    </div>
  )
}
