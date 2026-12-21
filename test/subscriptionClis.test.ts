import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { flattenConversation } from '../src/main/providers/cliSupport'
import { CodexCliProvider } from '../src/main/providers/codexCli'
import { GeminiCliProvider } from '../src/main/providers/geminiCli'
import type { ChatMessage } from '../src/shared/types'

/**
 * A stand-in CLI: records argv, stdin, cwd, the files there and a few env vars,
 * then prints the given JSON lines and exits.
 */
function fakeCli(name: string, lines: object[], exitCode = 0, stderr = ''): { path: string; call: () => Record<string, any> } {
  const dir = mkdtempSync(join(tmpdir(), `fake-${name}-`))
  const path = join(dir, name)
  const record = join(dir, 'call.json')
  writeFileSync(
    path,
    `#!/usr/bin/env node
const fs = require('fs')
let input = ''
process.stdin.on('data', (d) => (input += d))
process.stdin.on('end', () => {
  const files = Object.fromEntries(fs.readdirSync(process.cwd()).map((f) => [f, fs.readFileSync(f).toString('base64')]))
  const env = { systemMd: process.env.GEMINI_SYSTEM_MD ?? null, openai: process.env.OPENAI_API_KEY ?? null, gemini: process.env.GEMINI_API_KEY ?? null }
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ argv: process.argv.slice(2), input, cwd: process.cwd(), files, env }))
  for (const line of ${JSON.stringify(lines.map((l) => JSON.stringify(l)))}) console.log(line)
  if (${JSON.stringify(stderr)}) process.stderr.write(${JSON.stringify(stderr)})
  process.exit(${exitCode})
})
`
  )
  chmodSync(path, 0o755)
  return { path, call: () => JSON.parse(readFileSync(record, 'utf8')) }
}

const question: ChatMessage[] = [
  {
    role: 'user',
    content: [
      { type: 'image', data: Buffer.from('PNGDATA').toString('base64'), mediaType: 'image/png' },
      { type: 'text', text: 'Solve it' }
    ]
  }
]

async function collect(stream: AsyncIterable<unknown>): Promise<unknown[]> {
  const out = []
  for await (const c of stream) out.push(c)
  return out
}

describe('CodexCliProvider', () => {
  it('streams only the new part of each agent message, with our instructions and the screenshot', async () => {
    const cli = fakeCli('codex', [
      { type: 'thread.started', thread_id: 't' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'thinking' } },
      { type: 'item.updated', item: { id: 'm1', type: 'agent_message', text: '## Appr' } },
      { type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '## Approach\nUse a map.' } },
      { type: 'turn.completed', usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 4, reasoning_output_tokens: 0 } }
    ])
    process.env.OPENAI_API_KEY = 'sk-should-not-leak'
    const chunks = await collect(new CodexCliProvider({ model: 'gpt-6.2-sol', baseUrl: cli.path }).stream({ system: 'SYS', messages: question }))
    delete process.env.OPENAI_API_KEY

    expect(chunks).toEqual([
      { type: 'text', text: '## Appr' },
      { type: 'text', text: 'oach\nUse a map.' },
      { type: 'usage', usage: { inputTokens: 10, outputTokens: 4 } }
    ])
    const call = cli.call()
    expect(call.env.openai).toBeNull()
    expect(call.argv).toEqual(expect.arrayContaining(['exec', '--json', '--sandbox', 'read-only', '--model', 'gpt-6.2-sol']))
    expect(call.argv.slice(-2)).toEqual(['--', '-'])
    expect(Buffer.from(call.files['instructions.md'], 'base64').toString()).toBe('SYS')
    expect(Buffer.from(call.files['image-1.png'], 'base64').toString()).toBe('PNGDATA')
    expect(call.argv).toContain(`--image=${join(call.cwd, 'image-1.png')}`)
    expect(call.input).toBe('[Attached image: image-1.png]\n\nSolve it')
    // The run folder is cleaned up afterwards.
    expect(existsSync(call.cwd)).toBe(false)
  })

  it('lets Codex choose the model when none is set', async () => {
    const cli = fakeCli('codex', [{ type: 'item.completed', item: { id: 'm', type: 'agent_message', text: 'OK' } }])
    await new CodexCliProvider({ model: '', baseUrl: cli.path }).complete({ system: 's', messages: question })
    expect(cli.call().argv).not.toContain('--model')
  })

  it('turns a sign-in failure into a clear next step', async () => {
    const cli = fakeCli('codex', [], 1, 'Error: Not logged in. Run `codex login` or set CODEX_API_KEY.')
    await expect(new CodexCliProvider({ model: '', baseUrl: cli.path }).complete({ system: 's', messages: question })).rejects.toThrow(
      /codex login/
    )
  })

  it('reports a failed turn', async () => {
    const cli = fakeCli('codex', [{ type: 'turn.failed', error: { message: 'You have hit your usage limit' } }], 1)
    await expect(new CodexCliProvider({ model: '', baseUrl: cli.path }).complete({ system: 's', messages: question })).rejects.toThrow(
      /Codex limit was reached/
    )
  })

  it('explains how to install Codex when the binary is missing', async () => {
    await expect(new CodexCliProvider({ model: '', baseUrl: '/nowhere/codex' }).complete({ system: 's', messages: question })).rejects.toThrow(
      /npm install -g @openai\/codex/
    )
  })
})

