/**
 * Clue-lookup panel: the two ways a located paper could become un-downloadable.
 *
 * Both were reported together (“这里没看到下载选项”) for one arXiv id, and both
 * are consequences of state outliving the thing it described:
 *
 * 1. **A failed attempt ate the button.** The failure branch rendered the reason
 *    *instead of* the action row, so one timeout left the card with no download
 *    affordance at all — no retry, no way back short of clearing the session.
 * 2. **A stale "in library" marker hid it too.** `inLibrary` is decided when the
 *    paper is located and then persisted with the finding; deleting the file
 *    (or moving it to the trash) kept the card advertising a local copy, and
 *    that branch wins over `pdfUrl`. The panel now re-checks the path against
 *    the host and stops trusting a marker whose file is gone.
 *
 * The fetch layer is stubbed, so no network is involved.
 * @module dsh-reader/tests/lookup-box-flow
 */

// @vitest-environment jsdom
import { act } from 'react-dom/test-utils'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LookupBox } from '../src/client/components/LookupBox.tsx'
import type { RecommenderCandidate } from '../src/core/types.ts'

const ROOT = '/ws'
const STORE_KEY = 'dsh.reader.lookupResult'

;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true

/** One located paper shaped like the host's response. */
function candidate(overrides: Partial<RecommenderCandidate> = {}): RecommenderCandidate {
  return {
    id: '2210.02747v2',
    source: 'arxiv',
    title: 'Flow Matching for Generative Modeling',
    authors: 'Yaron Lipman, Ricky T. Q. Chen',
    published: '2022-10-06',
    url: 'https://arxiv.org/abs/2210.02747v2',
    pdfUrl: 'https://arxiv.org/pdf/2210.02747v2',
    abstract: 'We introduce a new paradigm for generative modeling.',
    score: 100,
    verdict: 'high',
    reason: 'arXiv id 精确命中',
    ...overrides,
  }
}

/** Park a previous lookup exactly like the component does on a real run. */
function seedStoredLookup(candidates: RecommenderCandidate[]): void {
  window.localStorage.setItem(STORE_KEY, JSON.stringify({
    raw: 'https://arxiv.org/pdf/2210.02747',
    candidates,
    usedSources: ['arxiv'],
    failedSources: [],
    clues: { arxivId: '2210.02747', doi: '', title: '', authors: [], year: '' },
    fetched: candidates.length,
  }))
}

interface Mounted {
  root: Root
  container: HTMLDivElement
  unmount: () => void
}

/** Mount the real component and let its restore effects settle. */
async function mount(props: Partial<Parameters<typeof LookupBox>[0]> = {}): Promise<Mounted> {
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  await act(async () => {
    root.render(
      <LookupBox
        root={ROOT}
        onDownload={() => {}}
        onFindSimilar={() => {}}
        onOpenLocal={() => {}}
        isDownloading={() => false}
        onStopDownload={() => {}}
        statusOf={() => undefined}
        {...props}
      />,
    )
  })
  // The existence re-check is async (one fetch per marked candidate).
  await act(async () => { await Promise.resolve() })
  return {
    root,
    container,
    unmount: () => {
      act(() => { root.unmount() })
      container.remove()
    },
  }
}

/** Every button label currently in the tree. */
function buttonLabels(container: HTMLElement): string[] {
  return [...container.querySelectorAll('button')].map((el) => (el.textContent ?? '').trim())
}

beforeEach(() => {
  window.localStorage.clear()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  window.localStorage.clear()
})

describe('lookup card: a failed download keeps a retry', () => {
  /**
   * The reported symptom: after the (old, flat-90 s) timeout, the card showed
   * only the reason text and the download button was simply gone.
   */
  it('offers 重试 next to the failure reason instead of swallowing the action', async () => {
    seedStoredLookup([candidate()])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('<html>pdf</html>', { status: 200 })))
    const onDownload = vi.fn()
    const view = await mount({
      statusOf: () => ({ downloadedPath: null, skippedReason: 'The operation was aborted due to timeout' }),
      onDownload,
    })
    expect(view.container.textContent).toContain('aborted due to timeout')
    const labels = buttonLabels(view.container)
    expect(labels.some((label) => label.includes('重试'))).toBe(true)
    // And it actually retries the same paper.
    const retry = [...view.container.querySelectorAll('button')]
      .find((el) => (el.textContent ?? '').includes('重试')) as HTMLButtonElement
    await act(async () => { retry.click() })
    expect(onDownload).toHaveBeenCalledTimes(1)
    expect(onDownload.mock.calls[0]![0].id).toBe('2210.02747v2')
    view.unmount()
  })
})

describe('lookup card: a stale in-library marker must not hide the download', () => {
  /**
   * `inLibrary` rides along in the persisted finding. Once the file is deleted
   * the host's own lookup says “no local copy”, but the parked result still
   * claimed one — and that branch renders “打开库内副本” *instead of* download.
   */
  it('offers a download when the marked copy no longer exists on disk', async () => {
    seedStoredLookup([candidate({ inLibrary: 'tmp/flow-matching-2210.02747v1.pdf' })])
    // The host answers 404 for the vanished path (and OK for nothing else).
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":false}', { status: 404 })))
    const view = await mount()
    const labels = buttonLabels(view.container)
    expect(labels.some((label) => label.includes('打开库内副本'))).toBe(false)
    expect(labels.some((label) => label.trim() === '下载')).toBe(true)
    // The badge is gone too: it is the same claim in another place.
    expect(view.container.textContent).not.toContain('库内已有')
    view.unmount()
  })

  it('keeps 打开库内副本 when the file is really there', async () => {
    seedStoredLookup([candidate({ inLibrary: 'tmp/flow-matching-2210.02747v1.pdf' })])
    vi.stubGlobal('fetch', vi.fn(async () => new Response('%PDF-1.7', { status: 200 })))
    const openLocal = vi.fn()
    const view = await mount({ onOpenLocal: openLocal })
    // Wait for the existence check to settle before asserting.
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const labels = buttonLabels(view.container)
    expect(labels.some((label) => label.includes('打开库内副本'))).toBe(true)
    expect(labels.some((label) => label.trim() === '下载')).toBe(false)
    expect(view.container.textContent).toContain('库内已有')
    view.unmount()
  })

  /**
   * A transport failure must not be read as “the file is gone”: that would
   * offer a duplicate download of a paper the library already has.
   */
  it('keeps trusting the marker when the existence check cannot run', async () => {
    seedStoredLookup([candidate({ inLibrary: 'tmp/flow-matching-2210.02747v1.pdf' })])
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed') }))
    const view = await mount()
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
    const labels = buttonLabels(view.container)
    expect(labels.some((label) => label.includes('打开库内副本'))).toBe(true)
    view.unmount()
  })
})
