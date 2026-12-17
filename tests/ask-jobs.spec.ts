/**
 * Ask-job model (pure): slots, streaming state, settlement, storage.
 *
 * The rules these lock down are the ones the user-visible behaviour rests on:
 * one run per slot, modes that never share state, running jobs that survive
 * pruning, and a persisted run that cannot come back as "still running".
 * @module dsh-reader/tests/ask-jobs
 */

import { describe, expect, it } from 'vitest'
import {
  appendAskReasoning,
  appendAskText,
  applyAskNote,
  ASK_REASONING_CAP,
  parseAskJob,
  askJobForStorage,
  askJobsForDocument,
  askOwnerKey,
  capAskJobs,
  createAskJob,
  isAskJobTerminal,
  latestAskJobFor,
  newAskJobId,
  sameAskSlot,
  settleAskJob,
  type AskJob,
  type AskJobOwner,
  type AskJobRequest,
} from '../src/core/ask-jobs.ts'

const request: AskJobRequest = { provider: 'ustc', model: 'deepseek-flash', mode: 'question', text: 'source', question: 'why?' }
const askOwner: AskJobOwner = { tab: 'ask', threadId: 't1', answerTurnId: 'a1' }

/** Build one running job for a slot. */
function job(init: Partial<{ id: string; pdf: string; owner: AskJobOwner; now: number }> = {}): AskJob {
  const now = init.now ?? 1000
  return createAskJob({
    id: init.id ?? 'j1',
    cwd: '/ws',
    pdf: init.pdf ?? 'paper.pdf',
    owner: init.owner ?? askOwner,
    request,
  }, now)
}

describe('ask slots', () => {
  it('keys an ask slot by thread (the answer turn is per-round bookkeeping)', () => {
    expect(askOwnerKey({ tab: 'ask', threadId: 't1', answerTurnId: 'a1' }))
      .toBe(askOwnerKey({ tab: 'ask', threadId: 't1', answerTurnId: 'a2' }))
    expect(askOwnerKey({ tab: 'ask', threadId: 't1', answerTurnId: 'a1' }))
      .not.toBe(askOwnerKey({ tab: 'ask', threadId: 't2', answerTurnId: 'a1' }))
  })

  it('keeps every single-shot mode in its own slot', () => {
    expect(askOwnerKey({ tab: 'single', kind: 'translate' })).toBe('single:translate')
    expect(sameAskSlot({ tab: 'single', kind: 'template' }, { tab: 'single', kind: 'translate' })).toBe(false)
    expect(sameAskSlot({ tab: 'single', kind: 'template' }, { tab: 'ask', threadId: 't', answerTurnId: 'a' })).toBe(false)
  })
})

describe('ask job state', () => {
  it('accumulates streamed text and bumps the frame counter', () => {
    const first = appendAskText(job(), 'Hello', 1100)
    const second = appendAskText(first, ' world', 1200)
    expect(second.text).toBe('Hello world')
    expect(second.seq).toBe(2)
    expect(second.updatedAt).toBe(1200)
  })

  it('ignores an empty delta (a stalled stream must not look like progress)', () => {
    const before = job()
    expect(appendAskText(before, '', 1100)).toBe(before)
  })

  it('records the newest progress note', () => {
    const noted = applyAskNote(job(), { kind: 'retry', attempt: 2, total: 3, reason: 'boom' }, 1100)
    expect(noted.note?.attempt).toBe(2)
    expect(noted.seq).toBe(1)
  })

  it('settles into each terminal state, keeping the error only for failures', () => {
    const done = settleAskJob(job(), { status: 'done' }, 1100)
    expect(done.status).toBe('done')
    expect(done.error).toBeNull()
    const failed = settleAskJob(job(), { status: 'error', message: 'gateway 500' }, 1100)
    expect(failed.status).toBe('error')
    expect(failed.error).toBe('gateway 500')
    const stopped = settleAskJob(job(), { status: 'stopped' }, 1100)
    expect(stopped.status).toBe('stopped')
    expect(isAskJobTerminal(stopped.status)).toBe(true)
    expect(isAskJobTerminal('running')).toBe(false)
  })

  it('says a stopped run keeps its partial answer', () => {
    const partial = appendAskText(job(), 'half an ans', 1100)
    expect(settleAskJob(partial, { status: 'stopped' }, 1200).text).toBe('half an ans')
  })
})

