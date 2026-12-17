/**
 * Knowledge-base service: aggregates the notes of every library article
 * (`<base>.summary.md` / `<base>.annotations.md` / same-dir `评价.md`) into a
 * cohesive local markdown knowledge base (`library/知识库/README.md`), and
 * answers questions restricted to the notes of papers the user has actually
 * read (status reading/done). Generation writes through the same workspace
 * gate as the other /dsh-reader routes; the ask mode reuses the DSH LLM.
 * @module dsh-reader/host/knowledge
 */
import { type KbCollection } from '../core/knowledge.ts';
import type { ReaderEnvelope } from '../core/types.ts';
import type { WorkspaceGate } from './gate.ts';
import type { LlmService } from './llm.ts';
import type { ProgressService } from './progress.ts';
/** The collection shape lives in core/knowledge.ts (re-used here by import). */
/**
 * Workspace-gated knowledge-base service.
 */
export declare class KnowledgeService {
    private readonly gate;
    private readonly progress;
    private readonly llm;
    constructor(gate: WorkspaceGate, progress: ProgressService, llm: LlmService);
    /** Resolve the gated library root for one workspace. */
    private libRoot;
    /** Collect every article + its notes (with the read status filled in). */
    collect(cwd: string): Promise<ReaderEnvelope<KbCollection>>;
    /** Assemble the notes of every article into a knowledge-base md and write it. */
    generate(cwd: string): Promise<ReaderEnvelope<{
        file: string;
        savedAt: number;
        articles: number;
    }>>;
    /** Concatenate the notes of the user's read papers (status reading/done). */
    readNotesText(cwd: string): Promise<{
        text: string;
        read: number;
    }>;
}
//# sourceMappingURL=knowledge.d.ts.map