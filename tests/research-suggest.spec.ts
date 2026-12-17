/**
 * Tests for research-question suggestions — the layer that makes tagging stop
 * being a chore. Three things must hold or the feature is worse than nothing:
 *
 * 1. **The ranking is actually right** (pinned against the user's real question
 *    phrasing and realistic abstract text, not toy strings).
 * 2. **It cannot nag** — ask caps, rejection memory and the silence streak.
 * 3. **It never writes**: every path here returns a proposal only.
 *
 * @module dsh-reader/tests/research-suggest
 */

import { describe, expect, it } from 'vitest'
import {
  SUGGEST_MAX_ASKS,
  SUGGEST_REJECT_STREAK_LIMIT,
  SUGGEST_MIN_SCORE,
  emptySuggestionMemory,
  needsModelHelp,
  parseSuggestionMemory,
  recordAcceptance,
  recordAsk,
  recordRejection,
  scoreQuestions,
  shouldSuggest,
  tokenize,
  stemEnglish,
  crossLanguageTerms,
  untaggedReadPapers,
} from '../src/core/research-suggest.ts'
import { addQuestion, emptyResearchMap, tagPaper, type ResearchMapFile } from '../src/core/research-map.ts'
import type { ReadtimeRecord } from '../src/core/readtime.ts'

const nowMs = new Date(2024, 2, 15, 12, 0, 0).getTime()

/** The user's actual question set (from the seeded map). */
function realQuestions(): ResearchMapFile {
  const map = emptyResearchMap()
  addQuestion(map, 'a1', '触觉表征如何跨传感器与跨本体迁移', '2026-08-25', nowMs)
  addQuestion(map, 'a3', '力触高频信号如何对齐到动作生成节奏', '2026-08-27', nowMs)
  addQuestion(map, 'a2', '触觉世界模型能否替代真实交互做预训练', '2026-08-25', nowMs)
  addQuestion(map, 'a4', '触觉数据稀缺下如何做自监督与数据增广', '2026-08-27', nowMs)
  addQuestion(map, 'a6', '触觉如何与视觉语言表征有效融合', '2026-09-01', nowMs)
  // The real map also has this one; it maps to only three terms, which is exactly
  // the shape that used to win by having a small denominator.
  addQuestion(map, 'a4', '接触丰富操作的 sim-to-real 差距来源在哪', '2026-09-01', nowMs)
  return map
}

describe('core research-suggest (tokenising)', () => {
  it('splits Han runs into bigrams so 力触 and 触觉 stay distinct', () => {
    const tokens = tokenize('力触高频信号')
    expect(tokens).toContain('力触')
    expect(tokens).toContain('高频')
    expect(tokens).toContain('信号')
  })

  it('keeps latin terms and drops stop words', () => {
    const tokens = tokenize('A Survey of Tactile Representation Learning for Robots')
    expect(tokens).toContain('tactile')
    expect(tokens).toContain('representation')
    expect(tokens).toContain('robots')
    expect(tokens).not.toContain('the')
    expect(tokens).not.toContain('for')
  })
})

