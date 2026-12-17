/**
 * OpenAI-compatible LLM channel — the standalone server's model runtime.
 *
 * The reader's AI features need a model, and a reader that only runs inside dsh
 * could borrow `ctx.llm`. Standing alone it cannot: it must own its own list of
 * routes and its own credentials. This channel is that owner. The list is
 * deliberately *fixed* (declared in the config file) rather than discovered from
 * a live catalog — the reader's model menu should be predictable, and updating
 * it is an explicit edit, not a side effect of whatever the endpoint advertises
 * today.
 *
 * Wire shape: `${baseURL}/chat/completions` with `stream: true`, i.e. exactly
 * what the dsh profile's `openai-completions` adapter talks to, so both hosts
 * reach the same gateway the same way.
 *
 * @module dsh-reader/host/openai-channel
 */
import type { ChannelModel, ChannelModelInfo, ChannelProvider, ChannelReasoningEffort, ChannelStreamChunk, ChannelStreamRequest, LlmChannel } from './llm-channel.ts';
/** One model route the standalone server may call. */
export interface OpenAiChannelModel {
    /** Provider route id; models sharing it are grouped in the selector. */
    provider: string;
    /** Human label for the provider group. */
    providerLabel?: string;
    /** Model id sent on the wire. */
    id: string;
    /** Human label for the model. */
    label?: string;
    /** OpenAI-compatible base URL, e.g. `http://localhost:4000`. */
    baseURL: string;
    /** Literal API key. Discouraged — prefer `apiKeyEnv` so keys stay out of files. */
    apiKey?: string;
    /** Environment variable holding the API key. */
    apiKeyEnv?: string;
    /** Advertised context window in tokens (sizes the full-text budget). */
    contextWindow?: number;
    /** Reasoning-effort menu to advertise for this model. */
    reasoning?: {
        /** Selectable steps. */
        efforts: readonly ChannelReasoningEffort[];
        /** Step to preselect. */
        defaultEffort?: string;
    };
}
/** LLM channel over a fixed list of OpenAI-compatible routes. */
export declare class OpenAiLlmChannel implements LlmChannel {
    private readonly models;
    /**
     * @param models - the routes this channel may call.
     */
    constructor(models: readonly OpenAiChannelModel[]);
    /** Provider groups, in declaration order (a stable menu beats a sorted one). */
    listProviders(): readonly ChannelProvider[];
    /** Models declared under one provider group. */
    listModels(providerId: string): Promise<readonly ChannelModel[]>;
    /** What the config declares about one route; unknown routes advertise nothing. */
    resolveModelInfo(provider: string, model: string): Promise<ChannelModelInfo>;
    /** The declared route for a provider/model pair, or a hard error. */
    private route;
    /**
     * Stream one completion. Failures keep their HTTP status (or the transport
     * message) so the reader's retry classifier can tell a gateway blip from a
     * permanent rejection.
     */
    stream(request: ChannelStreamRequest): AsyncIterable<ChannelStreamChunk>;
}
//# sourceMappingURL=openai-channel.d.ts.map