import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConnectionTestResult, ProviderConfig, ProviderInfo } from '../../shared/types'
import { cliEnv, findCliBinary, flattenConversation, makeRunDir, runJsonLinesCli } from './cliSupport'
import { collectStream, type CompletionRequest, type LLMProvider, ProviderError, type StreamChunk } from './LLMProvider'

export const CODEX_INFO: ProviderInfo = {
  id: 'codex',
  label: 'ChatGPT (your subscription, via Codex)',
  requiresApiKey: false,
  supportsImages: true,
  // Empty: let Codex pick the recommended model for the signed-in plan.
  defaultModel: '',
  suggestedModels: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6-luna'],
  // Repurposed: an optional path to the `codex` binary.
  defaultBaseUrl: '',
  cli: {
    name: 'Codex',
    setup: 'Install once with: npm install -g @openai/codex, then run codex login in Terminal and sign in with your ChatGPT account.'
  }
}

const INSTALL_HINT =
  'Codex is not installed. In Terminal run: npm install -g @openai/codex, then codex login and sign in with your ChatGPT account.'
const LOGIN_HINT = 'Codex is not signed in. In Terminal run codex login, sign in with your ChatGPT account, then try again.'

/** TOML basic string; JSON escaping is a valid subset for paths and model names. */
const toml = (value: string): string => JSON.stringify(value)

export function buildCodexArgs(systemFile: string, model: string, images: string[]): string[] {
  const args = [
    'exec',
    '--json',
    '--ephemeral',
    '--skip-git-repo-check',
    '--ignore-user-config',
    '--sandbox',
    'read-only',
    // Replace the coding-agent instructions with ours.
    '-c',
    `model_instructions_file=${toml(systemFile)}`,
    '-c',
    'approval_policy="never"',
    '-c',
    'web_search="disabled"'
  ]
  if (model) args.push('--model', model)
  for (const image of images) args.push(`--image=${image}`)
  // The prompt comes on stdin.
  args.push('--', '-')
  return args
}

interface CodexItem {
  id?: string
  type?: string
  text?: string
}

/**
 * GPT models through the user's own Codex CLI and ChatGPT plan login, so no
 * API key is needed. Codex is an agent; it runs read-only with our system
 * prompt in place of its own, in an empty temp folder.
 */
export class CodexCliProvider implements LLMProvider {
  readonly info = CODEX_INFO

  constructor(
    private readonly config: ProviderConfig,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  async *stream(request: CompletionRequest): AsyncIterable<StreamChunk> {
    const binary = findCliBinary('codex', this.config.baseUrl)
    if (!binary) throw new ProviderError(INSTALL_HINT, this.info.id)
    if (request.signal?.aborted) throw new ProviderError('Request cancelled.', this.info.id)

    const run = makeRunDir('devcopilot-codex-')
    try {
      const systemFile = join(run.dir, 'instructions.md')
      writeFileSync(systemFile, request.system)
      const { prompt, images } = flattenConversation(request.messages, run.dir, (name) => `[Attached image: ${name}]`)
      const cli = runJsonLinesCli(
        this.spawnFn,
        binary,
        buildCodexArgs(systemFile, this.config.model || this.info.defaultModel, images),
        { cwd: run.dir, env: cliEnv(process.env, ['OPENAI_API_KEY', 'CODEX_API_KEY'], binary), stdin: prompt, signal: request.signal }
      )

      // Codex reports each message's whole text so far; send only what is new.
      const sent = new Map<string, number>()
      let lastItem: string | null = null
      let failure: string | null = null
      try {
        for await (const event of cli.events) {
          const type = event.type as string | undefined
          if (type === 'item.updated' || type === 'item.completed') {
            const item = event.item as CodexItem | undefined
            if (item?.type !== 'agent_message' || typeof item.text !== 'string') continue
            const id = item.id ?? 'message'
            const already = sent.get(id) ?? 0
            if (item.text.length <= already) continue
            let text = item.text.slice(already)
            if (already === 0 && lastItem && lastItem !== id) text = `\n\n${text}`
            sent.set(id, item.text.length)
            lastItem = id
            yield { type: 'text', text }
          } else if (type === 'turn.completed') {
            const usage = event.usage as { input_tokens?: number; output_tokens?: number } | undefined
            if (usage) yield { type: 'usage', usage: { inputTokens: usage.input_tokens, outputTokens: usage.output_tokens } }
          } else if (type === 'turn.failed') {
            failure = (event.error as { message?: string } | undefined)?.message ?? 'Codex turn failed.'
          } else if (type === 'error') {
            failure = String(event.message ?? 'Codex error.')
          }
        }
        const code = await cli.exited
        if (request.signal?.aborted) throw new ProviderError('Request cancelled.', this.info.id)
        if (failure || (code !== 0 && sent.size === 0)) {
          throw new ProviderError(explainCodex(failure || cli.stderr() || `Codex exited with code ${code}.`), this.info.id)
        }
      } catch (error) {
        if (error instanceof ProviderError) throw error
        const err = error as NodeJS.ErrnoException
        throw new ProviderError(err.code === 'ENOENT' ? INSTALL_HINT : explainCodex(err.message ?? String(error)), this.info.id)
      } finally {
        cli.kill()
      }
    } finally {
      run.dispose()
    }
  }

  complete(request: CompletionRequest): Promise<string> {
    return collectStream(this.stream(request))
  }

  async testConnection(): Promise<ConnectionTestResult> {
    try {
      const text = await this.complete({
        system: 'Reply with exactly: OK',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'ping' }] }]
      })
      return { ok: true, message: `Connected through Codex with your ChatGPT account. Reply: ${text.trim().slice(0, 40)}` }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}

export function explainCodex(message: string): string {
  if (/not logged in|log ?in|authenticat|unauthorized|401/i.test(message)) return LOGIN_HINT
  if (/usage limit|rate limit|limit reached|quota/i.test(message)) return `Your ChatGPT plan's Codex limit was reached. ${message.trim()}`
  return message.trim()
}
