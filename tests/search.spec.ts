/**
 * Whole-library search core tests: tokenization (CJK chars + latin words),
 * keyword relevance, the character unigram cosine (the zero-cost "content
 * approximation" layer), combined scoring, snippet extraction, and titles.
 * @module dsh-reader/tests/search
 */

import { describe, expect, it } from 'vitest'
import {
  combineScore,
  cosineOf,
  countTokens,
  keywordScore,
  matchedPassages,
  titleOf,
  tokenTotal,
  tokenizeText,
} from '../src/host/search.ts'

const CJK = /[\u4e00-\u9fff\u3040-\u30ff]/
const LATIN = /^[a-z0-9]+$/

describe('search math', () => {
  it('tokenizes Chinese characters and latin words', () => {
    const tokens = tokenizeText('触觉传感器 Tactile Policy 控制')
    expect(tokens).toEqual(['触', '觉', '传', '感', '器', 'tactile', 'policy', '控', '制'])
    for (const token of tokens) {
      expect(CJK.test(token) || LATIN.test(token)).toBe(true)
    }
  })

  it('counts tokens and their total', () => {
    const map = countTokens(['a', 'a', 'b'])
    expect(map.a).toBe(2)
    expect(map.b).toBe(1)
    expect(tokenTotal(map)).toBe(3)
  })

  it('computes cosine similarity from count maps', () => {
    const doc = countTokens(tokenizeText('触觉传感器 力觉 操作'))
    const similar = countTokens(tokenizeText('触觉传感器 灵巧操作'))
    const far = countTokens(tokenizeText('大语言模型 对话系统'))
    const similarScore = cosineOf(doc, tokenTotal(doc), similar, tokenTotal(similar))
    const farScore = cosineOf(doc, tokenTotal(doc), far, tokenTotal(far))
    expect(similarScore).toBeGreaterThan(0.2)
    expect(farScore).toBeLessThan(similarScore)
  })

  it('ranks keyword coverage over exact token presence', () => {
    const tokens = countTokens(['触', '觉'])
    expect(keywordScore(['触', '觉', '传'], tokens)).toBeCloseTo(2 / 3)
    expect(keywordScore(['传'], tokens)).toBe(0)
    expect(keywordScore([], tokens)).toBe(0)
  })

  it('combines keyword and vector into a blended score', () => {
    expect(combineScore(1, 0)).toBeCloseTo(0.4)
    expect(combineScore(0, 1)).toBeCloseTo(0.6)
    expect(combineScore(0.5, 0.5)).toBeCloseTo(0.5)
  })

  it('extracts query-relevant passages with page numbers', () => {
    const pages = [
      { page: 1, text: '引言：研究触觉传感器的抓取稳定性。' },
      { page: 4, text: '实验验证：触觉传感器在灵巧操作中的表现。' },
    ]
    const found = matchedPassages(pages, ['传', '感'], 2)
    expect(found.length).toBeGreaterThan(0)
    expect(found[0]).toMatchObject({ page: 1 })
    expect(found[0].snippet).toContain('触觉传感器')
  })

  it('derives display titles from rel paths', () => {
    expect(titleOf('正式/触觉-研究/tao.pdf')).toBe('tao')
    expect(titleOf('评价.md')).toBe('评价')
  })
})
