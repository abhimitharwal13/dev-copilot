import type { ProviderConfig, ProviderId, ProviderInfo } from '../../shared/types'
import { ANTHROPIC_INFO, AnthropicProvider } from './anthropic'
import { CLAUDE_CODE_INFO, ClaudeCodeProvider } from './claudeCode'
import { CODEX_INFO, CodexCliProvider } from './codexCli'
import { GEMINI_CLI_INFO, GeminiCliProvider } from './geminiCli'
import type { LLMProvider } from './LLMProvider'
import { OpenAICompatibleProvider } from './openaiCompatible'

const OPENAI_INFO: ProviderInfo = {
  id: 'openai',
  label: 'OpenAI',
  requiresApiKey: true,
  supportsImages: true,
  defaultModel: 'gpt-6.2-sol',
  suggestedModels: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna', 'gpt-5.5'],
  defaultBaseUrl: 'https://api.openai.com/v1'
}

/** Google's OpenAI-compatible endpoint for the Gemini API (key from aistudio.google.com). */
const GEMINI_INFO: ProviderInfo = {
  id: 'gemini',
  label: 'Gemini (API key)',
  requiresApiKey: true,
  supportsImages: true,
  defaultModel: 'gemini-3.8-flash',
  suggestedModels: ['gemini-3.8-flash', 'gemini-4-argon', 'gemini-3.1-pro-preview', 'gemini-3.5-flash-lite'],
  defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai'
}

const XAI_INFO: ProviderInfo = {
  id: 'xai',
  label: 'Grok (xAI API key)',
  requiresApiKey: true,
  supportsImages: true,
  defaultModel: 'grok-4.7',
  suggestedModels: ['grok-4.7'],
  defaultBaseUrl: 'https://api.x.ai/v1'
}

const DEEPSEEK_INFO: ProviderInfo = {
  id: 'deepseek',
  label: 'DeepSeek',
  requiresApiKey: true,
  // Text-only models: screenshots are replaced by a note (see OpenAICompatibleProvider).
  supportsImages: false,
  defaultModel: 'deepseek-v4-flash',
  suggestedModels: ['deepseek-v4-flash', 'deepseek-v4-pro'],
  defaultBaseUrl: 'https://api.deepseek.com/v1'
}

/**
 * Any other server speaking the OpenAI Chat Completions protocol: Qwen
 * (Alibaba Model Studio), Kimi (Moonshot), GLM (Z.ai), OpenRouter, LM Studio...
 */
const CUSTOM_INFO: ProviderInfo = {
  id: 'custom',
  label: 'Other OpenAI-compatible (Qwen, Kimi, GLM, OpenRouter…)',
  requiresApiKey: false,
  apiKeyOptional: true,
  supportsImages: true,
  defaultModel: '',
  suggestedModels: ['qwen4-max', 'qwen3.7-plus', 'kimi-k3', 'kimi-k3.1-pro'],
  defaultBaseUrl: ''
}

const GROQ_INFO: ProviderInfo = {
  id: 'groq',
  label: 'Groq',
  requiresApiKey: true,
  supportsImages: true,
  defaultModel: 'openai/gpt-oss-120b',
  suggestedModels: ['openai/gpt-oss-120b', 'llama-3.3-70b-versatile', 'meta-llama/llama-4-scout-17b-16e-instruct'],
  defaultBaseUrl: 'https://api.groq.com/openai/v1'
}

const OLLAMA_INFO: ProviderInfo = {
  id: 'ollama',
  label: 'Ollama (local)',
  requiresApiKey: false,
  supportsImages: true,
  defaultModel: 'qwen2.5-coder:14b',
  suggestedModels: ['qwen2.5-coder:14b', 'llama3.1:8b', 'llama3.2-vision:11b'],
  defaultBaseUrl: 'http://localhost:11434/v1'
}

type Factory = (config: ProviderConfig) => LLMProvider

interface ProviderEntry {
  info: ProviderInfo
  create: Factory
}

/**
 * Adding a vendor means adding one entry here (and its id to `ProviderId`).
 * Nothing else in the app knows which vendors exist.
 */
const REGISTRY: Record<ProviderId, ProviderEntry> = {
  claudecode: { info: CLAUDE_CODE_INFO, create: (c) => new ClaudeCodeProvider(c) },
  codex: { info: CODEX_INFO, create: (c) => new CodexCliProvider(c) },
  geminicli: { info: GEMINI_CLI_INFO, create: (c) => new GeminiCliProvider(c) },
  anthropic: { info: ANTHROPIC_INFO, create: (c) => new AnthropicProvider(c) },
  openai: {
    info: OPENAI_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(OPENAI_INFO, c, {
        maxTokensField: 'max_completion_tokens',
        sendTemperature: false,
        requestUsage: true
      })
  },
  gemini: {
    info: GEMINI_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(GEMINI_INFO, c, {
        maxTokensField: 'max_tokens',
        sendTemperature: true,
        requestUsage: false
      })
  },
  xai: {
    info: XAI_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(XAI_INFO, c, {
        maxTokensField: 'max_tokens',
        sendTemperature: true,
        requestUsage: true
      })
  },
  deepseek: {
    info: DEEPSEEK_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(DEEPSEEK_INFO, c, {
        maxTokensField: 'max_tokens',
        sendTemperature: true,
        requestUsage: true
      })
  },
  groq: {
    info: GROQ_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(GROQ_INFO, c, {
        maxTokensField: 'max_completion_tokens',
        sendTemperature: true,
        requestUsage: false
      })
  },
  ollama: {
    info: OLLAMA_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(OLLAMA_INFO, c, {
        maxTokensField: 'max_tokens',
        sendTemperature: true,
        requestUsage: true
      })
  },
  // The safest common subset: no stream_options, plain max_tokens.
  custom: {
    info: CUSTOM_INFO,
    create: (c) =>
      new OpenAICompatibleProvider(CUSTOM_INFO, c, {
        maxTokensField: 'max_tokens',
        sendTemperature: true,
        requestUsage: false
      })
  }
}

export const PROVIDER_IDS = Object.keys(REGISTRY) as ProviderId[]

export function listProviders(): ProviderInfo[] {
  return PROVIDER_IDS.map((id) => REGISTRY[id].info)
}

export function getProviderInfo(id: ProviderId): ProviderInfo {
  return REGISTRY[id].info
}

export function createProvider(id: ProviderId, config: ProviderConfig): LLMProvider {
  const entry = REGISTRY[id]
  if (!entry) throw new Error(`Unknown provider: ${id}`)
  return entry.create(config)
}
