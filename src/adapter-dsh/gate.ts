/**
 * dsh adapter for the reader's security boundary: supplies the profile's
 * registered workspaces as the reader's root list.
 *
 * A dsh workspace *is* the reader root (the reader browses `<workspace>/library`),
 * so the adapter reads the registry live on every request — adding or removing a
 * workspace takes effect without rebuilding the services, and the gate keeps
 * failing closed if the registry is unavailable.
 *
 * @module dsh-reader/adapter-dsh/gate
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import { createRootGate, type WorkspaceGate } from '../host/gate.ts'

/**
 * Build the gate over the profile's registered workspaces.
 * @param ctx - context carrying the `workspaceRegistry` service.
 * @returns the gate.
 */
export function createWorkspaceGate(ctx: Context): WorkspaceGate {
  return createRootGate(() => ctx.workspaceRegistry.list().map((workspace) => workspace.path))
}
