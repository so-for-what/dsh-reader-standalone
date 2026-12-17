/**
 * MCP server for the reader — how any harness drives it.
 *
 * The HTTP API is complete but low-level (53 routes, envelopes, SSE frames).
 * This is the semantic layer: a dozen tools named after what a caller actually
 * wants to do — list a library, read a paper's text, find a passage, annotate a
 * page, ask a question about a PDF — spoken over MCP's stdio transport, which
 * every agent host already knows how to spawn.
 *
 * It is a *client* of the standalone server, not a second implementation: point
 * it at a running `dsh-reader` (DSH_READER_URL, default http://127.0.0.1:3847)
 * and every tool becomes an HTTP call. That keeps one data owner — the server —
 * so a harness, the browser UI and the dsh plugin all see the same library and
 * the same state.
 *
 * @module dsh-reader/mcp
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { z } from 'zod'

/** Base URL of a running standalone reader server. */
const BASE = (process.env.DSH_READER_URL ?? 'http://127.0.0.1:3847').replace(/\/+$/, '')

/**
 * One tool result the MCP transport understands. The index signature is
 * required by the SDK's `CallToolResult` (it allows provider-specific extras).
 */
interface ToolResult {
  [key: string]: unknown
  content: Array<{ type: 'text'; text: string }>
  isError?: boolean
}

/** Render a value as the tool's text payload. */
function respond(value: unknown): ToolResult {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2)
  return { content: [{ type: 'text', text }] }
}

/** Render a failure (the caller sees the reason, not a stack). */
function failed(error: unknown): ToolResult {
  const message = error instanceof Error ? error.message : String(error)
  return { content: [{ type: 'text', text: `reader error: ${message}` }], isError: true }
}

/** Run one tool body, converting any throw into an MCP error result. */
async function run(body: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return respond(await body())
  } catch (error) {
    return failed(error)
  }
}

/** Call one JSON-envelope route and unwrap `value` (throwing the envelope error). */
async function callJson<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  const method = init?.method ?? 'GET'
  const response = await fetch(`${BASE}${path}`, {
    method,
    ...(init?.body !== undefined
      ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) }
      : {}),
  })
  let envelope: unknown
  try {
    envelope = await response.json()
  } catch {
    throw new Error(`${method} ${path} returned HTTP ${response.status} with no JSON body`)
  }
  const record = envelope as { ok?: unknown; value?: unknown; error?: { message?: unknown } }
  if (record.ok !== true) {
    const message = typeof record.error?.message === 'string' ? record.error.message : `HTTP ${response.status}`
    throw new Error(message)
  }
  return record.value as T
}

/** POST one SSE route and collect its frames. */
async function collectSse(path: string, body: unknown): Promise<Array<{ event: string; data: string }>> {
  const response = await fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (!response.ok || response.body === null) throw new Error(`POST ${path} failed: HTTP ${response.status}`)
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const frames: Array<{ event: string; data: string }> = []
  const push = (frame: string): void => {
    let event = ''
    let data = ''
    for (const line of frame.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.startsWith('event:')) event = trimmed.slice(6).trim()
      else if (trimmed.startsWith('data:')) data += trimmed.slice(5).trim()
    }
    if (event !== '') frames.push({ event, data })
  }
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    let boundary = buffer.indexOf('\n\n')
    while (boundary >= 0) {
      push(buffer.slice(0, boundary))
      buffer = buffer.slice(boundary + 2)
      boundary = buffer.indexOf('\n\n')
    }
  }
  if (buffer.trim() !== '') push(buffer)
  reader.releaseLock()
  return frames
}

/** Parse a frame payload, or null when it is not JSON. */
function payloadOf(frame: { data: string }): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(frame.data) as unknown
    return typeof parsed === 'object' && parsed !== null ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** Collect one AI ask to completion (the MCP transport has no streaming turn). */
async function askOnce(payload: Record<string, unknown>): Promise<string> {
  const frames = await collectSse('/dsh-reader/ask', payload)
  let out = ''
  for (const frame of frames) {
    if (frame.event === 'delta') {
      const parsed = payloadOf(frame)
      if (typeof parsed?.text === 'string') out += parsed.text
    } else if (frame.event === 'error') {
      throw new Error(payloadOf(frame)?.message as string | undefined ?? 'model call failed')
    }
  }
  if (out === '') throw new Error('the model returned nothing')
  return out
}

/** The model routes the server offers, so callers can name a valid pair. */
async function defaultModel(): Promise<{ provider: string; model: string }> {
  const models = await callJson<Array<{ provider: string; id: string }>>('/dsh-reader/models')
  const first = models[0]
  if (first === undefined) throw new Error('the reader server has no model configured')
  return { provider: first.provider, model: first.id }
}

