/**
 * useCollapsible: a persisted show/hide toggle for a secondary toolbar region
 * (the AI sidebar's composer row, the recommender's config area, ...). The
 * preference is remembered in localStorage so the space-saving state survives
 * reloads — the reader's dialogs can then give the core content (answers,
 * candidate lists) the room it needs.
 *
 * The storage read/write helpers are pure and exported so tests can pin them
 * without a DOM (vitest runs in the node environment); the hook falls back to
 * an in-memory value when localStorage is unavailable.
 * @module dsh-reader/client/use-collapsible
 */
import { useCallback, useState } from 'react';
/** Parse a stored boolean ('1' / 'true' / JSON true); malformed → fallback. */
export function readStoredCollapsed(key, fallback, _raw) {
    const raw = _raw !== undefined ? _raw : safeGet(key);
    if (raw === null || raw === '')
        return fallback;
    if (raw === '1' || raw === '0')
        return raw === '1';
    try {
        const parsed = JSON.parse(raw);
        if (typeof parsed === 'boolean')
            return parsed;
    }
    catch { /* not a JSON boolean → fall through */ }
    if (raw === 'true')
        return true;
    if (raw === 'false')
        return false;
    return fallback;
}
/** Best-effort localStorage read (in-memory in non-browser environments). */
let memoryStore = new Map();
function safeGet(key) {
    try {
        if (typeof window !== 'undefined' && window.localStorage !== undefined)
            return window.localStorage.getItem(key);
    }
    catch { /* fall back to in-memory */ }
    return memoryStore.get(key) ?? null;
}
function safeSet(key, value) {
    try {
        if (typeof window !== 'undefined' && window.localStorage !== undefined) {
            window.localStorage.setItem(key, value);
            return;
        }
    }
    catch { /* fall back to in-memory */ }
    memoryStore.set(key, value);
}
/**
 * A persisted open/closed toggle. `open` reflects the current value (defaults
 * to `defaultOpen`), `toggle` flips it, `setOpen` pins it. Changes persist to
 * localStorage keyed by `storageKey`.
 */
export function useCollapsible(storageKey, defaultOpen = true) {
    const [open, setOpenState] = useState(() => readStoredCollapsed(storageKey, defaultOpen));
    const setOpen = useCallback((value) => {
        setOpenState(value);
        safeSet(storageKey, value ? '1' : '0');
    }, [storageKey]);
    const toggle = useCallback(() => {
        setOpenState((prev) => {
            const next = !prev;
            safeSet(storageKey, next ? '1' : '0');
            return next;
        });
    }, [storageKey]);
    return { open, toggle, setOpen };
}
