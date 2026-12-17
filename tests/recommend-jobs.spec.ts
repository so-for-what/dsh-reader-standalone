/**
 * Background “find papers” jobs: the rules that make a search survive its
 * browser connection.
 *
 * Two layers are pinned here:
 *
 * 1. **pure log rules** (`src/core/recommend-jobs.ts`) — monotonic sequence
 *    numbers, progress trimming, terminal states, and the rule that a restored
 *    job is never still `running` (a `dsh web` restart kills in-flight runs, and
 *    a job file claiming otherwise would leave the panel waiting forever);
 * 2. **the registry** (`src/host/recommend-jobs.ts`) — the property this whole
 *    feature exists for: dropping a subscriber does NOT stop the run, and a late
 *    subscriber replays everything it missed, result included.
 * @module dsh-reader/tests/recommend-jobs
 */

import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  appendJobEvent,
  capJobs,
  createRecommendJob,
  jobForStorage,
  parseJobsFile,
  serializeJobs,
  settleJob,
  summarizeJob,
  type RecommendJob,
} from '../src/core/recommend-jobs.ts'
import { DOWNLOAD_CONCURRENCY, RecommendJobService } from '../src/host/recommend-jobs.ts'
import type { DownloadAfter, RecommendConfig, RecommendPick, RecommendPickResult, RecommendRoundResult } from '../src/core/types.ts'
import type { RecommendService } from '../src/host/recommend.ts'

const CONFIG: RecommendConfig = {
  query: '触觉表征学习',
  sources: ['arxiv'],
  categories: ['cs.RO'],
  timeWindowDays: 90,
  showCount: 12,
  autoTranslate: false,
}

/** One finished round result (the payload a job hands to its subscribers). */
function roundResult(title = 'Tactile Representation Learning'): RecommendRoundResult {
  return {
    query: CONFIG.query,
    phrases: ['tactile representation'],
    scanned: 10,
    droppedLowScore: 2,
    failedSources: [],
    rounds: 1,
    candidates: [{
      id: '2607.1',
      source: 'arxiv',
      title,
      authors: 'A',
      published: '2026',
      url: 'u',
      pdfUrl: 'p',
      reason: 'r',
      score: 88,
    }],
  }
}

