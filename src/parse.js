/**
 * Parse DSML tool-call blocks out of assistant text.
 *
 * Returns the recovered calls plus every character range that should be removed
 * from the text. Shared by the streaming rewriter and the history sanitizer.
 * Ported unchanged (apart from TypeScript type annotations) from
 * opencode-plugin-dsml-recover.
 */

import {
  bareValueParameterRe,
  BLOCK_TAG,
  blockCloseRe,
  blockOpenRe,
  danglingMarkerRe,
  endOfSentenceRe,
  invokeCloseRe,
  invokeOpenRe,
  looksLikeDsml,
  MARKER,
  orphanInvokeRe,
  orphanParameterRe,
  parameterLooseRe,
  parameterRe,
  wrappedToolRe,
} from "./grammar.js"

const EMPTY = { calls: [], ranges: [] }

export function parseDsml(text, input) {
  const options = {
    orphanInvoke: input?.orphanInvoke ?? true,
    looseParameters: input?.looseParameters ?? true,
    rawJsonBody: input?.rawJsonBody ?? true,
    wrappedTool: input?.wrappedTool ?? true,
    bareValueTool: input?.bareValueTool ?? true,
    resolveBareValueKey: input?.resolveBareValueKey ?? (() => undefined),
  }
  if (!looksLikeDsml(text)) return EMPTY

  const calls = []
  const ranges = []

  const blockOpens = matchAll(text, blockOpenRe())
  for (const open of blockOpens) {
    if (insideCodeFence(text, open.start)) continue

    const bodyStart = open.end
    const close = firstMatch(text, blockCloseRe(), bodyStart)
    const bodyEnd = close ? close.start : (lastMatch(text, invokeCloseRe(), bodyStart)?.end ?? bodyStart)

    calls.push(...parseInvokes(text.slice(bodyStart, bodyEnd), options))
    ranges.push({ start: open.start, end: close ? close.end : text.length })
  }

  const blockRanges = [...ranges]
  const insideBlock = (index) => blockRanges.some((r) => index >= r.start && index < r.end)
  if (options.orphanInvoke) {
    for (const orphan of findOrphans(text, options)) {
      if (insideBlock(orphan.start)) continue
      if (insideCodeFence(text, orphan.start)) continue
      ranges.push({ start: orphan.start, end: orphan.end })
      calls.push(...orphan.calls)
    }
  }

  for (const marker of matchAll(text, danglingMarkerRe())) {
    if (insideCodeFence(text, marker.start)) continue
    if (ranges.some((r) => marker.start >= r.start && marker.start < r.end)) continue
    ranges.push(marker)
  }

  for (const eos of matchAll(text, endOfSentenceRe())) {
    if (insideCodeFence(text, eos.start)) continue
    ranges.push(eos)
  }

  if (calls.length === 0 && ranges.length === 0) return EMPTY
  return { calls, ranges: mergeRanges(ranges) }
}