/** Shared schema fragments. */
const rootField = z.string().describe('库根，例如 /home/you/dsh-work（库位于 <root>/library）')
const relField = z.string().describe('库内相对路径，例如 正式/某论文/paper.pdf')

const server = new McpServer({ name: 'dsh-reader', version: '0.1.0' })

server.registerTool('reader_roots', {
  title: '阅读器库根列表',
  description: '列出阅读器服务端配置的库根。每个根的库位于 <root>/library。',
  inputSchema: {},
}, async () => await run(async () => await callJson('/dsh-reader/roots')))

server.registerTool('reader_list', {
  title: '浏览库目录',
  description: '列出库内某个目录的内容（目录与文件）。path 省略或空串表示库根。',
  inputSchema: { root: rootField, path: z.string().optional().describe('库内相对目录，省略即库根') },
}, async ({ root, path }) => await run(async () =>
  await callJson(`/dsh-reader/list?${new URLSearchParams({ cwd: root, path: path ?? '' }).toString()}`)))

server.registerTool('reader_read_text', {
  title: '读取文档文本',
  description: '取一篇 PDF 指定页码范围（含端点）的纯文本；省略页码则取首页到第 30 页。扫描件没有文本层，会返回空。',
  inputSchema: {
    root: rootField,
    path: relField,
    from: z.number().int().positive().optional().describe('起始页，默认 1'),
    to: z.number().int().positive().optional().describe('结束页，默认 from+29'),
  },
}, async ({ root, path, from, to }) => await run(async () => {
  const start = from ?? 1
  const end = to ?? start + 29
  return await callJson(`/dsh-reader/text?${new URLSearchParams({
    cwd: root, pdf: path, from: String(start), to: String(end),
  }).toString()}`)
}))

server.registerTool('reader_search', {
  title: '按内容检索全库',
  description: '用一句描述或几个关键词按「大意/内容」检索整个库（PDF 全文 + markdown 笔记）。默认只走本地关键词+字符向量（零模型额度）；useAi=true 会加一层模型语义排序，消耗额度。',
  inputSchema: {
    root: rootField,
    query: z.string().describe('检索词或一句描述'),
    useAi: z.boolean().optional().describe('是否加 AI 语义层（消耗模型额度），默认 false'),
    limit: z.number().int().positive().optional().describe('最多返回多少条命中，默认 10'),
  },
}, async ({ root, query, useAi, limit }) => await run(async () => {
  const model = useAi === true ? await defaultModel() : null
  const frames = await collectSse('/dsh-reader/search', {
    cwd: root,
    query,
    useAi: useAi === true,
    provider: model?.provider ?? '',
    model: model?.model ?? '',
  })
  const results: unknown[] = []
  for (const frame of frames) {
    if (frame.event === 'error') throw new Error(payloadOf(frame)?.message as string | undefined ?? 'search failed')
    if (frame.event !== 'result') continue
    const parsed = payloadOf(frame)
    results.push(parsed?.result ?? parsed)
  }
  return results.slice(0, limit ?? 10)
}))

server.registerTool('reader_list_annotations', {
  title: '列出 PDF 批注',
  description: '列出一篇 PDF 里已有的高亮/划线/批注（直接读 PDF 自身）。',
  inputSchema: { root: rootField, path: relField },
}, async ({ root, path }) => await run(async () =>
  await callJson(`/dsh-reader/annotations?${new URLSearchParams({ cwd: root, pdf: path }).toString()}`)))

