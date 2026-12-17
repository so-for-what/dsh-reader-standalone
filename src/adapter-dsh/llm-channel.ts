/**
 * dsh adapter for the reader's LLM channel: wraps the running profile's
 * `ctx.llm` so a dsh-hosted reader keeps using exactly the models, credentials,
 * routing and retry policies already configured there (nothing is duplicated,
 * and no API key ever reaches the reader).
 *
 * This is the only place in the LLM path that knows the dsh SDK exists. The
 * neutral `{ role, text }` messages are re-materialised through the SDK
 * factories because the OpenAI adapter serialises an assistant message by
 * reading `source.kind` — a hand-rolled `{ role, content }` object lacks it and
 * used to throw "Cannot read properties of undefined (reading 'kind')" on every
 * follow-up question.
 *
 * @module dsh-reader/adapter-dsh/llm-channel
 */

import type { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  ChannelModel,
  ChannelModelInfo,
  ChannelProvider,
  ChannelStreamChunk,
  ChannelStreamRequest,
  LlmChannel,
} from '../host/llm-channel.ts'

/** The slice of the cordis context this adapter needs. */
type DshLlm = Context['llm']

/** LLM channel backed by a live dsh profile. */
export class DshLlmChannel implements LlmChannel {
  /**
   * @param llm - the profile's LLM runtime (`ctx.llm`).
   */
  constructor(private readonly llm: DshLlm) {}

  /** Every registered provider route, as advertised by the profile. */
  listProviders(): readonly ChannelProvider[] {
    return this.llm.listProviders().map((provider) => ({
      id: provider.id,
      ...(typeof provider.name === 'string' && provider.name !== '' ? { name: provider.name } : {}),
    }))
  }

  /** Models under one route; a failing catalog is the caller's to isolate. */
  async listModels(providerId: string): Promise<readonly ChannelModel[]> {
    const models = await this.llm.listModels(providerId)
    return models.map((model) => ({
      id: model.id,
      ...(typeof model.name === 'string' && model.name !== '' ? { name: model.name } : {}),
    }))
  }

  /**
   * Reasoning menu and context window for one exact route. A model that
   * advertises nothing yields an empty object (never a fabricated window).
   */
  async resolveModelInfo(provider: string, model: string): Promise<ChannelModelInfo> {
    const resolved = await this.llm.resolveModelInfo(provider, model)
    const out: ChannelModelInfo = {}
    const reasoning = resolved.reasoning
    if (reasoning !== undefined && reasoning.efforts.length > 0) {
      out.reasoning = {
        efforts: reasoning.efforts.map((effort) => ({
          id: String(effort.id),
          name: effort.name,
          ...(effort.description !== undefined ? { description: effort.description } : {}),
        })),
        ...(reasoning.defaultEffort !== undefined ? { defaultEffort: String(reasoning.defaultEffort) } : {}),
      }
    }
    const contextWindow = resolved.context?.contextWindow
    if (contextWindow !== undefined) out.context = { contextWindow }
    return out
  }

  /** Stream one generation through the profile's adapter. */
  async *stream(request: ChannelStreamRequest): AsyncIterable<ChannelStreamChunk> {
    const messages = request.messages.map((message) => message.role === 'user'
      ? createUserMessage({ content: [{ type: 'text', text: message.text }], source: { kind: 'user' } })
      : createAssistantMessage({
        content: [{ type: 'text', text: message.text }],
        source: { provider: request.provider, model: request.model },
      }))
    const options = {
      provider: request.provider,
      model: request.model,
      ...(request.system !== undefined ? { system: request.system } : {}),
      messages,
      ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
      ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
      ...(request.signal !== undefined ? { signal: request.signal } : {}),
      // '' means "let the provider default decide" and must not be forwarded:
      // the school gateway 400s on an empty or unknown effort.
      ...(request.reasoningEffort !== undefined && request.reasoningEffort !== ''
        ? { reasoningEffort: ReasoningEffortId(request.reasoningEffort) }
        : {}),
    }
    for await (const chunk of this.llm.stream(options)) {
      yield chunk as ChannelStreamChunk
    }
  }
}

/**
 * Build the dsh-backed channel from a cordis context.
 * @param ctx - any context carrying the `llm` service.
 * @returns the adapter.
 */
export function createDshLlmChannel(ctx: Context): DshLlmChannel {
  return new DshLlmChannel(ctx.llm)
}
