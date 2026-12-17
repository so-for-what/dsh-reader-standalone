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

import { DEFAULT_OCR_MODEL, type OcrTask } from '../core/types.ts'
import { extractTableCsv } from '../core/table.ts'

/** One finished recognition result. */
export interface OcrResult {
  /** The extracted text: LaTeX (formula) or Markdown (content / table). */
  text: string
  /** The vision model that produced it. */
  model: string
  /** Clean markdown table (table task only). */
  markdown?: string
  /** CSV rendering of the same table (table task only). */
  csv?: string
  /** Number of data rows (table task only). */
  rowCount?: number
}

/**
 * Payload-size safety cap (~4.5 MB base64). A single captured region is
 * tens of KB; anything near this is a malformed client.
 */
const MAX_IMAGE_CHARS = 6_000_000

/** Request timeout for the vision call (vision inference can be slow). */
const REQUEST_TIMEOUT_MS = 90_000

/** Task-specific instruction texts sent alongside the image. */
const PROMPTS: Record<OcrTask, string> = {
  formula: [
    '你是学术公式识别助手。识别图片里出现的数学公式，逐条输出对应的 LaTeX 源码。',
    '要求：行内公式用 $...$ 包裹，独立展示的公式用 $$...$$ 包裹；下标/上标/求和/积分/分式/矩阵/范数等用标准 LaTeX 命令精确表达（如 \\sum_{i=1}^{n}、\\frac{a}{b}、\\int_0^\\infty、\\|\\theta\\|、\\log p_\\theta）。',
    '只输出公式本身（公式之间用空行分隔），不要输出任何解释或原文。',
  ].join('\n'),
  content: [
    '你是学术文档识别助手。识别图片中的文字与表格，输出为 Markdown。',
    '要求：标题与段落保持原文的层级与结构；表格用 GFM 表格（第一行表头，第二行 |---|）；列表用 - 或数字序号；数学公式用 $...$ 或 $$...$$；文字尽量逐字保留，不要改写。',
    '只输出 Markdown 结果，不要任何解释。',
  ].join('\n'),
  table: [
    '你是学术表格识别助手。识别图片中的表格，输出为一个干净的 GFM Markdown 表格。',
    '严格只输出一个表格：第一行是表头，第二行是 |---| 分隔行，之后每行对应原表一行；单元格内的换行改为空格；数字、单位、公式（用 $...$）保持原样。',
    '只输出表格本身，不要标题、说明、代码块围栏或任何其它文字。',
  ].join('\n'),
}

/** Trim a trailing slash so base + path concatenation is predictable. */
function joinUrl(base: string, suffix: string): string {
  return `${base.replace(/\/+$/, '')}${suffix}`
}

/**
 * Workspace-neutral vision recognition service for the reader.
 */
export class OcrService {
  /** Recognize one captured region as LaTeX (formula) or Markdown (content). */
  async recognize(imageDataUrl: string, task: OcrTask, requestedModel?: string): Promise<OcrResult> {
    if (typeof imageDataUrl !== 'string' || imageDataUrl === '') throw new Error('missing image data')
    if (imageDataUrl.length > MAX_IMAGE_CHARS) throw new Error('image too large')
    const key = process.env.DEEPSEEK_API_KEY ?? ''
    if (key === '') throw new Error('未检测到 DEEPSEEK_API_KEY，无法调用识别模型（与 dsh 的 USTC 通道同一把 key）')
    if (!imageDataUrl.includes('base64,')) throw new Error('malformed image data url')

    const baseUrl = process.env.USTC_LLM_BASE_URL?.trim() !== '' && process.env.USTC_LLM_BASE_URL !== undefined
      ? process.env.USTC_LLM_BASE_URL
      : 'http://localhost:4000'
    const model = (requestedModel?.trim() ?? '') !== '' ? requestedModel!.trim() : DEFAULT_OCR_MODEL
    const endpoint = joinUrl(baseUrl, '/v1/chat/completions')

    // Vision input uses the OpenAI image format: a base64 data URL plus the
    // task instruction. The same message shape was validated against the USTC
    // gateway with this exact model.
    const body = {
      model,
      temperature: 0,
      max_tokens: 4096,
      messages: [{
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: imageDataUrl } },
          { type: 'text', text: PROMPTS[task] },
        ],
      }],
    }

    let response: Response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${key}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw new Error(`识别请求失败：${error instanceof Error ? error.message : String(error)}`)
    }

    if (!response.ok) {
      let detail = ''
      try {
        const raw = await response.text()
        const parsed = JSON.parse(raw) as { error?: { message?: string }; message?: string }
        detail = parsed.error?.message ?? parsed.message ?? ''
      } catch {
        detail = ''
      }
      throw new Error(`识别模型返回 ${response.status}${detail !== '' ? `：${detail}` : ''}`)
    }

    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new Error('识别模型返回了无法解析的响应')
    }
    const record = (typeof payload === 'object' && payload !== null ? payload : {}) as Record<string, unknown>
    const choice = (Array.isArray(record.choices) ? record.choices : [])[0] as Record<string, unknown> | undefined
    const message = (typeof choice === 'object' && choice !== null ? choice.message : undefined) as Record<string, unknown> | undefined
    const content = typeof message === 'object' && message !== null ? message.content : undefined
    const text = typeof content === 'string' ? content.trim() : Array.isArray(content)
      ? (content as unknown[]).map((block) => (
        typeof block === 'object' && block !== null && typeof (block as Record<string, unknown>).text === 'string'
          ? (block as Record<string, unknown>).text as string
          : ''
      )).join('').trim()
      : ''
    if (text === '') throw new Error('识别模型没有返回内容，请重试或换用公式任务')
    if (task === 'table') {
      const table = extractTableCsv(text)
      if (table.csv === '') throw new Error('未识别出表格，请重试或换用「内容/表格 → Markdown」')
      return { text: table.markdown, model, markdown: table.markdown, csv: table.csv, rowCount: table.rowCount }
    }
    return { text, model }
  }
}
