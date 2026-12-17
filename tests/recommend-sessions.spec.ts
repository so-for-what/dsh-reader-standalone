/**
 * Tests for the “find papers” session store: the pure rules behind parking
 * several searches side by side. They lock in the invariants the panel depends
 * on — the store always holds at least one session, removing the active one
 * leaves a usable successor, the capacity cap never evicts the session the user
 * is looking at, and a persisted `running` phase is re-read as `stopped` so a
 * reload never restores a phantom in-flight search.
 * @module dsh-reader/tests/recommend-sessions
 */

import { describe, expect, it } from 'vitest'
import {
  activeSession,
  createSession,
  defaultConfig,
  dismissCandidate,
  emptyState,
  MAX_SESSIONS,
  newSessionId,
  normalizeConfig,
  parseSessions,
  patchSession,
  removeSession,
  renameSession,
  restoreDismissed,
  serializeSessions,
  sessionTitle,
  setActiveSession,
  upsertSession,
  type RecommendSession,
} from '../src/client/recommend-sessions.ts'

/** Deterministic id source so assertions can match exact ids. */
const seq = (): (() => number) => {
  let n = 0
  return () => { n += 1; return n / 1000 }
}

describe('createSession', () => {
  it('starts empty, idle and uncoupled from the caller', () => {
    const session = createSession(1000, {}, seq())
    expect(session.id).not.toBe('')
    expect(session.query).toBe('')
    expect(session.cfg).toEqual(defaultConfig())
    expect(session.result).toBeNull()
    expect(session.phase).toBe('idle')
    expect(session.selected).toEqual([])
    expect(session.statuses).toEqual({})
  })

  it('seeds the given query / config / model', () => {
    const cfg = { ...defaultConfig(), showCount: 20 }
    const session = createSession(1000, { query: 'tactile simulation', cfg, modelKey: 'ustc\u0000deepseek-flash', effort: 'high' }, seq())
    expect(session.query).toBe('tactile simulation')
    expect(session.cfg.showCount).toBe(20)
    expect(session.modelKey).toBe('ustc\u0000deepseek-flash')
    expect(session.effort).toBe('high')
  })

  it('gives distinct ids for the same timestamp', () => {
    const ids = new Set(Array.from({ length: 50 }, () => newSessionId(1000)))
    expect(ids.size).toBe(50)
  })
})

describe('sessionTitle', () => {
  it('prefers the user-given name', () => {
    const session = createSession(1, { query: 'tactile simulation' }, seq())
    expect(sessionTitle({ ...session, name: ' 触觉仿真 ' })).toBe('触觉仿真')
  })

  it('falls back to the first non-empty query line, truncated', () => {
    const session = createSession(1, { query: '\n  关于力触数据的仿真  \n第二行' }, seq())
    expect(sessionTitle(session)).toBe('关于力触数据的仿真')
    const long = createSession(1, { query: 'a'.repeat(60) }, seq())
    expect(sessionTitle(long, 10)).toBe(`${'a'.repeat(10)}…`)
  })

  it('returns an empty string when there is nothing to derive (caller localizes)', () => {
    expect(sessionTitle(createSession(1, {}, seq()))).toBe('')
    expect(sessionTitle(createSession(1, { query: '   ' }, seq()))).toBe('')
  })
})

describe('normalizeConfig', () => {
  it('defaults the after-download switches to off and reads a literal true back', () => {
    expect(defaultConfig().afterBacklog).toBe(false)
    expect(defaultConfig().afterPromote).toBe(false)
    expect(normalizeConfig({ afterBacklog: true, afterPromote: true }))
      .toMatchObject({ afterBacklog: true, afterPromote: true })
    // Untrusted localStorage: a truthy stand-in must NOT move files around.
    expect(normalizeConfig({ afterBacklog: 'yes', afterPromote: 1 }))
      .toMatchObject({ afterBacklog: false, afterPromote: false })
  })

  it('falls back to defaults for junk, keeping valid fields', () => {
    expect(normalizeConfig(null)).toEqual(defaultConfig())
    expect(normalizeConfig({ showCount: 999, bias: 'nope', sources: [] }).showCount).toBe(defaultConfig().showCount)
    expect(normalizeConfig({ bias: 'classic', timeWindowDays: 0, exclude: 'swarm' }))
      .toMatchObject({ bias: 'classic', timeWindowDays: 0, exclude: 'swarm' })
  })

  it('keeps autoTranslate false (it is opt-out, not opt-in)', () => {
    expect(normalizeConfig({ autoTranslate: false }).autoTranslate).toBe(false)
    expect(normalizeConfig({}).autoTranslate).toBe(true)
  })
})

