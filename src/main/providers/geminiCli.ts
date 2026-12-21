import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ConnectionTestResult, ProviderConfig, ProviderInfo } from '../../shared/types'
import { cliEnv, findCliBinary, flattenConversation, makeRunDir, runJsonLinesCli } from './cliSupport'
import { collectStream, type CompletionRequest, type LLMProvider, ProviderError, type StreamChunk } from './LLMProvider'

export const GEMINI_CLI_INFO: ProviderInfo = {
  id: 'geminicli',
  label: 'Gemini (your Google account, via Gemini CLI)',
  requiresApiKey: false,
  supportsImages: true,
  defaultModel: 'auto',
  suggestedModels: ['auto', 'pro', 'flash', 'flash-lite'],
  // Repurposed: an optional path to the `gemini` binary.
  defaultBaseUrl: '',
  cli: {
    name: 'Gemini CLI',
    setup: 'Install once with: npm install -g @google/gemini-cli, then run gemini in Terminal and choose Sign in with Google.'
  }
}

const INSTALL_HINT =
  'Gemini CLI is not installed. In Terminal run: npm install -g @google/gemini-cli, then run gemini once and sign in with Google.'
const LOGIN_HINT = 'Gemini CLI is not signed in. In Terminal run gemini, choose Sign in with Google, then try again.'

export function buildGeminiArgs(prompt: string, model: string): string[] {
  const args = [
    // `=` form so a prompt starting with "-" is not read as a flag.
    `--prompt=${prompt}`,
    '--output-format',
    'stream-json',
    // The run folder is an empty temp folder we made.
    '--skip-trust',
    // Read-only: the CLI may look but never edits or runs anything.
    '--approval-mode',
    'plan'
  ]
  if (model) args.push('--model', model)
  return args
}

/**
 * Gemini through the user's own Gemini CLI and Google sign-in, so no API key
 * is needed. GEMINI_SYSTEM_MD swaps the CLI's agent prompt for ours.
 */
export class GeminiCliProvider implements LLMProvider {
  readonly info = GEMINI_CLI_INFO

  constructor(
    private readonly config: ProviderConfig,
    private readonly spawnFn: typeof spawn = spawn
  ) {}

  async *stream(request: CompletionRequest): AsyncIterable<StreamChunk> {
    const binary = findCliBinary('gemini', this.config.baseUrl)
    if (!binary) throw new ProviderError(INSTALL_HINT, this.info.id)
    if (request.signal?.aborted) throw new ProviderError('Request cancelled.', this.info.id)

    const run = makeRunDir('devcopilot-gemini-')
    try {
      const systemFile = join(run.dir, 'system.md')
      writeFileSync(systemFile, request.system)
      // `@file` pulls a file from the working folder into the prompt, images included.
      const { prompt } = flattenConversation(request.messages, run.dir, (name) => `@${name}`)
      const env = cliEnv(process.env, ['GEMINI_API_KEY', 'GOOGLE_API_KEY'], binary)
      env.GEMINI_SYSTEM_MD = systemFile
      const cli = runJsonLinesCli(this.spawnFn, binary, buildGeminiArgs(prompt, this.config.model || this.info.defaultModel), {
        cwd: run.dir,
        env,
        signal: request.signal
      })

      let wrote = false
      let failure: string | null = null
      try {
        for await (const event of cli.events) {
          if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') {
            if (!event.content) continue
            wrote = true
            yield { type: 'text', text: event.content }
          } else if (event.type === 'error' && event.severity === 'error') {
            failure = String(event.message ?? 'Gemini CLI error.')
          } else if (event.type === 'result') {
            if (event.status === 'error') {
              failure = (event.error as { message?: string } | undefined)?.message ?? 'Gemini CLI failed.'
            }
            const stats = event.stats as { input_tokens?: number; output_tokens?: number } | undefined
            if (stats && event.status !== 'error') {
              yield { type: 'usage', usage: { inputTokens: stats.input_tokens, outputTokens: stats.output_tokens } }
            }
          }
        }
        const code = await cli.exited
        if (request.signal?.aborted) throw new ProviderError('Request cancelled.', this.info.id)
        if ((failure && !wrote) || (code !== 0 && !wrote)) {
          throw new ProviderError(explainGemini(failure || cli.stderr() || `Gemini CLI exited with code ${code}.`), this.info.id)
        }
      } catch (error) {
        if (error instanceof ProviderError) throw error
        const err = error as NodeJS.ErrnoException
        throw new ProviderError(err.code === 'ENOENT' ? INSTALL_HINT : explainGemini(err.message ?? String(error)), this.info.id)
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
      return { ok: true, message: `Connected through Gemini CLI with your Google account. Reply: ${text.trim().slice(0, 40)}` }
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
  }
}

export function explainGemini(message: string): string {
  if (/auth method|sign ?in|log ?in|authenticat|credential|unauthori[sz]ed|401/i.test(message)) return LOGIN_HINT
  if (/quota|rate limit|limit reached|429|resource.?exhausted/i.test(message)) {
    return `Your Gemini usage limit was reached for now. ${message.trim()}`
  }
  return message.trim()
}
