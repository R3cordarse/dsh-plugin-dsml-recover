/**
 * Outgoing-request shaping for DSH's `llm/stream` waterfall:
 * 1. sanitize leaked DSML in replayed assistant text (in memory only), and
 * 2. attach the conditional recovery nudge as a transient system instruction.
 *
 * DSH's loop-built request is deep-frozen and described as read-only, so a
 * changed request is a shallow copy with a fresh `messages`/`system` field;
 * the stored session log is never mutated. Exact message identities are kept.
 */

import { parseDsml, redactionNote, stripRangesWithNote } from "./parse.js"
import { alreadySent, attemptKey, needsSystemNudge } from "./fallback.js"

export function sanitizeHistoryMessages(messages, parseOptions) {
  let sanitizedMsgs = 0
  let sanitizedParts = 0
  const next = messages.map((message) => {
    if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return message
    let touched = false
    const content = message.content.map((part) => {
      if (!part || part.type !== "text" || typeof part.text !== "string") return part
      const { calls, ranges } = parseDsml(part.text, parseOptions)
      if (ranges.length === 0) return part
      touched = true
      sanitizedParts++
      return {
        ...part,
        text: stripRangesWithNote(
          part.text,
          ranges,
          redactionNote(calls.map((call) => call.name)),
        ),
      }
    })
    if (!touched) return message
    sanitizedMsgs++
    return { ...message, content }
  })
  return {
    messages: sanitizedMsgs > 0 ? next : messages,
    changed: sanitizedMsgs > 0,
    sanitizedMsgs,
    sanitizedParts,
  }
}

function joinSystem(system, nudgeText) {
  if (!nudgeText) return system
  return system ? `${system}\n\n${nudgeText}` : nudgeText
}

/**
 * Compute the request actually sent to the provider.
 *
 * @param options - original GenerateOptions from the llm/stream waterfall
 * @param config - resolved plugin config
 * @param parseOptions - parse options including live-schema bare-value keys
 * @param state - { sentKeys: Set<string>, pendingSystemNudges: Map<string,string> }
 * @param log - optional debug logger
 */
export function prepareOutgoingRequest(options, config, parseOptions, state, log = () => {}) {
  const sessionID = options.sessionId ?? "no-session"
  let nudgeText

  if (config.retryNudgeEnabled) {
    // Detect unrecovered markup on the original history BEFORE sanitization
    // removes the marker bytes; otherwise the nudge condition would vanish.
    const need = needsSystemNudge(options.messages, parseOptions)
    if (need) {
      const key = attemptKey(sessionID, need.key)
      if (alreadySent(state.sentKeys.has(key))) {
        log("nudge already sent for", need.key)
      } else {
        state.sentKeys.add(key)
        nudgeText = need.text
      }
    }
    const pendingKey = options.sessionId
    if (pendingKey !== undefined && state.pendingSystemNudges.has(pendingKey)) {
      const pending = state.pendingSystemNudges.get(pendingKey)
      state.pendingSystemNudges.delete(pendingKey)
      if (!nudgeText) nudgeText = pending
    }
  }

  const sanitized = config.sanitizeEnabled
    ? sanitizeHistoryMessages(options.messages, parseOptions)
    : { messages: options.messages, changed: false, sanitizedMsgs: 0, sanitizedParts: 0 }

  const nudge = nudgeText !== undefined
  const changed = sanitized.changed || nudge
  const outgoing = changed
    ? {
        ...options,
        messages: sanitized.messages,
        ...(nudge ? { system: joinSystem(options.system, nudgeText) } : {}),
      }
    : options

  return {
    options: outgoing,
    changed,
    sanitizedMsgs: sanitized.sanitizedMsgs,
    sanitizedParts: sanitized.sanitizedParts,
    nudge,
  }
}
