/**
 * dsh-plugin-dsml-recover — recover DeepSeek DSML tool calls that leak as text.
 *
 * Migration of opencode-plugin-dsml-recover to DeepSeek Harness (DSH) 0.3:
 *
 * - `parse`: tolerant parser — same grammar and flags as the OpenCode original.
 * - `history`: strip leaked spans from replayed assistant text in memory (+ note).
 *   Never synthesizes calls from history (no double execution).
 * - `responseFix`: turn leaked markup into real tool-call blocks on the live
 *   stream through the `llm/stream` waterfall.
 * - `retry`: conditional correction nudge plus one wake per stalled turn through
 *   `agent/turn-stopping`.
 * - `loopGuard`: optional degenerate-repetition collapse + action-demand wake.
 *
 * Invariant: the plugin must never break normal inference. Unknown shapes pass
 * through untouched, and every layer degrades to a safer subset via config.
 */

import { appendFileSync } from "node:fs"
import { randomUUID } from "node:crypto"
import {
  appliesToProvider,
  bareValueKeyResolver,
  mergeBareValueKeysFromToolSchemas,
  resolveConfig,
} from "./config.js"
import {
  alreadySent,
  attemptKey,
  decideResume,
  messageText,
  turnId,
  wakeText,
} from "./fallback.js"
import { prepareOutgoingRequest } from "./request.js"
import { rewriteDsmlStream } from "./stream.js"

const PLUGIN_ID = "dsml"

export const name = PLUGIN_ID

/** DSH service dependencies: re-dispatching a sanitized request needs ctx.llm. */
export const inject = ["llm"]

