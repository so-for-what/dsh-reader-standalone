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
/** Drop trailing slashes so `${base}/chat/completions` never doubles up. */
function trimBaseUrl(baseURL) {
    return baseURL.replace(/\/+$/, '');
}
/** The key for one route: literal first, then the environment. */
function resolveApiKey(spec) {
    if (spec.apiKey !== undefined && spec.apiKey !== '')
        return spec.apiKey;
    if (spec.apiKeyEnv !== undefined && spec.apiKeyEnv !== '')
        return process.env[spec.apiKeyEnv] ?? '';
    return '';
}
/**
 * Split an SSE byte stream into its `data:` payloads.
 *
 * Chunk boundaries fall anywhere, so payloads are buffered until a blank line
 * terminates the event. A server that closes without a trailing blank line still
 * gets its final event delivered.
 */
async function* ssePayloads(body) {
    if (body === null)
        return;
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            buffer += decoder.decode(value, { stream: true });
            buffer = buffer.replace(/\r\n/g, '\n');
            let boundary = buffer.indexOf('\n\n');
            while (boundary >= 0) {
                const event = buffer.slice(0, boundary);
                buffer = buffer.slice(boundary + 2);
                for (const line of event.split('\n')) {
                    const trimmed = line.trimStart();
                    if (trimmed.startsWith('data:'))
                        yield trimmed.slice(5).trim();
                }
                boundary = buffer.indexOf('\n\n');
            }
        }
        for (const line of buffer.split('\n')) {
            const trimmed = line.trimStart();
            if (trimmed.startsWith('data:'))
                yield trimmed.slice(5).trim();
        }
    }
    finally {
        reader.releaseLock();
    }
}
/** LLM channel over a fixed list of OpenAI-compatible routes. */
export class OpenAiLlmChannel {
    models;
    /**
     * @param models - the routes this channel may call.
     */
    constructor(models) {
        this.models = models;
    }
    /** Provider groups, in declaration order (a stable menu beats a sorted one). */
    listProviders() {
        const out = [];
        const seen = new Set();
        for (const model of this.models) {
            if (seen.has(model.provider))
                continue;
            seen.add(model.provider);
            out.push({
                id: model.provider,
                ...(model.providerLabel !== undefined && model.providerLabel !== ''
                    ? { name: model.providerLabel }
                    : {}),
            });
        }
        return out;
    }
    /** Models declared under one provider group. */
    async listModels(providerId) {
        return this.models
            .filter((model) => model.provider === providerId)
            .map((model) => ({
            id: model.id,
            ...(model.label !== undefined && model.label !== '' ? { name: model.label } : {}),
        }));
    }
    /** What the config declares about one route; unknown routes advertise nothing. */
    async resolveModelInfo(provider, model) {
        const spec = this.models.find((entry) => entry.provider === provider && entry.id === model);
        const out = {};
        const reasoning = spec?.reasoning;
        if (reasoning !== undefined && reasoning.efforts.length > 0) {
            out.reasoning = {
                efforts: reasoning.efforts,
                ...(reasoning.defaultEffort !== undefined ? { defaultEffort: reasoning.defaultEffort } : {}),
            };
        }
        if (spec?.contextWindow !== undefined)
            out.context = { contextWindow: spec.contextWindow };
        return out;
    }
    /** The declared route for a provider/model pair, or a hard error. */
    route(provider, model) {
        const spec = this.models.find((entry) => entry.provider === provider && entry.id === model);
        if (spec === undefined) {
            throw new Error(`unknown model route "${provider}/${model}" (not in the reader's configured model list)`);
        }
        return spec;
    }
    /**
     * Stream one completion. Failures keep their HTTP status (or the transport
     * message) so the reader's retry classifier can tell a gateway blip from a
     * permanent rejection.
     */
    async *stream(request) {
        const spec = this.route(request.provider, request.model);
        const apiKey = resolveApiKey(spec);
        const headers = { 'content-type': 'application/json' };
        if (apiKey !== '')
            headers.authorization = `Bearer ${apiKey}`;
        const body = {
            model: spec.id,
            stream: true,
            messages: [
                ...(request.system !== undefined && request.system !== ''
                    ? [{ role: 'system', content: request.system }]
                    : []),
                ...request.messages.map((message) => ({ role: message.role, content: message.text })),
            ],
        };
        if (request.temperature !== undefined)
            body.temperature = request.temperature;
        if (request.maxTokens !== undefined)
            body.max_tokens = request.maxTokens;
        // '' means "let the endpoint default decide" and is not forwarded, matching
        // the dsh adapter: some gateways reject an empty effort outright.
        if (request.reasoningEffort !== undefined && request.reasoningEffort !== '') {
            body.reasoning_effort = request.reasoningEffort;
        }
        const url = `${trimBaseUrl(spec.baseURL)}/chat/completions`;
        let response;
        try {
            response = await fetch(url, {
                method: 'POST',
                headers,
                body: JSON.stringify(body),
                ...(request.signal !== undefined ? { signal: request.signal } : {}),
            });
        }
        catch (error) {
            // Keep the transport wording ("fetch failed", "ECONNREFUSED", …): the
            // reader's classifier keys on exactly that vocabulary.
            throw new Error(`model request to ${url} failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (!response.ok) {
            const detail = await response.text().catch(() => '');
            const collapsed = detail.replace(/\s+/g, ' ').trim().slice(0, 300);
            throw new Error(`model request failed: HTTP ${response.status}${collapsed === '' ? '' : ` ${collapsed}`}`);
        }
        for await (const payload of ssePayloads(response.body)) {
            if (payload === '[DONE]')
                break;
            let parsed;
            try {
                parsed = JSON.parse(payload);
            }
            catch {
                continue; // keep-alive comments and partial noise are not events
            }
            const record = parsed;
            if (record.error !== undefined) {
                throw new Error(`model stream ended with an error: ${record.error.message ?? 'unknown'}`);
            }
            const choiceDelta = record.choices?.[0]?.delta;
            // Chain-of-thought, when the route streams it: `reasoning_content` is the
            // DeepSeek/Qwen spelling, `reasoning` the OpenAI-compatible one. Emitted
            // as its own kind so it can never be mistaken for the answer.
            const thinking = typeof choiceDelta?.reasoning_content === 'string'
                ? choiceDelta.reasoning_content
                : typeof choiceDelta?.reasoning === 'string'
                    ? choiceDelta.reasoning
                    : '';
            if (thinking !== '')
                yield { type: 'reasoning-delta', text: thinking };
            const delta = choiceDelta?.content;
            if (typeof delta === 'string' && delta !== '') {
                yield { type: 'text-delta', text: delta };
            }
        }
        // A stream that ends without text is the gateway's "empty completion"
        // failure mode. It is reported as a normal end: the reader's retry loop
        // already re-asks an answer that produced nothing, and it can say so to the
        // sidebar, which a thrown error could not.
        yield { type: 'finish', reason: { kind: 'stop' } };
    }
}
