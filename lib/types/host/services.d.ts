/**
 * Service assembly shared by every reader host.
 *
 * The dsh plugin and the standalone server wire up *the same* set of services;
 * the only things that differ are where the roots come from, which LLM channel
 * is used, and who (if anyone) listens for a settled background run. Keeping one
 * assembly function means the two hosts cannot drift apart — a service added
 * here appears in both, and a hook contract changed here changes once.
 *
 * @module dsh-reader/host/services
 */
import type { RecommendJob } from '../core/recommend-jobs.ts';
import { AskJobService } from './ask-jobs.ts';
import type { WorkspaceGate } from './gate.ts';
import type { LlmChannel } from './llm-channel.ts';
import { LlmService } from './llm.ts';
import { RecommendJobService } from './recommend-jobs.ts';
import { type ReaderRouteHandler } from './routes.ts';
import { RebuildService } from './rebuild.ts';
/** Host-supplied collaborators for one reader instance. */
export interface ReaderServicesOptions {
    /** Root gate every file operation is checked against. */
    gate: WorkspaceGate;
    /** Model runtime the AI features call. */
    llm: LlmChannel;
    /** Directory holding the reader's state (progress, glossary, chat, index). */
    storageDir: string;
    /**
     * Called once per settled “find papers” run. A dsh host forwards it to the
     * notification plugin; a standalone host may ignore it. Deliberately optional
     * and plain — the registry must not know whether anyone is listening.
     */
    onRecommendSettled?: (job: RecommendJob) => void;
    /** Where non-fatal failures (a failed summary write) are reported. */
    onError?: (message: string, detail?: unknown) => void;
}
/** The wired services plus the HTTP handler that exposes them. */
export interface ReaderServices {
    /** Host-neutral `/dsh-reader/*` request handler. */
    handler: ReaderRouteHandler;
    /** Model service (the reader's own wrapper over the channel). */
    llm: LlmService;
    /** Background AI-generation registry. */
    askJobs: AskJobService;
    /** Background “find papers” registry. */
    recommendJobs: RecommendJobService;
    /** Build-alignment controller (staleness + on-demand rebuild). */
    rebuild: RebuildService;
}
/**
 * Build every reader service and the handler that serves them.
 * @param options - host-supplied gate, LLM channel, storage dir and hooks.
 * @returns the handler plus the two registries a host may need to reach.
 */
export declare function createReaderServices(options: ReaderServicesOptions): ReaderServices;
//# sourceMappingURL=services.d.ts.map