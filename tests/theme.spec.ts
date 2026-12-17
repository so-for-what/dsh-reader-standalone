/**
 * Reader theme tests.
 *
 * The theme is one attribute on `<body>` that 45 stylesheet rules key on, so the
 * only things worth asserting are the decisions around it: when the reader is
 * allowed to write it at all (never in `auto` inside dsh — the shell owns it and
 * may update it at any time), which way it resolves, and that a stored choice
 * survives a reload. The DOM is stubbed so these stay pure and fast.
 */

import { describe, expect, it, vi } from 'vitest'
import {
  DARK_ATTR,
  THEME_STORAGE_KEY,
  applyDarkAttribute,
  applyReaderTheme,
  isStandaloneDocument,
  nextTheme,
  parseTheme,
  prefersDarkNow,
  readStoredTheme,
  resolveDark,
  setStoredTheme,
  startThemeSync,
} from '../src/client/theme.ts'

/** Minimal body stand-in carrying just the attribute API we use. */
function fakeBody(attrs: string[] = []): {
  hasAttribute: (name: string) => boolean
  setAttribute: (name: string, value: string) => void
  removeAttribute: (name: string) => void
  attrs: Set<string>
} {
  const set = new Set(attrs)
  return {
    attrs: set,
    hasAttribute: (name: string) => set.has(name),
    setAttribute: (name: string, value: string) => void set.add(name),
    removeAttribute: (name: string) => void set.delete(name),
  }
}

/** Document stand-in: a body, plus an optional `#boot` marking the standalone UI. */
function fakeDoc(options: { dark?: boolean; standalone?: boolean; noBody?: boolean } = {}): {
  doc: Document
  body: ReturnType<typeof fakeBody>
} {
  const body = fakeBody(options.dark === true ? [DARK_ATTR] : [])
  const doc = {
    body: options.noBody === true ? null : body,
    getElementById: (id: string) => (options.standalone === true && id === 'boot' ? {} : null),
  } as unknown as Document
  return { doc, body }
}

/** Window stand-in with a media query and storage. */
function fakeWin(options: { prefersDark?: boolean; stored?: string | null } = {}): {
  win: Window
  listeners: Array<() => void>
} {
  const listeners: Array<() => void> = []
  const win = {
    localStorage: {
      getItem: (key: string) => (key === THEME_STORAGE_KEY ? (options.stored ?? null) : null),
      setItem: vi.fn(),
    },
    matchMedia: (query: string) => ({
      matches: query.includes('dark') ? options.prefersDark === true : false,
      addEventListener: (_: string, fn: () => void) => void listeners.push(fn),
      removeEventListener: (_: string, fn: () => void) => {
        const at = listeners.indexOf(fn)
        if (at >= 0) listeners.splice(at, 1)
      },
    }),
  } as unknown as Window
  return { win, listeners }
}

describe('parseTheme', () => {
  it('accepts the two explicit choices', () => {
    expect(parseTheme('light')).toBe('light')
    expect(parseTheme('dark')).toBe('dark')
  })

  it('treats everything else as auto', () => {
    expect(parseTheme(null)).toBe('auto')
    expect(parseTheme(undefined)).toBe('auto')
    expect(parseTheme('')).toBe('auto')
    expect(parseTheme('Dark')).toBe('auto')
    expect(parseTheme('sepia')).toBe('auto')
  })
})

describe('nextTheme', () => {
  it('cycles auto → dark → light → auto', () => {
    expect(nextTheme('auto')).toBe('dark')
    expect(nextTheme('dark')).toBe('light')
    expect(nextTheme('light')).toBe('auto')
  })

  it('returns to the start after three clicks', () => {
    let theme = parseTheme(null)
    for (let i = 0; i < 3; i += 1) theme = nextTheme(theme)
    expect(theme).toBe('auto')
  })
})

describe('resolveDark', () => {
  it('honours an explicit choice over everything else', () => {
    expect(resolveDark('dark', false, false)).toBe(true)
    expect(resolveDark('light', true, true)).toBe(false)
  })

  it('follows the shell first, then the OS, when auto', () => {
    expect(resolveDark('auto', false, true)).toBe(true)
    expect(resolveDark('auto', true, false)).toBe(true)
    expect(resolveDark('auto', false, false)).toBe(false)
  })
})

describe('isStandaloneDocument', () => {
  it('recognises the standalone UI by its #boot container', () => {
    expect(isStandaloneDocument(fakeDoc({ standalone: true }).doc)).toBe(true)
    expect(isStandaloneDocument(fakeDoc().doc)).toBe(false)
  })
})

