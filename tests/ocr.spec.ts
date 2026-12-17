/**
 * OCR service tests: vision-request construction (OpenAI image message shape,
 * Authorization from the DSH-provided key), reply parsing, and the no-key
 * error path. The live model network is exercised by the running plugin, not
 * here — this pins the wire contract instead.
 * @module dsh-reader/tests/ocr
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OcrService } from '../src/host/ocr.ts'

const ORIG_KEY = process.env.DEEPSEEK_API_KEY

beforeEach(() => {
  process.env.DEEPSEEK_API_KEY = 'sk-test'
})

afterEach(() => {
  if (ORIG_KEY === undefined) delete process.env.DEEPSEEK_API_KEY
  else process.env.DEEPSEEK_API_KEY = ORIG_KEY
  vi.unstubAllGlobals()
})

interface FetchCall {
  url: string
  headers: Record<string, string>
  body: Record<string, unknown>
}

/** Stub global fetch to capture the request and return a canned reply. */
function stubFetch(reply: { status?: number; body?: unknown }): FetchCall[] {
  const calls: FetchCall[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>
    const headers = Object.fromEntries(Object.entries(init?.headers ?? {}).map(([k, v]) => [k, String(v)])) as Record<string, string>
    calls.push({ url: String(url), headers, body })
    if (reply.status !== undefined && reply.status >= 400) {
      return new Response(JSON.stringify({ error: { message: 'budget exceeded' } }), { status: reply.status, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify(reply.body ?? { choices: [{ message: { content: '' } }] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch)
  return calls
}

describe('OcrService', () => {
  it('sends an OpenAI vision message with the DSH key and parses the LaTeX reply', async () => {
    const calls = stubFetch({ body: { choices: [{ message: { content: '$$\\int_0^\\infty e^{-x^2}\\,dx = \\frac{\\sqrt{\\pi}}{2}$$' } }] } })
    const service = new OcrService()
    const result = await service.recognize('data:image/png;base64,AAAA', 'formula', 'qwen3.6-chat')

    expect(result.text).toContain('\\int_0^\\infty')
    expect(result.text).toContain('\\frac{\\sqrt{\\pi}}{2}')
    expect(result.model).toBe('qwen3.6-chat')

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toMatch(/\/v1\/chat\/completions$/)
    expect(calls[0]?.headers.authorization).toBe('Bearer sk-test')
    const content = calls[0]?.body.messages as Array<{ content: Array<{ type: string; image_url?: { url: string }; text?: string }> }>
    expect(content[0]?.content[0]?.type).toBe('image_url')
    expect(content[0]?.content[0]?.image_url?.url).toBe('data:image/png;base64,AAAA')
    expect(content[0]?.content[1]?.text ?? '').toContain('LaTeX')
  })

  it('uses the content prompt for the content task', async () => {
    const calls = stubFetch({ body: { choices: [{ message: { content: '| a | b |\n| --- | --- |' } }] } })
    const service = new OcrService()
    const result = await service.recognize('data:image/png;base64,BBBB', 'content')
    expect(result.text).toContain('| a |')
    const content = calls[0]?.body.messages as Array<{ content: Array<{ type: string; text?: string }> }>
    expect(content[0]?.content[1]?.text ?? '').toContain('Markdown')
  })

  it('throws a readable error when the provider reports a failure', async () => {
    stubFetch({ status: 429, body: { error: { message: 'budget exceeded' } } })
    const service = new OcrService()
    await expect(service.recognize('data:image/png;base64,CCCC', 'formula')).rejects.toThrow(/429/)
    await expect(service.recognize('data:image/png;base64,CCCC', 'formula')).rejects.toThrow(/budget exceeded/)
  })

  it('throws when no key is configured', async () => {
    delete process.env.DEEPSEEK_API_KEY
    const service = new OcrService()
    await expect(service.recognize('data:image/png;base64,DDDD', 'formula')).rejects.toThrow(/DEEPSEEK_API_KEY/)
  })
})