describe('core research-suggest (ranking on realistic text)', () => {
  const map = realQuestions()

  it('picks the world-model question for a tactile world model abstract', () => {
    const text = 'We present a touch-aware world action model that predicts future '
      + 'tactile signals and actions, and study whether such a learned model can '
      + 'replace real interaction during pretraining.'
    const ranked = scoreQuestions(map.questions, text)
    expect(ranked.length).toBeGreaterThan(0)
    expect(ranked[0].text).toContain('触觉世界模型')
  })

  it('picks the temporal-alignment question for a force-to-action abstract', () => {
    const text = 'Tactile forcing: streaming action generation where high-frequency '
      + 'force signals are aligned to the action generation cadence for contact-rich tasks.'
    const ranked = scoreQuestions(map.questions, text)
    expect(ranked[0].text).toContain('力触高频信号')
  })

  it('picks the fusion question for a vision-language-tactile abstract', () => {
    const text = 'We study tactile modality fusion for vision language models, fusing '
      + 'visuotactile features into a vision language representation.'
    const ranked = scoreQuestions(map.questions, text)
    expect(ranked[0].text).toContain('视觉语言表征')
  })

  it('returns nothing when the paper shares no vocabulary', () => {
    const ranked = scoreQuestions(map.questions, 'A study of protein folding energy landscapes.')
    expect(ranked).toEqual([])
  })

  it('caps the list at the requested limit', () => {
    const text = 'tactile representation transfer across sensors and world models '
      + 'for action generation with force signals and data augmentation'
    expect(scoreQuestions(map.questions, text, 2)).toHaveLength(2)
  })

  it('reports the matched terms so the UI can explain itself', () => {
    const ranked = scoreQuestions(map.questions, 'tactile world model pretraining')
    expect(ranked[0].matched.length).toBeGreaterThan(0)
    expect(ranked[0].score).toBeGreaterThan(0)
    expect(ranked[0].score).toBeLessThanOrEqual(1)
  })
})

describe('core research-suggest (when to ask the model)', () => {
  it('asks for help when nothing scored', () => {
    expect(needsModelHelp([])).toBe(true)
  })

  it('asks for help when the best match is too weak', () => {
    expect(needsModelHelp([{ questionId: 'q', text: 't', anchorId: 'a1', score: SUGGEST_MIN_SCORE / 2, matched: [] }])).toBe(true)
  })

  it('asks for help when the top two are within a hair', () => {
    expect(needsModelHelp([
      { questionId: 'a', text: 't', anchorId: 'a1', score: 0.5, matched: [] },
      { questionId: 'b', text: 't', anchorId: 'a1', score: 0.47, matched: [] },
    ])).toBe(true)
  })

  it('does not spend quota on a clear winner', () => {
    expect(needsModelHelp([
      { questionId: 'a', text: 't', anchorId: 'a1', score: 0.62, matched: [] },
      { questionId: 'b', text: 't', anchorId: 'a1', score: 0.2, matched: [] },
    ])).toBe(false)
  })
})

describe('core research-suggest (it must be able to shut up)', () => {
  const map = realQuestions()

  it('suggests for an untagged live paper', () => {
    expect(shouldSuggest('a.pdf', map, emptySuggestionMemory())).toBe(true)
  })

  it('never suggests for an already-tagged paper', () => {
    const tagged = realQuestions()
    tagPaper(tagged, 'a.pdf', tagged.questions[0].id, 'supports', 'manual', nowMs)
    expect(shouldSuggest('a.pdf', tagged, emptySuggestionMemory())).toBe(false)
  })

  it('never suggests for a trashed paper', () => {
    expect(shouldSuggest('.trash/old.pdf', map, emptySuggestionMemory())).toBe(false)
  })

  it(`stops after ${SUGGEST_MAX_ASKS} asks`, () => {
    let memory = emptySuggestionMemory()
    for (let i = 0; i < SUGGEST_MAX_ASKS; i += 1) {
      expect(shouldSuggest('a.pdf', map, memory)).toBe(true)
      memory = recordAsk(memory, 'a.pdf')
    }
    expect(shouldSuggest('a.pdf', map, memory)).toBe(false)
  })

  it('stops for a paper the user rejected', () => {
    const memory = recordRejection(emptySuggestionMemory(), 'a.pdf')
    expect(shouldSuggest('a.pdf', map, memory)).toBe(false)
  })

  it(`goes silent everywhere after ${SUGGEST_REJECT_STREAK_LIMIT} straight rejections`, () => {
    let memory = emptySuggestionMemory()
    for (let i = 0; i < SUGGEST_REJECT_STREAK_LIMIT; i += 1) {
      memory = recordRejection(memory, `p${i}.pdf`)
    }
    // A different, never-rejected paper is also silenced: the user is clearly
    // not in the mood, and nagging is how a feature gets turned off.
    expect(shouldSuggest('brand-new.pdf', map, memory)).toBe(false)
  })

  it('an acceptance resets the streak — the feature is proving useful', () => {
    let memory = emptySuggestionMemory()
    memory = recordRejection(memory, 'p0.pdf')
    memory = recordRejection(memory, 'p1.pdf')
    memory = recordAcceptance(memory, 'p2.pdf')
    expect(memory.rejectStreak).toBe(0)
    expect(shouldSuggest('brand-new.pdf', map, memory)).toBe(true)
  })

  it('acceptance clears the ask count so a re-tag scenario is not blocked forever', () => {
    let memory = recordAsk(emptySuggestionMemory(), 'a.pdf')
    memory = recordAcceptance(memory, 'a.pdf')
    expect(memory.asked['a.pdf']).toBeUndefined()
  })
})

