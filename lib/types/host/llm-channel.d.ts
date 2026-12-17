/**
 * Provider-neutral LLM channel — the seam that makes the reader host-agnostic.
 *
 * The reader used to call `ctx.llm` directly, which welded its whole AI surface
 * to a running dsh process. Everything above this interface (prompt shaping,
 * history replay, context-window budgeting, the transient-failure retry loop)
 * is reader logic and stays here; everything below it (credentials, provider
 * routing, adapter quirks, retry policies) belongs to whichever host runs the
 * reader.
 *
 * Two implementations exist:
 *   - the dsh adapter (`src/adapter-dsh/llm-channel.ts`) wraps `ctx.llm`, so a
 *     dsh-hosted reader keeps using the profile's configured models;
 *   - the standalone server channel drives an OpenAI-compatible endpoint from
 *     its own fixed model list, so the reader runs with no dsh at all.
 *
 * Messages are deliberately plain `{ role, text }` pairs rather than SDK
 * objects. The dsh SDK wants messages built through its factories (an assistant
 * message without `source` used to crash its OpenAI adapter with "Cannot read
 * properties of undefined (reading 'kind')"), but that is an adapter concern:
 * the adapter re-materialises these pairs through the factories. Keeping the
 * reader side neutral is exactly what lets either host serve it.
 *
 * @module dsh-reader/host/llm-channel
 */
/** One conversation message, in provider-neutral form. */
export interface ChannelMessage {
    /** Who spoke. */
    role: 'user' | 'assistant';
    /** The message body. Multi-block user content is joined before it gets here. */
    text: string;
}
/** One selectable provider route. */
export interface ChannelProvider {
    /** Route id used by `stream` / `resolveModelInfo`. */
    id: string;
    /** Human label for the sidebar selector, when the host advertises one. */
    name?: string;
}
/** One selectable model under a provider route. */
export interface ChannelModel {
    /** Model id used by `stream` / `resolveModelInfo`. */
    id: string;
    /** Human label, when the host advertises one. */
    name?: string;
}
/** One reasoning-effort step the model exposes. */
export interface ChannelReasoningEffort {
    /** Effort id forwarded verbatim to the host. */
    id: string;
    /** Human label for the selector. */
    name: string;
    /** Optional explanation shown next to the label. */
    description?: string;
}
/** What a host knows about one exact provider/model route. */
export interface ChannelModelInfo {
    /** Adapter-owned reasoning-effort menu, absent when the model exposes none. */
    reasoning?: {
        /** Selectable steps. */
        efforts: readonly ChannelReasoningEffort[];
        /** Step to preselect, when the host names one. */
        defaultEffort?: string;
    };
    /** Advertised limits, used to size the full-text budget. */
    context?: {
        /** Advertised context window in tokens; absent when not advertised. */
        contextWindow?: number;
    };
}
/** Why a stream finished, when the host reports a reason. */
export interface ChannelFinishReason {
    /** Terminal kind; `error` means the answer failed rather than ended. */
    kind?: string;
    /** Failure detail for `kind: 'error'`. */
    failure?: {
        /** Human-readable failure message. */
        message?: string;
    };
}
/**
 * One streamed chunk. `text-delta` (visible answer text), `reasoning-delta`
 * (a reasoning model's chain of thought) and `finish` (terminal reason) carry
 * meaning for the reader; anything else the host emits is ignored.
 *
 * `reasoning-delta` is its own kind rather than folded into `text-delta`: it is
 * progress, not output. Conflating them would put the model's thinking into the
 * answer — and from there into a copied answer and into replayed history.
 */
export type ChannelStreamChunk = {
    type: 'text-delta';
    text: string;
} | {
    type: 'reasoning-delta';
    text: string;
} | {
    type: 'finish';
    reason?: ChannelFinishReason;
} | {
    type: 'other';
    [key: string]: unknown;
};
/** One generation request, in provider-neutral form. */
export interface ChannelStreamRequest {
    /** Provider route to call. */
    provider: string;
    /** Model to call. */
    model: string;
    /** System prompt; adapters map it to the provider's system slot. */
    system?: string;
    /** Ordered conversation, oldest first. */
    messages: readonly ChannelMessage[];
    /** Sampling temperature. */
    temperature?: number;
    /** Output cap in tokens. */
    maxTokens?: number;
    /** Caller abort signal. */
    signal?: AbortSignal;
    /**
     * Reasoning effort id, forwarded verbatim. An empty string means "let the
     * provider default decide" and must not be forwarded (the school gateway
     * 400s on an empty or unknown effort).
     */
    reasoningEffort?: string;
}
/** The model runtime a reader host must supply. */
export interface LlmChannel {
    /** Every registered provider route. Lookup is synchronous by contract. */
    listProviders(): readonly ChannelProvider[];
    /** Models under one provider route; may reject, and callers isolate that. */
    listModels(providerId: string): Promise<readonly ChannelModel[]>;
    /** Reasoning menu and context window for one exact route. */
    resolveModelInfo(provider: string, model: string): Promise<ChannelModelInfo>;
    /** Stream one generation. */
    stream(request: ChannelStreamRequest): AsyncIterable<ChannelStreamChunk>;
}
//# sourceMappingURL=llm-channel.d.ts.map