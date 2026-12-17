/**
 * Parse the optional “after download” switches out of a request payload.
 *
 * Pure on purpose: the accepted shape is unit-testable without the HTTP route,
 * and the route stays a thin validator like every other `/dsh-reader/*` entry.
 * @module dsh-reader/core/download-after
 */

import type { DownloadAfter } from './types.ts'

/**
 * Read `{ after: { backlog?, promote? } }` off a download request.
 *
 * Returns undefined when neither switch is truly on, so a plain download keeps
 * the exact payload shape it always had (and the host skips its hook entirely).
 * Anything that is not the boolean `true` is off — this runs on untrusted input.
 */
export function parseDownloadAfter(payload: unknown): DownloadAfter | undefined {
  const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
  const raw = (typeof record.after === 'object' && record.after !== null ? record.after : {}) as Record<string, unknown>
  const backlog = raw.backlog === true
  const promote = raw.promote === true
  if (!backlog && !promote) return undefined
  return {
    ...(backlog ? { backlog: true } : {}),
    ...(promote ? { promote: true } : {}),
  }
}
