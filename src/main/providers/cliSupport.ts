import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import type { ChatMessage } from '../../shared/types'

/**
 * Helpers shared by the providers that drive a vendor's own command-line tool
 * (Codex, Gemini CLI) so the user's subscription login is used, not an API key.
 */

/** Apps opened from Finder get a minimal PATH, so look where installers usually put CLIs. */
/** `bin` folders of Node installs unpacked by hand (~/.local/node-v22…) or by nvm, newest first. */
function nodeInstallDirs(home: string): string[] {
  const list = (dir: string, match: (name: string) => boolean): string[] => {
    try {
      return readdirSync(dir)
        .filter(match)
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .map((name) => join(dir, name, 'bin'))
    } catch {
      return []
    }
  }
  return [
    ...list(join(home, '.local'), (n) => n.startsWith('node-')),
    ...list(join(home, '.nvm', 'versions', 'node'), () => true)
  ]
}

function cliDirs(): string[] {
  const home = homedir()
  return [
    join(home, '.local', 'bin'),
    ...nodeInstallDirs(home),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    join(home, '.npm-global', 'bin'),
    join(home, '.bun', 'bin'),
    join(home, '.volta', 'bin')
  ]
}

export function cliCandidatePaths(name: string): string[] {
  return cliDirs().map((dir) => join(dir, name))
}

export function findCliBinary(
  name: string,
  configured?: string,
  exists: (p: string) => boolean = existsSync
): string | null {
  if (configured?.trim()) return exists(configured.trim()) ? configured.trim() : null
  return cliCandidatePaths(name).find(exists) ?? null
}

/** Environment for a CLI child: drop the given API key variables and widen PATH (npm CLIs need `node`). */
export function cliEnv(base: NodeJS.ProcessEnv, dropKeys: string[], binary?: string): NodeJS.ProcessEnv {
  const env = { ...base }
  for (const key of dropKeys) delete env[key]
  // The CLI's own folder first: npm CLIs are `#!/usr/bin/env node` scripts and `node` usually sits beside them.
  env.PATH = [binary ? dirname(binary) : '', ...cliDirs(), env.PATH ?? ''].filter(Boolean).join(delimiter)
  return env
}

/** A private temp folder for one run (system prompt file, screenshots). Removed by `dispose`. */
export function makeRunDir(prefix: string): { dir: string; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  return { dir, dispose: () => rmSync(dir, { recursive: true, force: true }) }
}

const EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' }

/**
 * These CLIs take one prompt per run, so the conversation is replayed as
 * labelled text. Each image is written into `dir` and referenced by `imageRef`.
 */
export function flattenConversation(
  messages: ChatMessage[],
  dir: string,
  imageRef: (fileName: string) => string
): { prompt: string; images: string[] } {
  const images: string[] = []
  const last = messages.length - 1
  const blocks = messages.map((m, i) => {
    const parts = m.content.map((p) => {
      if (p.type === 'text') return p.text
      const name = `image-${images.length + 1}.${EXT[p.mediaType] ?? 'png'}`
      writeFileSync(join(dir, name), Buffer.from(p.data, 'base64'))
      images.push(join(dir, name))
      return imageRef(name)
    })
    const body = parts.join('\n\n')
    if (i === last) return last > 0 ? `Now the new message:\n\n${body}` : body
    const label = m.role === 'user' ? 'Earlier question' : 'Your earlier answer'
    return `[${label}]\n${body}\n[End of ${label.toLowerCase()}]`
  })
  return { prompt: blocks.join('\n\n'), images }
}

export interface CliRun {
  /** Parsed JSON lines from stdout; lines that aren't JSON are skipped. */
  events: AsyncIterable<Record<string, unknown>>
  /** Exit code once stdout has closed. */
  exited: Promise<number | null>
  stderr: () => string
  kill: () => void
}

/** Spawns a CLI that prints JSON lines, wiring cancellation to `signal`. */
export function runJsonLinesCli(
  spawnFn: typeof spawn,
  binary: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; stdin?: string; signal?: AbortSignal }
): CliRun {
  const child = spawnFn(binary, args, { cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'] })
  const kill = (): void => {
    if (child.exitCode === null) child.kill()
  }
  options.signal?.addEventListener('abort', kill, { once: true })
  let stderr = ''
  child.stderr?.on('data', (d: Buffer) => (stderr = (stderr + d.toString()).slice(-4000)))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject)
    child.on('close', (code) => {
      options.signal?.removeEventListener('abort', kill)
      resolve(code)
    })
  })
  exited.catch(() => {})
  child.stdin?.on('error', () => {})
  child.stdin?.end(options.stdin ?? '')

  async function* events(): AsyncIterable<Record<string, unknown>> {
    // Surface a spawn failure (ENOENT) instead of an empty stream.
    const failed = exited.then(
      () => null,
      (e: unknown) => e
    )
    for await (const line of createInterface({ input: child.stdout! })) {
      if (!line.trim().startsWith('{')) continue
      try {
        yield JSON.parse(line) as Record<string, unknown>
      } catch {
        // Not JSON after all; ignore.
      }
    }
    const error = await failed
    if (error) throw error
  }

  return { events: events(), exited, stderr: () => stderr, kill }
}