describe('applyDarkAttribute', () => {
  it('sets the attribute rather than a falsey value', () => {
    const { doc, body } = fakeDoc()
    applyDarkAttribute(doc, true)
    expect(body.hasAttribute(DARK_ATTR)).toBe(true)
    expect(body.attrs.has(DARK_ATTR)).toBe(true)
  })

  it('removes it when going light', () => {
    const { doc, body } = fakeDoc({ dark: true })
    applyDarkAttribute(doc, false)
    expect(body.hasAttribute(DARK_ATTR)).toBe(false)
  })

  it('is idempotent and tolerates a document without a body', () => {
    const { doc, body } = fakeDoc()
    applyDarkAttribute(doc, true)
    applyDarkAttribute(doc, true)
    expect(body.hasAttribute(DARK_ATTR)).toBe(true)
    expect(() => applyDarkAttribute(fakeDoc({ noBody: true }).doc, true)).not.toThrow()
  })
})

describe('applyReaderTheme', () => {
  it('lets the standalone UI follow the OS in auto mode', () => {
    const dark = fakeDoc({ standalone: true })
    applyReaderTheme('auto', dark.doc, true)
    expect(dark.body.hasAttribute(DARK_ATTR)).toBe(true)

    const light = fakeDoc({ standalone: true })
    applyReaderTheme('auto', light.doc, false)
    expect(light.body.hasAttribute(DARK_ATTR)).toBe(false)
  })

  it('never touches the attribute in auto mode inside dsh', () => {
    // The shell owns it there and may set it again at any moment; writing from
    // here would fight those updates (and reading it back would mistake our own
    // write for the shell's answer).
    const already = fakeDoc({ dark: true })
    applyReaderTheme('auto', already.doc, false)
    expect(already.body.hasAttribute(DARK_ATTR)).toBe(true)

    const notYet = fakeDoc()
    applyReaderTheme('auto', notYet.doc, true)
    expect(notYet.body.hasAttribute(DARK_ATTR)).toBe(false)
  })

  it('writes an explicit choice even inside dsh', () => {
    const { doc, body } = fakeDoc({ dark: true })
    applyReaderTheme('light', doc, true)
    expect(body.hasAttribute(DARK_ATTR)).toBe(false)

    const other = fakeDoc()
    applyReaderTheme('dark', other.doc, false)
    expect(other.body.hasAttribute(DARK_ATTR)).toBe(true)
  })
})

describe('stored preference', () => {
  it('reads a stored choice and defaults to auto', () => {
    expect(readStoredTheme(fakeWin({ stored: 'dark' }).win)).toBe('dark')
    expect(readStoredTheme(fakeWin({ stored: null }).win)).toBe('auto')
  })

  it('survives a hostile storage (private mode)', () => {
    const win = {
      get localStorage(): Storage {
        throw new Error('denied')
      },
    } as unknown as Window
    expect(readStoredTheme(win)).toBe('auto')
    expect(() => setStoredTheme('dark', fakeDoc().doc, win)).not.toThrow()
  })

  it('applies immediately when set', () => {
    const { doc, body } = fakeDoc()
    const { win } = fakeWin({ prefersDark: false })
    setStoredTheme('dark', doc, win)
    expect(win.localStorage.setItem).toHaveBeenCalledWith(THEME_STORAGE_KEY, 'dark')
    expect(body.hasAttribute(DARK_ATTR)).toBe(true)
  })
})

describe('startThemeSync', () => {
  it('applies the stored preference up front', () => {
    const { doc, body } = fakeDoc({ standalone: true })
    const { win } = fakeWin({ stored: 'dark', prefersDark: false })
    startThemeSync(doc, win)
    expect(body.hasAttribute(DARK_ATTR)).toBe(true)
  })

  it('re-applies when the OS preference flips, and stops on teardown', () => {
    const { doc, body } = fakeDoc({ standalone: true })
    const { win, listeners } = fakeWin({ stored: 'auto', prefersDark: false })
    const stop = startThemeSync(doc, win)
    expect(body.hasAttribute(DARK_ATTR)).toBe(false)

    const flip = listeners[0]
    expect(flip).toBeTypeOf('function')
    // Simulate the OS turning dark: the media query object is rebuilt per call,
    // so drive the change through the same listener the module registered.
    ;(win as unknown as { matchMedia: (q: string) => { matches: boolean } }).matchMedia = () => ({ matches: true })
    flip?.()
    expect(body.hasAttribute(DARK_ATTR)).toBe(true)

    stop()
    expect(listeners.length).toBe(0)
  })

  it('reports a missing matchMedia as "not dark" instead of throwing', () => {
    const win = { matchMedia: undefined } as unknown as Window
    expect(prefersDarkNow(win)).toBe(false)
  })
})
