/**
 * dsh-reader shared pure types: the JSON envelope, error taxonomy, and the
 * library entry shape exchanged between the host half and the browser half.
 * Both programs compile this module; keep it free of Node and DOM APIs.
 * @module dsh-reader/core/types
 */
/** Vision model requested from the provider by default (accurate, multilingual). */
export const DEFAULT_OCR_MODEL = 'qwen3.6-chat';
/** The lighter, pure-OCR alternative the UI can offer (text-only output). */
export const FAST_OCR_MODEL = 'unlimited-ocr';
/** The models the reader offers for region recognition (default first). */
export const OCR_MODELS = [DEFAULT_OCR_MODEL, FAST_OCR_MODEL];
