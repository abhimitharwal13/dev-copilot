import hljs from 'highlight.js/lib/core'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import csharp from 'highlight.js/lib/languages/csharp'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import kotlin from 'highlight.js/lib/languages/kotlin'
import python from 'highlight.js/lib/languages/python'
import rust from 'highlight.js/lib/languages/rust'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import yaml from 'highlight.js/lib/languages/yaml'

// Only the languages the app answers in (Settings > language) plus what HLD/DB answers use.
const LANGUAGES = { bash, c, cpp, csharp, go, java, javascript, json, kotlin, python, rust, sql, typescript, yaml }
for (const [name, lang] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, lang)

/** Markdown fence tags the model writes, mapped to registered names. */
const ALIASES: Record<string, string> = {
  'c++': 'cpp', 'c#': 'csharp', cs: 'csharp', js: 'javascript', ts: 'typescript', py: 'python',
  kt: 'kotlin', rs: 'rust', golang: 'go', sh: 'bash', shell: 'bash', zsh: 'bash', yml: 'yaml'
}

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/** Registered highlight.js name for a fence tag, or undefined when the app does not colour it. */
export function languageFor(tag: string): string | undefined {
  const key = tag.toLowerCase()
  const name = ALIASES[key] ?? key
  return hljs.getLanguage(name) ? name : undefined
}

/**
 * Inside each comment, wrap `Hint:` and the rest of that line so it stands out from plain comments.
 * Matches only text between tags, so nested spans and escaped entities are left intact.
 */
function markHints(html: string): string {
  return html.replace(/(<span class="hljs-comment">)([\s\S]*?)(<\/span>)/g, (_m, open: string, body: string, close: string) => {
    const marked = body.replace(/\b(Hint:)([^\n<]*)/g, '<span class="code-hint"><b>$1</b>$2</span>')
    return open + marked + close
  })
}

/**
 * Syntax-highlighted HTML for a code block. Output is safe to inject: highlight.js escapes the
 * source, and the fallback escapes it here.
 */
export function highlightCode(code: string, tag: string): string {
  const language = languageFor(tag)
  if (language === undefined) return escapeHtml(code)
  try {
    return markHints(hljs.highlight(code, { language, ignoreIllegals: true }).value)
  } catch {
    return escapeHtml(code)
  }
}
