import { realpath, stat } from 'node:fs/promises'
import { homedir, hostname } from 'node:os'
import { isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { TerminalFrame, TextRun } from '../shared/types'

type Target = { url: string } | { file: string }
const documentFile = /\.(?:[cm]?[jt]sx?|jsonc?|mdx?|txt|log|rst|csv|toml|ya?ml|xml|html?|css|scss|vue|svelte|sql|graphql|py|rb|go|rs|java|kts?|swift|[ch](?:pp|c|xx)?|cs|zig|sh|zsh|bash|diff|patch|pdf|png|jpe?g|gif|webp)$/i
const controls = /[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u

function target(href: string): Target | undefined {
  if (!href || href.length > 8192 || controls.test(href) || href.includes('\\')) return
  try {
    if (/^https?:\/\//i.test(href)) {
      const url = new URL(href)
      if (!url.username && !url.password) return { url: url.href }
      return
    }
    let file = href
    if (/^file:\/\//i.test(href)) {
      const url = new URL(href)
      if (url.search) return
      // Codex includes this machine's hostname in OSC 8 file links. POSIX
      // fileURLToPath requires an empty authority even for the local host.
      if (url.hostname) {
        if (url.hostname !== hostname().toLowerCase()) return
        url.hostname = ''
      }
      file = fileURLToPath(url)
    }
    file = file.replace(/(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+)?)$/i, '')
    if (documentFile.test(file) && !controls.test(file) && !file.includes(':') && !file.startsWith('//')) return { file }
  } catch { /* Malformed URLs are ordinary terminal text. */ }
}

// Match a complete token across ANSI changes and soft wraps. Keep balanced
// parentheses in URLs while dropping surrounding Markdown and prose.
function token(value: string) {
  let end = value.replace(/[.,;!?，。、！？」』*]+$/u, '').length
  for (const [open, close] of ['()', '[]', '{}']) {
    if (value[end - 1] !== close) continue
    let balance = 0
    for (let i = 0; i < end; i++) balance += Number(value[i] === open) - Number(value[i] === close)
    while (balance < 0 && value[end - 1] === close) { end--; balance++ }
  }
  return value.slice(0, end)
}

// Raw Markdown, web/file URLs, and source locations such as src/App.tsx:12.
// A NUL marks cells already claimed by OSC 8, even if its target was rejected.
const markdown = /\[([^\x00[\]]{1,512})\]\(((?:[^\x00\s()]|\([^\x00\s()]*\))+)\)/u
const address = /(?<![\w./])(?:https?|file):\/\/[^\x00\s<>"'`]+/u
const fileLocation = /(?<![\w./:])[\p{L}\p{N}_.~/+-]+(?::\d+(?::\d+)?|#L\d+(?:C\d+)?(?:-L?\d+)?)?/u
const candidates = new RegExp([markdown, address, fileLocation].map(pattern => pattern.source).join('|'), 'giu')

function textLinks(text: string, links: Map<string, Target>) {
  const matches: { start: number; end: number; href: string }[] = []
  if (!text.includes('.') && !text.includes('://')) return matches
  for (const match of text.matchAll(candidates)) {
    const [raw, label, destination] = match
    if (raw.length > 8192 || (!raw.includes('.') && !raw.includes('://'))) continue
    const href = destination ?? token(raw)
    const link = target(href)
    if (!link) continue
    links.set(href, link)
    let start = match.index
    if (label) {
      matches.push({ start: start + 1, end: start + 1 + label.length, href })
      start += label.length + 3
    }
    matches.push({ start, end: start + href.length, href })
  }
  return matches
}

export function terminalLinks(frame: TerminalFrame) {
  const links = new Map<string, Target>()
  const wraps = new Set(frame.wraps)
  const { lines } = frame
  for (let row = 0; row < lines.length; row++) {
    const first = row
    let text = ''
    while (wraps.has(row) && row + 1 < lines.length) row++
    for (let i = first; i <= row; i++) {
      for (const run of lines[i]) {
        if (!run.href) {
          text += run.text
          continue
        }
        // Never interpret the displayed label of an OSC 8 link as its address.
        text += '\x00'.repeat(run.text.length)
        if (links.has(run.href)) continue
        const link = target(run.href)
        if (link) links.set(run.href, link)
        else delete run.href
      }
    }

    const matches = textLinks(text, links)
    if (!matches.length) continue

    // Native runs are either single wide graphemes or one cell per ASCII
    // character. Only the latter can be split inside a run.
    let offset = 0, index = 0
    for (let i = first; i <= row; i++) {
      const result: TextRun[] = []
      for (const run of lines[i]) {
        if (!run.text) { result.push(run); continue }
        const end = offset + run.text.length
        for (let start = offset; start < end;) {
          const match = matches[index]
          const linked = match && start >= match.start
          const stop = Math.min(end, match ? linked ? match.end : match.start : end)
          const part = start === offset && stop === end ? run :
            { ...run, text: run.text.slice(start - offset, stop - offset), width: stop - start }
          if (linked) part.href = match.href
          result.push(part)
          if (stop === match?.end) index++
          start = stop
        }
        offset = end
      }
      lines[i] = result
    }
  }
  return links
}

export async function localDocument(file: string, cwd: () => Promise<string>) {
  const path = file.startsWith('~/') ? resolve(homedir(), file.slice(2)) :
    isAbsolute(file) ? file : resolve(await cwd(), file)
  const actual = await realpath(path)
  const info = await stat(actual)
  if (!documentFile.test(actual) || !info.isFile() || (info.mode & 0o111)) {
    throw new Error('Only non-executable documents can be opened from the terminal.')
  }
  return actual
}
