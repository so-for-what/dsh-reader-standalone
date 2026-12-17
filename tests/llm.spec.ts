/**
 * LlmService tests with a mocked ctx.llm: model listing, delta assembly,
 * error propagation from terminal error finishes, system-prompt shaping,
 * and the multi-turn history construction (a follow-up replay must produce
 * fully-formed SDK messages — the missing `source` used to crash the OpenAI
 * adapter with "Cannot read properties of undefined (reading 'kind')").
 */

import { describe, expect, it } from 'vitest'
import type { LlmChannel } from '../src/host/llm-channel.ts'
import { ASK_MAX_ATTEMPTS, isTransientAskFailure, LlmService, type AskNote } from '../src/host/llm.ts'

function makeChannel(channel: unknown): LlmChannel {
  return channel as LlmChannel
}

describe('LlmService', () => {
  it('lists live provider/model pairs with catalog display names', async () => {
    const channel = makeChannel({
      listProviders: () => [{ id: 'ustc', name: 'USTC' }],
      listModels: async (provider: string) => (provider === 'ustc'
        ? [{ provider: 'ustc', id: 'm1', name: 'M1 human' }, { id: 'm2' }]
        : []),
      stream: () => { throw new Error('unused') },
    })
    const service = new LlmService(channel)
    const models = await service.listModels()
    // The catalog's human-readable names flow through (the shell's model menu
    // renders the same `name`); an unnamed model stays nameless rather than
    // falling back to an invented label.
    expect(models).toEqual([
      { provider: 'ustc', providerName: 'USTC', id: 'm1', name: 'M1 human' },
      { provider: 'ustc', providerName: 'USTC', id: 'm2' },
    ])
  })

  it('assembles text deltas and ignores non-text chunks', async () => {
    const chunks = [
      { type: 'block-start', index: 0, blockType: 'text' },
      { type: 'text-delta', index: 0, text: 'he' },
      { type: 'text-delta', index: 0, text: 'llo' },
      { type: 'finish', reason: { kind: 'stop' } },
    ]
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        for (const chunk of chunks) yield chunk
      },
    })
    const service = new LlmService(channel)
    const output: string[] = []
    for await (const delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'translate', text: 'hi', targetLang: 'zh' })) {
      output.push(delta)
    }
    expect(output.join('')).toBe('hello')
  })

  it('throws when the stream ends in an error finish', async () => {
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom', code: 'AUTH' } } }
      },
    })
    const service = new LlmService(channel)
    const drain = async (): Promise<void> => {
      for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'elaborate', text: 'x' })) {
        // discard
      }
    }
    await expect(drain()).rejects.toThrow('boom')
  })

  it('builds a background-lens system prompt for template mode', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'text-delta', index: 0, text: 'bg' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const output: string[] = []
    for await (const delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'template', text: 'full text', scope: 'full', template: 'background' })) {
      output.push(delta)
    }
    expect(output.join('')).toBe('bg')
    expect(seenSystem).toContain('背景')
    expect(seenSystem).toContain('为什么重要')
  })

  it('falls back to the background template when the key is unknown', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'template', text: 'x', template: 'background' })) {
      // discard
    }
    expect(seenSystem).toContain('背景')
  })

  it('builds a survey-scope lens system prompt for a survey template key', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'template', text: 'full text', scope: 'full', template: 'survey_scope' })) {
      // discard
    }
    expect(seenSystem).toContain('综述·范围定位')
    expect(seenSystem).toContain('覆盖范围')
    expect(seenSystem).not.toContain('实验设置')
  })

  it('sends the user question to the model in question mode', async () => {
    let seenMessages = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { messages: Array<{ text: string }> }) {
        seenMessages = options.messages.map((m) => m.text).join('\n---\n')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: 'source text', question: '这篇文章做了什么？', scope: 'full' })) {
      // discard
    }
    expect(seenMessages).toContain('source text')
    expect(seenMessages).toContain('这篇文章做了什么？')
  })

  it('demands simplified Chinese and a locate-first step for full-text questions', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q', scope: 'full' })) {
      // discard
    }
    expect(seenSystem).toContain('简体中文')
    expect(seenSystem).toContain('定位与问题最相关的章节')
  })

  it('keeps translate mode outside the Chinese-default rule', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'translate', text: 'x', targetLang: 'en' })) {
      // discard
    }
    expect(seenSystem).toContain('翻译成英文')
    expect(seenSystem).not.toContain('简体中文')
  })

  it('keeps the question last in the user message and caps an over-long body', async () => {
    let seenUserText = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({ context: { contextWindow: 10000 } }),
      stream: async function* (options: { messages: Array<{ text: string }> }) {
        seenUserText = options.messages.map((m) => m.text).join('')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const longText = 'A'.repeat(120000)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: longText, question: '有几个消融实验？', scope: 'full' })) {
      // discard
    }
    // The question must be present AND come AFTER the body — it is the last
    // block before generation so the model is primed to answer it rather than
    // recap the passage (system also carries it).
    expect(seenUserText.indexOf('有几个消融实验？')).toBeGreaterThan(-1)
    expect(seenUserText.indexOf('有几个消融实验？')).toBeGreaterThan(seenUserText.indexOf('A'.repeat(100)))
    // A 10k-token window → ~7k char budget: the over-long body is capped.
    expect(seenUserText.length).toBeLessThan(longText.length)
    expect(seenUserText).toContain('原文过长，已超过模型上下文预算')
  })

  it('ships a full-text body intact when it fits the resolved context window', async () => {
    let seenUserText = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      // 1M-token window → ~700k char budget, far above a 120k-char paper.
      resolveModelInfo: async () => ({ context: { contextWindow: 1_000_000 } }),
      stream: async function* (options: { messages: Array<{ text: string }> }) {
        seenUserText = options.messages.map((m) => m.text).join('')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const longText = 'A'.repeat(120000)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: longText, question: '结论是什么？', scope: 'full' })) {
      // discard
    }
    // Within a 1M-token window the full body ships verbatim — no truncation.
    expect(seenUserText).toContain(longText)
    expect(seenUserText).not.toContain('原文过长，已超过模型上下文预算')
  })

  it('falls back to a generous budget when the model window is unknown', async () => {
    let seenUserText = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => { throw new Error('unresolvable') },
      stream: async function* (options: { messages: Array<{ text: string }> }) {
        seenUserText = options.messages.map((m) => m.text).join('')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const longText = 'A'.repeat(120000)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: longText, question: '结论是什么？', scope: 'full' })) {
      // discard
    }
    // Unknown window → FALLBACK_CHAR_BUDGET (1.2M chars) — still not truncated.
    expect(seenUserText).toContain(longText)
    expect(seenUserText).not.toContain('原文过长，已超过模型上下文预算')
  })

  it('builds a structured deep-read instruction for elaborate mode', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'elaborate', text: 'x', scope: 'selection' })) {
      // discard
    }
    expect(seenSystem).toContain('核心意思')
    expect(seenSystem).toContain('关键概念')
    expect(seenSystem).toContain('逻辑与作用')
    expect(seenSystem).toContain('简体中文')
  })

  it('injects a neutral scope label into non-question user messages', async () => {
    let seenUser = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { messages: Array<{ text: string }> }) {
        seenUser = options.messages.map((m) => m.text).join('')
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'elaborate', text: 'body', scope: 'page' })) {
      // discard
    }
    expect(seenUser).toContain('以下是用户提供的某一页的内容')
    expect(seenUser).toContain('body')
  })

  it('injects replayed history turns as a messages prefix before the current user message', async () => {
    let seenMessages: Array<{ role: string; text: string }> = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { messages: Array<{ role: string; text: string }> }) {
        seenMessages = options.messages.map((msg) => ({
          role: msg.role,
          text: msg.text,
        }))
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc',
      model: 'm1',
      mode: 'question',
      text: '当前原文',
      question: '第三问',
      scope: 'full',
      history: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答' },
        { role: 'user', content: '第二问' },
      ],
    })) {
      // discard
    }
    // The replayed turns come first, in their original interleaved order.
    expect(seenMessages.length).toBe(4)
    expect(seenMessages[0]).toEqual({ role: 'user', text: '第一问' })
    expect(seenMessages[1]).toEqual({ role: 'assistant', text: '第一答' })
    expect(seenMessages[2]).toEqual({ role: 'user', text: '第二问' })
    // The current round (this round's question + source text) follows them.
    expect(seenMessages[3].role).toBe('user')
    expect(seenMessages[3].text).toContain('第三问')
    expect(seenMessages[3].text).toContain('当前原文')
  })

  it('caps each replayed history turn to the per-turn budget', async () => {
    let seenMessages: Array<{ role: string; text: string }> = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { messages: Array<{ role: string; text: string }> }) {
        seenMessages = options.messages.map((msg) => ({
          role: msg.role,
          text: msg.text,
        }))
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc',
      model: 'm1',
      mode: 'question',
      text: '现在在测历史截断',
      question: '再问',
      scope: 'selection',
      history: [{ role: 'assistant', content: 'x'.repeat(20000) }],
    })) {
      // discard
    }
    // A runaway prior answer is sliced, not replayed whole.
    expect(seenMessages[0]).toEqual({ role: 'assistant', text: 'x'.repeat(8000) })
  })

  it('caps the aggregate replayed history to the most recent turns that fit', async () => {
    let seenMessages: Array<{ role: string; text: string }> = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { messages: Array<{ role: string; text: string }> }) {
        seenMessages = options.messages.map((msg) => ({
          role: msg.role,
          text: msg.text,
        }))
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    // Six assistant turns, each 10k chars: only the newest turns that fit the
    // ~24k aggregate budget should be replayed (the oldest are dropped), so the
    // model is not flooded with its own long past answers and prompted to echo.
    const history = Array.from({ length: 6 }, (_, i) => ({
      role: 'assistant' as const,
      content: `answer-${i}`.repeat(1000),
    }))
    for await (const _delta of service.streamAsk({
      provider: 'ustc',
      model: 'm1',
      mode: 'question',
      text: '原文',
      question: '追问',
      scope: 'selection',
      history,
    })) {
      // discard
    }
    // Per-turn cap slices each 10k-char turn to 8k; budget 24k → newest 3 turns.
    expect(seenMessages.length - 1).toBe(3)
    const replayed = seenMessages.slice(0, -1).map((m) => m.text).join('')
    expect(replayed.length).toBe(3 * 8000)
    // The NEWEST turns win: the kept tail carries the last turns, not the first.
    expect(seenMessages[0]).toEqual({ role: 'assistant', text: `answer-3`.repeat(1000) })
    expect(seenMessages[0]?.text).toContain('answer-3')
    expect(seenMessages[0]?.text).not.toContain('answer-0')
  })

  it('adds a follow-up no-repeat rule to the question system prompt with history', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc',
      model: 'm1',
      mode: 'question',
      text: '原文',
      question: '再追问',
      scope: 'full',
      history: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '第一答' },
      ],
    })) {
      // discard
    }
    // A continuation must be told not to re-explain what previous rounds covered.
    expect(seenSystem).toContain('连续追问')
    expect(seenSystem).toContain('不要')
    expect(seenSystem).toContain('复述')
  })

  it('leaves the question system prompt without a follow-up rule on a first ask', async () => {
    let seenSystem = ''
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { system: string }) {
        seenSystem = options.system
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc',
      model: 'm1',
      mode: 'question',
      text: '原文',
      question: '第一问',
      scope: 'full',
    })) {
      // discard
    }
    expect(seenSystem).not.toContain('连续追问')
  })

  // NOTE: the shape of the messages handed to the *dsh* adapter (stable id,
  // role tag, `source`) is a host-contract concern, pinned in
  // tests/llm-channel.spec.ts — LlmService above only ever speaks neutral
  // { role, text } pairs.

  it('treats a finish without a reason as a normal end (no crash)', async () => {
    // Some OpenAI-compatible routes drop the `reason` field on abnormal
    // teardown (closed connection / truncated answer). Reading
    // `chunk.reason.kind` there used to throw; it must end quietly instead.
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        yield { type: 'text-delta', index: 0, text: 'ok' }
        yield { type: 'finish' }
      },
    })
    const service = new LlmService(channel)
    const output: string[] = []
    for await (const delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'elaborate', text: 'x' })) {
      output.push(delta)
    }
    expect(output.join('')).toBe('ok')
  })

  it('falls back to a readable message when an error finish lacks a failure detail', async () => {
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        yield { type: 'finish', reason: { kind: 'error' } }
      },
    })
    const service = new LlmService(channel)
    const drain = async (): Promise<void> => {
      for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'why' })) {
        // discard
      }
    }
    await expect(drain()).rejects.toThrow('model stream ended with an error')
  })

  it('attaches the adapter reasoning menu to listed models', async () => {
    const channel = makeChannel({
      listProviders: () => [{ id: 'ustc', name: 'USTC' }],
      listModels: async () => [
        { provider: 'ustc', id: 'm1', name: 'M1' },
        { provider: 'ustc', id: 'm2', name: 'M2' },
      ],
      resolveModelInfo: async (provider: string, model: string) => (provider === 'ustc' && model === 'm1'
        ? {
            provider: 'ustc',
            id: 'm1',
            name: 'M1',
            reasoning: {
              efforts: [
                { id: 'low', name: '轻' },
                { id: 'high', name: '深' },
              ],
              defaultEffort: 'low',
            },
          }
        : { provider: 'ustc', id: model, name: model }),
      stream: () => { throw new Error('unused') },
    })
    const service = new LlmService(channel)
    const models = await service.listModels()
    expect(models).toEqual([
      {
        provider: 'ustc',
        providerName: 'USTC',
        id: 'm1',
        name: 'M1',
        reasoning: {
          efforts: [
            { id: 'low', name: '轻' },
            { id: 'high', name: '深' },
          ],
          defaultEffort: 'low',
        },
      },
      { provider: 'ustc', providerName: 'USTC', id: 'm2', name: 'M2' },
    ])
  })

  it('survives a model whose reasoning resolution fails (no reasoning attached)', async () => {
    const channel = makeChannel({
      listProviders: () => [{ id: 'ustc', name: 'USTC' }],
      listModels: async () => [{ provider: 'ustc', id: 'm1', name: 'M1' }],
      resolveModelInfo: async () => { throw new Error('boom') },
      stream: () => { throw new Error('unused') },
    })
    const service = new LlmService(channel)
    const models = await service.listModels()
    expect(models).toEqual([{ provider: 'ustc', providerName: 'USTC', id: 'm1', name: 'M1' }])
  })

  it('forwards the chosen reasoning effort to the model stream', async () => {
    let seen = { reasoningEffort: undefined as unknown }
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: { reasoningEffort: unknown }) {
        seen = options
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q', reasoningEffort: 'high',
    })) {
      // discard
    }
    expect(seen.reasoningEffort).toBe('high')
  })

  it('omits reasoning effort from the stream when none is chosen', async () => {
    let seen = { reasoningEffort: 'sentinel' as unknown }
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* (options: Record<string, unknown>) {
        seen = options
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    for await (const _delta of service.streamAsk({
      provider: 'ustc', model: 'm1', mode: 'translate', text: 'hi',
    })) {
      // discard
    }
    expect(seen.reasoningEffort).toBeUndefined()
  })

  // ── transient-failure recovery ──────────────────────────────────────────
  // `ctx.llm.stream` carries no retry of its own (the DSH retryPolicy is wired
  // to the agent loop), so the school gateway's sporadic 503 / idle-timeout
  // teardown used to reach the reader as "提问一直吐不出答案". These cover the
  // service-level retry that closes that gap.

  it('classifies transient upstream failures (and not permission errors)', () => {
    expect(isTransientAskFailure('Error: 503: {"message":"Authentication timed out. Please retry shortly."}')).toBe(true)
    expect(isTransientAskFailure('pi-ai stream idle timeout after 300000ms')).toBe(true)
    expect(isTransientAskFailure('Error: terminated')).toBe(true)
    expect(isTransientAskFailure('fetch failed')).toBe(true)
    expect(isTransientAskFailure('Error: 429 too many requests')).toBe(true)
    expect(isTransientAskFailure('Error: 403: {"message":"Model is blocked"}')).toBe(false)
    expect(isTransientAskFailure('pi-ai model "m" does not support image input')).toBe(false)
  })

  // The autossh tunnel to the campus gateway blips: the openai SDK then reports
  // a bare `Connection error.`, which is neither an HTTP status nor one of the
  // classic socket codes. Classifying it as permanent is what turned a ~90s
  // tunnel hiccup into "自动翻译检索词失败（Connection error.）" on the very
  // first attempt, despite completeText's retry loop.
  it('treats connection-layer failures as retryable', () => {
    expect(isTransientAskFailure('Connection error.')).toBe(true)
    expect(isTransientAskFailure('APIConnectionError: Connection error.')).toBe(true)
    expect(isTransientAskFailure('other side closed')).toBe(true)
    expect(isTransientAskFailure('Error: UND_ERR_SOCKET')).toBe(true)
    expect(isTransientAskFailure('Error: connect ECONNABORTED 127.0.0.1:4000')).toBe(true)
    expect(isTransientAskFailure('read EPIPE')).toBe(true)
    expect(isTransientAskFailure('getaddrinfo EAI_AGAIN localhost')).toBe(true)
    expect(isTransientAskFailure('Connection refused')).toBe(true)
    // Still not retried: real permission/format errors.
    expect(isTransientAskFailure('Error: 400: unknown variant `off`')).toBe(false)
  })

  it('retries a transient failure that happened before any text was emitted', async () => {
    let calls = 0
    const notes: AskNote[] = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        if (calls === 1) throw new Error('Error: 503: {"message":"Authentication timed out. Please retry shortly."}')
        yield { type: 'text-delta', index: 0, text: 'answer' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const out: string[] = []
    for await (const delta of service.streamAsk(
      { provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q' },
      undefined,
      (note) => notes.push(note),
    )) {
      out.push(delta)
    }
    expect(out.join('')).toBe('answer')
    expect(calls).toBe(2)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ kind: 'retry', attempt: 1, total: ASK_MAX_ATTEMPTS })
    expect(notes[0]!.reason).toContain('503')
  })

  it('retries a completion that finished without any text', async () => {
    let calls = 0
    const notes: AskNote[] = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        if (calls === 1) {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'second try' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const out: string[] = []
    for await (const delta of service.streamAsk(
      { provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q' },
      undefined,
      (note) => notes.push(note),
    )) {
      out.push(delta)
    }
    expect(out.join('')).toBe('second try')
    expect(calls).toBe(2)
    expect(notes[0]).toMatchObject({ kind: 'empty', attempt: 1 })
  })

  it('never retries once text has been emitted (no duplicated answer)', async () => {
    let calls = 0
    const notes: AskNote[] = []
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        yield { type: 'text-delta', index: 0, text: 'partial' }
        throw new Error('Error: terminated')
      },
    })
    const service = new LlmService(channel)
    const drain = async (): Promise<void> => {
      for await (const _delta of service.streamAsk(
        { provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q' },
        undefined,
        (note) => notes.push(note),
      )) {
        // discard
      }
    }
    await expect(drain()).rejects.toThrow('terminated')
    expect(calls).toBe(1)
    expect(notes).toEqual([])
  })

  it('does not retry a non-transient (permission) failure', async () => {
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        throw new Error('Error: 403: {"message":"key not allowed to access model"}')
      },
    })
    const service = new LlmService(channel)
    const drain = async (): Promise<void> => {
      for await (const _delta of service.streamAsk({ provider: 'ustc', model: 'm1', mode: 'question', text: 'x', question: 'q' })) {
        // discard
      }
    }
    await expect(drain()).rejects.toThrow('403')
    expect(calls).toBe(1)
  })
})