describe('GeminiCliProvider', () => {
  it('streams assistant deltas, swaps in our system prompt and attaches the screenshot with @', async () => {
    const cli = fakeCli('gemini', [
      { type: 'init', session_id: 's', model: 'gemini-3.8-flash' },
      { type: 'message', role: 'user', content: 'Solve it' },
      { type: 'message', role: 'assistant', content: '## Approach', delta: true },
      { type: 'message', role: 'assistant', content: '\nUse a map.', delta: true },
      { type: 'result', status: 'success', stats: { input_tokens: 9, output_tokens: 3 } }
    ])
    process.env.GEMINI_API_KEY = 'should-not-leak'
    const chunks = await collect(new GeminiCliProvider({ model: 'pro', baseUrl: cli.path }).stream({ system: 'SYS', messages: question }))
    delete process.env.GEMINI_API_KEY

    expect(chunks).toEqual([
      { type: 'text', text: '## Approach' },
      { type: 'text', text: '\nUse a map.' },
      { type: 'usage', usage: { inputTokens: 9, outputTokens: 3 } }
    ])
    const call = cli.call()
    expect(call.env.gemini).toBeNull()
    expect(call.env.systemMd).toBe(join(call.cwd, 'system.md'))
    expect(Buffer.from(call.files['system.md'], 'base64').toString()).toBe('SYS')
    expect(call.argv).toEqual(['--prompt=@image-1.png\n\nSolve it', '--output-format', 'stream-json', '--skip-trust', '--approval-mode', 'plan', '--model', 'pro'])
  })

  it('turns a missing sign-in into a clear next step', async () => {
    const cli = fakeCli('gemini', [], 41, 'Please set an Auth method in your /Users/x/.gemini/settings.json')
    await expect(new GeminiCliProvider({ model: 'auto', baseUrl: cli.path }).complete({ system: 's', messages: question })).rejects.toThrow(
      /Sign in with Google/
    )
  })

  it('reports an error result', async () => {
    const cli = fakeCli('gemini', [{ type: 'result', status: 'error', error: { type: 'Error', message: 'Quota exceeded (429)' } }], 1)
    await expect(new GeminiCliProvider({ model: 'auto', baseUrl: cli.path }).complete({ system: 's', messages: question })).rejects.toThrow(
      /usage limit/
    )
  })
})

describe('flattenConversation', () => {
  it('replays earlier turns as labelled text and numbers images across turns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'flatten-'))
    const { prompt, images } = flattenConversation(
      [...question, { role: 'assistant', content: [{ type: 'text', text: 'Answer 1' }] }, ...question],
      dir,
      (n) => `@${n}`
    )
    expect(images.map((p) => p.slice(dir.length + 1))).toEqual(['image-1.png', 'image-2.png'])
    expect(prompt).toBe(
      '[Earlier question]\n@image-1.png\n\nSolve it\n[End of earlier question]\n\n' +
        '[Your earlier answer]\nAnswer 1\n[End of your earlier answer]\n\n' +
        'Now the new message:\n\n@image-2.png\n\nSolve it'
    )
  })
})

describe('finding the CLIs', () => {
  it('looks in hand-unpacked Node folders like ~/.local/node-v22.12.0-darwin-x64/bin, newest first', async () => {
    const { mkdirSync } = await import('node:fs')
    const home = mkdtempSync(join(tmpdir(), 'home-'))
    for (const v of ['node-v20.1.0-darwin-x64', 'node-v22.12.0-darwin-x64']) mkdirSync(join(home, '.local', v, 'bin'), { recursive: true })
    const prev = process.env.HOME
    process.env.HOME = home
    try {
      const { cliCandidatePaths, cliEnv } = await import('../src/main/providers/cliSupport')
      const paths = cliCandidatePaths('codex')
      const v22 = paths.indexOf(join(home, '.local', 'node-v22.12.0-darwin-x64', 'bin', 'codex'))
      const v20 = paths.indexOf(join(home, '.local', 'node-v20.1.0-darwin-x64', 'bin', 'codex'))
      expect(v22).toBeGreaterThan(-1)
      expect(v22).toBeLessThan(v20)
      const env = cliEnv({ PATH: '/usr/bin', OPENAI_API_KEY: 'k' }, ['OPENAI_API_KEY'], '/opt/x/bin/codex')
      expect(env.OPENAI_API_KEY).toBeUndefined()
      expect(env.PATH!.split(':')[0]).toBe('/opt/x/bin')
    } finally {
      process.env.HOME = prev
    }
  })
})
