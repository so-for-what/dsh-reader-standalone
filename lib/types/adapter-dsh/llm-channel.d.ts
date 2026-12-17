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
import type { Context } from '@deepseek-ai/cordis';
import type { ChannelModel, ChannelModelInfo, ChannelProvider, ChannelStreamChunk, ChannelStreamRequest, LlmChannel } from '../host/llm-channel.ts';
/** The slice of the cordis context this adapter needs. */
type DshLlm = Context['llm'];
/** LLM channel backed by a live dsh profile. */
export declare class DshLlmChannel implements LlmChannel {
    private readonly llm;
    /**
     * @param llm - the profile's LLM runtime (`ctx.llm`).
     */
    constructor(llm: DshLlm);
    /** Every registered provider route, as advertised by the profile. */
    listProviders(): readonly ChannelProvider[];
    /** Models under one route; a failing catalog is the caller's to isolate. */
    listModels(providerId: string): Promise<readonly ChannelModel[]>;
    /**
     * Reasoning menu and context window for one exact route. A model that
     * advertises nothing yields an empty object (never a fabricated window).
     */
    resolveModelInfo(provider: string, model: string): Promise<ChannelModelInfo>;
    /** Stream one generation through the profile's adapter. */
    stream(request: ChannelStreamRequest): AsyncIterable<ChannelStreamChunk>;
}
/**
 * Build the dsh-backed channel from a cordis context.
 * @param ctx - any context carrying the `llm` service.
 * @returns the adapter.
 */
export declare function createDshLlmChannel(ctx: Context): DshLlmChannel;
export {};
//# sourceMappingURL=llm-channel.d.ts.map