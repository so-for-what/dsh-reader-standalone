/**
 * Research-map service: persists the rel→question mapping (three-level
 * 领域追溯 layer) to a per-workspace store
 * (`~/.dsh/storages/dsh-reader/research-map-<hash>.json`), same scheme as
 * readtime / progress. The file holds ONLY the mapping; reading time stays in
 * the readtime store and the two are joined at query time, so retagging never
 * rewrites historical durations.
 * @module dsh-reader/host/research-map
 */
import { type ResearchMapFile, type ResearchQuestion, type ResearchStance, type TagSource } from '../core/research-map.ts';
import type { WorkspaceGate } from './gate.ts';
import type { ReadtimeService } from './readtime.ts';
/** Where weekly reports land inside the library. */
export declare const RESEARCH_REPORT_DIR = "\u7814\u7A76\u5730\u56FE";
/**
 * Workspace-gated research-map store.
 */
export declare class ResearchMapService {
    private readonly gate;
    private readonly storageDir;
    /**
     * @param gate - the root gate every call is checked against.
     * @param storageDir - directory holding the per-root JSON files.
     */
    constructor(gate: WorkspaceGate, storageDir?: string);
    private mapPath;
    /** Load one workspace's map; missing/corrupt files seed with anchors. */
    load(cwd: string): Promise<ResearchMapFile>;
    private loadCanonical;
    /** Persist one workspace's map (best-effort: tracking never breaks reading). */
    save(cwd: string, map: ResearchMapFile): Promise<void>;
    private saveCanonical;
    /**
     * Add (or find by exact text) a question under an anchor and persist.
     * Returns the updated map plus the question, or null on gate rejection /
     * unknown anchor / non-actionable text.
     */
    addQuestion(cwd: string, anchor: string, text: string, day: string): Promise<{
        map: ResearchMapFile;
        question: ResearchQuestion;
    } | null>;
    /**
     * Link one paper to one question. Returns the updated map, or null when the
     * question does not exist / the rel is empty / the gate rejects the cwd.
     */
    tag(cwd: string, rel: string, questionId: string, stance: ResearchStance, source: TagSource): Promise<ResearchMapFile | null>;
    /** Replace the whole map (panel edits: question text, merges, anchors). */
    replace(cwd: string, raw: unknown): Promise<ResearchMapFile | null>;
    /**
     * Render the weekly report and write it to `library/研究地图/周报-<day>.md`.
     *
     * Writing into the library (rather than returning the string) is the point:
     * the report has to be readable/greppable later, and the library is already
     * version-controlled by the user.
     */
    writeWeeklyReport(cwd: string, readtime: ReadtimeService, days?: number): Promise<{
        ok: true;
        file: string;
    } | {
        ok: false;
        message: string;
    }>;
}
//# sourceMappingURL=research-map.d.ts.map