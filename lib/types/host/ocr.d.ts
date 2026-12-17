/**
 * Region recognition (OCR) for the reader: the browser captures a PNG of the
 * text/table/formula region on the rendered canvas and posts it here; the
 * service sends the image to a USTC vision model over its OpenAI-compatible
 * endpoint and returns LaTeX (formula task) or Markdown (content task).
 *
 * Credentials are NOT stored here: the service reuses the DSH-configured
 * provider key and tunnel already live in the host environment
 * (`DEEPSEEK_API_KEY` — the same env var the USTC provider's `apiKeyEnv`
 * points at — and the local `http://localhost:4000` tunnel the settings route
 * the provider through). Nothing is written to disk or logged; the key only
 * travels in the outbound Authorization header.
 * @module dsh-reader/host/ocr
 */
import { type OcrTask } from '../core/types.ts';
/** One finished recognition result. */
export interface OcrResult {
    /** The extracted text: LaTeX (formula) or Markdown (content / table). */
    text: string;
    /** The vision model that produced it. */
    model: string;
    /** Clean markdown table (table task only). */
    markdown?: string;
    /** CSV rendering of the same table (table task only). */
    csv?: string;
    /** Number of data rows (table task only). */
    rowCount?: number;
}
/**
 * Workspace-neutral vision recognition service for the reader.
 */
export declare class OcrService {
    /** Recognize one captured region as LaTeX (formula) or Markdown (content). */
    recognize(imageDataUrl: string, task: OcrTask, requestedModel?: string): Promise<OcrResult>;
}
//# sourceMappingURL=ocr.d.ts.map