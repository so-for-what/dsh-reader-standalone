/**
 * Restates the plugin-hub's `pluginHub.item` slot hole for this standalone
 * checkout.
 *
 * In the upstream monorepo the hole is declared by the hub package itself
 * (`dsh-plugin-hub/src/client/contract.ts`). That package is not on npm, so
 * the reader restates the one shape it registers into. The upstream
 * declaration and this one describe the same runtime contract; keep them in
 * step if the hub changes its owner props.
 *
 * The top-level type-only import makes this file a module, which is what turns
 * `declare module` below into an *augmentation* instead of a redefinition.
 */

import type {} from '@deepseek-ai/dsh-client-ui-slots'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    /**
     * One Tools-panel entry contributed by a plugin. Each contribution is a
     * card in the hub grid; the registrant decides what clicking it opens.
     */
    'pluginHub.item': {
      kind: 'list'
      scope: 'root'
      owner: {
        /** Marker field: entries render their own card, the hub supplies no share. */
        children?: never
      }
    }
  }
}
