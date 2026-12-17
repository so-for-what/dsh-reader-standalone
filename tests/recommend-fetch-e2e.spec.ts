/**
 * End-to-end recommend pipeline test against the REAL arXiv API, with a fake
 * LLM scorer and a fake workspace gate. Exercises: the coarse→fine recall
 * ladder (loose → medium → strict, one round each), sub-topic round-robin
 * fetch (per-phrase calls), per-source quota interleave, batched ranking, and
 * the >30 survivor gate.
 *
 * This deliberately uses the live network, so it is best-effort: if arXiv is
 * unreachable the test skips instead of failing the suite. "Unreachable"
 * includes being throttled: arXiv rate-limits by source IP (429 "Rate
 * exceeded."), which is routine behind a shared campus/proxy egress. The
 * service reports that as `failedSources` rather than throwing, so the skip
 * decision checks both shapes — see `isThrottledAway`.
 * @module dsh-reader/tests/recommend-fetch-e2e
 */

import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { RecommendService, type RecommendProgress } from '../src/host/recommend.ts'
import type { WorkspaceGate } from '../src/host/gate.ts'

/**
 * No round completed because every source refused us (throttled / offline).
 * A zero-round run with *no* failed source is still a real failure, so this
 * deliberately requires a failed source.
 */
function isThrottledAway(result: { rounds: number; failedSources: readonly string[] }): boolean {
  return result.rounds === 0 && result.failedSources.length > 0
}

/** The progress lines that explain why a source gave up. */
function reasonFrames(frames: readonly string[]): string {
  const reasons = frames.filter((frame) => /抓取失败|限流|429|fetch|network/i.test(frame))
  return reasons.length > 0 ? reasons.join(' | ') : 'no reason reported'
}

/** A fake scorer: every candidate gets a passing score + a Chinese reason. */
const FAKE_SCORER = {
  completeText: async (options: { user: string }): Promise<string> => {
    // Score every candidate the prompt lists. The numbering is absolute
    // (scoreChunk sends `base + i`), so reading it back keeps the batches
    // honest — the old fake returned `[]` and leaned on the invented `50 - i`
    // fallback, which no longer exists (an unscored batch is dropped instead).
    const indices = [...options.user.matchAll(/^(\d+)\. /gm)].map((match) => Number(match[1]))
    return JSON.stringify(indices.map((i) => ({
      i,
      score: 80,
      verdict: 'high',
      reason: '做的是触觉传感与操作的结合，正对检索方向。',
      summary: '面向机器人操作的触觉传感器工作，给出方法与实验结论。',
    })))
  },
}

/** A scorer that ranks everything highly with a LONG multi-dimension reason —
 *  used to prove precise mode's reason limit is lifted well past 80 chars. */
const RICH_SCORER = {
  completeText: async (): Promise<string> => {
    const rich = '背景：推动灵巧操作；动机：现有触觉方法泛化差；方法：提出统一触觉表征；结果：在 3 个基准上 SOTA；与目标关系：与检索目标同属视觉触觉传感方向，高度相关且具代表性。'
    return `[{"i": 0, "score": 92, "reason": "${rich}"}]`
  },
}