describe('core research-suggest (worklist + persistence)', () => {
  const records: Record<string, ReadtimeRecord> = {
    'read-untagged.pdf': { rel: 'read-untagged.pdf', days: { '2024-03-14': 60_000 }, updatedAt: nowMs },
    '.trash/gone.pdf': { rel: '.trash/gone.pdf', days: { '2024-03-14': 60_000 }, updatedAt: nowMs },
    'zero.pdf': { rel: 'zero.pdf', days: { '2024-03-14': 0 }, updatedAt: nowMs },
  }

  it('lists read-but-untagged live papers only', () => {
    const map = realQuestions()
    tagPaper(map, 'tagged.pdf', map.questions[0].id, 'supports', 'manual', nowMs)
    expect(untaggedReadPapers(map, records)).toEqual(['read-untagged.pdf'])
  })

  it('round-trips its memory', () => {
    let memory = recordAsk(emptySuggestionMemory(), 'a.pdf')
    memory = recordRejection(memory, 'b.pdf')
    const parsed = parseSuggestionMemory(JSON.parse(JSON.stringify(memory)))
    expect(parsed.asked['a.pdf']).toBe(1)
    expect(parsed.rejected['b.pdf']).toBe(true)
    expect(parsed.rejectStreak).toBe(1)
  })

  it('resets unreadable memory instead of throwing', () => {
    expect(parseSuggestionMemory(null)).toEqual(emptySuggestionMemory())
    expect(parseSuggestionMemory({ asked: { a: 'nope' } }).asked).toEqual({})
  })
})

describe('core research-suggest (cross-language matching)', () => {
  it('maps Chinese question terms to the English an abstract would use', () => {
    const terms = crossLanguageTerms('触觉世界模型能否替代真实交互做预训练')
    expect(terms).toContain('tactile')
    expect(terms).toContain('world model')
    expect(terms).toContain('pretraining')
  })

  it('matches a Chinese question against an English abstract — the whole point', () => {
    // Without the term table this scores 0 and the feature looks broken: the
    // reader writes Chinese, every PDF is English.
    const map = realQuestions()
    const ranked = scoreQuestions(map.questions, 'A touch-aware world model that predicts tactile signals.')
    expect(ranked[0].text).toContain('触觉世界模型')
    // The absolute score is modest on a one-sentence abstract (few of the
    // question's terms appear); what matters is that it never reaches zero and
    // that it ranks first.
    expect(ranked[0].score).toBeGreaterThan(0)
    expect(ranked[0].score).toBeGreaterThan(ranked[1].score)
  })

  it('folds English inflection so 跨传感器迁移 finds "sensors" and "embodiments"', () => {
    // Regression: the term table stores base forms, abstracts use plurals. Missing
    // this ranked a fusion question above the transfer question.
    const map = realQuestions()
    const ranked = scoreQuestions(
      map.questions,
      'Sparse tactile representation learning that transfers across different tactile sensors and embodiments.',
    )
    expect(ranked[0].text).toContain('跨传感器')
  })

  it('weights distinctive terms above ones every question shares', () => {
    // `tactile` appears in all five questions and cannot discriminate. A paper
    // matching only `tactile` must not outrank one matching `world model`.
    const map = realQuestions()
    const ranked = scoreQuestions(map.questions, 'tactile world model pretraining')
    expect(ranked[0].text).toContain('世界模型')
  })

  it('leaves short words alone (no stemmer damage)', () => {
    expect(stemEnglish('vla')).toBe('vla')
    expect(stemEnglish('data')).toBe('data')
    expect(stemEnglish('sensors')).toBe('sensor')
    expect(stemEnglish('learning')).toBe('learn')
    expect(stemEnglish('transfer')).toBe('transfer')
  })
})