describe('parseSessions', () => {
  it('returns null for missing / malformed / empty payloads', () => {
    expect(parseSessions(null)).toBeNull()
    expect(parseSessions('')).toBeNull()
    expect(parseSessions('{not json')).toBeNull()
    expect(parseSessions('{"sessions":[]}')).toBeNull()
    expect(parseSessions('[1,2,3]')).toBeNull()
  })

  it('round-trips a serialized store', () => {
    const base = emptyState(1000, seq())
    const second = createSession(2000, { query: 'multimodal fusion survey' }, seq())
    const state = { ...upsertSession(base, second), activeId: second.id }
    const parsed = parseSessions(serializeSessions(state))
    expect(parsed).not.toBeNull()
    expect(parsed!.activeId).toBe(second.id)
    expect(parsed!.sessions.map((s) => s.query)).toEqual(['multimodal fusion survey', ''])
  })

  it('drops records without an id and repairs a stale activeId', () => {
    const raw = JSON.stringify({
      sessions: [{ id: 'a', query: 'q' }, { query: 'no id' }, 'nonsense'],
      activeId: 'gone',
    })
    const parsed = parseSessions(raw)
    expect(parsed!.sessions.map((s) => s.id)).toEqual(['a'])
    expect(parsed!.activeId).toBe('a')
  })

  it('re-reads a persisted running phase as stopped (no phantom in-flight search)', () => {
    const raw = JSON.stringify({ sessions: [{ id: 'a', phase: 'running' }], activeId: 'a' })
    expect(parseSessions(raw)!.sessions[0]!.phase).toBe('stopped')
    const done = JSON.stringify({ sessions: [{ id: 'a', phase: 'done' }], activeId: 'a' })
    expect(parseSessions(done)!.sessions[0]!.phase).toBe('done')
  })

  it('restores results, checked ids and download outcomes', () => {
    const session = createSession(1000, { query: 'q' }, seq())
    const raw = JSON.stringify({
      sessions: [{
        ...session,
        phase: 'done',
        result: { candidates: [{ id: '2607.1', title: 'A' }, null, 'nonsense', { title: 'no id' }], phrases: ['q'], scanned: 12, dropped: 3, failed: ['hf-daily'], rounds: 2 },
        selected: ['2607.1'],
        statuses: { '2607.1': { downloadedPath: 'tmp/paper-2607.1.pdf', skippedReason: null } },
      }],
      activeId: session.id,
    })
    const restored = parseSessions(raw)!.sessions[0]!
    expect(restored.result!.candidates.map((c) => c.id)).toEqual(['2607.1'])
    expect(restored.result!.failed).toEqual(['hf-daily'])
    expect(restored.result!.rounds).toBe(2)
    expect(restored.selected).toEqual(['2607.1'])
    expect(restored.statuses['2607.1']!.downloadedPath).toBe('tmp/paper-2607.1.pdf')
  })

  it('keeps the per-candidate verdict / overview / abstract across a reload', () => {
    const session = createSession(1000, { query: 'q' }, seq())
    const raw = JSON.stringify({
      sessions: [{
        ...session,
        phase: 'done',
        result: {
          candidates: [{
            id: '2607.1',
            source: 'arxiv',
            title: 'T',
            authors: '',
            published: '2026',
            url: 'u',
            pdfUrl: 'p',
            reason: '契合点',
            score: 88,
            verdict: 'high',
            summary: '这篇做了什么',
            abstract: 'We present …',
          }],
          phrases: ['q'],
          scanned: 1,
          dropped: 0,
          failed: [],
          rounds: 1,
        },
      }],
      activeId: session.id,
    })
    const candidate = parseSessions(raw)!.sessions[0]!.result!.candidates[0]!
    expect(candidate).toMatchObject({ verdict: 'high', summary: '这篇做了什么', abstract: 'We present …' })
  })
})

describe('upsertSession', () => {
  it('replaces in place (rows never jump while typing) and prepends new ones', () => {
    const base = emptyState(1000, seq())
    const second = createSession(2000, { query: 'b' }, seq())
    const withTwo = upsertSession(base, second)
    expect(withTwo.sessions[0]!.id).toBe(second.id)
    const renamed = upsertSession(withTwo, { ...second, name: 'renamed' })
    expect(renamed.sessions[0]!.name).toBe('renamed')
    expect(renamed.sessions).toHaveLength(2)
  })

  it('caps the store but never evicts the active session', () => {
    let state = emptyState(1000, seq())
    for (let i = 0; i < MAX_SESSIONS + 3; i += 1) {
      state = upsertSession(state, createSession(2000 + i, { query: `q${i}` }, seq()))
    }
    expect(state.sessions).toHaveLength(MAX_SESSIONS)
    // The oldest non-active one is the one that went away.
    expect(state.sessions.some((s) => s.id === state.activeId)).toBe(true)
    expect(state.sessions.some((s) => s.query === 'q0')).toBe(false)
  })
})

