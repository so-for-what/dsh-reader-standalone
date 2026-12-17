/**
 * Notes-by-article grouping tests: filename-convention pairing of summary /
 * annotations / review markdown under their article PDF, and orphan handling.
 * @module dsh-reader/tests/notes-overview
 */

import { describe, expect, it } from 'vitest'
import { groupNotesByArticle } from '../src/client/notes-overview.ts'

describe('notes-by-article grouping', () => {
  it('pairs summary/annotations/review markdown under the matching article', () => {
    const files = [
      { rel: '正式/Paper-A/Paper-A.pdf', name: 'Paper-A.pdf' },
      { rel: '正式/Paper-A/Paper-A.summary.md', name: 'Paper-A.summary.md' },
      { rel: '正式/Paper-A/Paper-A.annotations.md', name: 'Paper-A.annotations.md' },
      { rel: '正式/Paper-A/评价.md', name: '评价.md' },
    ]
    const { groups, orphans } = groupNotesByArticle(files)
    expect(groups).toHaveLength(1)
    expect(groups[0].article.name).toBe('Paper-A.pdf')
    expect(groups[0].notes.map((n) => n.name).sort()).toEqual(['Paper-A.annotations.md', 'Paper-A.summary.md', '评价.md'])
    expect(orphans).toHaveLength(0)
  })

  it('keeps notes whose article file is missing as orphans', () => {
    const { groups, orphans } = groupNotesByArticle([
      // The article PDF was removed; the sidecar survives and stays visible.
      { rel: '正式/Paper-B/Paper-B.summary.md', name: 'Paper-B.summary.md' },
      { rel: 'notes/reading-notes.md', name: 'reading-notes.md' },
    ])
    expect(groups).toHaveLength(0)
    expect(orphans.map((n) => n.name).sort()).toEqual(['Paper-B.summary.md', 'reading-notes.md'])
  })

  it('matches a review file against every PDF in the same directory', () => {
    const { groups, orphans } = groupNotesByArticle([
      { rel: '专题/A.pdf', name: 'A.pdf' },
      { rel: '专题/B.pdf', name: 'B.pdf' },
      { rel: '专题/评价.md', name: '评价.md' },
    ])
    expect(groups).toHaveLength(2)
    expect(groups.every((g) => g.notes.map((n) => n.name).includes('评价.md'))).toBe(true)
    expect(orphans).toHaveLength(0)
  })

  it('omits articles that have no notes at all', () => {
    const { groups, orphans } = groupNotesByArticle([
      { rel: '正式/Solo/Solo.pdf', name: 'Solo.pdf' },
      { rel: '正式/Linked/Linked.pdf', name: 'Linked.pdf' },
      { rel: '正式/Linked/Linked.summary.md', name: 'Linked.summary.md' },
    ])
    expect(groups).toHaveLength(1)
    expect(groups[0].article.name).toBe('Linked.pdf')
    expect(orphans).toHaveLength(0)
  })

  it('returns empty structures for an empty library', () => {
    expect(groupNotesByArticle([])).toEqual({ groups: [], orphans: [] })
  })
})