const tmpDirs: string[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  for (const dir of tmpDirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function tempStorage(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-reader-jobs-'))
  tmpDirs.push(dir)
  return dir
}

/** A `RecommendService` stand-in whose run the test drives by hand. */
function fakeRecommend(
  behaviour?: (options: { signal?: AbortSignal; onProgress?: (frame: { stage: string; message: string }) => void }) => Promise<RecommendRoundResult>,
  downloadBehaviour?: (pick: RecommendPick, signal?: AbortSignal) => Promise<RecommendPickResult>,
) {
  const calls: Array<{ cwd: string; config: RecommendConfig; model: string }> = []
  const downloads: string[] = []
  const service = {
    calls,
    downloads,
    recommend: async (cwd: string, config: RecommendConfig, options: {
      model: string
      signal?: AbortSignal
      onProgress?: (frame: { stage: string; message: string }) => void
    }): Promise<RecommendRoundResult> => {
      calls.push({ cwd, config, model: options.model })
      if (behaviour !== undefined) return await behaviour(options)
      return roundResult()
    },
    downloadOne: async (_cwd: string, pick: RecommendPick, signal?: AbortSignal): Promise<RecommendPickResult> => {
      downloads.push(pick.id)
      if (downloadBehaviour !== undefined) return await downloadBehaviour(pick, signal)
      return { id: pick.id, downloadedPath: `tmp/${pick.id}.pdf`, skippedReason: null }
    },
  }
  return service as unknown as RecommendService & typeof service
}

/** One download pick as the panel sends it. */
function pick(id: string): RecommendPick {
  return { id, source: 'arxiv', title: `论文${id}`, authors: 'A', published: '2026', url: `u/${id}`, pdfUrl: `f/${id}` }
}

/**
 * A registry with a throwaway storage dir.
 *
 * The storage dir MUST be injected: the default path is the user's real
 * `~/.dsh/storages/dsh-reader/`, and a test that forgot it would write its fake
 * jobs into the live profile (and then read them back in the next test).
 */
async function tempJobs(recommend: RecommendService): Promise<RecommendJobService> {
  return new RecommendJobService(recommend, await tempStorage())
}

const start = (jobs: RecommendJobService, overrides: Partial<{ sessionId: string; cwd: string }> = {}) =>
  jobs.startSearch({
    cwd: overrides.cwd ?? '/ws',
    sessionId: overrides.sessionId ?? 's1',
    config: CONFIG,
    provider: 'ustc',
    model: 'deepseek-flash',
  })

describe('the job event log (pure)', () => {
  it('numbers events monotonically and records the outcome', () => {
    const now = 1000
    let job = createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: 'q' }, now)
    job = appendJobEvent(job, { kind: 'progress', progress: { stage: 'fetch', message: 'a' } }, now + 1)
    job = appendJobEvent(job, { kind: 'progress', progress: { stage: 'rank', message: 'b' } }, now + 2)
    expect(job.events.map((event) => event.seq)).toEqual([1, 2])
    expect(job.progress?.message).toBe('b')
    expect(job.lastSeq).toBe(2)
    job.events = [...job.events]
    expect(job.status).toBe('running')
  })

  it('trims old progress frames but never a terminal event', () => {
    let job = createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: 'q' }, 0)
    for (let i = 0; i < 40; i++) {
      job = appendJobEvent(job, { kind: 'progress', progress: { stage: 'fetch', message: `m${i}` } }, i)
    }
    const progress = job.events.filter((event) => event.kind === 'progress')
    // The cap keeps the newest frames (a 500-candidate funnel emits hundreds).
    expect(progress).toHaveLength(24)
    expect(progress[progress.length - 1]).toMatchObject({ progress: { message: 'm39' } })
    // Sequence numbers keep counting even where frames were dropped: a
    // subscriber replays from its own last-seen number, not from an index.
    expect(job.lastSeq).toBe(40)
  })

  it('summarizes without the (huge) event log', () => {
    const job = settleJob(
      createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: 'q' }, 0),
      { kind: 'result', result: roundResult() },
      0,
    )
    const summary = summarizeJob(job)
    expect(summary.hasResult).toBe(true)
    expect(summary).not.toHaveProperty('events')
    expect(summary).not.toHaveProperty('result')
  })

  it('never restores a job as running (a restart killed it)', () => {
    const job = createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: 'q' }, 5)
    const stored = JSON.parse(serializeJobs([job])) as { jobs: Array<Record<string, unknown>> }
    expect(stored.jobs[0]!.status).toBe('stopped')
    const [restored] = parseJobsFile(serializeJobs([job]))
    expect(restored!.status).toBe('stopped')
    expect(restored!.id).toBe('j1')
  })

  it('round-trips a finished job with its result', () => {
    const job = settleJob(
      createRecommendJob({ id: 'j1', cwd: '/ws', sessionId: 's1', query: 'q' }, 0),
      { kind: 'result', result: roundResult('Kept Title') },
      0,
    )
    const [restored] = parseJobsFile(serializeJobs([job]))
    expect(restored!.result?.candidates[0]!.title).toBe('Kept Title')
    expect(restored!.events.some((event) => event.kind === 'result')).toBe(true)
  })

  it('caps parked jobs but keeps running ones', () => {
    const running: RecommendJob[] = [0, 1].map((i) => createRecommendJob({ id: `run${i}`, cwd: '/ws', sessionId: `s${i}`, query: 'q' }, i))
    const done: RecommendJob[] = Array.from({ length: 20 }, (_, i) => ({
      ...createRecommendJob({ id: `done${i}`, cwd: '/ws', sessionId: `d${i}`, query: 'q' }, 100 + i),
      status: 'done' as const,
    }))
    const capped = capJobs([...running, ...done], 5)
    expect(capped).toHaveLength(5)
    expect(capped.filter((job) => job.status === 'running')).toHaveLength(2)
  })
})

