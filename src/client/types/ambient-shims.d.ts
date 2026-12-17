/**
 * Ambient stand-ins for host packages that are developed inside the upstream
 * dsh-web-ui monorepo and therefore are not resolvable from this standalone
 * checkout (they are not published to npm).
 *
 * This file deliberately has no top-level import/export: that makes it an
 * ambient declaration file, so the module declarations below *define* the
 * modules rather than augmenting them. Type-only imports of these specifiers
 * then resolve to `any`, which is all the reader needs (it only imports them
 * to pull in their compile-time slot merges, see `slot-augment.d.ts`).
 *
 * Nothing here ships to the browser or the host: declarations are erased at
 * build time and neither `lib/index.js` nor `lib/client.js` imports these.
 */

/** Tools-panel hub of the DSH web GUI (upstream monorepo package). */
declare module '@linxin666/dsh-client-ui-plugin-hub/client'
/** Tools-panel hub package root (upstream monorepo package). */
declare module '@linxin666/dsh-client-ui-plugin-hub'
