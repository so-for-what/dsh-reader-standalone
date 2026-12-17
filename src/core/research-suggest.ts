/**
 * Research-question suggestions: "this paper you just finished answers *which*
 * of my questions?"
 *
 * The problem this solves is behavioural, not technical. Tagging a paper is the
 * step that makes 领域追溯 work at all, and it was a manual chore — which means
 * in practice it does not happen. So the map gets suggested *at the moment the
 * work is fresh* (the user just closed the paper), with one-click confirm.
 *
 * Three design rules, each of them a deliberate restraint:
 *
 * 1. **Never auto-write.** A suggestion is a proposal; the map is the reader's
 *    own research judgement. This is the same rule the AI tagger follows (it may
 *    not invent questions) — here it also may not act unasked.
 * 2. **Never propose a stance that is the reader's job.** Suggestions carry
 *    `borrows` / `background` only; "supports my argument" stays manual.
 * 3. **The suggestion must be able to shut up** (see `shouldSuggest`): two asks
 *    per paper at most, and a rejection streak silences the trigger entirely.
 *    Interruption cost has to stay below the benefit or the feature gets turned
 *    off — and a feature that is off helps nobody.
 *
 * Scoring is lexical by default (`scoreQuestions`): the questions the user writes
 * are dense with the exact domain terms that appear in abstracts ("力触高频"
 * / "动作生成"), so term overlap is both fast and good enough. The model path is
 * reserved for the case where lexical scoring is genuinely undecided.
 *
 * All functions here are pure — the host only reads stores and runs the model,
 * the client only renders.
 * @module dsh-reader/core/research-suggest
 */

import type { ResearchMapFile, ResearchQuestion } from './research-map.ts'
import { isLiveDocument } from './research-map.ts'
import type { ReadtimeRecord } from './readtime.ts'

/** One proposed question for one paper. */
export interface QuestionSuggestion {
  questionId: string
  text: string
  anchorId: string
  /** 0..1 confidence from the lexical scorer. */
  score: number
  /** The terms that produced the match, for "why this suggestion" display. */
  matched: string[]
}

/** A suggestion batch for one paper. */
export interface PaperSuggestion {
  rel: string
  suggestions: QuestionSuggestion[]
  /** How the list was produced. */
  via: 'lexical' | 'model' | 'none'
}

/** Per-paper interruption bookkeeping (persisted, so it survives restarts). */
export interface SuggestionMemory {
  /** Paper rel → how many times we have already asked. */
  asked: Record<string, number>
  /** Paper rel → the user said "none of these" (stop asking about it). */
  rejected: Record<string, true>
  /** Consecutive rejections across all papers; enough of them silences the trigger. */
  rejectStreak: number
}

/** An empty memory. */
export function emptySuggestionMemory(): SuggestionMemory {
  return { asked: {}, rejected: {}, rejectStreak: 0 }
}

/** Ask caps: how many times we may raise one paper, and the silence threshold. */
export const SUGGEST_MAX_ASKS = 2
export const SUGGEST_REJECT_STREAK_LIMIT = 3

/**
 * Should the automatic trigger ask about this paper right now?
 *
 * Deliberately narrow: only a paper the reader has not tagged, that is still
 * live (not trashed), that we have not already asked about twice, and only while
 * the user has not rejected three in a row.
 */
export function shouldSuggest(
  rel: string,
  map: ResearchMapFile,
  memory: SuggestionMemory,
): boolean {
  if (rel === '' || !isLiveDocument(rel)) return false
  if (map.papers[rel] !== undefined) return false // already tagged
  if (memory.rejected[rel] === true) return false // user said "none of these"
  if (memory.rejectStreak >= SUGGEST_REJECT_STREAK_LIMIT) return false
  return (memory.asked[rel] ?? 0) < SUGGEST_MAX_ASKS
}

/** Record that we asked about one paper (returns the new memory). */
export function recordAsk(memory: SuggestionMemory, rel: string): SuggestionMemory {
  const asked = { ...memory.asked }
  asked[rel] = (asked[rel] ?? 0) + 1
  return { ...memory, asked }
}

/** Record a rejection: this paper is done, and the streak grows. */
export function recordRejection(memory: SuggestionMemory, rel: string): SuggestionMemory {
  const rejected = { ...memory.rejected }
  rejected[rel] = true
  return { ...memory, rejected, rejectStreak: memory.rejectStreak + 1 }
}

/** Record an acceptance: resets the streak (the feature is proving useful). */
export function recordAcceptance(memory: SuggestionMemory, rel: string): SuggestionMemory {
  const asked = { ...memory.asked }
  delete asked[rel]
  const rejected = { ...memory.rejected }
  delete rejected[rel]
  return { asked, rejected, rejectStreak: 0 }
}