describe('patchSession / renameSession / setActiveSession', () => {
  it('ignores unknown ids', () => {
    const state = emptyState(1000, seq())
    expect(patchSession(state, 'nope', { query: 'x' })).toBe(state)
    expect(setActiveSession(state, 'nope')).toBe(state)
  })

  it('merges a partial patch and keeps the id', () => {
    const state = emptyState(1000, seq())
    const patched = patchSession(state, state.activeId, { query: 'sim', phase: 'stopped' })
    expect(patched.sessions[0]).toMatchObject({ id: state.activeId, query: 'sim', phase: 'stopped' })
  })

  it('renames with trimming and switches the active session', () => {
    const base = emptyState(1000, seq())
    const second = createSession(2000, { query: 'b' }, seq())
    const two = upsertSession(base, second)
    expect(renameSession(two, second.id, '  触觉  ').sessions.find((s) => s.id === second.id)!.name).toBe('触觉')
    expect(activeSession(setActiveSession(two, base.activeId))!.id).toBe(base.activeId)
  })
})

describe('removeSession', () => {
  const twoSessions = (): { state: ReturnType<typeof emptyState>; first: RecommendSession; second: RecommendSession } => {
    const base = emptyState(1000, seq())
    const second = createSession(2000, { query: 'b' }, seq())
    return { state: upsertSession(base, second), first: base.sessions[0]!, second }
  }

  it('activates the most recently touched survivor', () => {
    const { state, second } = twoSessions()
    const after = removeSession(state, second.id, 3000, seq())
    expect(after.sessions).toHaveLength(1)
    expect(after.activeId).toBe(after.sessions[0]!.id)
  })

  it('leaves the active session alone when another one is deleted', () => {
    const { state, second } = twoSessions()
    const after = removeSession(state, second.id, 3000, seq())
    expect(after.activeId).toBe(state.activeId)
  })

  it('replaces the last session with a fresh empty one', () => {
    const state = emptyState(1000, seq())
    const after = removeSession(state, state.activeId, 5000, seq())
    expect(after.sessions).toHaveLength(1)
    expect(after.activeId).toBe(after.sessions[0]!.id)
    expect(after.sessions[0]!.query).toBe('')
    expect(after.sessions[0]!.phase).toBe('idle')
  })
})

describe('“不对口” (dismissed) bookkeeping', () => {
  it('starts with nothing dismissed and survives a round trip', () => {
    const state = emptyState(1000, seq())
    expect(state.sessions[0]!.dismissed).toEqual([])
    const dismissed = dismissCandidate(state, state.activeId, 'c1')
    const replayed = parseSessions(serializeSessions(dismissed))!
    expect(replayed.sessions[0]!.dismissed).toEqual(['c1'])
  })

  it('unchecks the candidate it hides, so “下载所选” cannot silently fetch it', () => {
    let state = emptyState(1000, seq())
    state = patchSession(state, state.activeId, { selected: ['c1', 'c2'] })
    const after = dismissCandidate(state, state.activeId, 'c1')
    expect(after.sessions[0]!.dismissed).toEqual(['c1'])
    expect(after.sessions[0]!.selected).toEqual(['c2'])
  })

  it('is idempotent and ignores unknown sessions', () => {
    const state = emptyState(1000, seq())
    const once = dismissCandidate(state, state.activeId, 'c1')
    expect(dismissCandidate(once, state.activeId, 'c1')).toBe(once)
    expect(dismissCandidate(state, 'nope', 'c1')).toBe(state)
  })

  it('restores everything in one step, and is a no-op when nothing was dismissed', () => {
    let state = emptyState(1000, seq())
    state = dismissCandidate(dismissCandidate(state, state.activeId, 'c1'), state.activeId, 'c2')
    const restored = restoreDismissed(state, state.activeId)
    expect(restored.sessions[0]!.dismissed).toEqual([])
    expect(restoreDismissed(restored, state.activeId)).toBe(restored)
  })

  it('keeps each session’s dismissals its own', () => {
    const first = createSession(1000, {}, seq())
    const second = createSession(2000, {}, seq())
    let state = { sessions: [first, second], activeId: first.id }
    state = dismissCandidate(state, first.id, 'c1')
    expect(state.sessions.find((s) => s.id === second.id)!.dismissed).toEqual([])
  })
})

describe('search seeds on the session record', () => {
  it('starts empty and survives a round trip', () => {
    const created = createSession(1000, {}, seq())
    expect(created.seedTitles).toEqual([])
    const state = patchSession(
      { sessions: [created], activeId: created.id },
      created.id,
      { seedTitles: ['A Paper', 'B Paper'] },
    )
    const replayed = parseSessions(serializeSessions(state))!
    expect(replayed.sessions[0]!.seedTitles).toEqual(['A Paper', 'B Paper'])
  })

  it('drops junk entries instead of trusting the stored blob', () => {
    const raw = JSON.stringify({ sessions: [{ id: 's1', seedTitles: ['ok', 42, '', '   ', null] }], activeId: 's1' })
    expect(parseSessions(raw)!.sessions[0]!.seedTitles).toEqual(['ok'])
  })
})
