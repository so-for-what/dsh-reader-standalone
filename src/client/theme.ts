/**
 * Reader colour theme.
 *
 * The dark styles already exist in `reader.module.css` — 45 rules keyed on
 * `body[data-ds-dark-theme]`, matching the marker the dsh shell sets from its own
 * light/dark/system preference. That works inside dsh web, but the standalone UI
 * (what a remote browser or phone opens at `127.0.0.1:3847`) has no shell and
 * therefore never gets the attribute: the reader was permanently light there.
 *
 * So the reader owns a three-state preference of its own:
 *
 *   - `auto`  — follow the environment. On the standalone UI that means the OS
 *               `prefers-color-scheme`; inside dsh it means whatever the shell
 *               already decided, and the reader deliberately does not touch the
 *               attribute (the shell may set it at any time, including after us).
 *   - `light` / `dark` — explicit, and the reader writes the attribute itself.
 *
 * The attribute is the only contract with the stylesheet, so explicit choices
 * keep working with zero CSS changes.
 *
 * @module dsh-reader/client/theme
 */

/** Where the reader's theme preference lives between sessions. */
export const THEME_STORAGE_KEY = 'dsh.reader.theme'

/** The body attribute the stylesheet keys on (owned by the dsh shell in-tree). */
export const DARK_ATTR = 'data-ds-dark-theme'

/** Reader theme preference. */
export type ReaderTheme = 'auto' | 'light' | 'dark'

/** Coerce stored text into a theme; anything unrecognised means "auto". */
export function parseTheme(raw: string | null | undefined): ReaderTheme {
  return raw === 'light' || raw === 'dark' ? raw : 'auto'
}

/** Cycle order for the toolbar button: auto → dark → light → auto. */
export function nextTheme(current: ReaderTheme): ReaderTheme {
  if (current === 'auto') return 'dark'
  if (current === 'dark') return 'light'
  return 'auto'
}

/**
 * Should the reader be dark right now?
 *
 * @param theme - the reader's own preference.
 * @param prefersDark - the OS preference (`prefers-color-scheme: dark`).
 * @param shellDark - whether the dsh shell has already marked the body dark.
 */
export function resolveDark(theme: ReaderTheme, prefersDark: boolean, shellDark: boolean): boolean {
  if (theme === 'dark') return true
  if (theme === 'light') return false
  // `auto`: inside dsh the shell is authoritative (and may flip the attribute at
  // any moment); standalone there is no shell, so the OS preference is the only
  // signal and `shellDark` is simply false.
  return shellDark || prefersDark
}

/**
 * Apply the reader's preference to the document.
 *
 * In `auto` mode inside dsh the shell owns the attribute outright and this does
 * nothing — anything it wrote would fight the shell's own updates, and reading
 * the attribute back to "detect" the shell would feed our own writes in as if
 * they were the shell's. Everywhere else (`light`, `dark`, and `auto` on the
 * standalone UI, which has no shell) the reader writes it.
 *
 * @param theme - the reader's preference.
 * @param doc - document to touch (injected so tests need no DOM).
 * @param prefersDark - the OS preference.
 */
export function applyReaderTheme(theme: ReaderTheme, doc: Document, prefersDark: boolean): void {
  if (theme === 'auto' && !isStandaloneDocument(doc)) return
  applyDarkAttribute(doc, theme !== 'auto' ? theme === 'dark' : prefersDark)
}

/**
 * Apply a resolved theme to the document.
 *
 * Only writes when the value would actually change, and removes the attribute
 * rather than setting it to a falsey string — the stylesheet tests presence.
 *
 * @param doc - document to touch (injected so tests need no DOM).
 * @param dark - resolved darkness.
 */
export function applyDarkAttribute(doc: Document, dark: boolean): void {
  const body = doc.body
  if (body === null) return
  const has = body.hasAttribute(DARK_ATTR)
  if (dark && !has) body.setAttribute(DARK_ATTR, '')
  else if (!dark && has) body.removeAttribute(DARK_ATTR)
}

/**
 * True when this page is the standalone UI rather than the dsh plugin.
 *
 * The standalone build mounts into `#boot` and serves its own document; the dsh
 * shell mounts plugin UI into its own container. Used only to decide whether the
 * reader may own the attribute outright in `auto` mode.
 *
 * @param doc - document to inspect.
 */
export function isStandaloneDocument(doc: Document): boolean {
  return doc.getElementById('boot') !== null
}

/** Read the stored preference (defensive: private mode can throw on access). */
export function readStoredTheme(win: Window = window): ReaderTheme {
  try {
    return parseTheme(win.localStorage.getItem(THEME_STORAGE_KEY))
  } catch {
    return 'auto'
  }
}

/** Does the OS ask for dark right now? */
export function prefersDarkNow(win: Window = window): boolean {
  try {
    return win.matchMedia('(prefers-color-scheme: dark)').matches
  } catch {
    return false
  }
}

/**
 * Store a preference and apply it immediately.
 *
 * @param theme - the new preference.
 * @param doc - document to apply to.
 * @param win - window providing storage and the media query.
 */
export function setStoredTheme(theme: ReaderTheme, doc: Document = document, win: Window = window): void {
  try {
    win.localStorage.setItem(THEME_STORAGE_KEY, theme)
  } catch {
    // Storage unavailable (private mode / blocked cookies): the choice still
    // applies for this page's lifetime rather than silently doing nothing.
  }
  applyReaderTheme(theme, doc, prefersDarkNow(win))
}

/**
 * Keep the document in step with the stored preference.
 *
 * Applies once up front — which is what makes a dark preference survive a reload
 * without a flash of the light theme, as long as the caller runs it before
 * mounting — then re-applies when the OS flips, which only matters in `auto`.
 *
 * @param doc - document to apply to.
 * @param win - window providing storage and the media query.
 * @returns a teardown that stops listening.
 */
export function startThemeSync(doc: Document = document, win: Window = window): () => void {
  const sync = (): void => applyReaderTheme(readStoredTheme(win), doc, prefersDarkNow(win))
  sync()
  let media: MediaQueryList | null = null
  try {
    media = win.matchMedia('(prefers-color-scheme: dark)')
    media.addEventListener('change', sync)
  } catch {
    media = null
  }
  return () => {
    try {
      media?.removeEventListener('change', sync)
    } catch {
      // Nothing to detach.
    }
  }
}
