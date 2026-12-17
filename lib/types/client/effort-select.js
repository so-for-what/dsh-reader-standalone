/**
 * effort-select: pure "thinking intensity" (reasoning effort) selector logic
 * shared by the AI sidebar and its tests. The reader mirrors the shell's model
 * selection: a model exposes `reasoning.efforts` (adapter order) plus an
 * optional `reasoning.defaultEffort`. When no default is configured the user
 * needs a way back to "let the provider decide" — that is the empty-value
 * choice. Keeping this in pure functions means the <select> rendering, the
 * run-path payload, and the persisted thread all derive from one decision.
 * @module dsh-reader/client/effort-select
 */
/** Whether a model exposes any configurable reasoning level at all. */
export function supportsEffort(model) {
    return model?.reasoning !== undefined && model.reasoning.efforts.length > 0;
}
/**
 * The dropdown rows for one model's reasoning menu: a "follow default" row
 * only when the model has no adapter-configured default (so the user can still
 * opt out), then every adapter effort in its own order.
 * @param reasoning - the model's reasoning menu (or undefined for no menu).
 * @param defaultLabel - copy for the "follow default" row (locale-provided).
 */
export function effortChoices(reasoning, defaultLabel) {
    if (reasoning === undefined || reasoning.efforts.length === 0)
        return [];
    const out = [];
    if (reasoning.defaultEffort === undefined)
        out.push({ value: '', label: defaultLabel });
    for (const effort of reasoning.efforts)
        out.push({ value: effort.id, label: effort.name });
    return out;
}
/**
 * What the <select> currently shows for a given user pick: the explicit pick
 * wins; otherwise the model's default effort; otherwise the empty "follow
 * default" row.
 */
export function selectedEffortValue(reasoning, selected) {
    if (selected !== undefined && selected !== '')
        return selected;
    if (reasoning?.defaultEffort !== undefined && reasoning.defaultEffort !== '')
        return reasoning.defaultEffort;
    return '';
}
/** Convert a <select> row value back into what the request actually forwards. */
export function effortFromChoice(value) {
    return value === '' ? undefined : value;
}
/** The label of the row a user pick resolves to (for tooltips/debug). */
export function effortLabel(choices, selected, reasoning) {
    const value = selectedEffortValue(reasoning, selected);
    return choices.find((choice) => choice.value === value)?.label;
}
