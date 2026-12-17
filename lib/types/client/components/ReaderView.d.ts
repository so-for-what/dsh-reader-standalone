/**
 * Reader floating view: header + resizable library tree + PDF stage inside one
 * overlay. The AI assistant is a popup dialog so the PDF stage keeps the space.
 * ESC closes the AI dialog first, then the view.
 * @module dsh-reader/client/components/ReaderView
 */
import type { LibraryStore, OpenController } from '../store.ts';
export interface ReaderViewProps {
    store: LibraryStore;
    controller: OpenController;
}
/** The floating reader surface. */
export declare function ReaderView({ store, controller }: ReaderViewProps): JSX.Element;
//# sourceMappingURL=ReaderView.d.ts.map