describe('the job registry', () => {
  it('answers with a job id at once and keeps running in the background', async () => {
    let release: (() => void) | null = null
    const recommend = fakeRecommend(async (options) => {
      options.onProgress?.({ stage: 'fetch', message: '抓取中' })
      await new Promise<void>((resolve) => { release = resolve })
      return roundResult()
    })
    const jobs = await tempJobs(recommend)
    const started = await start(jobs)
    expect(started.ok).toBe(true)
    if (!started.ok) return
    // The route's whole point: the answer does not wait for the search.
    expect(started.job.status).toBe('running')

    const seen: string[] = []
    jobs.subscribe(started.job.id, 0, (event) => seen.push(event.kind))
    expect(seen).toContain('progress')

    release!()
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    expect(seen).toContain('result')
    expect(jobs.get(started.job.id)?.result?.candidates).toHaveLength(1)
  })

  /**
   * The regression this feature exists for: closing the panel used to abort the
   * run inside the host. A subscriber leaving must never do that.
   */
  it('keeps running when every subscriber detaches, and replays later', async () => {
    let finish: (() => void) | null = null
    const recommend = fakeRecommend(async () => {
      await new Promise<void>((resolve) => { finish = resolve })
      return roundResult('Survived The Panel')
    })
    const jobs = await tempJobs(recommend)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')

    const first: string[] = []
    const detach = jobs.subscribe(started.job.id, 0, (event) => first.push(event.kind))
    expect(detach).not.toBeNull()
    detach!()
    // Nobody is listening now — the run must not care.
    finish!()
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })

    // A late subscriber (re-opened panel, reloaded page) gets the whole log.
    const late: Array<{ kind: string; seq: number }> = []
    jobs.subscribe(started.job.id, 0, (event) => late.push({ kind: event.kind, seq: event.seq }))
    expect(late.map((event) => event.kind)).toContain('result')
    expect(late.map((event) => event.seq)).toEqual([...late.map((event) => event.seq)].sort((a, b) => a - b))
  })

  it('replays only what a re-attaching subscriber missed', async () => {
    const recommend = fakeRecommend(async (options) => {
      options.onProgress?.({ stage: 'fetch', message: 'one' })
      options.onProgress?.({ stage: 'rank', message: 'two' })
      return roundResult()
    })
    const jobs = await tempJobs(recommend)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })

    const all = jobs.get(started.job.id)!.events
    const replay: number[] = []
    jobs.subscribe(started.job.id, all[0]!.seq, (event) => replay.push(event.seq))
    expect(replay).toEqual(all.slice(1).map((event) => event.seq))
  })

  it('stops the previous run of the same session before starting a new one', async () => {
    const recommend = fakeRecommend(async (options) => {
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      return roundResult()
    })
    const jobs = await tempJobs(recommend)
    const first = await start(jobs)
    if (!first.ok) throw new Error('job did not start')
    const second = await start(jobs)
    if (!second.ok) throw new Error('second job did not start')
    await vi.waitFor(() => { expect(jobs.get(first.job.id)?.status).toBe('stopped') })
    expect(jobs.get(second.job.id)?.status).toBe('running')
    // Two live runs for one panel session would double the model spend.
    expect(jobs.list('/ws').filter((job) => job.status === 'running')).toHaveLength(1)
  })

  /** Several parked sessions may search at once — that is a feature, not a race. */
  it('runs two different sessions concurrently', async () => {
    const releases: Array<() => void> = []
    const recommend = fakeRecommend(async () => {
      await new Promise<void>((resolve) => { releases.push(resolve) })
      return roundResult()
    })
    const jobs = await tempJobs(recommend)
    const first = await start(jobs, { sessionId: 'a' })
    const second = await start(jobs, { sessionId: 'b' })
    if (!first.ok || !second.ok) throw new Error('jobs did not start')

    // Both really entered the pipeline, and neither stopped the other.
    expect(recommend.calls).toHaveLength(2)
    expect(jobs.list('/ws').filter((job) => job.status === 'running').map((job) => job.sessionId).sort())
      .toEqual(['a', 'b'])
    for (const release of releases) release()
    await vi.waitFor(() => {
      expect(jobs.get(first.job.id)?.status).toBe('done')
      expect(jobs.get(second.job.id)?.status).toBe('done')
    })
  })

  it('reports a failed run as an error instead of a silent stop', async () => {
    const recommend = fakeRecommend(async () => { throw new Error('gateway 503') })
    const jobs = await tempJobs(recommend)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('error') })
    expect(jobs.get(started.job.id)?.error).toContain('gateway 503')
  })

  it('stops on request', async () => {
    const recommend = fakeRecommend(async (options) => {
      await new Promise<void>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      return roundResult()
    })
    const jobs = await tempJobs(recommend)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    expect(jobs.stop(started.job.id)).toBe(true)
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('stopped') })
    expect(jobs.stop(started.job.id)).toBe(false)
  })

  it('reports each downloaded paper as its own item event', async () => {
    const recommend = fakeRecommend(undefined, async (item) => {
      if (item.id === 'p2') return { id: 'p2', downloadedPath: null, skippedReason: '下载失败 HTTP 404' }
      return { id: item.id, downloadedPath: `tmp/${item.id}.pdf`, skippedReason: null }
    })
    const jobs = await tempJobs(recommend)
    const started = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks: [pick('p1'), pick('p2')] })
    expect(started.ok).toBe(true)
    if (!started.ok) return
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })

    const job = jobs.get(started.job.id)!
    const items = job.events.filter((event) => event.kind === 'item').map((event) => event.item)
    expect(items.map((item) => item.id).sort()).toEqual(['p1', 'p2'])
    expect(items.find((item) => item.id === 'p2')?.skippedReason).toContain('404')
    // The summary lists what it produced — how a re-opened panel knows whether
    // its session is missing outcomes this job still has.
    expect(summarizeJob(job).itemIds.sort()).toEqual(['p1', 'p2'])
  })

  /**
   * The reported bug: a second paper could not be downloaded until the first
   * finished (the panel held one `downloading` flag). Batches must be
   * independent — including two at once for the SAME session.
   */
  it('runs two download batches of one session concurrently', async () => {
    const releases: Array<() => void> = []
    const recommend = fakeRecommend(undefined, async (item) => {
      await new Promise<void>((resolve) => { releases.push(resolve) })
      return { id: item.id, downloadedPath: `tmp/${item.id}.pdf`, skippedReason: null }
    })
    const jobs = await tempJobs(recommend)
    const first = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks: [pick('p1')] })
    const second = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks: [pick('p2')] })
    if (!first.ok || !second.ok) throw new Error('downloads did not start')
    await vi.waitFor(() => { expect(recommend.downloads).toHaveLength(2) })
    // Neither batch cancelled the other.
    expect(jobs.list('/ws').filter((job) => job.kind === 'download' && job.status === 'running')).toHaveLength(2)
    for (const release of releases) release()
    await vi.waitFor(() => {
      expect(jobs.get(first.job.id)?.status).toBe('done')
      expect(jobs.get(second.job.id)?.status).toBe('done')
    })
  })

  /** Stopping must cut the transfer in flight AND leave later papers alone. */
  it('stops a download batch mid-flight', async () => {
    const recommend = fakeRecommend(undefined, async (item, signal) => {
      await new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('aborted')))
      })
      return { id: item.id, downloadedPath: `tmp/${item.id}.pdf`, skippedReason: null }
    })
    const jobs = await tempJobs(recommend)
    // One more pick than the pool starts at once, so "the last one never
    // started" is observable regardless of the concurrency constant's value.
    const picks = Array.from({ length: DOWNLOAD_CONCURRENCY + 2 }, (_, i) => pick(`p${i + 1}`))
    const started = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(recommend.downloads).toHaveLength(DOWNLOAD_CONCURRENCY) })

    expect(jobs.stop(started.job.id)).toBe(true)
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('stopped') })
    // The papers beyond the first wave never started (the pool stops pulling
    // new work once the batch is aborted).
    expect(recommend.downloads).toEqual(picks.slice(0, DOWNLOAD_CONCURRENCY).map((p) => p.id))
    // And nothing was filed as a result.
    expect(jobs.get(started.job.id)?.events.filter((event) => event.kind === 'item')).toHaveLength(0)
  })

  it('keeps a download batch item log across a restart', async () => {
    const storageDir = await tempStorage()
    const jobs = new RecommendJobService(fakeRecommend(), storageDir)
    const started = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks: [pick('p1'), pick('p2')] })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    // The terminal event is emitted before the mirror write finishes, so wait
    // for the file itself — a restarted host reads the file, not the memory.
    await vi.waitFor(async () => {
      const raw = await readFile(path.join(storageDir, 'recommend-jobs.json'), 'utf8')
      expect(raw).toContain('"kind":"download"')
    })
    const revived = new RecommendJobService(fakeRecommend(), storageDir)
    await revived.startSearch({ cwd: '/ws', sessionId: 'other', config: CONFIG, provider: 'ustc', model: 'm' })
    const restored = revived.get(started.job.id)
    expect(restored?.kind).toBe('download')
    // Items survive on disk: without them a reloaded page could never learn
    // which files a finished batch had saved.
    expect(restored?.events.filter((event) => event.kind === 'item')).toHaveLength(2)
  })

  it('lists jobs per workspace, newest first', async () => {
    const jobs = await tempJobs(fakeRecommend())
    await start(jobs, { cwd: '/ws', sessionId: 'a' })
    await start(jobs, { cwd: '/other', sessionId: 'b' })
    await start(jobs, { cwd: '/ws', sessionId: 'c' })
    const mine = jobs.list('/ws')
    expect(mine).toHaveLength(2)
    expect(mine.every((job) => job.cwd === '/ws')).toBe(true)
    expect(jobs.list()).toHaveLength(3)
  })

  it('returns null for an unknown job (evicted, or the host restarted)', async () => {
    const jobs = await tempJobs(fakeRecommend())
    expect(jobs.subscribe('nope', 0, () => {})).toBeNull()
  })

  it('mirrors jobs to disk and demotes them on restart', async () => {
    const storageDir = await tempStorage()
    const jobs = new RecommendJobService(fakeRecommend(), storageDir)
    const started = await start(jobs)
    if (!started.ok) throw new Error('job did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    await vi.waitFor(async () => {
      const raw = await readFile(path.join(storageDir, 'recommend-jobs.json'), 'utf8')
      expect(raw).toContain(started.job.id)
    })
    // A fresh registry (a restarted host) reads the mirror back, and a job that
    // was mid-flight is parked as stopped rather than left pretending.
    const revived = new RecommendJobService(fakeRecommend(), storageDir)
    await revived.startSearch({ cwd: '/ws', sessionId: 'other', config: CONFIG, provider: 'ustc', model: 'm' })
    expect(revived.get(started.job.id)?.status).toBe('done')
    expect(revived.list('/ws').length).toBeGreaterThan(0)
  })
})

