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

import type { ChannelReasoningEffort } from '../host/llm-channel.ts'
import type { OpenAiChannelModel } from '../host/openai-channel.ts'

/** Levels the non-xhigh routes offer. */
const CORE_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'max'] as const

/** Levels the qwen / glm routes offer (they expose one extra step). */
const WIDE_LEVELS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

/** Human labels for the effort selector. */
const EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: '关闭',
  minimal: '极简',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
}

/** Build one route's reasoning menu from its level list. */
function menu(levels: readonly string[]): { efforts: readonly ChannelReasoningEffort[]; defaultEffort: string } {
  return {
    efforts: levels.map((level) => ({ id: level, name: EFFORT_LABELS[level] ?? level })),
    defaultEffort: 'medium',
  }
}

/** The USTC gateway's route group. */
const USTC = {
  provider: 'ustc',
  providerLabel: 'USTC',
  baseURL: 'http://localhost:4000',
  apiKeyEnv: 'DEEPSEEK_API_KEY',
} as const

/** The official DeepSeek endpoint's route group. */
const OFFICIAL = {
  provider: 'deepseek-official',
  providerLabel: 'DeepSeek 官方',
  baseURL: 'https://api.deepseek.com',
  apiKeyEnv: 'DEEPSEEK_OFFICIAL_API_KEY',
} as const

/** Default model routes, in menu order. */
export const DEFAULT_MODELS: readonly OpenAiChannelModel[] = [
  { ...USTC, id: 'deepseek-flash', label: 'deepseek-flash', contextWindow: 1000000, reasoning: menu(CORE_LEVELS) },
  { ...USTC, id: 'deepseek-flash-2', label: 'deepseek-flash-2', contextWindow: 1000000, reasoning: menu(CORE_LEVELS) },
  { ...USTC, id: 'deepseek-v4-flash-ascend1', label: 'deepseek-v4-flash-ascend1', contextWindow: 700000, reasoning: menu(CORE_LEVELS) },
  { ...USTC, id: 'qwen-chat', label: 'qwen-chat', contextWindow: 262000, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'qwen3.8-chat', label: 'qwen3.8-chat', contextWindow: 262144, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'qwen-reasoner', label: 'qwen-reasoner', contextWindow: 262000, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'qwen3.8-reasoner', label: 'qwen3.8-reasoner', contextWindow: 262144, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'qwen3.8-flash-next', label: 'qwen3.8-flash-next', contextWindow: 262000, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'glm-5.3-flash', label: 'glm-5.3-flash', contextWindow: 1000000, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'smart/default', label: 'smart/default', contextWindow: 262000, reasoning: menu(WIDE_LEVELS) },
  { ...USTC, id: 'smart/reasoning', label: 'smart/reasoning', contextWindow: 262000, reasoning: menu(WIDE_LEVELS) },
  { ...OFFICIAL, id: 'deepseek-flash', label: 'deepseek-flash', contextWindow: 1048576, reasoning: menu(WIDE_LEVELS) },
  { ...OFFICIAL, id: 'deepseek-v4-pro', label: 'deepseek-v4-pro', contextWindow: 1048576, reasoning: menu(WIDE_LEVELS) },
]