/**
 * The one-shot completion path (search translation / scoring) used to hand an
 * empty gateway reply straight back to its caller. The recommender then treated
 * "no answer" as "a scored batch" and invented a whole batch of scores — the
 * "12 papers with a number and no reason" bug. It must retry like streamAsk.
 */
describe('completeText retries an empty completion', () => {
  it('retries once and returns the second answer', async () => {
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        if (calls === 1) {
          yield { type: 'finish', reason: { kind: 'stop' } }
          return
        }
        yield { type: 'text-delta', index: 0, text: 'plain text answer' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const text = await new LlmService(channel).completeText({ provider: 'ustc', model: 'm1', system: 's', user: 'u' })
    expect(text).toBe('plain text answer')
    expect(calls).toBe(2)
  })

  it('gives up after the attempt cap and returns the empty string', async () => {
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const text = await new LlmService(channel).completeText({ provider: 'ustc', model: 'm1', system: 's', user: 'u' })
    expect(text).toBe('')
    expect(calls).toBe(ASK_MAX_ATTEMPTS)
  }, 20_000)

  it('still fails fast on a non-transient error', async () => {
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        throw new Error('Error: 403: {"message":"key not allowed to access model"}')
      },
    })
    await expect(new LlmService(channel).completeText({ provider: 'ustc', model: 'm1', system: 's', user: 'u' })).rejects.toThrow('403')
    expect(calls).toBe(1)
  })
})