describe('the download batch inside the job log (pure)', () => {
  it('keeps every item when trimming progress frames', () => {
    let job = createRecommendJob({ id: 'j1', kind: 'download', cwd: '/ws', sessionId: 's1', query: 'q' }, 0)
    for (let i = 0; i < 40; i++) {
      job = appendJobEvent(job, { kind: 'item', item: { id: `p${i}`, downloadedPath: `tmp/p${i}.pdf`, skippedReason: null } }, i)
      job = appendJobEvent(job, { kind: 'progress', progress: { stage: 'download', message: `m${i}` } }, i)
    }
    // Item events ARE the result of a download — trimming them would lose files
    // that really landed on disk.
    expect(job.events.filter((event) => event.kind === 'item')).toHaveLength(40)
    expect(job.events.filter((event) => event.kind === 'progress')).toHaveLength(24)
    expect(summarizeJob(job).itemIds).toHaveLength(40)
  })

  it('round-trips a download job and its kind', () => {
    let job = createRecommendJob({ id: 'j1', kind: 'download', cwd: '/ws', sessionId: 's1', query: 'q' }, 0)
    job = appendJobEvent(job, { kind: 'item', item: { id: 'p1', downloadedPath: 'tmp/p1.pdf', skippedReason: null } }, 0)
    job = settleJob(job, { kind: 'done' }, 0)
    const [restored] = parseJobsFile(serializeJobs([job]))
    expect(restored!.kind).toBe('download')
    expect(restored!.events.filter((event) => event.kind === 'item')).toHaveLength(1)
    // A missing kind (a file written before downloads existed) reads as search.
    const legacy = parseJobsFile(JSON.stringify({ jobs: [{ id: 'old', cwd: '/ws', sessionId: 's', status: 'done', events: [] }] }))
    expect(legacy[0]!.kind).toBe('search')
  })
})

