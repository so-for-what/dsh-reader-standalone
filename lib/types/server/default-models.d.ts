/**
 * The model routes the standalone reader ships with by default.
 *
 * These mirror the dsh profile's `llm-pi-ai` declaration as of the split
 * (2026-10-11): the USTC gateway reached through the local tunnel, plus the
 * official DeepSeek endpoint. They are a *starting point*, not a live mirror —
 * the list in `~/.dsh-reader/config.json` is authoritative, and updating it is
 * an explicit edit. Nothing here discovers models at runtime, deliberately: a
 * menu that changes under the user is worse than one that is stale until asked.
 *
 * API keys are named by environment variable, never inlined.
 *
 * @module dsh-reader/server/default-models
 */
import type { OpenAiChannelModel } from '../host/openai-channel.ts';
/** Default model routes, in menu order. */
export declare const DEFAULT_MODELS: readonly OpenAiChannelModel[];
//# sourceMappingURL=default-models.d.ts.map