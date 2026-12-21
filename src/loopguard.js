/**
 * Degenerate-repetition guard (loop detector).
 *
 * Ported unchanged from opencode-plugin-dsml-recover. Conservative: fires only
 * on a long text block that is overwhelmingly one repeated line, or a long block
 * with near-flat vocabulary.
 */

const MIN_LENGTH = 300
const MIN_LINE_REPEATS = 8
const MIN_UNIQUE_RATIO = 0.15
const LONG_LENGTH = 800

function normLine(line) {
  return line
    .trim()
    .replace(/^[-*+>\d.)\s]+/, "")
    .replace(/\s+/g, " ")
    .toLowerCase()
}

export function detectLoop(text) {
  const length = text.length
  if (length < MIN_LENGTH) return { looping: false, length }

  const lines = text.split("\n").map(normLine).filter((line) => line.length > 0)
  if (lines.length < MIN_LINE_REPEATS) return { looping: false, length }

  const counts = new Map()
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1)
  let maxRepeats = 0
  for (const n of counts.values()) if (n > maxRepeats) maxRepeats = n
  const uniqueRatio = counts.size / lines.length

  if (maxRepeats >= MIN_LINE_REPEATS) {
    return { looping: true, reason: "line-repeat", repeats: maxRepeats, uniqueRatio, length }
  }
  if (length >= LONG_LENGTH && uniqueRatio < MIN_UNIQUE_RATIO) {
    return { looping: true, reason: "low-unique", repeats: maxRepeats, uniqueRatio, length }
  }
  return { looping: false, repeats: maxRepeats, uniqueRatio, length }
}

export function isLooping(text) {
  return detectLoop(text).looping
}

export function collapseLoop(text, signal) {
  const marker = `\n\n[loop suppressed${signal?.repeats ? `: line repeated ${signal.repeats}×` : ""}]\n`
  const head = text.split(/\n\s*\n/)[0]?.trim() ?? ""
  const kept = head.length > 400 ? head.slice(0, 400) + "…" : head
  return kept.length > 0 ? kept + marker : marker.trimStart()
}