/**
 * The campus gateway is reached through an autossh port-forward, so a tunnel
 * blip arrives as the SDK's bare `Connection error.` — not as an HTTP status.
 * Before the classifier learned that vocabulary, the search translation died on
 * the first attempt ("自动翻译检索词失败（Connection error.）") while the
 * retry loop sat there unused.
 */
describe('completeText survives a tunnel blip', () => {
  it('retries the SDK connection error and returns the recovered answer', async () => {
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        // Two attempts while the port-forward is mid-reconnect, then recovery.
        if (calls <= 2) throw new Error('Connection error.')
        yield { type: 'text-delta', index: 0, text: 'tactile representation learning' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const text = await new LlmService(channel).completeText({ provider: 'ustc', model: 'm1', system: 's', user: 'u' })
    expect(text).toBe('tactile representation learning')
    expect(calls).toBe(3)
  }, 20_000)
})

/**
 * Reasoning-model progress (2026-10-26 user report: "提问一直是空的").
 *
 * A reasoning model streams its chain of thought on a separate channel and
 * emits no visible text until thinking is over. Measured against the campus
 * gateway with a full-text question: first chunk at 2.0s (reasoning), **first
 * answer character at 79.2s**, stream done at 151s. The sidebar used to drop
 * that channel entirely, so the whole first minute looked dead.
 */
describe('reasoning-delta is progress, never the answer', () => {
  it('routes thinking to onReasoning and answer text to the yielded deltas', async () => {
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        yield { type: 'block-start', index: 0, blockType: 'reasoning' }
        yield { type: 'reasoning-delta', index: 0, text: '先看公式 (1)，' }
        yield { type: 'reasoning-delta', index: 0, text: '再定位 v_t 的定义。' }
        yield { type: 'block-start', index: 1, blockType: 'text' }
        yield { type: 'text-delta', index: 1, text: '答案是：' }
        yield { type: 'text-delta', index: 1, text: 'v_t(x;θ)' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const service = new LlmService(channel)
    const answer: string[] = []
    const thinking: string[] = []
    for await (const delta of service.streamAsk(
      { provider: 'ustc', model: 'm1', mode: 'question', text: 'src', question: 'q' },
      undefined,
      undefined,
      (text) => thinking.push(text),
    )) {
      answer.push(delta)
    }
    // The answer is EXACTLY the visible text — thinking must never leak into it
    // (it would be copied out and replayed as conversation history).
    expect(answer.join('')).toBe('答案是：v_t(x;θ)')
    expect(thinking.join('')).toBe('先看公式 (1)，再定位 v_t 的定义。')
  })

  it('still retries an empty stream that produced only thinking', async () => {
    // A reasoning model that thinks and then dies before its first answer token
    // must be treated as an empty response (retryable), not as success: `emitted`
    // tracks answer text only.
    let calls = 0
    const channel = makeChannel({
      listProviders: () => [],
      listModels: async () => [],
      stream: async function* () {
        calls += 1
        yield { type: 'reasoning-delta', index: 0, text: '思考中…' }
        if (calls >= 2) yield { type: 'text-delta', index: 1, text: '终于有答案了' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const notes: AskNote[] = []
    const service = new LlmService(channel)
    const answer: string[] = []
    for await (const delta of service.streamAsk(
      { provider: 'ustc', model: 'm1', mode: 'elaborate', text: 'x' },
      undefined,
      (note) => notes.push(note),
      () => {},
    )) {
      answer.push(delta)
    }
    expect(answer.join('')).toBe('终于有答案了')
    expect(notes.map((note) => note.kind)).toEqual(['empty'])
    expect(calls).toBe(2)
  }, 20_000)
})
