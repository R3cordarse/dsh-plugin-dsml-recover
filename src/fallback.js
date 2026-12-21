/**
 * Retry safety net decision logic. Pure; DSH I/O is injected in `src/index.js`.
 * Ported unchanged from opencode-plugin-dsml-recover.
 */

import { looksLikeDsml } from "./grammar.js"
import { parseDsml } from "./parse.js"
import { loopNudge, recoveryNudge } from "./prompt.js"

export function attemptKey(sessionID, messageID) {
  return `dsml/resume/${sessionID}/${messageID}`
}

export function wakeText() {
  return "Resume the interrupted tool call."
}

export function nudgeCapKey(message) {
  if (message.id) return message.id
  return contentHash(message)
}

function contentHash(message) {
  let hash = 0
  for (const part of message.content ?? []) {
    const text = part.type === "text" && typeof part.text === "string" ? part.text : ""
    for (let i = 0; i < text.length; i++) hash = (hash * 31 + text.charCodeAt(i)) | 0
  }
  return `hash-${(hash >>> 0).toString(36)}`
}

export function turnId(messages) {
  const last = [...messages].reverse().find((message) => message.role === "user")
  if (!last) return "no-user-turn"
  return last.id ?? contentHash(last)
}

export function needsSystemNudge(messages, parseOptions) {
  const last = [...messages].reverse().find((message) => message.role === "assistant")
  if (!last) return undefined
  const text = messageText({ role: last.role, content: last.content })
  if (!text || !looksLikeDsml(text)) return undefined
  const { calls } = parseDsml(text, parseOptions)
  if (calls.length > 0) return undefined
  return { key: nudgeCapKey(last), text: recoveryNudge() }
}

export function decideResume(text, alreadySent, redactionSeen = false, loopSeen = false) {
  const marker = looksLikeDsml(text)
  if (marker && parseDsml(text).calls.length > 0) {
    return { send: false, reason: "already-recoverable" }
  }
  if (!marker && !redactionSeen && !loopSeen) return { send: false, reason: "no-marker" }
  if (alreadySent) return { send: false, reason: "already-sent" }
  const pureLoop = !marker && !redactionSeen && loopSeen
  return { send: true, text: pureLoop ? loopNudge() : recoveryNudge() }
}

export function messageText(message) {
  if (message.role && message.role !== "assistant") return undefined
  const parts = (message.content ?? []).filter((part) => part.type === "text" && typeof part.text === "string")
  if (parts.length === 0) return undefined
  return parts.map((part) => part.text).join("\n")
}

export function alreadySent(value) {
  if (value instanceof Set) return value.size > 0
  return value === true || value === 1 || value === "1"
}
