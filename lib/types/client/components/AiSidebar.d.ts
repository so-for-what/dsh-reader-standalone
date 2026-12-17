/**
 * AI assistant dialog: translate / ask / template-summarize / whole-notes
 * summarize, in a popup overlay instead of a resident panel so the PDF stage
 * keeps the space.
 *
 * The "ask" tab merges explain and question: leaving the input empty requests
 * a deep-read explanation of the current selection, typing a question sends
 * it to the model (with a scope picker). Every side of a round — the source
 * quote, the question (when any), and the streamed answer — is appended as a
 * turn in a chat list; a "reset context" button clears the whole thread back
 * to zero, and combined copy buttons compose the source quotes / the question-
 * answer pairs / everything. Multi-turn history (question + answer turns only,
 * capped at the last 12) is replayed through AskRequest.history so a follow-up
 * question remembers the previous rounds; each round's user message always
 * carries the current source passage itself.
 *
 * Reads the selection from the library store and streams the answer through
 * the /dsh-reader/ask SSE route. For question and template modes a scope
 * picker chooses selection / current page / page range / full text; the text
 * is extracted host-side (pdf.js) so the browser never parses whole documents.
 * A Stop button aborts the in-flight stream via AbortController.
 * @module dsh-reader/client/components/AiSidebar
 */
import type { AskMode, ReaderScope, ReaderTemplateKey, ReaderTemplateSet } from '../../core/types.ts';
import type { LibraryStore } from '../store.ts';
import { type AiChatTurn } from '../ai-chat-persist.ts';
import { type AiPanelMode } from '../ai-sidebar-mode.ts';
/**
 * Whether a mode+scope combination is bound to the in-page selection, i.e.
 * cannot proceed without a selection quote. Only 'translate' (a single-pass
 * translation of the selected passage) and an 'elaborate'/'question'/'template'
 * on the 'selection' scope read the in-page selection; full / page / range
 * scopes extract text (host-side) and never need a selection. This is the
 * source of truth shared by the run paths and the run-button gating, so a
 * "全文 + 空问题" 解读 can no longer be short-circuited into "先划选页面文字".
 */
export declare function isSelectionLimited(mode: AskMode, scope: ReaderScope): boolean;
/** The single-shot modes (translate / template): one pass, no chat thread. */
export type SingleShotTab = Extract<AskMode, 'translate' | 'template'>;
/**
 * Resolve which scope one single-shot run actually acts on and whether it is
 * bound to the in-page selection. The run paths used to hardcode a
 * 'selection' reliance, which forced a 全文 / 整页 / 页码范围 template ask into
 * 先划选页面文字 even though host-side extraction succeeds. Pure + exported so
 * every run path and the regression test share one decision.
 */
export declare function resolveSingleShotScope(tab: SingleShotTab, scope: ReaderScope): {
    effectiveScope: ReaderScope;
    reliesOnSelection: boolean;
};
/**
 * Human label helpers live in `model-select.ts` (one decision shared by every
 * AI panel); re-exported here for existing importers.
 */
export { modelLabel, providerLabel } from '../model-select.ts';
/** Which template set a key belongs to (mirrors host member templateSetOf). */
export declare function templateSetOf(key: ReaderTemplateKey | undefined): ReaderTemplateSet;
/** The top-level operation tabs of the dialog. */
export type AiTab = 'translate' | 'ask' | 'template' | 'summarize';
/** One line of the ask conversation: the source quote, a question, or an
 *  answer. The scope's full text is kept in `text`; only rendering previews
 *  a truncated form. Shares the persisted shape so the thread survives dialog
 *  close / reload (see ai-chat-persist.ts). */
type ChatTurnItem = AiChatTurn;
export declare function historyBeforeTurn(turns: readonly ChatTurnItem[], turnIdToFind: string): Array<{
    role: 'user' | 'assistant';
    content: string;
}>;
export interface AiSidebarProps {
    store: LibraryStore;
    /** Whether the dialog is visible. */
    open: boolean;
    /** Close the dialog. */
    onClose: () => void;
    /**
     * Layout mode: 'dialog' keeps the centered modal; 'drawer' docks the panel
     * against the right edge of the reader view with an inline collapse handle,
     * so the PDF stays readable while asking. The reader view persists the pick.
     */
    mode?: AiPanelMode;
    /** Request switching the layout mode (handled by the reader view). */
    onModeChange?: (mode: AiPanelMode) => void;
}
/** AI reading assistant popup. */
export declare function AiSidebar({ store, open, onClose, mode, onModeChange }: AiSidebarProps): JSX.Element | null;
//# sourceMappingURL=AiSidebar.d.ts.map