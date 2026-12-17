/**
 * Store batch-annotation tests: addAnnotations / removeAnnotations persist one
 * annotation per input but reload the PDF (docVersion bump) only once, handle
 * partial failures, and keep the single-spot de-dup.
 */

import { describe, expect, it } from 'vitest'
import { createLibraryStore, type NewAnnotationInput } from '../src/client/store.ts'
import type { ReaderApi } from '../src/client/api.ts'
import type { PdfAnnotationView, ReaderProgress } from '../src/core/types.ts'

interface FakeApi {
  stored: Map<string, PdfAnnotationView>
  progress: Record<string, ReaderProgress>
  setCalls: number
  api: ReaderApi
  addCalls: string[]
  removeCalls: string[]
  failRect?: number
}

/** Same-spot comparison for the mock's write-alike storage. */
function sameSpot(a: PdfAnnotationView, b: PdfAnnotationView): boolean {
  return a.page === b.page
    && a.kind === b.kind
    && a.rect[0] === b.rect[0] && a.rect[1] === b.rect[1] && a.rect[2] === b.rect[2] && a.rect[3] === b.rect[3]
}

function makeApi(): FakeApi {
  const state: FakeApi = { stored: new Map(), progress: {}, setCalls: 0, api: null as unknown as ReaderApi, addCalls: [], removeCalls: [] }
  const api = {
    list: async () => ({ ok: true as const, value: { root: '/w', missing: false, entries: [] } }),
    listAnnotations: async () => ({ ok: true as const, value: [...state.stored.values()] }),
    listProgress: async () => ({ ok: true as const, value: { ...state.progress } }),
    setProgress: async (_cwd: string, rel: string, patch: { status?: string; starred?: boolean; page?: number }): Promise<{ ok: true; value: ReaderProgress }> => {
      state.setCalls += 1
      const prev = state.progress[rel]
      const next: ReaderProgress = {
        rel,
        status: patch.status === 'reading' || patch.status === 'done' || patch.status === 'todo' ? patch.status : prev?.status ?? 'todo',
        starred: patch.starred ?? prev?.starred ?? false,
        page: typeof patch.page === 'number' ? patch.page : prev?.page ?? 0,
        updatedAt: Date.now(),
      }
      state.progress[rel] = next
      return { ok: true, value: next }
    },
    addAnnotation: async (_cwd: string, _pdf: string, input: { id: string; page: number; kind: string; rect: number[]; quote?: string; color?: string }): Promise<{ ok: true; value: { id: string; savedAt: number } } | { ok: false; error: { code: string; message: string } }> => {
      state.addCalls.push(input.id)
      if (state.failRect !== undefined && (input.rect[0] ?? 0) === state.failRect) {
        return { ok: false, error: { code: 'internal', message: 'write rejected' } }
      }
      // Writing the same spot replaces the earlier row (keeps the mock list
      // consistent with the store's de-dup contract).
      const view = input as unknown as PdfAnnotationView
      for (const [existingId, existing] of state.stored) {
        if (sameSpot(existing, view)) state.stored.delete(existingId)
      }
      state.stored.set(input.id, view)
      return { ok: true, value: { id: input.id, savedAt: Date.now() } }
    },
    removeAnnotation: async (_cwd: string, _pdf: string, id: string) => {
      state.removeCalls.push(id)
      state.stored.delete(id)
      return { ok: true as const, value: { removed: true, savedAt: Date.now() } }
    },
    updateAnnotation: async () => ({ ok: true as const, value: { updated: true, savedAt: Date.now() } }),
  } as unknown as ReaderApi
  state.api = api
  return state
}

function mark(page: number, rect: [number, number, number, number]): NewAnnotationInput {
  return { page, kind: 'highlight', rect, quadpoints: [...rect, ...rect], quote: `q${page}`, color: '#FFD54F' }
}

async function openStore(fake: FakeApi) {
  const store = createLibraryStore(fake.api)
  store.setRoot('/w')
  store.openPdf('papers/a.pdf')
  await new Promise((resolve) => setTimeout(resolve, 0))
  return store
}