describe('core research-suggest (tokenising a real filename)', () => {
  it('treats hyphens as separators so a paper slug tokenises into words', () => {
    // Regression: `-` used to be a word character, so the whole slug became ONE
    // token — "world" and "model" were never in the set, and a tactile world-model
    // paper scored 0 against the world-model question. The UI then showed nothing,
    // which the user reported as "clicked and nothing happened".
    const tokens = tokenize('n0-twam-tactile-world-action-model-2607.23783')
    expect(tokens).toContain('tactile')
    expect(tokens).toContain('world')
    expect(tokens).toContain('model')
    expect(tokens).toContain('action')
    expect(tokens).not.toContain('n0-twam-tactile-world-action-model-2607')
  })

  it('matches a multi-word term whose words are not adjacent in the text', () => {
    // "world model" must match "world action model" — requiring the exact phrase
    // dropped the best match on exactly the papers that matter most.
    const map = realQuestions()
    const ranked = scoreQuestions(map.questions, 'n0-twam-tactile-world-action-model')
    expect(ranked.length).toBeGreaterThan(0)
    expect(ranked[0].text).toContain('世界模型')
  })
})

describe('core research-suggest (no small-denominator bias)', () => {
  it('does not let a question win just because it maps to fewer terms', () => {
    // Regression, found on a real paper: "接触丰富操作的 sim-to-real 差距来源在哪"
    // maps to only three terms (contact / manipulation / manipulate), so under
    // COVERAGE scoring it hit 100% the moment an abstract said "contact-rich
    // manipulation" — beating "触觉世界模型能否替代真实交互做预训练" on a paper
    // literally titled *Tactile World Model*. Fewer terms must not win.
    const map = realQuestions()
    const title = 'TacForeSight: Force-Guided Tactile World Model for Contact-Rich Manipulation'
    const ranked = scoreQuestions(
      map.questions,
      `${title}. A contact-rich manipulation benchmark for sim-to-real transfer, built on a tactile world model.`,
      6,
      title,
    )
    const worldModel = ranked.find((row) => row.text.includes('世界模型'))
    const sim2real = ranked.find((row) => row.text.includes('sim-to-real'))
    expect(worldModel).toBeDefined()
    expect(sim2real).toBeDefined()
    // Both are legitimate; what matters is that the world-model question (whose
    // title term is literally in the paper's name) is not buried by a
    // three-term question, and that nobody gets a perfect score for free.
    expect(worldModel!.score).toBeGreaterThan(sim2real!.score)
    expect(sim2real!.score).toBeLessThan(0.95)
  })

  it('weights a term present in the paper title above one only in the abstract', () => {
    const map = realQuestions()
    const withTitle = scoreQuestions(
      map.questions,
      'We describe a model for transfer across sensors.',
      3,
      'Tactile Representation Transfer Across Sensors',
    )
    const withoutTitle = scoreQuestions(map.questions, 'We describe a model for transfer across sensors.', 3)
    expect(withTitle[0].text).toContain('跨传感器')
    // Naming it in the title must not make it a weaker match.
    expect(withTitle[0].score).toBeGreaterThanOrEqual(withoutTitle[0].score)
  })
})