/**
 * Crude English stemmer for matching only.
 *
 * Abstracts are written in inflected forms — "sensors", "embodiments",
 * "transfers", "learning" — while the term pairs are stored in their base form.
 * Without folding, a question about 跨传感器迁移 misses a paper that says
 * "across different tactile sensors and embodiments" entirely, which reads as the
 * feature being broken.
 *
 * Deliberately conservative: strips only the plural/participle endings that
 * matter here and leaves short words alone ("analysis" must not become "analysi").
 */
export function stemEnglish(token: string): string {
  const word = token.toLowerCase()
  if (word.length <= 4) return word
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (word.endsWith('sses')) return word.slice(0, -2)
  if (word.endsWith('ses') || word.endsWith('xes') || word.endsWith('zes')) return word.slice(0, -2)
  if (word.endsWith('ing') && word.length > 6) return word.slice(0, -3)
  if (word.endsWith('ed') && word.length > 5) return word.slice(0, -2)
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us')) return word.slice(0, -1)
  return word
}

/**
 * Cross-language term pairs: the reader writes questions in Chinese, while the
 * papers (and their abstracts) are in English.
 *
 * This is the single most important detail in this module. Pure lexical overlap
 * across languages is **zero** — "力触高频信号如何对齐到动作生成节奏" and its own
 * abstract share no token, so a naive scorer ranks everything at 0 and the feature
 * looks broken. These pairs are what let a Chinese question find its English
 * paper. They are deliberately domain-scoped (the reader's field), not a general
 * translation dictionary: a general one would be wrong more often than right and
 * would drown the signal.
 */
const TERM_PAIRS: Array<[string, string[]]> = [
  ['触觉', ['tactile', 'touch', 'haptic']],
  ['视觉', ['vision', 'visual']],
  ['语言', ['language', 'linguistic']],
  ['表征', ['representation', 'embedding', 'feature']],
  ['力触', ['force', 'tactile force']],
  ['高频', ['high-frequency', 'high frequency']],
  ['信号', ['signal']],
  ['动作', ['action', 'motion']],
  ['生成', ['generation', 'generative', 'generate']],
  ['节奏', ['cadence', 'rhythm', 'temporal']],
  ['对齐', ['align', 'alignment', 'synchron']],
  ['时序', ['temporal', 'timing', 'sequence']],
  ['世界模型', ['world model', 'world-model']],
  ['预训练', ['pretrain', 'pre-train', 'pretraining']],
  ['交互', ['interaction', 'interactive']],
  ['替代', ['replace', 'substitute', 'instead of']],
  ['迁移', ['transfer', 'adaptation', 'generaliz']],
  ['传感器', ['sensor', 'transducer']],
  ['本体', ['embodiment', 'propriocept', 'morpholog']],
  ['数据', ['data', 'dataset']],
  ['稀缺', ['scarce', 'scarcity', 'limited', 'insufficient']],
  ['自监督', ['self-supervised', 'self supervised']],
  ['增广', ['augmentation', 'augment']],
  ['融合', ['fusion', 'fuse', 'multimodal']],
  ['多模态', ['multimodal', 'multi-modal']],
  ['操作', ['manipulation', 'manipulate']],
  ['灵巧', ['dexterous', 'dexterity']],
  ['接触', ['contact']],
  ['抓取', ['grasp', 'grasping']],
  ['仿真', ['simulation', 'simulator', 'sim-to-real']],
  ['迁移到真机', ['sim-to-real', 'reality gap']],
  ['基准', ['benchmark', 'evaluation']],
  ['标定', ['calibration', 'calibrate']],
  ['误差', ['error', 'accuracy', 'precision']],
  ['策略', ['policy', 'policies']],
  ['强化学习', ['reinforcement learning', 'rl']],
  ['扩散', ['diffusion']],
  ['流', ['flow']],
  ['变分', ['variational', 'vae']],
  ['预测', ['predict', 'prediction', 'forecast']],
]

/**
 * Expand one Chinese question into the English terms it would appear as in an
 * abstract. Longest terms are matched first so 世界模型 is not shredded into
 * 世界 + 模型 before it can map to "world model".
 */
export function crossLanguageTerms(text: string): string[] {
  const out: string[] = []
  const remaining = text
  const ordered = [...TERM_PAIRS].sort((a, b) => b[0].length - a[0].length)
  let cursor = 0
  while (cursor < remaining.length) {
    let hit: [string, string[]] | null = null
    for (const pair of ordered) {
      if (remaining.startsWith(pair[0], cursor)) {
        hit = pair
        break
      }
    }
    if (hit !== null) {
      out.push(...hit[1])
      cursor += hit[0].length
    } else {
      cursor += 1
    }
  }
  return out
}