describe('store batch annotations', () => {
  it('addAnnotations writes one annotation per input and bumps the document once', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    const before = store.getSnapshot().docVersion
    await store.addAnnotations([mark(1, [0, 0, 10, 10]), mark(2, [0, 0, 10, 10]), mark(3, [0, 0, 10, 10])])
    // One in-flight batch -> exactly one reload requested.
    expect(fake.addCalls).toHaveLength(3)
    expect(store.getSnapshot().docVersion).toBe(before + 1)
    // Optimistic rows for every page, then the authoritative list matches.
    expect(store.getSnapshot().annotations).toHaveLength(3)
    const pages = store.getSnapshot().annotations.map((item) => item.page).sort()
    expect(pages).toEqual([1, 2, 3])
    expect(store.getSnapshot().annotations.every((item) => item.quote !== undefined)).toBe(true)
  })

  it('addAnnotations drops failed inputs but keeps the succeeded ones', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    // One failed + one succeeded: the succeeded row persists; the batch still
    // requests one authoritative reload (which re-reads only the stored mark).
    fake.failRect = 999
    await store.addAnnotations([mark(1, [0, 0, 10, 10]), mark(1, [999, 0, 10, 10])])
    expect(fake.addCalls).toHaveLength(2)
    expect(store.getSnapshot().annotations).toHaveLength(1)
    expect(store.getSnapshot().annotations[0].rect[0]).toBe(0)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(store.getSnapshot().annotations).toHaveLength(1)
  })

  it('a fully-failed batch keeps the error and does not reload', async () => {
    const fake = makeApi()
    fake.failRect = 999
    const store = await openStore(fake)
    const before = store.getSnapshot().docVersion
    await store.addAnnotations([mark(1, [999, 0, 10, 10]), mark(2, [999, 0, 10, 10])])
    expect(store.getSnapshot().annotations).toHaveLength(0)
    expect(store.getSnapshot().annotationsError).toBe('write rejected')
    expect(store.getSnapshot().docVersion).toBe(before)
    expect(fake.addCalls).toHaveLength(2)
  })

  it('de-dups repeated marks of the same spot in one batch', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    await store.addAnnotations([mark(1, [0, 0, 10, 10]), mark(1, [0, 0, 10, 10])])
    expect(store.getSnapshot().annotations).toHaveLength(1)
  })

  it('removeAnnotations removes all ids and bumps the document once', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    await store.addAnnotations([mark(1, [0, 0, 10, 10]), mark(2, [0, 0, 10, 10])])
    const ids = [...store.getSnapshot().annotations].map((item) => item.id)
    expect(ids).toHaveLength(2)
    const before = store.getSnapshot().docVersion
    await store.removeAnnotations(ids)
    expect(fake.removeCalls).toHaveLength(2)
    expect(store.getSnapshot().docVersion).toBe(before + 1)
    expect(store.getSnapshot().annotations).toHaveLength(0)
  })

  it('single addAnnotation / removeAnnotation delegate to the batch path', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    await store.addAnnotation(mark(1, [0, 0, 10, 10]))
    await store.removeAnnotation(store.getSnapshot().annotations[0].id)
    expect(fake.addCalls).toHaveLength(1)
    expect(fake.removeCalls).toHaveLength(1)
    expect(store.getSnapshot().annotations).toHaveLength(0)
  })
})

describe('store reading progress', () => {
  it('auto-marks a file reading on first open, then merges star/status/page', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    // First open while unread -> status flips to reading.
    expect(store.getSnapshot().progresses['papers/a.pdf']?.status).toBe('reading')
    await store.toggleStar('papers/a.pdf')
    expect(store.getSnapshot().progresses['papers/a.pdf']?.starred).toBe(true)
    await store.markStatus('papers/a.pdf', 'done')
    expect(store.getSnapshot().progresses['papers/a.pdf']?.status).toBe('done')
    // Marking done does not drop the star.
    expect(store.getSnapshot().progresses['papers/a.pdf']?.starred).toBe(true)
    await store.savePage('papers/a.pdf', 8)
    expect(store.getSnapshot().progresses['papers/a.pdf']?.page).toBe(8)
    expect(fake.setCalls).toBeGreaterThanOrEqual(4)
  })

  it('re-opening a finished file keeps it done', async () => {
    const fake = makeApi()
    const store = await openStore(fake)
    await store.markStatus('papers/a.pdf', 'done')
    const before = store.getSnapshot().progresses['papers/a.pdf']?.status
    store.openPdf('papers/a.pdf')
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(before).toBe('done')
    expect(store.getSnapshot().progresses['papers/a.pdf']?.status).toBe('done')
  })
})
