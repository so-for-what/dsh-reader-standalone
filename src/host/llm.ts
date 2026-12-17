/**
 * LLM service: drives the reader's AI sidebar — translate / elaborate /
 * question / template — through a host-supplied `LlmChannel`. No credentials
 * are stored here; provider routing, adapter quirks and retry policy all belong
 * to the host (the dsh adapter wraps the profile's `ctx.llm`; the standalone
 * server drives an OpenAI-compatible endpoint from its fixed model list).
 *
 * Answer-language default: simplified Chinese. Necessary exceptions (judged
 * here): a task whose job is to output another language (translate-only),
 * untranslatable proper nouns / terms / paper titles / code / API names (keep
 * or annotate the original on first use), or an explicit user request for
 * another language. Everything else must come back in Chinese.
 * @module dsh-reader/host/llm
 */

import type { ChannelMessage, LlmChannel } from './llm-channel.ts'
import type { AskMode, ModelOption, ReaderScope, ReaderTemplateKey, ReaderTemplateSet } from '../core/types.ts'

/** One prior turn of a multi-turn ask conversation (question or answer). */
export interface ChatTurn {
  role: 'user' | 'assistant'
  content: string
}

/**
 * A progress note a ask stream raises while it is still working: a transient
 * upstream failure it is about to retry, or an empty completion it is about to
 * re-ask. The client localizes it — the host never ships user-facing prose.
 */
export interface AskNote {
  /** `retry` = a transient failure; `empty` = a completed stream with no text. */
  kind: 'retry' | 'empty'
  /** 1-based number of the attempt that just failed. */
  attempt: number
  /** Total attempts the stream will make. */
  total: number
  /** Short upstream reason (already trimmed) for the tooltip / log. */
  reason: string
}

/**
 * Attempts one ask may make in total. `ctx.llm.stream` has no retry of its own
 * — the DSH retry policy is wired to the agent loop, not to plain LLM calls —
 * so a single transient 503/timeout/empty response used to surface as "the
 * reader produced no answer". Retrying only while no text has been emitted
 * keeps a partially streamed answer from being duplicated.
 *
 * Kept at three: a tunnel blip to the campus gateway reconnects within ~1s
 * (autossh restarts ssh the moment ServerAliveInterval x ServerAliveCountMax
 * trips), so the ~2.8s this ladder spans already rides out a reconnect.
 * Raising it would multiply the wait on a genuinely dead gateway without
 * buying much — and it is the retry *classification* below, not the count,
 * that decides whether a connection error is retried at all.
 */
export const ASK_MAX_ATTEMPTS = 3

/** Backoff before retry N (index 0 = before the 2nd attempt), in ms. */
const ASK_RETRY_DELAYS = [800, 2000]

/**
 * Wall-clock ceiling for the retry loop. The gateway's own idle watchdog can
 * spend five minutes on a single stalled attempt, so retrying unconditionally
 * would leave the sidebar spinning for a quarter of an hour; past this budget
 * the last failure is reported instead.
 */
const ASK_RETRY_TOTAL_BUDGET_MS = 240_000

/**
 * Whether a failed attempt is worth retrying: upstream throttling, gateway
 * errors, dropped/idle connections, or the school gateway's auth-timeout
 * hiccup. A 4xx that is not 408/429 (a real permission/format error) is not
 * retried — retrying it just burns quota.
 *
 * The connection-layer family matters more here than it looks. On this machine
 * `http://localhost:4000` is an autossh port-forward to the campus gateway, and
 * when that tunnel blips, the openai SDK reports a bare `Connection error.` —
 * a string that matches none of the HTTP-status/token patterns above. It used
 * to be classified as permanent and thrown on the first try, so a ~90s tunnel
 * hiccup surfaced to the user as "自动翻译检索词失败（Connection error.）"
 * even though `completeText` retries. Cover the SDK/undici/socket vocabulary
 * (`Connection error.`, `other side closed`, `UND_ERR_*`, …) so an idempotent
 * completion is re-sent instead of failing the whole search.
 */
export function isTransientAskFailure(message: string): boolean {
  return /\b(?:408|429|5\d\d)\b|timed?\s?out|timeout|terminated|ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EPIPE|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|UND_ERR_[A-Z_]+|socket hang up|fetch failed|connection (?:error|refused|reset|closed|aborted)|premature close|other side closed|network error|getaddrinfo|empty response|idle timeout/i.test(message)
}

/** Trim a failure message so a note stays a one-liner. */
function shortReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  const collapsed = message.replace(/\s+/g, ' ').trim()
  return collapsed.length > 120 ? `${collapsed.slice(0, 117)}…` : collapsed
}

