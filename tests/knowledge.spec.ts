/**
 * Tests for the knowledge-base pure helpers: article/note grouping by the
 * naming convention, read-status semantics, and the assembled markdown
 * document (TOC + per-article sections + note budgets).
 * @module dsh-reader/tests/knowledge
 */

import { describe, expect, it } from 'vitest'
import {
  KNOWLEDGE_DIR,
  assembleKnowledgeBaseMarkdown,
  groupKbArticles,
  isGroupedNote,
  isReadStatus,
  kbStats,
  type KbRawFile,
} from '../src/core/knowledge.ts'

function file(rel: string, kind: 'pdf' | 'md', content = ''): KbRawFile {
  return { rel, name: rel.split('/').pop() ?? rel, kind, status: 'todo', content }
}

describe('groupKbArticles', () => {
  it('pairs summary/annotations/review sidecars with their article', () => {
    const files = [
      file('正式/a/a.pdf', 'pdf'),
      file('正式/a/a.summary.md', 'md', 'S'),
      file('正式/a/a.annotations.md', 'md', 'A'),
      file('正式/a/评价.md', 'md', 'R'),
    ]
    const articles = groupKbArticles(files)
    expect(articles).toHaveLength(1)
    expect(articles[0]?.rel).toBe('正式/a/a.pdf')
    expect(articles[0]?.notes.map((note) => note.name).sort()).toEqual(['a.annotations.md', 'a.summary.md', '评价.md'])
  })

  it('groups sidecars only in the article’s own directory', () => {
    const files = [
      file('正式/a/a.pdf', 'pdf'),
      file('正式/b/a.summary.md', 'md', 'S'), // different dir → unlinked
    ]
    const articles = groupKbArticles(files)
    // The article is omitted because it has no same-dir notes.
    expect(articles).toHaveLength(0)
  })

  it('skips articles without notes entirely', () => {
    const articles = groupKbArticles([file('x.pdf', 'pdf')])
    expect(articles).toHaveLength(0)
  })

  it('carries the article reading status through the group', () => {
    const files = [
      { ...file('正式/a/a.pdf', 'pdf'), status: 'done' as const },
      file('正式/a/a.summary.md', 'md', 'S'),
    ]
    const articles = groupKbArticles(files)
    expect(articles[0]?.status).toBe('done')
  })
})

describe('isReadStatus / isGroupedNote / kbStats', () => {
  it('treats reading and done as read', () => {
    expect(isReadStatus('reading')).toBe(true)
    expect(isReadStatus('done')).toBe(true)
    expect(isReadStatus('todo')).toBe(false)
    expect(isReadStatus(undefined)).toBe(false)
  })

  it('recognizes the grouped note naming convention', () => {
    expect(isGroupedNote('a.summary.md')).toBe(true)
    expect(isGroupedNote('a.annotations.md')).toBe(true)
    expect(isGroupedNote('评价.md')).toBe(true)
    expect(isGroupedNote('notes.md')).toBe(false)
  })

  it('counts articles, notes and read articles', () => {
    const files = [
      { ...file('a.pdf', 'pdf'), status: 'done' as const },
      file('a.summary.md', 'md'),
      { ...file('b.pdf', 'pdf'), status: 'todo' as const },
      file('b.summary.md', 'md'),
    ]
    const articles = groupKbArticles(files)
    expect(kbStats(articles)).toEqual({ articles: 2, notes: 2, read: 1 })
  })
})

describe('assembleKnowledgeBaseMarkdown', () => {
  const articles = [
    { rel: '正式/a/a.pdf', title: 'Alpha', status: 'done' as const, notes: [{ name: 'a.summary.md', content: '## 要点\n第一点。' }] },
    { rel: '正式/b/b.pdf', title: 'Beta', status: 'reading' as const, notes: [{ name: 'b.annotations.md', content: 'P1: 这里很关键。' }] },
  ]

  it('emits a header, TOC and a section per article', () => {
    const md = assembleKnowledgeBaseMarkdown(articles)
    expect(md).toContain('# 阅读知识库')
    expect(md).toContain('共整理 2 篇文章')
    expect(md).toContain('## 目录')
    expect(md).toContain('## Alpha')
    expect(md).toContain('## Beta')
    expect(md).toContain('### a.summary.md')
    expect(md).toContain('第一点')
  })

  it('annotates the article status in its section', () => {
    const md = assembleKnowledgeBaseMarkdown(articles)
    expect(md).toContain('**状态**: 读完')
    expect(md).toContain('**状态**: 在读')
  })

  it('truncates oversized single notes', () => {
    const big = [{ ...articles[0]!, notes: [{ name: 'huge.md', content: 'x'.repeat(70_000) }] }]
    const md = assembleKnowledgeBaseMarkdown(big)
    expect(md).toContain('…笔记过长，已截断……')
  })

  it('exposes the knowledge directory constant', () => {
    expect(KNOWLEDGE_DIR).toBe('知识库')
  })
})
