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
import type { LlmChannel } from './llm-channel.ts';
import type { AskMode, ModelOption, ReaderScope, ReaderTemplateKey, ReaderTemplateSet } from '../core/types.ts';
/** One prior turn of a multi-turn ask conversation (question or answer). */
export interface ChatTurn {
    role: 'user' | 'assistant';
    content: string;
}
/**
 * A progress note a ask stream raises while it is still working: a transient
 * upstream failure it is about to retry, or an empty completion it is about to
 * re-ask. The client localizes it — the host never ships user-facing prose.
 */
export interface AskNote {
    /** `retry` = a transient failure; `empty` = a completed stream with no text. */
    kind: 'retry' | 'empty';
    /** 1-based number of the attempt that just failed. */
    attempt: number;
    /** Total attempts the stream will make. */
    total: number;
    /** Short upstream reason (already trimmed) for the tooltip / log. */
    reason: string;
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
export declare const ASK_MAX_ATTEMPTS = 3;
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
export declare function isTransientAskFailure(message: string): boolean;
/** A requested AI call over the wire. */
export interface AskRequest {
    provider: string;
    model: string;
    mode: AskMode;
    /** The text context for the model (selection, page, range, or full text). */
    text: string;
    /** Target language only for translate mode. */
    targetLang?: 'zh' | 'en';
    /** User question only for question mode. */
    question?: string;
    /** How broad the supplied text is; drives the wording of the prompt. */
    scope?: ReaderScope;
    /** Preset lens only for template mode. */
    template?: ReaderTemplateKey;
    /**
     * "Thinking intensity" — the adapter-owned reasoning effort level of the
     * exact provider/model route (one of the ids the model's `reasoning.efforts`
     * exposes, or the model's `reasoning.defaultEffort`). Absent = the provider
     * default. Forwarded verbatim to `GenerateOptions.reasoningEffort`.
     */
    reasoningEffort?: string;
    /**
     * Prior question/answer turns of a continued conversation, replayed verbatim
     * before the current user message so the model can follow up. The current
     * `text` still carries the source passage, so earlier rounds do not need to
     * repeat it.
     */
    history?: ChatTurn[];
}
/**
 * Preset summarization lenses for one-click template generation. Each maps a
 * stable key to a human label and the instruction that shapes the answer. The
 * dimensions follow the user's deep-paper-reader skill (背景 / 动机 / 进展 /
 * 原理方法 / 实验) plus three common academic dimensions (贡献 / 局限 / 启发).
 */
export declare const READER_TEMPLATES: Readonly<Record<ReaderTemplateKey, {
    label: string;
    instruction: string;
}>>;
/**
 * Which template set a key belongs to. The `survey_` prefix marks the
 * survey/review/tutorial set; everything else is the research-paper set.
 */
export declare function templateSetOf(key: ReaderTemplateKey | undefined): ReaderTemplateSet;
/** The ordered keys of one template set (paper set first, then survey). */
export declare const PAPER_TEMPLATE_KEYS: readonly ReaderTemplateKey[];
/** The ordered keys of the survey set. */
export declare const SURVEY_TEMPLATE_KEYS: readonly ReaderTemplateKey[];
/** Language rule every Chinese-default mode must respect (see module doc). */
export declare const LANGUAGE_RULE = "\u59CB\u7EC8\u7528\u7B80\u4F53\u4E2D\u6587\u56DE\u7B54\uFF1B\u4EC5\u4EE5\u4E0B\u60C5\u51B5\u5141\u8BB8\u82F1\u6587\uFF08\u5C5E\u4E8E\u5FC5\u8981\u4F8B\u5916\uFF09\uFF1A\u4EFB\u52A1\u76EE\u6807\u662F\u8F93\u51FA\u53E6\u4E00\u79CD\u8BED\u8A00\uFF08\u5982\u7FFB\u8BD1\u6210\u82F1\u6587\uFF09\u3001\u65E0\u6CD5\u76F4\u63A5\u7FFB\u8BD1\u7684\u4E13\u6709\u540D\u8BCD / \u672F\u8BED / \u8BBA\u6587\u6807\u9898 / \u4EE3\u7801 / API \u540D\uFF08\u9996\u6B21\u51FA\u73B0\u53EF\u4FDD\u7559\u539F\u6587\u5E76\u9644\u4E2D\u6587\u8BF4\u660E\uFF09\u3001\u6216\u7528\u6237\u660E\u786E\u8981\u6C42\u5176\u4ED6\u8BED\u8A00\u3002\u9664\u6B64\u4E4B\u5916\u4E00\u5F8B\u4E2D\u6587\uFF0C\u4E0D\u8981\u4E2D\u82F1\u6DF7\u6742\u3002";
/** Formula rule every academic mode must respect: emit renderable LaTeX.
 *  The reader renders `$...$` (inline) / `$$...$$` (display) through KaTeX,
 *  so ASCII handwritten math (x̂, x_m^k, σ = ε − x) must not be used. */
export declare const FORMULA_RULE = "\u6570\u5B66\u516C\u5F0F\u4E00\u5F8B\u5199\u6210\u6807\u51C6 LaTeX \u5E76\u7528 `$...$`\uFF08\u884C\u5185\uFF09\u6216 `$$...$$`\uFF08\u72EC\u7ACB\u884C\uFF09\u5305\u88F9\uFF0C\u53EF\u7528 `\\hat{x}`\u3001`x_m^{k,j}`\u3001`\\sigma_m^{k,j}`\u3001`\\frac{d\\hat{x}}{d\\sigma}` \u8FD9\u6837\u7684\u5199\u6CD5\uFF1B\u7981\u6B62\u7528 ASCII \u624B\u5199\u516C\u5F0F\uFF08\u5982 x\u0302\u3001x_m^k\u3001\u03C3 = \u03B5 \u2212 x \u8FD9\u7C7B\u4E0D\u5E26 $ \u4E14\u7528 ASCII \u8868\u793A\u4E0A\u4E0B\u6807\u7684\u5F62\u5F0F\uFF09\uFF0C\u5426\u5219\u516C\u5F0F\u65E0\u6CD5\u6E32\u67D3\u3002";
/**
 * Workspace-neutral LLM service for the reader.
 */
export declare class LlmService {
    private readonly channel;
    constructor(channel: LlmChannel);
    /** List every live provider/model pair for the sidebar selector. */
    listModels(): Promise<ModelOption[]>;
    /**
     * Resolve the adapter-owned reasoning-effort menu for one exact
     * provider/model route, or nothing when the model does not expose one (and
     * never when resolution fails — a model without reasoning info must not
     * break the whole listing).
     */
    private reasoningOf;
    /**
     * Resolve the advertised context window (tokens) of one provider/model, or
     * NaN when the window cannot be discovered (resolution threw / not
     * advertised). Used to size the full-text budget so an in-window paper ships
     * intact.
     */
    contextWindowOf(provider: string, model: string): Promise<number>;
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
    streamAsk(request: AskRequest, signal?: AbortSignal, onNote?: (note: AskNote) => void, onReasoning?: (text: string) => void): AsyncIterable<string>;
    /** One attempt at the ask stream (no retry). Throws on model failure. */
    private streamOnce;
    /** One-shot completion (collected, non-streaming) for search support tasks. */
    completeText(options: {
        provider: string;
        model: string;
        system: string;
        user: string;
        maxTokens?: number;
        signal?: AbortSignal;
        /** Thinking intensity for this call (opaque id from the model's own menu). */
        reasoningEffort?: string;
    }): Promise<string>;
    /** One completion attempt (no retry). */
    private completeOnce;
    /** Stream an answer restricted to the user's own read-paper notes (KB mode). */
    streamKbAsk(options: {
        provider: string;
        model: string;
        question: string;
        notesText: string;
        signal?: AbortSignal;
    }): AsyncIterable<string>;
    /** One KB ask attempt (no retry). */
    private streamKbOnce;
}
//# sourceMappingURL=llm.d.ts.map