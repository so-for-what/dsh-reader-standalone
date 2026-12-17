/**
 * The reader's bridge to a notification plugin.
 *
 * Two things are pinned: the *content* rules (a stopped run is silent because
 * the user pressed stop; a failed run is an error, not a success; a download
 * batch reports saved-versus-skipped) and the *containment* rule — a throwing
 * observer must never turn a finished run into a failed one.
 *
 * The bridge is deliberately structural: the reader emits one event and knows
 * nothing about who listens, so a deployment with no notifier must behave
 * exactly as before.
 * @module dsh-reader/tests/notify
 */

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createRecommendJob, type RecommendJob } from '../src/core/recommend-jobs.ts'
import { RecommendJobService } from '../src/host/recommend-jobs.ts'
import { describeSettledRun } from '../src/host/notify.ts'
import type { RecommendConfig, RecommendPick, RecommendPickResult, RecommendRoundResult } from '../src/core/types.ts'
import type { RecommendService } from '../src/host/recommend.ts'

const CONFIG: RecommendConfig = {
  query: '触觉表征学习',
  sources: ['arxiv'],
  categories: ['cs.RO'],
  timeWindowDays: 90,
  showCount: 12,
  autoTranslate: false,
}

/** A job in whatever state the case needs. */
function job(overrides: Partial<RecommendJob> = {}): RecommendJob {
  return { ...createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: '触觉表征学习' }, 0), ...overrides }
}

/** One finished round result carrying `count` candidates. */
function result(count: number): RecommendRoundResult {
  return {
    query: CONFIG.query,
    phrases: ['tactile representation'],
    scanned: 40,
    droppedLowScore: 3,
    failedSources: [],
    rounds: 1,
    candidates: Array.from({ length: count }, (_unused, index) => ({
      id: `2607.${index}`,
      source: 'arxiv',
      title: `Paper ${index}`,
      authors: 'A',
      published: '2026',
      url: 'u',
      pdfUrl: 'p',
      reason: 'r',
      score: 80,
    })),
  }
}

describe('describeSettledRun: searches', () => {
  it('reports how many candidates passed the gate', () => {
    const payload = describeSettledRun(job({ status: 'done', result: result(7) }))
    expect(payload).toMatchObject({ kind: 'reader-find-done', title: '找文章完成', tone: 'success' })
    expect(payload?.body).toContain('7')
    expect(payload?.body).toContain('触觉表征学习')
  })

  it('warns rather than celebrates when nothing passed', () => {
    const payload = describeSettledRun(job({ status: 'done', result: result(0) }))
    expect(payload?.tone).toBe('warning')
    expect(payload?.body).toContain('没有过线候选')
  })

  it('reports a failure with its message', () => {
    const payload = describeSettledRun(job({ status: 'error', error: '网关 503' }))
    expect(payload).toMatchObject({ title: '找文章失败', tone: 'error', body: '网关 503' })
  })

  it('stays silent for a run the user stopped', () => {
    expect(describeSettledRun(job({ status: 'stopped' }))).toBeUndefined()
  })

  it('survives a finished run with no result payload', () => {
    const payload = describeSettledRun(job({ status: 'done', result: null }))
    expect(payload).toMatchObject({ tone: 'success' })
    expect(payload?.body).toContain('触觉表征学习')
  })

  it('falls back to a generic label for an empty query', () => {
    expect(describeSettledRun(job({ status: 'done', query: '', result: null }))?.body).toContain('找文章')
  })
})

