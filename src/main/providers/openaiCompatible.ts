import type { ChatMessage, ConnectionTestResult, ProviderConfig, ProviderInfo } from '../../shared/types'
import { collectStream, type CompletionRequest, type LLMProvider, ProviderError, type StreamChunk } from './LLMProvider'
import { readSse } from './sse'

/** Per-vendor quirks of the OpenAI Chat Completions wire format. */
export interface OpenAICompatibleOptions {
  /** OpenAI's reasoning models only accept `max_completion_tokens`. */
  maxTokensField: 'max_tokens' | 'max_completion_tokens'
  /** Reasoning models reject non-default temperatures. */
  sendTemperature: boolean
  /** `stream_options.include_usage` is not supported everywhere. */
  requestUsage: boolean
}

type OpenAIContent =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } }

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant'
  content: string | OpenAIContent[]
}

interface ChatCompletionChunk {
  choices?: { delta?: { content?: string | null } }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null
  error?: { message?: string }
}

const IMAGE_DROPPED = '[A screenshot was attached here, but this model cannot read images.]'

export function toOpenAIMessages(system: string, messages: ChatMessage[], images = true): OpenAIMessage[] {
  const out: OpenAIMessage[] = [{ role: 'system', content: system }]
  for (const m of messages) {
    if (!images) {
      out.push({ role: m.role, content: m.content.map((p) => (p.type === 'text' ? p.text : IMAGE_DROPPED)).join('\n\n') })
      continue
    }
    const hasImage = m.content.some((p) => p.type === 'image')
    if (!hasImage) {
      out.push({ role: m.role, content: m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n\n') })
      continue
    }
    out.push({
      role: m.role,
      content: m.content.map((p): OpenAIContent =>
        p.type === 'text'
          ? { type: 'text', text: p.text }
          : { type: 'image_url', image_url: { url: `data:${p.mediaType};base64,${p.data}` } }
      )
    })
  }
  return out
}

/**
 * Open-weight reasoning models (DeepSeek R1, Qwen3, QwQ, GLM...) served by
 * Ollama, LM Studio or vLLM often put their thinking inline as
 * `<think>…</think>` before the answer. This drops that block, even when the
 * tags are split across chunks, and passes everything else straight through.
 */
export class ThinkTagFilter {
  private state: 'start' | 'thinking' | 'answer' = 'start'
  private buffer = ''

  push(text: string): string {
    if (this.state === 'answer') return text
    this.buffer += text
    if (this.state === 'start') {
      const trimmed = this.buffer.trimStart()
      if (trimmed.length < '<think>'.length && '<think>'.startsWith(trimmed)) return ''
      if (!trimmed.startsWith('<think>')) return this.release()
      this.state = 'thinking'
      this.buffer = trimmed.slice('<think>'.length)
    }
    const end = this.buffer.indexOf('</think>')
    if (end === -1) {
      // Keep only enough to spot a closing tag split across chunks.
      this.buffer = this.buffer.slice(-('</think>'.length - 1))
      return ''
    }
    this.buffer = this.buffer.slice(end + '</think>'.length).replace(/^\s+/, '')
    return this.release()
  }

  /** Whatever is held back once the stream ends. */
  flush(): string {
    return this.state === 'start' ? this.release() : ''
  }

  private release(): string {
    this.state = 'answer'
    const out = this.buffer
    this.buffer = ''
    return out
  }
}

/**
 * One implementation for every vendor speaking the OpenAI Chat Completions
 * protocol: OpenAI, Gemini, Grok, DeepSeek, Groq, Ollama's `/v1` endpoint and
 * any other compatible server (Qwen, Kimi, GLM, OpenRouter, LM Studio...).
 */
export class OpenAICompatibleProvider implements LLMProvider {
  constructor(
    readonly info: ProviderInfo,
    private readonly config: ProviderConfig,
    private readonly options: OpenAICompatibleOptions,
    private readonly fetchImpl: typeof fetch = globalThis.fetch
  ) {}

  private get baseUrl(): string {
    return (this.config.baseUrl || this.info.defaultBaseUrl).replace(/\/+$/, '')
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if (this.config.apiKey) headers.authorization = `Bearer ${this.config.apiKey}`
    return headers
  }

  async *stream(request: CompletionRequest): AsyncIterable<StreamChunk> {
    if (this.info.requiresApiKey && !this.config.apiKey) {
      throw new ProviderError(`No ${this.info.label} API key configured.`, this.info.id)
    }
    const setup = this.missingSetup()
    if (setup) throw new ProviderError(setup, this.info.id)
    const body: Record<string, unknown> = {
      model: this.config.model || this.info.defaultModel,
      messages: toOpenAIMessages(request.system, request.messages, this.info.supportsImages),
      stream: true
    }
    if (request.maxTokens) body[this.options.maxTokensField] = request.maxTokens
    if (this.options.sendTemperature && request.temperature !== undefined) body.temperature = request.temperature
    if (this.options.requestUsage) body.stream_options = { include_usage: true }

    let response: Response
    try {
      response = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: request.signal
      })
    } catch (error) {
      throw this.networkError(error)
    }
    if (!response.ok || !response.body) throw await this.httpError(response)

    const thinking = new ThinkTagFilter()
    for await (const event of readSse(response.body)) {
      if (event.data === '[DONE]') break
      const chunk = JSON.parse(event.data) as ChatCompletionChunk
      if (chunk.error) throw new ProviderError(chunk.error.message ?? 'Stream error', this.info.id)
      // Separate reasoning fields (`reasoning_content`, `reasoning`) are ignored; only `content` is the answer.
      const raw = chunk.choices?.[0]?.delta?.content
      const text = raw ? thinking.push(raw) : ''
      if (text) yield { type: 'text', text }
      if (chunk.usage) {
        yield {
          type: 'usage',
          usage: { inputTokens: chunk.usage.prompt_tokens, outputTokens: chunk.usage.completion_tokens }
        }
      }
    }
    const rest = thinking.flush()
    if (rest) yield { type: 'text', text: rest }
  }

  complete(request: CompletionRequest): Promise<string> {
    return collectStream(this.stream(request))
  }

  async testConnection(): Promise<ConnectionTestResult> {
    if (this.info.requiresApiKey && !this.config.apiKey) return { ok: false, message: 'Add an API key first.' }
    const setup = this.missingSetup()
    if (setup) return { ok: false, message: setup }
    try {
      const response = await this.fetchImpl(`${this.baseUrl}/models`, { headers: this.headers() })
      if (!response.ok) return { ok: false, message: (await this.httpError(response)).message }
      const json = (await response.json()) as { data?: { id: string }[] }
      // Gemini lists ids as `models/gemini-…`.
      const ids = json.data?.map((m) => m.id.replace(/^models\//, '')) ?? []
      const model = this.config.model || this.info.defaultModel
      if (ids.length > 0 && !ids.includes(model)) {
        return { ok: false, message: `Connected, but model "${model}" is not available.` }
      }
      return { ok: true, message: `Connected. Model: ${model}` }
    } catch (error) {
      return { ok: false, message: this.networkError(error).message }
    }
  }

  /** The generic provider has no defaults to fall back on. */
  private missingSetup(): string | null {
    if (!this.baseUrl) return `Set the base URL for ${this.info.label} in Settings (for example https://api.moonshot.ai/v1).`
    if (!(this.config.model || this.info.defaultModel)) return `Set a model name for ${this.info.label} in Settings.`
    return null
  }

  private networkError(error: unknown): ProviderError {
    if (error instanceof Error && error.name === 'AbortError') {
      return new ProviderError('Request cancelled.', this.info.id)
    }
    const detail = error instanceof Error ? error.message : String(error)
    return new ProviderError(`Could not reach ${this.info.label} at ${this.baseUrl}: ${detail}`, this.info.id)
  }

  private async httpError(response: Response): Promise<ProviderError> {
    let detail = response.statusText
    try {
      const json = (await response.json()) as { error?: { message?: string } | string }
      detail = typeof json.error === 'string' ? json.error : (json.error?.message ?? detail)
    } catch {
      // Body was not JSON; keep the status text.
    }
    const prefix = response.status === 401 ? 'API key rejected' : `HTTP ${response.status}`
    return new ProviderError(`${this.info.label}: ${prefix}: ${detail}`, this.info.id, response.status)
  }
}
