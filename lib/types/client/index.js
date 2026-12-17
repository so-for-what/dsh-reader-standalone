/**
 * Browser-half entry for the dsh-reader plugin — runs inside the dsh web GUI.
 *
 * Registers the dsh-reader locale dictionaries, binds the library store to
 * the active session's cwd, and mounts three surfaces: the sidebar-foot entry
 * (the shell's `sidebar.footer.action` seat), the Tools-panel card, and the
 * floating reader view. The two entries used to be a DOM-injected row healing
 * itself through a MutationObserver; they are slot registrations now, so the
 * shell owns the row chrome, the rail/wide switch and the ordering.
 *
 * Export discipline: the /client surface carries what cordis loading needs
 * plus types only; all value exports stay internal.
 * @module dsh-reader/client
 */
import { createElement } from 'react';
import { ReaderHubCard } from "./HubCard.js";
import { ReaderEntry } from "./ReaderEntry.js";
import { ReaderApi } from "./api.js";
import { dictionaries, NS, setLanguage, t } from "./locales.js";
import { mountReader } from "./mount.js";
import { createLibraryStore, createOpenController } from "./store.js";
import { resolveRootCwd, workspacePathsOf } from "./session-root.js";
/**
 * Required services: sessions for the workspace cwd, workspaces for the set of
 * roots the host gate will actually serve, locale for copy, slots for the
 * entries.
 */
export const inject = ['sessions', 'locale', 'slots', 'workspaces'];
/** Order of the reader row among the sidebar-foot actions. */
const FOOTER_ACTION_ORDER = 20;
/** Order of the reader card inside the Tools panel. */
const HUB_CARD_ORDER = 10;
/** Apply the browser half. */
export function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-reader: dictionaries');
    ctx.effect(() => {
        const api = new ReaderApi();
        const store = createLibraryStore(api);
        const controller = createOpenController();
        const disposeView = mountReader(store, controller);
        // Sidebar entry: the shell's own footer-action seat (the seat model-vitals
        // uses), so ordering, rail folding and theming are the shell's business.
        ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
            name: 'sidebar.footer.action',
            id: 'dsh-reader',
            order: FOOTER_ACTION_ORDER,
            label: () => t('entry.label'),
        }, (props) => createElement(ReaderEntry, { controller, wide: props.wide })));
        // Tools-panel card: the same open action, collected with every other plugin entry.
        ctx.slots.inject('pluginHub.item', () => ctx.slots.register({
            name: 'pluginHub.item',
            id: 'dsh-reader',
            order: HUB_CARD_ORDER,
            label: () => t('entry.label'),
        }, () => createElement(ReaderHubCard, { controller })));
        // The library root follows the active session's cwd (= this workspace).
        const bindRoot = () => {
            // `resolveRootCwd` owns the DSH-version compatibility: reading the
            // snapshot's `current` directly left the root EMPTY on 0.1.7, where that
            // field no longer exists (view selection moved out of the session
            // service), and an empty root silently disables the whole reader.
            //
            // The registered workspace paths ride along because recency alone can
            // elect a session that lives OUTSIDE every workspace (a scratch session in
            // `$HOME` or `/tmp`): the host gate refuses such a cwd for every call, so
            // the user gets "path is not inside a registered workspace" instead of a
            // reader. A row the reader could never serve must not win that race.
            store.setRoot(resolveRootCwd(ctx.sessions.list.getSnapshot(), workspacePathsOf(ctx.get('workspaces'))));
        };
        const disposeSessions = ctx.sessions.list.subscribe(bindRoot);
        // Registering or removing a workspace changes which sessions are eligible,
        // so the root has to be re-derived on that edge too.
        const workspaceList = ctx.get('workspaces')?.list;
        const disposeWorkspaces = workspaceList?.subscribe?.(bindRoot) ?? (() => { });
        bindRoot();
        // Language mirroring (the shell owns <html lang>; the dictionary follows).
        let langObserver;
        const syncLanguage = () => {
            setLanguage(document.documentElement.lang?.startsWith('zh') ? 'zh' : 'en');
        };
        langObserver = new MutationObserver(syncLanguage);
        langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
        syncLanguage();
        return () => {
            disposeSessions();
            disposeWorkspaces();
            langObserver?.disconnect();
            disposeView();
        };
    }, 'dsh-reader: wiring');
}
