/**
 * Tests for the table pure helpers: markdown → parse → CSV / markdown
 * conversion, escaped-pipe splitting, and locating a table inside a
 * prose-wrapped reply. Plus the host OcrService's table task (returns MD +
 * CSV derived from the vision reply).
 * @module dsh-reader/tests/table
 */

import { describe, expect, it, vi } from 'vitest'
import {
  csvCell,
  extractTableCsv,
  isTableDivider,
  parseMarkdownTable,
  splitMarkdownRow,
  tableToCsv,
  tableToMarkdown,
} from '../src/core/table.ts'
import { OcrService } from '../src/host/ocr.ts'

const TABLE = [
  '| Model | Acc | FPS |',
  '| --- | --- | --- |',
  '| Ours | 0.93, 0.95 | 42 |',
  '| Baseline | "0.87" | 60 |',
].join('\n')

describe('markdown table parsing', () => {
  it('splits a row into cells, ignoring escaped pipes', () => {
    expect(splitMarkdownRow('| a \\| b | c |')).toEqual(['a | b', 'c'])
    expect(isTableDivider('| --- | :---: |')).toBe(true)
    expect(isTableDivider('| a | b |')).toBe(false)
  })

  it('parses a table block into rows (divider skipped)', () => {
    const rows = parseMarkdownTable(TABLE)
    expect(rows).toHaveLength(3)
    expect(rows[0]).toEqual(['Model', 'Acc', 'FPS'])
    expect(rows[2]).toEqual(['Baseline', '"0.87"', '60'])
  })
})

describe('CSV conversion', () => {
  it('quotes only cells that need it', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell('0.93, 0.95')).toBe('"0.93, 0.95"')
    expect(csvCell('he said "hi"')).toBe('"he said ""hi"""')
  })

  it('converts table rows to a CSV string', () => {
    const csv = tableToCsv([
      ['Model', 'Acc'],
      ['Ours', '0.93, 0.95'],
    ])
    expect(csv).toBe('Model,Acc\nOurs,"0.93, 0.95"')
  })

  it('rebuilds a clean markdown table', () => {
    const md = tableToMarkdown([['a', 'b'], ['1', '2']])
    expect(md.split('\n')).toHaveLength(3)
    expect(md).toContain('| a | b |')
    expect(md).toContain('| 1 | 2 |')
  })
})

describe('extractTableCsv', () => {
  it('extracts the first table from a prose-wrapped reply', () => {
    const reply = `Here is the table:\n${TABLE}\nThat is all.`
    const out = extractTableCsv(reply)
    expect(out.markdown).toContain('| Model |')
    expect(out.csv).toContain('Model,Acc,FPS')
    expect(out.rowCount).toBe(2)
  })

  it('returns an empty result when no table is present', () => {
    expect(extractTableCsv('just prose')).toEqual({ markdown: '', csv: '', rowCount: 0 })
  })

  it('keeps CSV columns aligned by padding short rows', () => {
    const out = extractTableCsv('| a | b |\n| --- | --- |\n| only-first |')
    expect(out.csv).toBe('a,b\nonly-first,')
  })
})

describe('OcrService table task', () => {
  it('derives CSV from the vision table reply', async () => {
    const before = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = 'sk-test'
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: TABLE } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch)
      const service = new OcrService()
      const result = await service.recognize('data:image/png;base64,EEEE', 'table', 'qwen3.6-chat')
      expect(result.markdown).toContain('| Model |')
      expect(result.csv).toContain('Model,Acc,FPS')
      expect(result.rowCount).toBe(2)
      vi.unstubAllGlobals()
    } finally {
      if (before === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = before
    }
  })

  it('throws a readable error when no table is recognized', async () => {
    const before = process.env.DEEPSEEK_API_KEY
    process.env.DEEPSEEK_API_KEY = 'sk-test'
    try {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        choices: [{ message: { content: 'not a table' } }],
      }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch)
      const service = new OcrService()
      await expect(service.recognize('data:image/png;base64,FFFF', 'table')).rejects.toThrow(/未识别出表格/)
      vi.unstubAllGlobals()
    } finally {
      if (before === undefined) delete process.env.DEEPSEEK_API_KEY
      else process.env.DEEPSEEK_API_KEY = before
    }
  })
})
