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
/** Parse a stored boolean ('1' / 'true' / JSON true); malformed → fallback. */
export declare function readStoredCollapsed(key: string, fallback: boolean, _raw?: string | null): boolean;
/**
 * A persisted open/closed toggle. `open` reflects the current value (defaults
 * to `defaultOpen`), `toggle` flips it, `setOpen` pins it. Changes persist to
 * localStorage keyed by `storageKey`.
 */
export declare function useCollapsible(storageKey: string, defaultOpen?: boolean): {
    open: boolean;
    toggle: () => void;
    setOpen: (value: boolean) => void;
};
//# sourceMappingURL=use-collapsible.d.ts.map