/**
 * Glossary pure helpers (shared): one workspace-wide term→definition table
 * maintained across articles. A term key is its normalized (lowercased,
 * collapsed) form so the same concept never spawns two entries; lookups match
 * the current selection by substring containment so a selected sentence can
 * surface a known term. No Node or DOM APIs — unit-testable.
 * @module dsh-reader/core/glossary
 */

/** One glossary entry. */
export interface GlossaryEntry {
  /** Display term. */
  term: string
  /** The definition (user-written or AI-assisted). */
  definition: string
  /** Optional alternative names / aliases (normalized for lookup). */
  aliases?: string[]
  /** Epoch ms of the last edit. */
  updatedAt: number
}

/** The persisted per-workspace glossary document. */
export interface GlossaryFile {
  /** Normalized term → entry. */
  terms: Record<string, GlossaryEntry>
}

/** Normalize a term into its stable key. */
export function normalizeTerm(term: string): string {
  return term.trim().toLowerCase().replace(/\s+/g, ' ')
}

/** Whether a lookup text contains a term (both normalized). */
function contains(selection: string, term: string): boolean {
  return selection.includes(term)
}

/**
 * Match glossary entries against the current selection. Exact (term ==
 * selection) wins; otherwise entries whose term is contained in the selection
 * or whose term contains the whole selection are returned. Best matches first.
 */
export function matchGlossary(entries: readonly GlossaryEntry[], selection: string): GlossaryEntry[] {
  const sel = normalizeTerm(selection)
  if (sel === '') return []
  const out: GlossaryEntry[] = []
  const seen = new Set<string>()
  const push = (entry: GlossaryEntry): void => {
    if (seen.has(entry.term)) return
    seen.add(entry.term)
    out.push(entry)
  }
  // Exact first.
  for (const entry of entries) {
    if (normalizeTerm(entry.term) === sel) push(entry)
  }
  // Then containment either way (selection contains term, or term contains
  // selection), preferring shorter/longer sensibly by adding in listing order.
  for (const entry of entries) {
    const term = normalizeTerm(entry.term)
    if (contains(sel, term) || contains(term, sel)) push(entry)
  }
  return out
}

/** Render the whole glossary as a markdown document (export / backup). */
export function toGlossaryMarkdown(entries: readonly GlossaryEntry[], title = '术语表'): string {
  const out: string[] = []
  out.push(`# ${title}`)
  out.push('')
  out.push(`共 ${entries.length} 条术语。`)
  out.push('')
  const sorted = [...entries].sort((a, b) => a.term.localeCompare(b.term, 'zh'))
  if (sorted.length > 0) {
    out.push('| 术语 | 定义 | 别名 |')
    out.push('| --- | --- | --- |')
    for (const entry of sorted) {
      const aliases = (entry.aliases ?? []).join('，')
      const def = entry.definition.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ')
      out.push(`| ${entry.term.replace(/\|/g, '\\|')} | ${def} | ${aliases} |`)
    }
    out.push('')
  }
  return out.join('\n').trimEnd() + '\n'
}
