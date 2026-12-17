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
export {};