/** Tokens that carry no topical signal in either language. */
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'of', 'for', 'and', 'or', 'in', 'on', 'to', 'with', 'by', 'from',
  'is', 'are', 'was', 'were', 'be', 'been', 'this', 'that', 'these', 'those', 'we',
  'our', 'it', 'its', 'as', 'at', 'via', 'using', 'based', 'towards', 'toward', 'new',
  '的', '了', '和', '与', '在', '是', '为', '把', '对', '从', '到', '及', '或', '而',
  '如何', '什么', '怎么', '哪些', '哪个', '能否', '是否', '可以', '怎样', '为什么',
])

/**
 * Tokenise text for overlap scoring.
 *
 * CJK has no word boundaries, so runs of Han characters are split into
 * **bigrams** — the standard trick that keeps "力触" and "触觉" distinguishable
 * without a segmenter. Latin text is lowercased and split on non-letters.
 */
export function tokenize(text: string): string[] {
  const out: string[] = []
  const lower = text.toLowerCase()
  // Latin / digit runs.
  // Hyphens are SEPARATORS, not word characters. Keeping them inside the token
  // turned a whole filename ("n0-twam-tactile-world-action-model-2607") into one
  // giant token, so "world" and "model" were never in the set and a tactile
  // world-model paper scored 0 against the world-model question. `+` and `#`
  // stay because they really are part of terms (c++, c#).
  for (const match of lower.matchAll(/[a-z][a-z0-9+#]{1,}/g)) {
    if (!STOP_WORDS.has(match[0])) out.push(match[0])
  }
  // Han runs → bigrams (single-char runs kept as-is).
  for (const match of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const run = match[0]
    if (run.length === 1) {
      out.push(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2)
      if (!STOP_WORDS.has(bigram)) out.push(bigram)
    }
  }
  return out
}

/**
 * Score every question against one paper's text.
 *
 * Two complementary signals, because neither works alone:
 *
 * - **Cross-language terms** (`crossLanguageTerms`): the question is Chinese and
 *   the abstract is English, so this is the only way the two can meet at all.
 *   A question whose domain terms appear in the abstract gets a large boost.
 * - **Lexical overlap** (`tokenize`): catches same-language matches, e.g. when
 *   the reader writes the question with an English acronym (VLA, GelSight) or the
 *   paper's title is echoed in the question.
 *
 * Coverage-weighted rather than raw counting: what matters is **how much of the
 * question's own vocabulary the paper speaks**, not how many tokens happen to
 * collide.
 */
export function scoreQuestions(
  questions: readonly ResearchQuestion[],
  paperText: string,
  limit = 3,
  /** The paper's title, when known. Title terms weigh double (see below). */
  paperTitle = '',
): QuestionSuggestion[] {
  // Stem both sides so "sensors"/"embodiments"/"transfers" in an abstract meet
  // "sensor"/"embodiment"/"transfer" in the term table.
  const paperTokens = new Set(tokenize(paperText).map(stemEnglish))
  if (paperTokens.size === 0) return []
  // A title is the authors' own statement of what the paper IS. *TacForeSight:
  // Force-Guided Tactile World Model* is a world-model paper even though its
  // abstract also talks about force signals and contact-rich manipulation — and
  // without this weighting the two more generic questions outranked it.
  const titleTokens = new Set(tokenize(paperTitle).map(stemEnglish))
  const lowerText = paperText.toLowerCase()
  const scored: QuestionSuggestion[] = []

  // Document frequency of each English term across the question set. A term that
  // appears in many questions (`representation`, `tactile`) cannot discriminate
  // between them — it must not count as much as a distinctive one (`world model`,
  // `self-supervised`). Without this, a paper matching only the generic half of
  // two questions ranks the wrong one first.
  const termFrequency = new Map<string, number>()
  const questionTerms = questions.map((question) => [...new Set(crossLanguageTerms(question.text))])
  for (const terms of questionTerms) {
    for (const term of terms) termFrequency.set(term, (termFrequency.get(term) ?? 0) + 1)
  }
  const questionCount = Math.max(1, questions.length)

  for (let index = 0; index < questions.length; index += 1) {
    const question = questions[index]
    const terms = questionTerms[index]
    const matchedTerms = terms.filter((term) => {
      // Multi-word terms ("world model") need all their words present, but NOT
      // necessarily adjacent: real papers say "world action model" and "world
      // model for action prediction". Requiring the exact phrase silently dropped
      // the single most important match — a tactile world-model paper scored 0
      // against the world-model question, and the UI then showed nothing.
      return term.trim().split(/[\s-]+/)
        .filter((word) => word !== '')
        .every((word) => paperTokens.has(stemEnglish(word)))
    })

    // Signal 2: same-language lexical overlap.
    const questionTokens = [...new Set(tokenize(question.text))]
    const matchedTokens = questionTokens.filter((token) => paperTokens.has(token))

    if (matchedTerms.length === 0 && matchedTokens.length === 0) continue

    // Score = how much of the question's DISTINCTIVE vocabulary the paper speaks.
    // Absolute distinctive mass, NOT coverage.
    //
    // Coverage (matched / all terms) is actively wrong here: a question that maps
    // to only three terms ("contact", "manipulation") scores 100% as soon as the
    // abstract says "contact-rich manipulation", while the truly correct question
    // maps to thirteen terms and can only reach ~15%. That ranked "sim-to-real
    // gap" above "tactile world model" for a paper literally titled *Tactile
    // World Model* — fewer terms won simply by having a smaller denominator.
    //
    // So: sum the IDF of the matched terms, and normalise by a SATURATING curve
    // rather than a per-question maximum. A question that lands three distinctive
    // terms is a strong match regardless of how many other terms it lists.
    let matchedWeight = 0
    for (const term of matchedTerms) {
      const idf = 1 / (termFrequency.get(term) ?? 1)
      // Terms whose words ALL appear in the title are worth double.
      const words = term.trim().split(/[\s-]+/).filter((word) => word !== '')
      const inTitle = words.length > 0 && words.every((word) => titleTokens.has(stemEnglish(word)))
      matchedWeight += idf * (inTitle ? 2 : 1)
    }
    // 1 - e^(-w/2): same monotone shape but half as fast, so strong matches still
    // separate. With 1-e^-w three genuinely relevant questions all landed at
    // 0.88~0.89 and the ranking became a coin flip.
    const termScore = 1 - Math.exp(-matchedWeight / 2)
    const tokenScore = questionTokens.length === 0 ? 0 : matchedTokens.length / questionTokens.length
    const score = Math.min(1, termScore * 0.9 + tokenScore * 0.1)

    scored.push({
      questionId: question.id,
      text: question.text,
      anchorId: question.anchor,
      score: Math.round(score * 100) / 100,
      matched: [...new Set([...matchedTerms, ...matchedTokens])].slice(0, 6),
    })
  }
  return scored.sort((a, b) => b.score - a.score).slice(0, limit)
}

/**
 * Is the lexical result too close to call?
 *
 * The model path costs quota, so it is reserved for genuine ambiguity: two
 * candidates within a hair of each other, or nothing clearing the floor.
 */
export const SUGGEST_MIN_SCORE = 0.12
export const SUGGEST_AMBIGUOUS_MARGIN = 0.08

export function needsModelHelp(scored: readonly QuestionSuggestion[]): boolean {
  if (scored.length === 0) return true
  if (scored[0].score < SUGGEST_MIN_SCORE) return true
  if (scored.length > 1 && scored[0].score - scored[1].score < SUGGEST_AMBIGUOUS_MARGIN) return true
  return false
}

/** Papers that have reading time but no tag — the suggestion worklist. */
export function untaggedReadPapers(
  map: ResearchMapFile,
  records: Readonly<Record<string, ReadtimeRecord>>,
): string[] {
  return Object.keys(records).filter((rel) => {
    if (map.papers[rel] !== undefined) return false
    if (!isLiveDocument(rel)) return false
    const record = records[rel]
    return record !== undefined && Object.values(record.days).some((ms) => ms > 0)
  })
}

/** Parse persisted memory; anything unreadable resets to empty rather than throwing. */
export function parseSuggestionMemory(raw: unknown): SuggestionMemory {
  if (typeof raw !== 'object' || raw === null) return emptySuggestionMemory()
  const record = raw as Partial<SuggestionMemory>
  const asked: Record<string, number> = {}
  if (typeof record.asked === 'object' && record.asked !== null) {
    for (const [rel, count] of Object.entries(record.asked)) {
      if (typeof count === 'number' && Number.isFinite(count) && count > 0) asked[rel] = count
    }
  }
  const rejected: Record<string, true> = {}
  if (typeof record.rejected === 'object' && record.rejected !== null) {
    for (const rel of Object.keys(record.rejected)) rejected[rel] = true
  }
  const streak = typeof record.rejectStreak === 'number' && Number.isFinite(record.rejectStreak)
    ? Math.max(0, Math.floor(record.rejectStreak))
    : 0
  return { asked, rejected, rejectStreak: streak }
}