describe('recommend live-fetch pipeline', () => {
  it('fetches, chunks into batches and returns a result (real arXiv)', async () => {
    const signal = AbortSignal.timeout(60_000)
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-reader-rec-'))
    const gate: WorkspaceGate = async (cwd) => ({
      ok: true,
      canonical: cwd,
    })
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-rec-store-'))
    const service = new RecommendService(gate, FAKE_SCORER as never, storageDir)
    const frames: string[] = []
    const onProgress = (frame: RecommendProgress): void => { frames.push(frame.message) }
    let result: Awaited<ReturnType<typeof service.recommend>> | null = null
    try {
      result = await service.recommend(
        tmp,
        {
          query: 'tactile sensor for robotic manipulation',
          sources: ['arxiv'],
          categories: ['cs.RO'],
          timeWindowDays: 730,
          showCount: 8,
          autoTranslate: false,
          phrases: ['tactile sensor'],
          // Keep the live pool small: production defaults to 1000, but this test
          // asserts the pipeline shape, not the recall depth.
          poolSize: 200,
        },
        { provider: 'fake', model: 'fake', signal, onProgress },
      )
    } catch (error) {
      // Network sandbox / arXiv throttling: skip rather than fail the suite.
      const message = error instanceof Error ? error.message : String(error)
      if (/fetch|network|ETIMEDOUT|ENOTFOUND|arxiv api/i.test(message)) {
        await rm(tmp, { recursive: true, force: true })
        await rm(storageDir, { recursive: true, force: true })
        return
      }
      throw error
    }
    await rm(tmp, { recursive: true, force: true })
    await rm(storageDir, { recursive: true, force: true })
    expect(result).not.toBeNull()
    if (isThrottledAway(result!)) {
      console.warn(`[recommend-fetch-e2e] no round completed, skipping: ${reasonFrames(frames)}`)
      return
    }
    expect(result!.rounds).toBeGreaterThanOrEqual(1)
    expect(result!.scanned).toBeGreaterThan(0)
    // The funnel actually ran: a pool came in, and the title screen bounded what
    // reached the abstract pass.
    expect(result!.pooled).toBeGreaterThan(0)
    expect(result!.titlePicked === undefined || result!.titlePicked! <= 120).toBe(true)
    // Opaque scorer returns [] → fallback scores (50-i) still rank all kept;
    // every candidate came from a real sub-topic arXiv call.
    expect(result!.candidates.length).toBeGreaterThan(0)
    expect(result!.failedSources).toEqual([])
    // Progress should trace the funnel stages, not a black box.
    expect(frames.some((f) => f.includes('第 1 步'))).toBe(true)
    expect(frames.some((f) => f.includes('标题初筛') || f.includes('精排'))).toBe(true)
  }, 90_000)

  it('precise mode: 1 round + rich reasons survive past 80 chars (real arXiv)', async () => {
    const signal = AbortSignal.timeout(60_000)
    const tmp = await mkdtemp(join(tmpdir(), 'dsh-reader-rec-'))
    const gate: WorkspaceGate = async (cwd) => ({ ok: true, canonical: cwd })
    const storageDir = await mkdtemp(join(tmpdir(), 'dsh-reader-rec-store-'))
    const service = new RecommendService(gate, RICH_SCORER as never, storageDir)
    let result: Awaited<ReturnType<typeof service.recommend>> | null = null
    try {
      result = await service.recommend(
        tmp,
        {
          query: 'A Durable Vision-Based Tactile Fingertip for Robotic Manipulation',
          sources: ['arxiv'],
          categories: ['cs.RO'],
          timeWindowDays: 3650,
          showCount: 5,
          autoTranslate: false,
          phrases: ['A Durable Vision-Based Tactile Fingertip for Robotic Manipulation'],
          maxRounds: 1,
          mode: 'precise',
        },
        { provider: 'fake', model: 'fake', signal },
      )
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/fetch|network|ETIMEDOUT|ENOTFOUND|arxiv api/i.test(message)) {
        await rm(tmp, { recursive: true, force: true })
        await rm(storageDir, { recursive: true, force: true })
        return
      }
      throw error
    }
    await rm(tmp, { recursive: true, force: true })
    await rm(storageDir, { recursive: true, force: true })
    expect(result).not.toBeNull()
    if (isThrottledAway(result!)) {
      console.warn('[recommend-fetch-e2e] no round completed, skipping: arXiv did not answer')
      return
    }
    // A precise target is a single focused round — no supplement loop.
    expect(result!.rounds).toBe(1)
    expect(result!.candidates.length).toBeGreaterThan(0)
    // The long multi-dimension reason must NOT be truncated at 80 chars.
    const first = result!.candidates[0]
    expect(first.reason.length).toBeGreaterThan(80)
    expect(first.reason).toContain('背景')
    expect(first.reason).toContain('方法')
  }, 90_000)
})
