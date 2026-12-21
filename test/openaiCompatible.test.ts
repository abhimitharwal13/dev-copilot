import { describe, expect, it, vi } from 'vitest'
import { collectStream } from '../src/main/providers/LLMProvider'
import { OpenAICompatibleProvider, ThinkTagFilter, toOpenAIMessages } from '../src/main/providers/openaiCompatible'
import { createProvider, listProviders } from '../src/main/providers/registry'

function sseResponse(lines: string[]): Response {
  const encoder = new TextEncoder()
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      // Split mid-line to exercise buffering across chunks.
      const text = lines.map((l) => `data: ${l}\n\n`).join('')
      controller.enqueue(encoder.encode(text.slice(0, 17)))
      controller.enqueue(encoder.encode(text.slice(17)))
      controller.close()
    }
  })
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const info = listProviders().find((p) => p.id === 'groq')!

describe('OpenAICompatibleProvider', () => {
  it('streams deltas and sends the configured fields', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      sseResponse([
        JSON.stringify({ choices: [{ delta: { content: 'Hel' } }] }),
        JSON.stringify({ choices: [{ delta: { content: 'lo' } }] }),
        '[DONE]'
      ])
    )
    const provider = new OpenAICompatibleProvider(
      info,
      { model: 'm', apiKey: 'k' },
      { maxTokensField: 'max_completion_tokens', sendTemperature: true, requestUsage: false },
      fetchMock
    )
    const text = await collectStream(
      provider.stream({ system: 'sys', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], maxTokens: 50, temperature: 0.1 })
    )
    expect(text).toBe('Hello')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://api.groq.com/openai/v1/chat/completions')
    expect(init.headers.authorization).toBe('Bearer k')
    expect(JSON.parse(init.body)).toMatchObject({ model: 'm', max_completion_tokens: 50, temperature: 0.1, stream: true })
  })

  it('surfaces HTTP errors with the vendor message', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'bad key' } }), { status: 401 })
    )
    const provider = new OpenAICompatibleProvider(info, { model: 'm', apiKey: 'k' }, { maxTokensField: 'max_tokens', sendTemperature: false, requestUsage: false }, fetchMock)
    await expect(collectStream(provider.stream({ system: '', messages: [] }))).rejects.toThrow(/API key rejected: bad key/)
  })

  it('refuses to call a keyed vendor without a key', async () => {
    const provider = createProvider('openai', { model: 'gpt-5' })
    await expect(collectStream(provider.stream({ system: '', messages: [] }))).rejects.toThrow(/No OpenAI API key/)
  })
})

describe('toOpenAIMessages', () => {
  it('flattens text-only turns and keeps images as data URLs', () => {
    const out = toOpenAIMessages('sys', [
      { role: 'user', content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] },
      { role: 'user', content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }, { type: 'text', text: 'c' }] }
    ])
    expect(out[0]).toEqual({ role: 'system', content: 'sys' })
    expect(out[1]).toEqual({ role: 'user', content: 'a\n\nb' })
    expect(out[2].content).toEqual([
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
      { type: 'text', text: 'c' }
    ])
  })
})

describe('text-only models', () => {
  it('replace screenshots with a note instead of sending image parts', () => {
    const out = toOpenAIMessages('sys', [{ role: 'user', content: [{ type: 'image', data: 'AAAA', mediaType: 'image/png' }, { type: 'text', text: 'c' }] }], false)
    expect(out[1].content).toBe('[A screenshot was attached here, but this model cannot read images.]\n\nc')
  })
})

describe('ThinkTagFilter', () => {
  const run = (chunks: string[]): string => {
    const f = new ThinkTagFilter()
    return chunks.map((c) => f.push(c)).join('') + f.flush()
  }

  it('drops a leading think block split across chunks', () => {
    expect(run(['  <thi', 'nk>let me', ' think</th', 'ink>\n\n## Approach', '\nUse a map.'])).toBe('## Approach\nUse a map.')
  })

  it('passes ordinary answers through untouched, including later <think> mentions', () => {
    expect(run(['## Approach', ' the <think> tag'])).toBe('## Approach the <think> tag')
    expect(run(['<', 'b>bold</b>'])).toBe('<b>bold</b>')
    expect(run(['<th'])).toBe('<th')
  })
})

describe('generic providers', () => {
  const ask = { system: '', messages: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'hi' }] }] }

  it('custom needs a base URL and model, but no key', async () => {
    await expect(collectStream(createProvider('custom', { model: 'kimi-k3' }).stream(ask))).rejects.toThrow(/base URL/)
    await expect(collectStream(createProvider('custom', { model: '', baseUrl: 'https://x/v1' }).stream(ask))).rejects.toThrow(/model name/)
  })

  it('Gemini goes to Google\'s OpenAI-compatible endpoint and accepts its models/ ids', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [{ id: 'models/gemini-3.8-flash' }] })))
    const gemini = listProviders().find((p) => p.id === 'gemini')!
    const provider = new OpenAICompatibleProvider(gemini, { model: 'gemini-3.8-flash', apiKey: 'k' }, { maxTokensField: 'max_tokens', sendTemperature: true, requestUsage: false }, fetchMock)
    expect(await provider.testConnection()).toMatchObject({ ok: true })
    expect(fetchMock.mock.calls[0][0]).toBe('https://generativelanguage.googleapis.com/v1beta/openai/models')
  })
})

describe('registry', () => {
  it('lists subscription CLIs first, then API providers, then the generic one', () => {
    expect(listProviders().map((p) => p.id)).toEqual([
      'claudecode',
      'codex',
      'geminicli',
      'anthropic',
      'openai',
      'gemini',
      'xai',
      'deepseek',
      'groq',
      'ollama',
      'custom'
    ])
  })
})