server.registerTool('reader_annotate', {
  title: '给 PDF 加批注',
  description: '就地把一条高亮/划线/批注写进 PDF 本身（原子写，不备份）。需要页面矩形坐标：rect 为 [x1,y1,x2,y2]，PDF 用户空间单位（页面左下为原点）。',
  inputSchema: {
    root: rootField,
    path: relField,
    page: z.number().int().positive().describe('页码，从 1 开始'),
    kind: z.enum(['highlight', 'underline']).describe('标记类型'),
    rect: z.array(z.number()).length(4).describe('页面矩形 [x1,y1,x2,y2]'),
    quote: z.string().optional().describe('被标记的原文'),
    comment: z.string().optional().describe('批注内容'),
    id: z.string().optional().describe('自定义 id；省略则服务端生成'),
  },
}, async ({ root, path, page, kind, rect, quote, comment, id }) => await run(async () =>
  await callJson('/dsh-reader/annotate', {
    method: 'POST',
    body: {
      cwd: root,
      pdf: path,
      page,
      kind,
      rect,
      id: id ?? `mcp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
      ...(quote !== undefined ? { quote } : {}),
      ...(comment !== undefined ? { comment } : {}),
    },
  })))

server.registerTool('reader_remove_annotation', {
  title: '撤销一条批注',
  description: '从 PDF 里删除一条批注（按 id）。',
  inputSchema: { root: rootField, path: relField, id: z.string().describe('批注 id') },
}, async ({ root, path, id }) => await run(async () =>
  await callJson('/dsh-reader/unannotate', { method: 'POST', body: { cwd: root, pdf: path, id } })))

server.registerTool('reader_progress', {
  title: '阅读进度与收藏',
  description: '读某个库的阅读状态表：每篇的 未读/在读/读完、收藏、上次读到第几页、是否在待读队列。',
  inputSchema: { root: rootField },
}, async ({ root }) => await run(async () =>
  await callJson(`/dsh-reader/progress?${new URLSearchParams({ cwd: root }).toString()}`)))

server.registerTool('reader_set_progress', {
  title: '更新阅读状态',
  description: '设置一篇文档的阅读状态 / 收藏 / 待读 / 上次页码。',
  inputSchema: {
    root: rootField,
    path: relField,
    status: z.enum(['unread', 'reading', 'finished']).optional().describe('阅读状态'),
    starred: z.boolean().optional().describe('是否收藏'),
    backlog: z.boolean().optional().describe('是否加入待读队列'),
    page: z.number().int().positive().optional().describe('上次读到的页码'),
  },
}, async ({ root, path, status, starred, backlog, page }) => await run(async () =>
  await callJson('/dsh-reader/progress', {
    method: 'POST',
    body: {
      cwd: root,
      rel: path,
      ...(status !== undefined ? { status } : {}),
      ...(starred !== undefined ? { starred } : {}),
      ...(backlog !== undefined ? { backlog } : {}),
      ...(page !== undefined ? { page } : {}),
    },
  })))

server.registerTool('reader_ask', {
  title: '就一篇文献提问',
  description: '对一篇 PDF 的内容提问（或要求解读/翻译）。返回完整答案。text 是喂给模型的原文：可先用 reader_read_text 取，也可直接放划选片段；scope 说明这段文本的范围。',
  inputSchema: {
    root: rootField,
    path: relField,
    question: z.string().describe('要问的问题'),
    text: z.string().optional().describe('原文内容；省略则自动取该 PDF 前 30 页文本'),
    scope: z.enum(['selection', 'page', 'range', 'full']).optional().describe('原文范围，默认 full'),
    provider: z.string().optional().describe('模型 provider，省略则用服务端第一个'),
    model: z.string().optional().describe('模型 id，省略则用服务端第一个'),
    reasoningEffort: z.string().optional().describe('思考强度 id'),
  },
}, async ({ root, path, question, text, scope, provider, model, reasoningEffort }) => await run(async () => {
  const chosen = provider !== undefined && model !== undefined ? { provider, model } : await defaultModel()
  let source = text
  if (source === undefined) {
    const extracted = await callJson<{ text: string }>(`/dsh-reader/text?${new URLSearchParams({
      cwd: root, pdf: path, from: '1', to: '30',
    }).toString()}`)
    source = extracted.text
  }
  return await askOnce({
    provider: chosen.provider,
    model: chosen.model,
    mode: 'question',
    text: source,
    question,
    scope: scope ?? 'full',
    ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
  })
}))

server.registerTool('reader_references', {
  title: '解析参考文献',
  description: '从一篇 PDF 的尾部解析参考文献列表（标题/作者/年份/出处，原始串保留）。',
  inputSchema: { root: rootField, path: relField },
}, async ({ root, path }) => await run(async () =>
  await callJson(`/dsh-reader/references?${new URLSearchParams({ cwd: root, pdf: path }).toString()}`)))

server.registerTool('reader_glossary', {
  title: '术语表',
  description: '读某个库的跨篇统一术语表；给出 term 且带 definition 时为写入一条词条。',
  inputSchema: {
    root: rootField,
    term: z.string().optional().describe('要写入的术语'),
    definition: z.string().optional().describe('术语定义（与 term 同用时写入）'),
    aliases: z.array(z.string()).optional().describe('别名'),
  },
}, async ({ root, term, definition, aliases }) => await run(async () => {
  if (term !== undefined && definition !== undefined) {
    return await callJson('/dsh-reader/glossary', {
      method: 'POST',
      body: { cwd: root, term, definition, aliases: aliases ?? [] },
    })
  }
  return await callJson(`/dsh-reader/glossary?${new URLSearchParams({ cwd: root }).toString()}`)
}))

/** Start the stdio server. */
async function main(): Promise<void> {
  await server.connect(new StdioServerTransport())
}

void main().catch((error: unknown) => {
  console.error('[dsh-reader-mcp] failed to start', error)
  process.exit(1)
})