/** Remove `ranges` from `text` and tidy the whitespace they leave behind. */
export function stripRanges(text, ranges) {
  let result = ""
  let cursor = 0
  for (const range of ranges) {
    if (range.start > cursor) result += text.slice(cursor, range.start)
    cursor = Math.max(cursor, range.end)
  }
  result += text.slice(cursor)
  return result
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

/** Short inline note left where history markup was redacted (never marker bytes). */
export function redactionNote(toolNames) {
  const names = [...new Set(toolNames)].filter(Boolean).slice(0, 3).join(",")
  return names.length > 0 ? `[removed malformed ${names} call]` : "[removed malformed markup]"
}

/**
 * Remove `ranges` from `text`, leaving a short inline note at the FIRST removed
 * span only, so one message yields one note even when several fragments are stripped.
 */
export function stripRangesWithNote(text, ranges, note) {
  const marker = note ?? "[malformed tool call removed]"
  let result = ""
  let cursor = 0
  let noted = false
  for (const range of ranges) {
    if (range.start > cursor) result += text.slice(cursor, range.start)
    if (!noted) {
      result += marker
      noted = true
    }
    cursor = Math.max(cursor, range.end)
  }
  result += text.slice(cursor)
  return result
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
}

function findOrphans(text, options) {
  const orphans = []

  for (const open of matchAll(text, orphanInvokeRe())) {
    const name = open.groups[0]?.trim()
    const body = open.groups[1] ?? ""
    const args = parseParameters(body, options)
    const calls = name && Object.keys(args).length > 0 ? [{ name, arguments: args }] : []
    orphans.push({ start: open.start, end: open.end, calls })
  }

  const parameterBodies = matchAll(text, orphanParameterRe())
  for (const p of parameterBodies) {
    orphans.push({ start: p.start, end: p.end, calls: [] })
  }

  const wrappedRanges = []
  if (options.wrappedTool) {
    for (const w of matchAll(text, wrappedToolRe())) {
      const name = w.groups[0]?.trim()
      if (!name) continue
      const body = w.groups[1] ?? ""
      if (matchAll(body, parameterRe()).length === 0) continue
      const args = parseParameters(body, options)
      if (Object.keys(args).length === 0) continue
      orphans.push({ start: w.start, end: w.end, calls: [{ name, arguments: args }] })
      wrappedRanges.push({ start: w.start, end: w.end })
    }
  }

  if (options.bareValueTool) {
    const overlapsV26 = (start, end) =>
      wrappedRanges.some((r) => start < r.end && end > r.start)
    for (const b of matchAll(text, bareValueParameterRe())) {
      if (overlapsV26(b.start, b.end)) continue
      const name = b.groups[0]?.trim()
      if (!name) continue
      const body = b.groups[1] ?? ""
      if (matchAll(body, parameterRe()).length > 0) continue
      const key = options.resolveBareValueKey(name)
      if (!key) continue
      const value = decodeValue(body.replace(/^\r?\n/, "").replace(/\r?\n$/, ""), undefined)
      if (typeof value !== "string" || value.length === 0) continue
      const afterCloser = new RegExp(
        `^[ \\t\\r\\n]*</(?:${MARKER})?(?:invoke|${BLOCK_TAG})[ \\t\\r\\n]*>`,
        "iu",
      ).exec(text.slice(b.end))
      const end = afterCloser ? b.end + afterCloser[0].length : b.end
      orphans.push({ start: b.start, end, calls: [{ name, arguments: { [key]: value } }] })
    }
  }

  return orphans
}

function parseInvokes(body, options) {
  const calls = []
  const opens = matchAll(body, invokeOpenRe())

  for (let i = 0; i < opens.length; i++) {
    const open = opens[i]
    const name = open.groups[0]?.trim()
    if (!name) continue

    const close = firstMatch(body, invokeCloseRe(), open.end)
    const nextOpen = opens[i + 1]
    const end = close && (!nextOpen || close.start < nextOpen.start) ? close.start : (nextOpen?.start ?? body.length)

    const args = parseParameters(body.slice(open.end, end), options)
    if (Object.keys(args).length === 0) continue
    calls.push({ name, arguments: args })
  }

  return calls
}

function parseParameters(body, options) {
  const strict = collectParameters(body, parameterRe())
  const ranAway = Object.values(strict).some((value) => typeof value === "string" && value.includes("DSML"))
  const picked =
    options.looseParameters && (Object.keys(strict).length === 0 || ranAway)
      ? collectParameters(body, parameterLooseRe(), true)
      : strict

  if (Object.keys(picked).length > 0) return picked
  if (!options.rawJsonBody) return picked
  const trimmed = body.trim()
  if (!trimmed.startsWith("{")) return picked
  try {
    const parsed = JSON.parse(trimmed)
    if (isRecord(parsed) && Object.keys(parsed).length > 0) return parsed
  } catch {
    // fall through
  }
  return picked
}

function collectParameters(body, re, dropRunaway = false) {
  const args = {}
  const brokenClosers = matchAll(body, /<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}>/giu).map((m) => m.start)

  for (const p of matchAll(body, re)) {
    const key = p.groups[0]?.trim()
    if (!key) continue
    const value = p.groups[2] ?? ""
    if (dropRunaway && /[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*parameter\b/iu.test(value)) continue
    if (dropRunaway && brokenClosers.some((start) => start >= p.start && start <= p.end)) continue
    args[key] = decodeValue(value.replace(/<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}>$/iu, ""), p.groups[1])
  }
  return args
}

function decodeValue(raw, stringAttr) {
  const trimmedHug = raw.replace(/^\r?\n/, "").replace(/\r?\n$/, "")
  if (stringAttr !== "false") return decodeEntities(trimmedHug)
  try {
    return JSON.parse(trimmedHug.trim())
  } catch {
    return decodeEntities(trimmedHug)
  }
}

function decodeEntities(value) {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&")
}

function matchAll(text, re) {
  const matches = []
  for (const match of text.matchAll(re)) {
    if (match.index === undefined || match[0].length === 0) continue
    matches.push({ start: match.index, end: match.index + match[0].length, groups: match.slice(1) })
  }
  return matches
}

function firstMatch(text, re, from) {
  return matchAll(text.slice(from), re).map((m) => offset(m, from))[0]
}

function lastMatch(text, re, from) {
  const matches = matchAll(text.slice(from), re)
  return matches.length > 0 ? offset(matches[matches.length - 1], from) : undefined
}

function offset(match, by) {
  return { start: match.start + by, end: match.end + by, groups: match.groups }
}

function mergeRanges(ranges) {
  const sorted = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)
  const merged = []
  for (const range of sorted) {
    const last = merged[merged.length - 1]
    if (last && range.start <= last.end) {
      last.end = Math.max(last.end, range.end)
      continue
    }
    merged.push({ ...range })
  }
  return merged
}

function insideCodeFence(text, index) {
  const fences = text.slice(0, index).match(/```/g)
  return fences !== null && fences.length % 2 === 1
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