/** Abortable sleep; rejects when the caller cancels during the backoff. */
function backoff(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const onAbort = (): void => { clearTimeout(timer); reject(new Error('aborted')) }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/** A requested AI call over the wire. */
export interface AskRequest {
  provider: string
  model: string
  mode: AskMode
  /** The text context for the model (selection, page, range, or full text). */
  text: string
  /** Target language only for translate mode. */
  targetLang?: 'zh' | 'en'
  /** User question only for question mode. */
  question?: string
  /** How broad the supplied text is; drives the wording of the prompt. */
  scope?: ReaderScope
  /** Preset lens only for template mode. */
  template?: ReaderTemplateKey
  /**
   * "Thinking intensity" — the adapter-owned reasoning effort level of the
   * exact provider/model route (one of the ids the model's `reasoning.efforts`
   * exposes, or the model's `reasoning.defaultEffort`). Absent = the provider
   * default. Forwarded verbatim to `GenerateOptions.reasoningEffort`.
   */
  reasoningEffort?: string
  /**
   * Prior question/answer turns of a continued conversation, replayed verbatim
   * before the current user message so the model can follow up. The current
   * `text` still carries the source passage, so earlier rounds do not need to
   * repeat it.
   */
  history?: ChatTurn[]
}

/**
 * Preset summarization lenses for one-click template generation. Each maps a
 * stable key to a human label and the instruction that shapes the answer. The
 * dimensions follow the user's deep-paper-reader skill (背景 / 动机 / 进展 /
 * 原理方法 / 实验) plus three common academic dimensions (贡献 / 局限 / 启发).
 */
export const READER_TEMPLATES: Readonly<Record<ReaderTemplateKey, { label: string; instruction: string }>> = {
  background: {
    label: '背景',
    instruction: '说明本文研究的问题处于什么领域背景，该问题为什么重要，以及本文针对的是哪类场景或任务。',
  },
  motivation: {
    label: '动机',
    instruction: '说明作者做这件事的动机：现有方法存在哪些不足或空白，本文要解决的具体痛点是什么。',
  },
  progress: {
    label: '进展',
    instruction: '梳理文中涉及的相关工作进展：已有方法如何演进、各自的思路与局限，以及本文相对它们的位置。',
  },
  method: {
    label: '原理方法',
    instruction: '归纳本文的核心原理与方法：整体管线（输入 → 各模块 → 输出）、关键设计选择与为什么这样设计。',
  },
  experiment: {
    label: '实验',
    instruction: '归纳实验部分：实验设置（数据集 / 基线 / 指标）、关键结果数字、消融与对比结论，标注提升幅度。',
  },
  contribution: {
    label: '贡献',
    instruction: '用一句话加条目式列出本文的核心贡献：做了什么以前没做过的事，创新点在 idea 层面还是工程层面。',
  },
  limitation: {
    label: '局限',
    instruction: '找出本文的真实局限：数据缺陷、方法盲区、未讨论的 tradeoff、实验矛盾或过拟合风险，不做套话。',
  },
  insight: {
    label: '启发',
    instruction: '归纳这篇能给你的研究带来的启发：可借鉴的设计、作者没做而你能做的地方，以及具体的下一步机会。',
  },
  survey_background: {
    label: '综述·背景',
    instruction: '说明这篇综述所处的研究领域及其重要性：该领域为什么值得系统梳理，综述开场建立的宏观图景是什么。',
  },
  survey_scope: {
    label: '综述·范围定位',
    instruction: '归纳综述的覆盖范围与定位：它梳理了哪些子主题 / 方法族 / 时间窗，纳入与排除哪些内容，它想回答的核心问题是什么。',
  },
  survey_taxonomy: {
    label: '综述·分类体系',
    instruction: '归纳综述采用的分类法 / 组织框架：作者按什么维度把领域内的工作分类（如按感知模态、表示粒度、学习范式、应用场景），每类涵盖什么。',
  },
  survey_lineage: {
    label: '综述·方法谱系',
    instruction: '梳理综述沿线各方法家族的代表性工作与演进脉络：关键节点方法、其思路、改进链，以及它们之间的继承 / 分叉关系。',
  },
  survey_comparison: {
    label: '综述·横向比较',
    instruction: '归纳综述中的横向比较：不同方法 / 流派在数据集、指标、适用场景、代价上的差异，综述给出的对比结论或档次划分是什么。',
  },
  survey_trends: {
    label: '综述·趋势',
    instruction: '提炼综述揭示的领域趋势：近年明显的技术走向、融合或分化方向、以及作者预测的下一个热点。',
  },
  survey_challenges: {
    label: '综述·挑战与开放问题',
    instruction: '归纳综述指出的当前挑战与未解决的开放问题：公认难点、评价缺失、理论或工程瓶颈，标的每类问题的具体表现。',
  },
  survey_gap: {
    label: '综述·缺口与你的机会',
    instruction: '从综述的开放问题与空白推导出可切入的缺口：综述没覆盖或没做好的地方、可借鉴的设计，以及具体下一步研究机会。',
  },
  survey_insight: {
    label: '综述·启发',
    instruction: '总结这篇综述整体给你的启发：整个领域的骨架如何、你能站在哪个位置做出差异化贡献，以及与你自己研究方向的接口。',
  },
}

/**
 * Which template set a key belongs to. The `survey_` prefix marks the
 * survey/review/tutorial set; everything else is the research-paper set.
 */
export function templateSetOf(key: ReaderTemplateKey | undefined): ReaderTemplateSet {
  if (key !== undefined && key.startsWith('survey_')) return 'survey'
  return 'paper'
}

/** The ordered keys of one template set (paper set first, then survey). */
export const PAPER_TEMPLATE_KEYS: readonly ReaderTemplateKey[] = [
  'background',
  'motivation',
  'progress',
  'method',
  'experiment',
  'contribution',
  'limitation',
  'insight',
]

/** The ordered keys of the survey set. */
export const SURVEY_TEMPLATE_KEYS: readonly ReaderTemplateKey[] = [
  'survey_background',
  'survey_scope',
  'survey_taxonomy',
  'survey_lineage',
  'survey_comparison',
  'survey_trends',
  'survey_challenges',
  'survey_gap',
  'survey_insight',
]

/** Human-readable label of a scope (used inside the prompt). */
function scopeLabel(scope: ReaderScope | undefined): string {
  if (scope === 'full') return '论文全文'
  if (scope === 'range') return '论文某一大段'
  if (scope === 'page') return '当前一页'
  return '选中的一段文字'
}

/** Language rule every Chinese-default mode must respect (see module doc). */
export const LANGUAGE_RULE =
  '始终用简体中文回答；仅以下情况允许英文（属于必要例外）：任务目标是输出另一种语言（如翻译成英文）、无法直接翻译的专有名词 / 术语 / 论文标题 / 代码 / API 名（首次出现可保留原文并附中文说明）、或用户明确要求其他语言。除此之外一律中文，不要中英混杂。'

/** Formula rule every academic mode must respect: emit renderable LaTeX.
 *  The reader renders `$...$` (inline) / `$$...$$` (display) through KaTeX,
 *  so ASCII handwritten math (x̂, x_m^k, σ = ε − x) must not be used. */
export const FORMULA_RULE =
  '数学公式一律写成标准 LaTeX 并用 `$...$`（行内）或 `$$...$$`（独立行）包裹，可用 `\\hat{x}`、`x_m^{k,j}`、`\\sigma_m^{k,j}`、`\\frac{d\\hat{x}}{d\\sigma}` 这样的写法；禁止用 ASCII 手写公式（如 x̂、x_m^k、σ = ε − x 这类不带 $ 且用 ASCII 表示上下标的形式），否则公式无法渲染。'

/**
 * Truncation budget for full-text contexts. A whole paper can exhaust the
 * model window and drown the question near the end; keep a head + tail slice
 * so the model always sees the question (injected into the system prompt
 * anyway) with enough surrounding text to answer. The budget is now derived
 * from the active model's advertised context window (see streamAsk), so
 * full-text passages far below the window ship intact instead of being cut at
 * an arbitrary 60k characters.
 */
const FULL_TEXT_HEAD = 48000
const FULL_TEXT_TAIL = 12000

/**
 * Fraction of a model's advertised context window reserved for the source
 * text. Headroom keeps room for the system prompt, replayed history, and the
 * answer itself.
 */
const WINDOW_SOURCE_FRACTION = 0.7

/**
 * Fallback character budget when a model's context window cannot be resolved
 * or advertised. Generous, far above the old hard-coded 60k — it only applies
 * when the window is unknown.
 */
const FALLBACK_CHAR_BUDGET = 1_200_000

/** Per-turn cap for replayed conversation history (safety against runaway turns). */
const HISTORY_TURN_BUDGET = 8000

/**
 * Aggregate cap on all replayed history turns combined. A long thread replayed
 * verbatim floods the window with the model's own past answers — the model then
 * pattern-matches to echoing them ("每个追问都返回同样的样板答案") instead of
 * following the new question. Keep only the most recent turns that fit.
 */
const HISTORY_TOTAL_BUDGET = 24_000

/**
 * Slice an over-long context text to an explicit character budget; unchanged
 * when within budget. The budget is derived from the model's token window
 * upstream (see charBudgetForWindow). Truncation keeps a head + tail slice
 * and a visible marker.
 */
function budgetText(text: string, budget: number): { text: string; truncated: boolean } {
  if (budget <= 0 || text.length <= budget) return { text, truncated: false }
  const headLen = Math.min(FULL_TEXT_HEAD, Math.max(0, Math.floor(budget * 0.8)))
  const head = text.slice(0, headLen)
  const tail = text.slice(-FULL_TEXT_TAIL)
  return { text: `${head}\n\n[…原文过长，已超过模型上下文预算，已节选首尾部分…]\n\n${tail}`, truncated: true }
}

/**
 * Convert a model's advertised token window into a conservative character
 * budget for the full-text source payload. Assumes 1 token ≈ 1 char (the
 * dense CJK case): for mixed/English text characters are fewer than tokens’
 * worth of characters at that density, so the slice can never exceed the
 * token window.
 */
function charBudgetForWindow(contextWindow: number): number {
  return Math.floor(Math.max(contextWindow, 0) * WINDOW_SOURCE_FRACTION)
}

/** Neutral statement of what the user handed over (info only, no instruction). */
function scopeStatement(scope: ReaderScope | undefined): string {
  if (scope === 'full') return '以下是用户提供的论文全文（可能较长或经节选）。'
  if (scope === 'range') return '以下是用户提供的论文中连续的一段（可能跨多页）。'
  if (scope === 'page') return '以下是用户提供的某一页的内容。'
  return '以下是用户选中的一段原文。'
}

/** Scope-aware instruction for the question mode. */
function questionScopeInstruction(request: AskRequest): string {
  if (request.scope === 'full') {
    return '用户提供的是论文全文（可能较长或经节选）。请务必先聚焦用户的问题，再到原文中定位与问题最相关的章节或段落作答，不要泛泛概述全文。'
  }
  if (request.scope === 'range') {
    return '用户提供的是论文中连续的一段（可能跨多页）。请基于该段回答问题，可通过它与前后文的联系给出完整理解。'
  }
  if (request.scope === 'page') {
    return '用户提供的是某一页的内容。请基于该页回答；若问题需要更大范围的信息，请说明该页未给出。'
  }
  return '用户提供的是选中的一段原文。请针对该段回答问题。'
}

/** Scope-aware instruction for the elaborate (deep-read) mode. */
function elaborateScopeInstruction(scope: ReaderScope | undefined): string {
  if (scope === 'full') {
    return '用户提供的是论文全文（可能较长或经节选）。解读时先定位与本次解读最相关的章节，再围绕它展开，不要逐段流水账。'
  }
  if (scope === 'range') {
    return '这段可能跨多页，请把它当作一个整体来解读，并说明它在全文论证中的位置。'
  }
  if (scope === 'page') {
    return '请解读这一页的内容，并说明它在全文中的位置与作用。'
  }
  return '请针对这段选中的文字做深度解读。'
}

/**
 * Building blocks shared by the non-question modes: 引用 + 区分原文/推断 +
 * 信息不足如实说 + 中文默认。避免每个模式重复一整段长文案。
 */
const EVIDENCE_RULE = '尽量引用原文关键语句（可注明位于哪一部分或第几页）作为依据；区分「原文明确说的」与「你的合理推断」；原文没有的信息不要编造。'
const HONEST_BUDGET_RULE = '若原文过长或被节选而导致信息不足，请明确说明「该信息在原文（或已节选部分）中没有」，不要猜。'

/** Build the system prompt for one ask mode. */
function systemPromptFor(request: AskRequest): string {
  if (request.mode === 'translate') {
    // Translate is the canonical "necessary" exception: its job is to output
    // the target language, so no Chinese-default rule applies here. It does
    // keep terminology accuracy and structure.
    const target = request.targetLang === 'en' ? '英文' : '中文'
    if (target === '英文') {
      return '你是一个翻译助手。把用户提供的文本翻译成英文。只输出译文，不要输出任何解释或原文。术语、专有名词、数值、公式、代码保持准确；长句可按英文习惯适当拆分，但不要遗漏语义；保持原文的段落与列表结构。'
    }
    return '你是一个翻译助手。把用户提供的文本翻译成中文。只输出译文，不要输出任何解释或原文。术语、专有名词、数值、公式、代码保持准确，专有名词可保留英文原名（第一次出现时可附中文说明）；不要过度意译造成歧义；保持原文的段落与列表结构。'
  }
  if (request.mode === 'elaborate') {
    return [
      '你是阅读器的精读助手，负责对用户选中的内容做深度解读。',
      elaborateScopeInstruction(request.scope),
      '请按这个结构组织解读（每部分用简短标题）：',
      '1. 核心意思：一句话点出这段主要讲了什么。',
      '2. 关键概念：解释这段里的关键术语 / 方法 / 变量，必要时保留英文原名并附中文说明。',
      '3. 逻辑与作用：这段在论文论证链中的位置——承接前面什么、引出后面什么、解决什么问题。',
      '4. 可借鉴处：这段中值得注意的方法、表述或设计（没有就略过，不要硬凑）。',
      EVIDENCE_RULE,
      HONEST_BUDGET_RULE,
      FORMULA_RULE,
      LANGUAGE_RULE,
    ].join('')
  }
  if (request.mode === 'summarize') {
    return [
      '你是一个读书笔记助手。用户会提供一份 PDF 的全部划词笔记（每条标注了页码、类型与评论）。',
      '请把它们归纳成条理清晰的要点总结：按主题分组（而不是按出现顺序流水账），合并相似观点，保留每条评论的核心信息与其页码标注；如果某些评论彼此矛盾，请指出。',
      EVIDENCE_RULE,
      FORMULA_RULE,
      LANGUAGE_RULE,
    ].join('')
  }
  if (request.mode === 'define') {
    return [
      '你是学术术语表助手。用户会给一个术语 / 关键词，请给出简洁的学术定义。',
      '用简体中文 1-2 句话讲清它的核心含义；若该词有常用英文全称、缩写或中文别称，请一并给出；必要时附一个最典型的例子或场景。',
      '只输出定义本身，不要客套话，不要罗列其它含义。',
      FORMULA_RULE,
    ].join('')
  }
  if (request.mode === 'template') {
    const template = (request.template !== undefined
      ? READER_TEMPLATES[request.template]
      : undefined) ?? READER_TEMPLATES.background
    return [
      '你是一个学术论文精读助手。',
      `用户会提供${scopeLabel(request.scope)}，请只针对「${template.label}」这一维度做归纳。`,
      template.instruction,
      '直接输出条理清晰的归纳内容，分点呈现，不要客套，不要输出与维度无关的内容。',
      HONEST_BUDGET_RULE,
      FORMULA_RULE,
      LANGUAGE_RULE,
    ].join('')
  }
  // question mode — the question is promoted into the system prompt itself so
  // the model always sees it before any (possibly long) source text, then
  // echoed in the user message as well.
  const question = request.question?.trim() ?? ''
  const isFollowUp = (request.history?.length ?? 0) > 0
  const qBlock = question === '' ? '' : `\n[用户的问题]\n${question}\n请务必回答这个问题本身，而不是泛泛介绍文档内容。`
  // A follow-up asks within the SAME conversation: the model must not re-explain
  // basics it already covered (symbol definitions, where formulas came from,
  // term meanings) — echoing the previous rounds' boilerplate is exactly the
  // failure users report ("每个追问都是同一段样板答案"). Keep it, and only
  // briefly reference prior context when the new question needs it.
  const followUpRule = isFollowUp
    ? '这是对同一篇文献的连续追问：前几轮已经解释过的基础内容（符号定义、公式来历、术语含义等）不要再原样复述；请直接围绕本轮新问题作答，若新问题需要，则在前几轮已有讲解的基础上只做必要的简要衔接。'
    : ''
  return [
    '你是一个学术阅读问答助手。',
    questionScopeInstruction(request),
    qBlock,
    followUpRule,
    '回答要求：先直接给出结论再展开依据；尽量引用原文关键语句作支撑（可注明位于哪一部分或第几页）；明确区分「原文已说明」与「原文未提及但可合理推断」；原文没有相关信息时如实说明「原文未提及」，不要编造或臆测。',
    '若原文过长或被节选而导致信息不足，请明确指出「该问题所需信息在原文(或已节选部分)中没有」，不要猜正确答案。',
    FORMULA_RULE,
    LANGUAGE_RULE,
  ].filter(Boolean).join('')
}

/**
 * Workspace-neutral LLM service for the reader.
 */
export class LlmService {
  constructor(private readonly channel: LlmChannel) {}

  /** List every live provider/model pair for the sidebar selector. */
  async listModels(): Promise<ModelOption[]> {
    const out: ModelOption[] = []
    const providers = this.channel.listProviders()
    for (const provider of providers) {
      try {
        const models = await this.channel.listModels(provider.id)
        for (const model of models) {
          // Pass the catalog's human-readable names through (the shell's model
          // menu renders the same `name`); the UI falls back to ids when absent.
          out.push({
            provider: provider.id,
            ...(provider.name !== undefined ? { providerName: provider.name } : {}),
            id: model.id,
            ...(model.name !== undefined ? { name: model.name } : {}),
            ...(await this.reasoningOf(provider.id, model.id)),
          })
        }
      } catch {
        // A provider that fails its catalog must not hide the others.
      }
    }
    return out
  }

  /**
   * Resolve the adapter-owned reasoning-effort menu for one exact
   * provider/model route, or nothing when the model does not expose one (and
   * never when resolution fails — a model without reasoning info must not
   * break the whole listing).
   */
  private async reasoningOf(provider: string, model: string): Promise<Pick<ModelOption, 'reasoning'>> {
    try {
      const resolved = await this.channel.resolveModelInfo(provider, model)
      const reasoning = resolved.reasoning
      if (reasoning === undefined || reasoning.efforts.length === 0) return {}
      return {
        reasoning: {
          efforts: reasoning.efforts.map((effort) => ({
            id: effort.id,
            name: effort.name,
            ...(effort.description !== undefined ? { description: effort.description } : {}),
          })),
          ...(reasoning.defaultEffort !== undefined ? { defaultEffort: reasoning.defaultEffort } : {}),
        },
      }
    } catch {
      return {}
    }
  }

  /**
   * Resolve the advertised context window (tokens) of one provider/model, or
   * NaN when the window cannot be discovered (resolution threw / not
   * advertised). Used to size the full-text budget so an in-window paper ships
   * intact.
   */
  async contextWindowOf(provider: string, model: string): Promise<number> {
    try {
      const resolved = await this.channel.resolveModelInfo(provider, model)
      return resolved.context?.contextWindow ?? NaN
    } catch {
      return NaN
    }
  }

  /**
   * Stream visible text deltas for one ask request, retrying transient upstream
   * failures while no text has been emitted yet.
   *
   * Why this exists: `ctx.llm.stream` is a bare adapter call — the configured
   * provider `retryPolicy` is consumed by the agent loop, not by plain LLM
   * calls — so the school gateway's sporadic `503 Authentication timed out.
   * Please retry shortly.`, its idle-timeout teardown, and its empty
   * completions all used to reach the reader as "no answer at all". Each retry
   * is announced through `onNote` so the sidebar can show that work is ongoing
   * instead of sitting silent.
   *
   * @param request - the ask to run.
   * @param signal - caller abort; also cancels a pending backoff.
   * @param onNote - optional progress sink (transient failure / empty answer).
   * @param onReasoning - optional sink for a reasoning model's chain of
   *   thought. Deliberately a *side* channel (not part of the yielded text):
   *   thinking is progress, never the answer, and must not reach anything that
   *   treats the yielded strings as output.
   */
  async *streamAsk(request: AskRequest, signal?: AbortSignal, onNote?: (note: AskNote) => void, onReasoning?: (text: string) => void): AsyncIterable<string> {
    const startedAt = Date.now()
    for (let attempt = 1; ; attempt += 1) {
      let emitted = false
      try {
        for await (const delta of this.streamOnce(request, signal, onReasoning)) {
          emitted = true
          yield delta
        }
        // A completed stream that produced nothing is the school gateway's
        // "empty response" failure mode: retry it like any other transport
        // error instead of handing the sidebar a blank answer.
        if (emitted || attempt >= ASK_MAX_ATTEMPTS || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) return
        onNote?.({ kind: 'empty', attempt, total: ASK_MAX_ATTEMPTS, reason: 'empty response' })
        await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2000, signal)
      } catch (error) {
        if (emitted || signal?.aborted || attempt >= ASK_MAX_ATTEMPTS || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) throw error
        if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error
        onNote?.({ kind: 'retry', attempt, total: ASK_MAX_ATTEMPTS, reason: shortReason(error) })
        await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2000, signal)
      }
    }
  }

  /** One attempt at the ask stream (no retry). Throws on model failure. */
  private async *streamOnce(request: AskRequest, signal?: AbortSignal, onReasoning?: (text: string) => void): AsyncIterable<string> {
    // The user question must reach the model: it is promoted into the system
    // prompt (see systemPromptFor) AND placed as the last block of the current
    // user message below, so a long full-text context can neither push it out
    // of the visible window nor bury it — the tokens immediately preceding the
    // generation are the question itself.
    const window = await this.contextWindowOf(request.provider, request.model)
    const budget = Number.isFinite(window) ? charBudgetForWindow(window) : FALLBACK_CHAR_BUDGET
    const sourced = budgetText(request.text, budget)
    const question = request.mode === 'question' ? (request.question?.trim() ?? '') : ''
    const truncatedNote = '[以上为用户提供的原文，因过长已节选首尾；若需要的信息不在其中，请如实说明。]'
    const blocks: Array<{ type: 'text'; text: string }> = []
    if (question !== '') {
      // Source first, question LAST: the newest tokens prime the model to answer
      // the specific question rather than recap the passage (the failure mode of
      // every-follow-up-returns-the-same-boilerplate).
      blocks.push({ type: 'text', text: `${scopeStatement(request.scope)}\n\n${sourced.text}` })
      if (sourced.truncated) blocks.push({ type: 'text', text: truncatedNote })
      blocks.push({ type: 'text', text: `[用户的问题]\n${question}\n请务必回答这个问题本身，而不是泛泛介绍文档内容。` })
    } else {
      // Non-question modes get a neutral scope label so the model knows what
      // slice it is reading and whether it was trimmed.
      blocks.push({ type: 'text', text: `${scopeStatement(request.scope)}\n\n${sourced.text}` })
      if (sourced.truncated) blocks.push({ type: 'text', text: truncatedNote })
    }
    // Multi-block content is joined into one body: the neutral channel carries
    // text, and the adapter re-materialises it in whatever shape its provider
    // wants (the dsh adapter turns it back into a single text block).
    const userMessage: ChannelMessage = { role: 'user', text: blocks.map((block) => block.text).join('\n\n') }

    // Replay the earlier question/answer turns verbatim (per-turn capped) so a
    // follow-up question keeps the whole conversation's context; the current
    // user message that follows always carries the source passage itself. The
    // newest turns that fit the aggregate budget are kept — replaying a huge
    // thread wholesale feeds the model its own long past answers and makes it
    // echo them instead of answering the new question.
    //
    // History replay is plain role+text: re-materialising it through whatever
    // message shape a provider needs is the channel adapter's job (the dsh
    // adapter attaches the `source`/`id` its OpenAI serializer reads back).
    const historyTurns = request.history ?? []
    const recent: ChatTurn[] = []
    let remaining = HISTORY_TOTAL_BUDGET
    for (let i = historyTurns.length - 1; i >= 0 && remaining > 0; i -= 1) {
      const turn = historyTurns[i]!
      const cappedLen = Math.min(turn.content.length, HISTORY_TURN_BUDGET)
      if (cappedLen === 0) continue
      if (cappedLen > remaining) break // an older turn would bust the budget; stop
      remaining -= cappedLen
      recent.unshift(turn)
    }
    const messages: ChannelMessage[] = []
    for (const turn of recent) {
      const text = turn.content.length > HISTORY_TURN_BUDGET
        ? turn.content.slice(0, HISTORY_TURN_BUDGET)
        : turn.content
      messages.push({ role: turn.role, text })
    }
    messages.push(userMessage)

    for await (const chunk of this.channel.stream({
      provider: request.provider,
      model: request.model,
      system: systemPromptFor(request),
      messages,
      temperature: 0.3,
      signal,
      ...(request.reasoningEffort !== undefined && request.reasoningEffort !== ''
        ? { reasoningEffort: request.reasoningEffort }
        : {}),
    })) {
      if (chunk.type === 'text-delta') {
        yield chunk.text
      } else if (chunk.type === 'reasoning-delta') {
        // Side channel, never part of the answer. On the campus gateway the
        // first visible answer character arrived 79s in while this channel had
        // been flowing since 2s — dropping it is what made the sidebar look
        // frozen for over a minute on a full-text question.
        onReasoning?.(chunk.text)
      } else if (chunk.type === 'finish') {
        // The types promise a `reason` on every finish, but some OpenAI-
        // compatible routes drop it on abnormal teardown (a closed connection
        // after a long follow-up turn, or a truncated answer) — reading
        // `chunk.reason.kind` directly then throws "Cannot read properties of
        // undefined (reading 'kind')". Treat a missing or non-error reason as
        // a normal (possibly truncated) end so a long ask never hard-fails.
        const reason = chunk.reason as { kind?: string; failure?: { message?: string } } | undefined
        if (reason?.kind === 'error') {
          throw new Error(reason.failure?.message ?? 'model stream ended with an error')
        }
      }
    }
  }

  /** One-shot completion (collected, non-streaming) for search support tasks. */
  async completeText(options: {
    provider: string
    model: string
    system: string
    user: string
    maxTokens?: number
    signal?: AbortSignal
    /** Thinking intensity for this call (opaque id from the model's own menu). */
    reasoningEffort?: string
  }): Promise<string> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        const text = await this.completeOnce(options)
        // An empty completion is the school gateway's other failure mode (the
        // stream ends cleanly with zero text). Returning it lets the caller
        // mistake "no answer" for "a scored batch" — the recommender used to
        // turn one empty reply into a whole batch of invented scores. Retry it
        // exactly like a transport hiccup.
        if (text !== '' || options.signal?.aborted || attempt >= ASK_MAX_ATTEMPTS) return text
      } catch (error) {
        if (options.signal?.aborted || attempt >= ASK_MAX_ATTEMPTS) throw error
        if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error
      }
      await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2000, options.signal)
    }
  }

  /** One completion attempt (no retry). */
  private async completeOnce(options: {
    provider: string
    model: string
    system: string
    user: string
    maxTokens?: number
    signal?: AbortSignal
    reasoningEffort?: string
  }): Promise<string> {
    const messages: ChannelMessage[] = [{ role: 'user', text: options.user }]
    let output = ''
    for await (const chunk of this.channel.stream({
      provider: options.provider,
      model: options.model,
      system: options.system,
      messages,
      temperature: 0.2,
      maxTokens: options.maxTokens ?? 1024,
      signal: options.signal,
      // Same mapping the ask path uses: '' means "let the provider default
      // decide" and must NOT be forwarded (the school gateway 400s on an empty
      // / unknown effort).
      ...(options.reasoningEffort !== undefined && options.reasoningEffort !== ''
        ? { reasoningEffort: options.reasoningEffort }
        : {}),
    })) {
      if (chunk.type === 'text-delta') {
        output += chunk.text
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason as { kind?: string; failure?: { message?: string } } | undefined
        if (reason?.kind === 'error') {
          throw new Error(reason.failure?.message ?? 'model completion failed')
        }
      }
    }
    return output.trim()
  }

  /** Stream an answer restricted to the user's own read-paper notes (KB mode). */
  async *streamKbAsk(options: {
    provider: string
    model: string
    question: string
    notesText: string
    signal?: AbortSignal
  }): AsyncIterable<string> {
    const startedAt = Date.now()
    for (let attempt = 1; ; attempt += 1) {
      let emitted = false
      try {
        for await (const delta of this.streamKbOnce(options)) {
          emitted = true
          yield delta
        }
        if (emitted || attempt >= ASK_MAX_ATTEMPTS || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) return
        await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2000, options.signal)
      } catch (error) {
        if (emitted || options.signal?.aborted || attempt >= ASK_MAX_ATTEMPTS || Date.now() - startedAt >= ASK_RETRY_TOTAL_BUDGET_MS) throw error
        if (!isTransientAskFailure(error instanceof Error ? error.message : String(error))) throw error
        await backoff(ASK_RETRY_DELAYS[attempt - 1] ?? 2000, options.signal)
      }
    }
  }

  /** One KB ask attempt (no retry). */
  private async *streamKbOnce(options: {
    provider: string
    model: string
    question: string
    notesText: string
    signal?: AbortSignal
  }): AsyncIterable<string> {
    const system = [
      '你是个人文献知识库助手。用户只允许你依据下面提供的「已读论文笔记」回答问题。',
      '严格以笔记内容为准：笔记里有的信息直接回答并尽量注明来自哪篇/哪条笔记；笔记里没有的信息，明确说「笔记中未涉及」，不要编造或外延。',
      '回答用简体中文，先给结论再给依据，分点呈现。',
      FORMULA_RULE,
    ].join('')
    const messages: ChannelMessage[] = [{
      role: 'user',
      text: `[用户问题]\n${options.question}\n\n[已读论文笔记]\n${options.notesText}`,
    }]
    for await (const chunk of this.channel.stream({
      provider: options.provider,
      model: options.model,
      system,
      messages,
      temperature: 0.2,
      signal: options.signal,
    })) {
      if (chunk.type === 'text-delta') {
        yield chunk.text
      } else if (chunk.type === 'finish') {
        const reason = chunk.reason as { kind?: string; failure?: { message?: string } } | undefined
        if (reason?.kind === 'error') {
          throw new Error(reason.failure?.message ?? 'model stream ended with an error')
        }
      }
    }
  }
}
