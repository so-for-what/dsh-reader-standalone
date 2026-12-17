/**
 * DshLlmChannel tests — the host contract of the dsh adapter.
 *
 * The reader itself only ever speaks neutral `{ role, text }` messages (see
 * tests/llm.spec.ts). Everything the dsh SDK demands beyond that — a stable
 * message id, the role tag, and above all the `source` field its OpenAI adapter
 * reads back — is this adapter's job, and is pinned here. A hand-rolled
 * `{ role, content }` object used to reach that adapter and crash every
 * follow-up question with "Cannot read properties of undefined (reading
 * 'kind')".
 */

import { describe, expect, it } from 'vitest'
import { DshLlmChannel } from '../src/adapter-dsh/llm-channel.ts'

/** Build a channel over a stub `ctx.llm`; only the members a case needs matter. */
function makeChannel(llm: Record<string, unknown>): DshLlmChannel {
  const base = {
    listProviders: () => [],
    listModels: async () => [],
    resolveModelInfo: async () => ({}),
    stream: async function* () { /* nothing */ },
    ...llm,
  }
  return new DshLlmChannel(base as never)
}

describe('DshLlmChannel', () => {
  it('maps provider and model catalogs, keeping advertised labels', async () => {
    const channel = makeChannel({
      listProviders: () => [{ id: 'ustc', name: 'USTC' }, { id: 'bare' }],
      listModels: async (provider: string) => (provider === 'ustc' ? [{ id: 'm1', name: 'M1' }] : []),
    })
    expect(channel.listProviders()).toEqual([{ id: 'ustc', name: 'USTC' }, { id: 'bare' }])
    expect(await channel.listModels('ustc')).toEqual([{ id: 'm1', name: 'M1' }])
  })

  it('maps the reasoning menu and context window, omitting what is not advertised', async () => {
    const channel = makeChannel({
      resolveModelInfo: async () => ({
        reasoning: {
          efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: '慢而准' }],
          defaultEffort: 'low',
        },
        context: { contextWindow: 128000 },
      }),
    })
    expect(await channel.resolveModelInfo('ustc', 'm1')).toEqual({
      reasoning: {
        efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High', description: '慢而准' }],
        defaultEffort: 'low',
      },
      context: { contextWindow: 128000 },
    })
  })

  it('reports no reasoning menu when the model exposes none', async () => {
    const channel = makeChannel({
      resolveModelInfo: async () => ({ reasoning: { efforts: [] } }),
    })
    expect(await channel.resolveModelInfo('ustc', 'm1')).toEqual({})
  })

  it('re-materialises neutral messages through the SDK factories', async () => {
    let seen: Array<{ role: string; hasId: boolean; source?: Record<string, unknown>; text: string }> = []
    const channel = makeChannel({
      stream: async function* (options: { messages: Array<{ role: string; id: unknown; source?: Record<string, unknown>; content: Array<{ text: string }> }> }) {
        seen = options.messages.map((msg) => ({
          role: msg.role,
          hasId: msg.id !== undefined && msg.id !== '',
          source: msg.source,
          text: msg.content.map((block) => block.text).join(''),
        }))
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    for await (const _chunk of channel.stream({
      provider: 'ustc',
      model: 'm1',
      messages: [
        { role: 'user', text: '第一问' },
        { role: 'assistant', text: '第一答' },
      ],
    })) {
      // drain
    }
    expect(seen.length).toBe(2)
    // The user turn carries the source the SDK's serializer reads.
    expect(seen[0]?.role).toBe('user')
    expect(seen[0]?.hasId).toBe(true)
    expect(seen[0]?.source).toEqual({ kind: 'user' })
    expect(seen[0]?.text).toBe('第一问')
    // The assistant turn additionally carries model provenance.
    expect(seen[1]?.role).toBe('assistant')
    expect(seen[1]?.hasId).toBe(true)
    expect(seen[1]?.source).toMatchObject({ kind: 'model', provider: 'ustc', model: 'm1' })
    expect(seen[1]?.text).toBe('第一答')
  })

  it('forwards a chosen reasoning effort and drops an empty one', async () => {
    const seen: Array<Record<string, unknown>> = []
    const channel = makeChannel({
      stream: async function* (options: Record<string, unknown>) {
        seen.push(options)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    })
    const base = { provider: 'ustc', model: 'm1', messages: [{ role: 'user' as const, text: 'x' }] }
    for await (const _chunk of channel.stream({ ...base, reasoningEffort: 'high' })) { /* drain */ }
    for await (const _chunk of channel.stream({ ...base, reasoningEffort: '' })) { /* drain */ }
    for await (const _chunk of channel.stream(base)) { /* drain */ }
    expect(seen[0]?.reasoningEffort).toBe('high')
    // '' means "let the provider default decide": forwarding it 400s the school
    // gateway, so it must be absent, exactly like a missing field.
    expect('reasoningEffort' in (seen[1] ?? {})).toBe(false)
    expect('reasoningEffort' in (seen[2] ?? {})).toBe(false)
  })

  it('passes stream chunks through untouched', async () => {
    const channel = makeChannel({
      stream: async function* () {
        yield { type: 'text-delta', index: 0, text: 'he' }
        yield { type: 'text-delta', index: 0, text: 'llo' }
        yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }
      },
    })
    const out: unknown[] = []
    for await (const chunk of channel.stream({ provider: 'ustc', model: 'm1', messages: [] })) out.push(chunk)
    expect(out).toEqual([
      { type: 'text-delta', index: 0, text: 'he' },
      { type: 'text-delta', index: 0, text: 'llo' },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } },
    ])
  })
})
