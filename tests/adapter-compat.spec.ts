import { afterEach, describe, expect, it, vi } from 'vitest'
import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { createComateAdapter } from '../src/adapter.ts'
import { ComateCatalog } from '../src/catalog.ts'
import type { ComateShim } from '../src/shim.ts'

afterEach(() => vi.unstubAllGlobals())

function setup() {
  const catalog = new ComateCatalog()
  catalog.set([{ id: 'model-a', name: 'A', contextWindow: 100_000 }])
  let origin = 'http://127.0.0.1:1001'
  const shim = { baseUrl: () => origin, token: () => 'test-loopback-token' } as unknown as ComateShim
  const comate = createComateAdapter({ shim, catalog })
  return { catalog, comate, changeOrigin: () => { origin = 'http://127.0.0.1:1002' } }
}

function captureResponse(chunks: unknown[]) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = []
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
    return new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  }))
  return requests
}

describe('DSH 0.2.1 adapter contract', () => {
  it('keeps a prepared call on its original catalog and endpoint after refresh', async () => {
    const { catalog, comate, changeOrigin } = setup()
    const prepared = await comate.adapter.prepareCall('comate', 'model-a')
    changeOrigin()
    catalog.set([{ id: 'model-b', name: 'B', contextWindow: 200_000 }])
    comate.invalidate()
    expect((await comate.adapter.listModels('comate')).map(model => model.id)).toEqual(['model-b'])
    expect(prepared.model.id).toBe('model-a')
    const requests = captureResponse([{ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }])
    const output: StreamChunk[] = []
    for await (const chunk of prepared.stream({ provider: 'comate', model: 'model-a', messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }] })) output.push(chunk)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('http://127.0.0.1:1001/v1/chat/completions')
    expect(requests[0]?.body.model).toBe('model-a')
    expect(output).toContainEqual(expect.objectContaining({ type: 'text-delta', text: 'ok' }))
    expect(output).toContainEqual(expect.objectContaining({ type: 'finish', reason: { kind: 'stop' } }))
  })

  it('preserves tool ids and raw JSON arguments through pi-ai 1.1 streaming', async () => {
    const { comate } = setup()
    const requests = captureResponse([
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call-media', type: 'function', function: { name: 'comate_generate_image', arguments: '{"prompt":' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"a cat"}' } }] }, finish_reason: 'tool_calls' }] },
    ])
    const output: StreamChunk[] = []
    for await (const chunk of comate.adapter.stream({
      provider: 'comate', model: 'model-a', messages: [{ role: 'user', content: [{ type: 'text', text: 'draw a cat' }] }],
      tools: [{ name: 'comate_generate_image', description: 'Generate an image', parameters: { type: 'object', properties: { prompt: { type: 'string' } }, required: ['prompt'] } }],
    })) output.push(chunk)
    expect(requests[0]?.body.tools).toEqual([expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'comate_generate_image' }) })])
    expect(output).toContainEqual(expect.objectContaining({
      type: 'block-end', block: { type: 'tool-call', id: 'call-media', name: 'comate_generate_image', arguments: '{"prompt":"a cat"}' },
    }))
    expect(output).toContainEqual(expect.objectContaining({ type: 'finish', reason: { kind: 'tool-calls' } }))
  })
})