describe('ask job storage', () => {
  it('demotes a still-running job (a host restart killed it)', () => {
    const degraded = askJobForStorage(job())
    expect(degraded.status).toBe('stopped')
    // A settled job is stored untouched.
    const done = settleAskJob(job(), { status: 'done' }, 1100)
    expect(askJobForStorage(done)).toBe(done)
  })

  it('never prunes a running job, and keeps the newest settled ones', () => {
    const running = job({ id: 'run', now: 1 })
    const settled = [1, 2, 3, 4].map((n) => settleAskJob(job({ id: `s${n}`, now: n * 100 }), { status: 'done' }, n * 100))
    const kept = capAskJobs([running, ...settled], 2)
    expect(kept.map((entry) => entry.id)).toEqual(['run', 's4'])
  })

  it('mints a unique-enough id', () => {
    expect(newAskJobId(1000, () => 0.5)).toMatch(/^aj/)
    expect(newAskJobId(1000, () => 0.5)).not.toBe(newAskJobId(1001, () => 0.6))
  })

  it('finds the newest run of one slot and the runs of one document', () => {
    const older = settleAskJob(job({ id: 'older' }), { status: 'done' }, 2000)
    const newer = settleAskJob(job({ id: 'newer' }), { status: 'done' }, 3000)
    const other = job({ id: 'other', pdf: 'elsewhere.pdf', owner: { tab: 'single', kind: 'translate' } })
    const jobs = [older, newer, other]
    expect(latestAskJobFor(jobs, askOwner)?.id).toBe('newer')
    expect(latestAskJobFor(jobs, { tab: 'single', kind: 'template' })).toBeNull()
    expect(askJobsForDocument(jobs, 'paper.pdf').map((entry) => entry.id)).toEqual(['newer', 'older'])
  })
})

/**
 * Thinking text (2026-10-26). A reasoning model streams its chain of thought
 * long before the first answer character (79s measured on a full-text
 * question), so the job tracks it separately to keep the panel alive — while
 * never letting it become the answer.
 */
describe('ask reasoning accumulation', () => {
  it('accumulates thinking without touching the answer', () => {
    const first = appendAskReasoning(job(), '先看公式 (1)，', 1100)
    const next = appendAskReasoning(first, '再定位 v_t。', 1200)
    expect(next.reasoning).toBe('先看公式 (1)，再定位 v_t。')
    // The answer stays empty: thinking is progress, not output.
    expect(next.text).toBe('')
    expect(next.seq).toBe(2)
  })

  it('ignores an empty delta', () => {
    const before = job()
    expect(appendAskReasoning(before, '', 1100)).toBe(before)
  })

  it('keeps the tail once the thinking gets very long', () => {
    // A long full-text question can think for tens of thousands of characters,
    // and every settled frame mirrors this string to disk. Keeping the tail
    // preserves what the model is currently working on.
    const long = 'x'.repeat(ASK_REASONING_CAP)
    const grown = appendAskReasoning(appendAskReasoning(job(), long, 1100), 'TAIL', 1200)
    expect(grown.reasoning.length).toBe(ASK_REASONING_CAP)
    expect(grown.reasoning.endsWith('TAIL')).toBe(true)
    expect(grown.reasoning.startsWith('x')).toBe(true)
  })

  it('defaults a legacy stored job that predates the field', () => {
    // An old ask-jobs.json has no `reasoning`: it must read back as '' rather
    // than `undefined`, which the sidebar would render as "undefined".
    const legacy = { ...job(), reasoning: undefined } as unknown
    const parsed = parseAskJob(legacy)
    expect(parsed).not.toBeNull()
    expect(parsed!.reasoning).toBe('')
    expect(parsed!.text).toBe('')
  })

  it('rejects a stored entry with no id', () => {
    expect(parseAskJob({ owner: askOwner })).toBeNull()
    expect(parseAskJob(null)).toBeNull()
  })
})
