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

import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
// Type-only: pulls the locale plugin's Context merge (ctx.locale).
import type {} from '@deepseek-ai/dsh-client-locale/client'
// Type-only: pulls the LocaleNamespaceMap merge table.
import type {} from '@deepseek-ai/dsh-client-ui-slots'
// Type-only: pulls the sidebar shell's SlotMap merge (the 'sidebar.footer.action' seat).
import type {} from '@deepseek-ai/dsh-client-ui-sidebar/client'
// Type-only: pulls the plugin hub's SlotMap merge (the 'pluginHub.item' hole).
import type {} from '@linxin666/dsh-client-ui-plugin-hub/client'
import { createElement } from 'react'
import { ReaderHubCard } from './HubCard.tsx'
import { ReaderEntry } from './ReaderEntry.tsx'
import { ReaderApi } from './api.ts'
import { dictionaries, NS, setLanguage, t, type ReaderLocaleKey } from './locales.ts'
import { mountReader } from './mount.tsx'
import { createLibraryStore, createOpenController } from './store.ts'
import { resolveRootCwd, workspacePathsOf } from './session-root.ts'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface LocaleNamespaceMap {
    /** Reader surface copy. */
    'dsh-reader': ReaderLocaleKey
  }
}

/**
 * Required services: sessions for the workspace cwd, workspaces for the set of
 * roots the host gate will actually serve, locale for copy, slots for the
 * entries.
 */
export const inject = ['sessions', 'locale', 'slots', 'workspaces']

/** Order of the reader row among the sidebar-foot actions. */
const FOOTER_ACTION_ORDER = 20

/** Order of the reader card inside the Tools panel. */
const HUB_CARD_ORDER = 10

/** Apply the browser half. */
export function apply(ctx: ClientContext): void {
  ctx.effect(() => ctx.locale.register(NS, dictionaries), 'dsh-reader: dictionaries')

  ctx.effect(() => {
    const api = new ReaderApi()
    const store = createLibraryStore(api)
    const controller = createOpenController()
    const disposeView = mountReader(store, controller)

    // Sidebar entry: the shell's own footer-action seat (the seat model-vitals
    // uses), so ordering, rail folding and theming are the shell's business.
    ctx.slots.inject('sidebar.footer.action', () =>
      ctx.slots.register(
        {
          name: 'sidebar.footer.action',
          id: 'dsh-reader',
          order: FOOTER_ACTION_ORDER,
          label: () => t('entry.label'),
        },
        (props: { wide: boolean }) => createElement(ReaderEntry, { controller, wide: props.wide }),
      ),
    )

    // Tools-panel card: the same open action, collected with every other plugin entry.
    ctx.slots.inject('pluginHub.item', () =>
      ctx.slots.register(
        {
          name: 'pluginHub.item',
          id: 'dsh-reader',
          order: HUB_CARD_ORDER,
          label: () => t('entry.label'),
        },
        () => createElement(ReaderHubCard, { controller }),
      ),
    )

    // The library root follows the active session's cwd (= this workspace).
    const bindRoot = (): void => {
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
      store.setRoot(resolveRootCwd(ctx.sessions.list.getSnapshot(), workspacePathsOf(ctx.get('workspaces'))))
    }
    const disposeSessions = ctx.sessions.list.subscribe(bindRoot)
    // Registering or removing a workspace changes which sessions are eligible,
    // so the root has to be re-derived on that edge too.
    const workspaceList = (ctx.get('workspaces') as { list?: { subscribe?(fn: () => void): () => void } } | undefined)?.list
    const disposeWorkspaces = workspaceList?.subscribe?.(bindRoot) ?? ((): void => {})
    bindRoot()

    // Language mirroring (the shell owns <html lang>; the dictionary follows).
    let langObserver: MutationObserver | undefined
    const syncLanguage = (): void => {
      setLanguage(document.documentElement.lang?.startsWith('zh') ? 'zh' : 'en')
    }
    langObserver = new MutationObserver(syncLanguage)
    langObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] })
    syncLanguage()

    return () => {
      disposeSessions()
      disposeWorkspaces()
      langObserver?.disconnect()
      disposeView()
    }
  }, 'dsh-reader: wiring')
}