/** Synthetic user message carrying a wake/correction (fresh durable identity). */
function syntheticUserMessage(text) {
  return {
    id: randomUUID(),
    role: "user",
    content: [{ type: "text", text }],
    source: { kind: "user" },
  }
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig ?? {})
  if (config.providers.length === 0) return

  const logger = typeof ctx.logger === "function" ? ctx.logger(PLUGIN_ID) : undefined
  const log = (...args) => {
    if (!config.debug) return
    const line = `[${PLUGIN_ID}] ${args
      .map((a) => (typeof a === "string" ? a : JSON.stringify(a)))
      .join(" ")}`
    if (logger) logger.info(line)
    else console.error(line)
    try {
      appendFileSync("/tmp/opencode/dsml-plugin.log", `${new Date().toISOString()} ${line}\n`)
    } catch {
      // best effort
    }
  }
  log("setup", `providers=${config.providers.join(",")}`)

  const baseParseOptions = {
    orphanInvoke: config.orphanInvoke,
    looseParameters: config.looseParameters,
    rawJsonBody: config.rawJsonBody,
    wrappedTool: config.wrappedTool,
    bareValueTool: config.bareValueTool,
    resolveBareValueKey: bareValueKeyResolver(config),
  }

  /** Parse options with keys derived from this request's live tool schemas. */
  const parseOptionsFor = (options) => {
    if (!config.bareValueTool) return baseParseOptions
    const keys = mergeBareValueKeysFromToolSchemas(config, options.tools)
    return {
      ...baseParseOptions,
      resolveBareValueKey: (toolName) => keys[toolName],
    }
  }

  // Active turn per session, for request/response log identity and attempt counts.
  const turns = new Map()

  // Send-once bookkeeping per session/message. DSH keeps this in plugin memory;
  // a plugin reload resets it, just like a fresh process.
  const sentKeys = new Set()
  const state = {
    sentKeys,
    pendingSystemNudges: new Map(),
  }

  // Sessions whose most recent response redacted unrecoverable markup or looped.
  const redactedSessions = new Set()
  const loopingSessions = new Set()

  // Requests we re-issued through ctx.llm.stream() after sanitizing them.
  // Marked per request object so the re-entered waterfall skips this listener.
  const selfIssued = new WeakSet()

  // --- Request shaping + live response fix + wire observation -----------------
  ctx.on(
    "llm/stream",
    (options, next) => {
      if (selfIssued.has(options)) return next()
      // Auxiliary model calls (session title, compaction, auto-review, …) carry
      // an explicit purpose. The original plugin shaped primary conversation
      // traffic only; keep those helpers out of history/wake bookkeeping.
      if (options.purpose !== undefined) return next()
      if (!appliesToProvider(config, options.provider)) return next()

      const sessionID = options.sessionId
      const turn = turnId(options.messages ?? [])
      if (sessionID !== undefined) {
        const seen = turns.get(sessionID)
        if (!seen || seen.turn !== turn) turns.set(sessionID, { turn, attempts: 0 })
      }

      let parseOptions = baseParseOptions
      let prepared
      try {
        parseOptions = parseOptionsFor(options)
        prepared = prepareOutgoingRequest(options, config, parseOptions, state, log)
      } catch (error) {
        log("request preparation skipped", error)
      }

      if (prepared) {
        const toolCount = Array.isArray(options.tools) ? options.tools.length : 0
        log(
          `request ${sessionID ?? "no-session"}/${turn} tools=${toolCount} sanitized=${prepared.sanitizedMsgs}msgs/${prepared.sanitizedParts}parts nudge=${prepared.nudge ? "yes" : "no"}`,
        )
      }

      let stream
      if (prepared?.changed) {
        selfIssued.add(prepared.options)
        stream = ctx.llm.stream(prepared.options)
      } else {
        stream = next()
      }

      if (!config.responseFixEnabled) return stream

      let label = `${sessionID ?? "no-session"}/unknown-turn`
      if (sessionID !== undefined) {
        const slot = turns.get(sessionID) ?? { turn: "unknown-turn", attempts: 0 }
        slot.attempts += 1
        turns.set(sessionID, slot)
        label = `${sessionID}/${slot.turn}#${slot.attempts}`
      }

      return rewriteDsmlStream(stream, {
        ...parseOptions,
        bufferLimit: config.bufferLimit,
        capture: config.capture,
        loopGuard: config.loopGuardEnabled,
        onSettled: (stats) => {
          if (sessionID !== undefined) {
            if (stats.redacted) redactedSessions.add(sessionID)
            else redactedSessions.delete(sessionID)
            if (stats.looping) loopingSessions.add(sessionID)
            else loopingSessions.delete(sessionID)
          }
          const what =
            stats.calls > 0
              ? `recovered=${stats.calls}`
              : stats.redacted
                ? "redacted-no-call"
                : stats.sawCandidate
                  ? "held-candidate-no-call"
                  : "passthrough"
          log(`response ${label} ${what}${stats.looping ? " LOOP" : ""}`)
        },
      })
    },
    { global: true, prepend: true },
  )

  // --- Retry: one wake per stalled turn ---------------------------------------
  if (!config.retryEnabled) return

  ctx.on(
    "agent/turn-stopping",
    async ({ agent }) => {
      try {
        const sessionID = agent?.session?.id ?? agent?.id
        if (!sessionID) return
        if (!redactedSessions.has(sessionID) && !loopingSessions.has(sessionID)) return

        const messages = agent.session.deriveMessages()
        const last = [...messages].reverse().find((message) => message.role === "assistant")
        if (!last) return
        // A native/recovered tool call already dispatched: the step was not a stall.
        if (Array.isArray(last.content) && last.content.some((block) => block?.type === "tool-call")) return

        const text = messageText({ role: last.role, content: last.content })
        if (!text) return
        const key = attemptKey(sessionID, last.id)
        const sent = sentKeys.has(key)
        const redactionSeen = redactedSessions.has(sessionID)
        const loopSeen = loopingSessions.has(sessionID)
        const decision = decideResume(text, sent, redactionSeen, loopSeen)
        if (!decision.send || !decision.text) {
          if (decision.reason && decision.reason !== "no-marker") log(decision.reason, "for", last.id)
          return
        }

        redactedSessions.delete(sessionID)
        loopingSessions.delete(sessionID)
        sentKeys.add(key)
        if (config.retryChannel === "user") {
          agent.followup(syntheticUserMessage(decision.text))
        } else {
          if (config.retryNudgeEnabled) state.pendingSystemNudges.set(sessionID, decision.text)
          agent.followup(syntheticUserMessage(wakeText()))
        }
        log("sent wake for", last.id, `channel=${config.retryChannel}`)
      } catch (error) {
        log("wake failed", error)
      }
    },
    { global: true },
  )
}

/**
 * Interpret an OpenCode-style event as a "stalled step" signal. Kept for parity
 * with the original module and for callers that reuse the helper; the DSH
 * plugin itself wakes from `agent/turn-stopping` instead.
 */
export function stalledStepSession(raw) {
  if (typeof raw !== "object" || raw === null) return undefined
  const evt = raw
  const type = evt.type
  const legacyIdle = type === "session.idle" || (type === "session.status" && evt.status?.type === "idle")
  if (type !== "session.step.ended" && !legacyIdle) return undefined
  const sessionID =
    typeof evt.data?.sessionID === "string"
      ? evt.data.sessionID
      : typeof evt.sessionID === "string"
        ? evt.sessionID
        : undefined
  if (!sessionID) return undefined
  if (!legacyIdle && evt.data?.finish !== undefined && evt.data.finish !== "stop") return undefined
  return { sessionID, legacyIdle }
}