describe('describeSettledRun: downloads', () => {
  /** One download outcome. */
  const outcome = (id: string, saved: boolean) => ({ id, downloadedPath: saved ? `tmp/${id}.pdf` : null, skippedReason: saved ? null : 'exists' })

  it('reports how many landed in the library', () => {
    const payload = describeSettledRun(job({
      kind: 'download',
      status: 'done',
      events: [
        { seq: 1, kind: 'item', item: outcome('a', true) },
        { seq: 2, kind: 'item', item: outcome('b', true) },
      ],
    }))
    expect(payload).toMatchObject({ title: '论文下载完成', tone: 'success' })
    expect(payload?.body).toContain('2 篇已入库')
  })

  it('mentions skipped papers alongside saved ones', () => {
    const payload = describeSettledRun(job({
      kind: 'download',
      status: 'done',
      events: [
        { seq: 1, kind: 'item', item: outcome('a', true) },
        { seq: 2, kind: 'item', item: outcome('b', false) },
      ],
    }))
    expect(payload?.body).toContain('1 篇已入库')
    expect(payload?.body).toContain('1 篇跳过')
    expect(payload?.tone).toBe('success')
  })

  it('warns when every paper was skipped', () => {
    const payload = describeSettledRun(job({
      kind: 'download',
      status: 'done',
      events: [{ seq: 1, kind: 'item', item: outcome('a', false) }],
    }))
    expect(payload?.tone).toBe('warning')
  })

  it('reports a failed batch', () => {
    const payload = describeSettledRun(job({ kind: 'download', status: 'error', error: '磁盘满' }))
    expect(payload).toMatchObject({ title: '论文下载失败', tone: 'error', body: '磁盘满' })
  })

  it('stays silent when a batch produced no outcome at all', () => {
    expect(describeSettledRun(job({ kind: 'download', status: 'done', events: [] }))).toBeUndefined()
  })

  it('stays silent for a batch the user stopped', () => {
    expect(describeSettledRun(job({ kind: 'download', status: 'stopped', events: [] }))).toBeUndefined()
  })
})

const tmpDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

/** A `RecommendService` stand-in the test drives by hand. */
function fakeRecommend(behaviour?: () => Promise<RecommendRoundResult>) {
  return {
    recommend: async (): Promise<RecommendRoundResult> => behaviour === undefined ? result(3) : await behaviour(),
    downloadOne: async (_cwd: string, pick: RecommendPick): Promise<RecommendPickResult> =>
      ({ id: pick.id, downloadedPath: `tmp/${pick.id}.pdf`, skippedReason: null }),
  } as unknown as RecommendService
}

/** A registry writing to a throwaway dir, with a settlement observer attached. */
async function tempJobs(recommend: RecommendService, onSettled: (job: RecommendJob) => void) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-notify-'))
  tmpDirs.push(dir)
  return new RecommendJobService(recommend, dir, onSettled)
}

const start = (jobs: RecommendJobService) => jobs.startSearch({
  cwd: '/ws',
  sessionId: 's1',
  config: CONFIG,
  provider: 'ustc',
  model: 'deepseek-flash',
})

describe('settlement observer', () => {
  it('fires once when a search settles', async () => {
    const settled: RecommendJob[] = []
    const jobs = await tempJobs(fakeRecommend(), (done) => { settled.push(done) })
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    expect(settled).toHaveLength(1)
    expect(settled[0]?.status).toBe('done')
    expect(describeSettledRun(settled[0]!)?.title).toBe('找文章完成')
  })

  it('does not fire for intermediate progress', async () => {
    const settled: RecommendJob[] = []
    const recommend = {
      recommend: async (_cwd: string, _config: RecommendConfig, options: { onProgress?: (frame: { stage: string; message: string }) => void }) => {
        options.onProgress?.({ stage: 'fetch', message: '抓取中' })
        options.onProgress?.({ stage: 'rank', message: '打分中' })
        return result(2)
      },
      downloadOne: async () => ({ id: 'a', downloadedPath: null, skippedReason: null }),
    } as unknown as RecommendService
    const jobs = await tempJobs(recommend, (done) => { settled.push(done) })
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    expect(settled).toHaveLength(1)
  })

  it('reports a failed search as an error notification', async () => {
    const settled: RecommendJob[] = []
    const jobs = await tempJobs(fakeRecommend(async () => { throw new Error('boom') }), (done) => { settled.push(done) })
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('error') })
    expect(describeSettledRun(settled[0]!)?.tone).toBe('error')
  })

  it('contains an observer that throws', async () => {
    const jobs = await tempJobs(fakeRecommend(), () => { throw new Error('notifier exploded') })
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    // The run finished normally; only the announcement was lost.
    expect(jobs.get(started.job.id)?.result?.candidates.length).toBeGreaterThan(0)
  })

  it('works with no observer composed at all', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-notify-'))
    tmpDirs.push(dir)
    const jobs = new RecommendJobService(fakeRecommend(), dir)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
  })
})
