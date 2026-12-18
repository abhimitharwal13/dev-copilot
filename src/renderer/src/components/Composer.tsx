import { useState, type ClipboardEvent, type DragEvent, type KeyboardEvent, type Ref } from 'react'
import type { ProblemType } from '../../../shared/types'
import { api } from '../api'
import { IS_MAC } from '../keyboard'

interface Props {
  isFollowUp: boolean
  problemType: ProblemType
  busy: boolean
  onSubmit(prompt: string): void
  onCancel(): void
  textareaRef: Ref<HTMLTextAreaElement>
}

export interface FollowUp {
  label: string
  /** Sent as the follow-up message. */
  prompt: string
}

const followUp = (label: string, prompt = label): FollowUp => ({ label, prompt })

/** One-key refinements per problem type; each is bound to Alt + its number. */
export const FOLLOW_UPS: Record<ProblemType, FollowUp[]> = {
  dsa: [
    followUp('Optimise for space'),
    followUp('More edge cases'),
    followUp('Explain the trade-offs'),
    followUp('Write tests'),
    followUp('Another language')
  ],
  lld: [
    followUp('Make it thread-safe', 'Make the design thread-safe: show where locking or atomic operations are needed and why.'),
    followUp('Add a feature', 'Extend the design with the most likely new requirement an interviewer would add, and show which classes change.'),
    followUp('Explain patterns', 'Explain each design pattern used, the alternative considered, and why this one fits.'),
    followUp('Edge cases & failures', 'List the edge cases and failure scenarios (invalid input, full capacity, concurrent requests) and show how the code handles each.'),
    followUp('Write tests', 'Write unit tests for the core classes.')
  ],
  hld: [
    followUp('Scale it 10x', 'The load grows 10x. Redo the estimates and show what breaks first and how the design changes.'),
    followUp('Deep dive', 'Go deeper on the hardest component of this system (concurrency, consistency or hot spots), with the exact mechanism.'),
    followUp('Schema & sharding', 'Give the full database schema with indexes, and the sharding or partitioning strategy with its trade-offs.'),
    followUp('Sequence diagram', 'Draw a Mermaid sequenceDiagram of the main write flow end to end, including failure and retry paths.'),
    followUp('Interviewer follow-ups', 'List the follow-up questions an interviewer is most likely to ask about this design, each with a strong short answer.')
  ],
  db: [
    followUp('Sample data', 'Insert a few realistic sample rows per table and show the result of each key query on them.'),
    followUp('Optimise a query', 'Take the most expensive key query, walk through its likely EXPLAIN plan, and show the index or rewrite that speeds it up.'),
    followUp('NoSQL version', 'Redesign the data model for a document or wide-column store (MongoDB or Cassandra), driven by the same access patterns, and compare.'),
    followUp('Add a feature', 'Add the most likely new requirement and show the schema migration, written to run without downtime.'),
    followUp('Interviewer follow-ups', 'List the follow-up questions an interviewer is most likely to ask about this schema, each with a strong short answer.')
  ]
}

function readAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(file)
  })
}

/** Images and files pasted or dropped here go to the context buffer, text stays in the prompt. */
async function addFiles(files: FileList): Promise<void> {
  for (const file of Array.from(files)) {
    if (file.type.startsWith('image/')) await api.context.addImage(await readAsDataUrl(file), 'paste')
    else await api.context.addText(`// ${file.name}\n${await file.text()}`, 'file')
  }
}

const MOD = IS_MAC ? '⌘' : 'Ctrl'
const ALT = IS_MAC ? '⌥' : 'Alt'

export function Composer({ isFollowUp, problemType, busy, onSubmit, onCancel, textareaRef }: Props) {
  const [prompt, setPrompt] = useState('')
  const [dragging, setDragging] = useState(false)

  const submit = (text = prompt): void => {
    if (busy) return
    onSubmit(text)
    setPrompt('')
  }

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>): void => {
    // Enter sends; Shift+Enter adds a newline. Ctrl/⌘+Enter also sends, for muscle memory.
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.nativeEvent.isComposing) {
      e.preventDefault()
      submit()
    }
  }

  const onPaste = (e: ClipboardEvent<HTMLTextAreaElement>): void => {
    if (e.clipboardData.files.length > 0) {
      e.preventDefault()
      void addFiles(e.clipboardData.files)
    }
  }

  const onDrop = (e: DragEvent<HTMLDivElement>): void => {
    e.preventDefault()
    setDragging(false)
    if (e.dataTransfer.files.length > 0) void addFiles(e.dataTransfer.files)
  }

  return (
    <div
      className={`composer${dragging ? ' composer--drag' : ''}`}
      onDragOver={(e) => {
        e.preventDefault()
        setDragging(true)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      {isFollowUp && (
        <div className="composer__chips">
          <span className="composer__chips-label">Ask next</span>
          {FOLLOW_UPS[problemType].map(({ label, prompt }, i) => (
            <button key={label} type="button" className="chip" disabled={busy} onClick={() => submit(prompt)}>
              <kbd>
                {ALT} {i + 1}
              </kbd>{' '}
              {label}
            </button>
          ))}
        </div>
      )}
      <textarea
        ref={textareaRef}
        value={prompt}
        autoFocus
        placeholder={
          isFollowUp
            ? 'Ask a follow-up to refine the answer…'
            : 'Type or paste the problem, or press Enter with an empty box to solve the captured context…'
        }
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        rows={isFollowUp ? 2 : 4}
      />
      <div className="composer__actions">
        <span className="hint">
          {isFollowUp && (
            <>
              <kbd>{MOD} + R</kbd> or just type to refine ·{' '}
            </>
          )}
          <kbd>Enter</kbd> send · <kbd>Shift + Enter</kbd> new line · <kbd>{MOD} + /</kbd> all shortcuts
        </span>
        {busy ? (
          <button type="button" className="secondary" onClick={onCancel}>
            Stop <kbd>Esc</kbd>
          </button>
        ) : (
          <button type="button" className="primary" onClick={() => submit()}>
            {isFollowUp ? 'Refine' : 'Analyze'} <kbd>Enter</kbd>
          </button>
        )}
      </div>
    </div>
  )
}
