/**
 * Model selection helpers shared by the reader's AI-driven panels (the compare
 * dimension table, the reference BibTeX generator, ...). They are kept in one
 * place so the "prefer the user's flash-ascend") default logic never drifts
 * between panels.
 * @module dsh-reader/client/model-select
 */

import type { ModelOption } from '../core/types.ts'

/** Separator inside a serialized "provider\0model" key (model ids never contain NUL). */
export const MODEL_KEY_SEP = '\u0000'

/** Serialize one model option into a selectable key. */
export function modelKeyOf(model: ModelOption): string {
  return `${model.provider}${MODEL_KEY_SEP}${model.id}`
}

/** Split a key back into provider + model; null on a malformed key. */
export function splitModelKey(key: string): { provider: string; model: string } | null {
  const sep = key.indexOf(MODEL_KEY_SEP)
  if (sep <= 0 || sep >= key.length - 1) return null
  return { provider: key.slice(0, sep), model: key.slice(sep + 1) }
}

/**
 * Human label for one model option. Prefers the catalog's display name (the
 * same `name` the shell's model menu renders, e.g. "Qwen3.7-Max · x0.5"); the
 * provider-prefixed id remains as the fallback for hosts that advertise no
 * name — several providers expose the same bare id (`deepseek-flash` exists on
 * both the school gateway and the official API), and picking the wrong twin
 * used to be indistinguishable from picking a broken model.
 */
export function modelLabel(model: ModelOption): string {
  return model.name ?? `${model.provider}/${model.id}`
}

/**
 * Display name of one provider group in the coupled provider dropdown: the
 * catalog's provider label when any model advertises one ("USTC" / "Qoder CN"),
 * else the raw route id.
 */
export function providerLabel(provider: string, models: readonly ModelOption[]): string {
  return models.find((model) => model.providerName !== undefined)?.providerName ?? provider
}

/**
 * Pick the model key selected by default: prefer the explicit flash-ascend
 * model over plain flash, never the legacy *-ascend1 suffix, else the first.
 */
export function preferredModelKey(list: readonly ModelOption[]): string {
  if (list.length === 0) return ''
  const exact = list.find((model) => model.id === 'deepseek-v4-flash-ascend')
  if (exact !== undefined) return modelKeyOf(exact)
  const ascend = list.find((model) => model.id.includes('ascend') && !model.id.endsWith('ascend1'))
  if (ascend !== undefined) return modelKeyOf(ascend)
  return modelKeyOf(list[0])
}

/**
 * Group the flat model list by provider, preserving both orders.
 *
 * Every AI panel renders this list as a `<select>`; with several local
 * gateways configured the flat list runs past a hundred entries and the
 * provider is the only structure a user can navigate by. The grouping is a
 * pure function here so all four panels (sidebar, compare, knowledge,
 * recommend) derive their `<optgroup>` rows from ONE decision — the exact
 * failure mode this module exists to prevent. `Map` keeps insertion order, so
 * providers appear in catalog order and models in Host order within a group.
 * @param list - flat model list from `listModels`.
 * @returns `[provider, models]` pairs in first-seen provider order.
 */
export function groupModelsByProvider(list: readonly ModelOption[]): Array<[string, ModelOption[]]> {
  const groups = new Map<string, ModelOption[]>()
  for (const model of list) {
    const bucket = groups.get(model.provider)
    if (bucket !== undefined) bucket.push(model)
    else groups.set(model.provider, [model])
  }
  return [...groups.entries()]
}

/**
 * Derive the two coupled dropdown states from one model key.
 *
 * The panels' model pickers are TWO separate selects — a provider first, then
 * a model list that depends on it (user request 2026-10-13). Both derive from
 * the same serialized `provider\0model` key the panels already persist, so
 * switching to the coupled pair changes no stored state and no run payload:
 *
 * - `provider` is what the provider select renders; when the key names a
 *   provider no longer in the list (catalog shrank, stale draft), it falls
 *   back to the first provider instead of rendering an empty model menu.
 * - `models` is what the model select offers: exactly the chosen provider's
 *   routes, in Host order.
 * - `effectiveKey` is the key to write back: it equals the input while that
 *   route still exists, and otherwise resolves to the first model of the
 *   resolved provider — so a stale draft lands somewhere runnable instead of
 *   on a phantom option the select cannot display.
 * @param list - flat model list from `listModels`.
 * @param key - the persisted `provider\0model` key (may be stale or empty).
 * @returns the provider to show, its models, and the key in force.
 */
export function coupledModelSelect(
  list: readonly ModelOption[],
  key: string,
): { provider: string; models: readonly ModelOption[]; effectiveKey: string } {
  const groups = groupModelsByProvider(list)
  if (groups.length === 0) return { provider: '', models: [], effectiveKey: '' }
  // A provider-switch write-back is `provider + SEP` with an empty model side,
  // which splitModelKey rejects; the provider select must still resolve it, so
  // the provider is read off the raw key before the strict split.
  const sep = key.indexOf(MODEL_KEY_SEP)
  const keyProvider = sep > 0 ? key.slice(0, sep) : ''
  const active = keyProvider !== '' ? groups.find(([provider]) => provider === keyProvider) : undefined
  const provider = active !== undefined ? active[0] : groups[0][0]
  const models = active !== undefined ? active[1] : groups[0][1]
  const stillThere = models.some((model) => modelKeyOf(model) === key)
  return { provider, models, effectiveKey: stillThere ? key : modelKeyOf(models[0]) }
}