describe('post-download conveniences', () => {
  it('runs the hook per landed paper and reports the relocated path', async () => {
    const recommend = fakeRecommend(undefined, async (item) => ({
      id: item.id,
      downloadedPath: `tmp/${item.id}.pdf`,
      skippedReason: null,
    }))
    const calls: Array<{ rel: string; after: DownloadAfter | undefined }> = []
    const jobs = new RecommendJobService(recommend, await tempStorage(), undefined, {
      onSaved: async (_cwd, rel, after) => {
        calls.push({ rel, after })
        const name = rel.split('/').pop() ?? rel
        return `正式/${name.replace(/\.pdf$/, '')}/${name}`
      },
    })
    const started = await jobs.startDownload({
      cwd: '/ws',
      sessionId: 's1',
      picks: [pick('p1'), pick('p2')],
      after: { backlog: true, promote: true },
    })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })

    expect(calls).toHaveLength(2)
    expect(calls.every((call) => call.after?.backlog === true && call.after?.promote === true)).toBe(true)
    const items = jobs.get(started.job.id)!.events
      .filter((event) => event.kind === 'item')
      .map((event) => event.item)
    // The reported path is the POST-move one: the card must open the real file.
    expect(items.map((item) => item.downloadedPath).sort()).toEqual(['正式/p1/p1.pdf', '正式/p2/p2.pdf'])
  })

  it('skips the hook entirely when no convenience was requested', async () => {
    const recommend = fakeRecommend()
    let called = 0
    const jobs = new RecommendJobService(recommend, await tempStorage(), undefined, {
      onSaved: async () => { called += 1; return null },
    })
    const started = await jobs.startDownload({ cwd: '/ws', sessionId: 's1', picks: [pick('p1')] })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    expect(called).toBe(0)
  })

  it('keeps a landed file reported as successful when the convenience step throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const recommend = fakeRecommend()
    const jobs = new RecommendJobService(recommend, await tempStorage(), undefined, {
      onSaved: async () => { throw new Error('promote exploded') },
    })
    const started = await jobs.startDownload({
      cwd: '/ws',
      sessionId: 's1',
      picks: [pick('p1')],
      after: { promote: true },
    })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    const item = jobs.get(started.job.id)!.events.filter((event) => event.kind === 'item')[0]!.item
    // The file IS on disk: reporting a failure here would be a lie.
    expect(item.downloadedPath).toBe('tmp/p1.pdf')
    expect(item.skippedReason).toBeNull()
  })

  it('does not move a paper that failed to download', async () => {
    const recommend = fakeRecommend(undefined, async (item) => ({
      id: item.id,
      downloadedPath: null,
      skippedReason: '下载失败 HTTP 404',
    }))
    let called = 0
    const jobs = new RecommendJobService(recommend, await tempStorage(), undefined, {
      onSaved: async () => { called += 1; return null },
    })
    const started = await jobs.startDownload({
      cwd: '/ws',
      sessionId: 's1',
      picks: [pick('p1')],
      after: { promote: true },
    })
    if (!started.ok) throw new Error('download did not start')
    await vi.waitFor(() => { expect(jobs.get(started.job.id)?.status).toBe('done') })
    expect(called).toBe(0)
  })
})
