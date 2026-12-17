/**
 * Suggestion bar: a non-modal strip that proposes research questions for the
 * paper the reader just finished.
 *
 * Design constraints, all deliberate:
 * - **Not a dialog.** A modal would interrupt the reading flow — the very moment
 *   this feature relies on. It sits at the bottom of the reader and ignores the
 *   user if they ignore it.
 * - **One paper at most, no queue.** A stack of prompts is how a helpful feature
 *   becomes a nuisance.
 * - **Every action is explicit.** "Confirm" writes the tag, "None of these" stops
 *   asking about this paper (and three in a row silence the trigger), "Later"
 *   just hides it. Nothing happens without a click.
 * - **It explains itself.** Each row shows the matched terms, so the reader can
 *   see *why* it was proposed and disagree with the reasoning rather than the
 *   result.
 * @module dsh-reader/client/components/SuggestBar
 */
import type { PaperSuggestion } from '../../core/research-suggest.ts';
import type { ResearchStance } from '../../core/research-map.ts';
/** How long "later" hides one suggestion before it may resurface (ms). */
export declare const SUGGEST_SNOOZE_MS: number;
export interface SuggestBarProps {
    suggestion: PaperSuggestion;
    /** Called when the reader accepts a question (tag it, then record the verdict). */
    onAccept: (questionId: string, stance: ResearchStance) => void;
    /** Called when the reader says none of the proposals fit. */
    onReject: () => void;
    /** Called when the reader wants it out of the way for now. */
    onLater: () => void;
    /** Whether an accept is in flight (disables the rows). */
    busy?: boolean;
}
/** Non-modal research-question suggestion strip. */
export declare function SuggestBar({ suggestion, onAccept, onReject, onLater, busy }: SuggestBarProps): JSX.Element;
//# sourceMappingURL=SuggestBar.d.ts.map