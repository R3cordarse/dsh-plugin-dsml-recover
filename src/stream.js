/**
 * DSH `StreamChunk` DSML rewriter.
 *
 * DSH exposes one streaming model seam (`llm/stream`) whose chunks are already
 * provider-neutral. This module ports the exact buffering/drain policy of the
 * OpenCode AI-SDK middleware and SSE rewriter onto those chunks:
 *
 * - only `text-delta` is buffered; reasoning, tool, and metadata chunks pass through;
 * - a 64 KiB swallow cap prevents unbounded buffering if a block never closes;
 * - unclosed / unparseable blocks are redacted with a short note (fork behaviour);
 * - recovered calls become real `tool-call` blocks and a `stop` finish is
 *   rewritten to `tool-calls`.
 *
 * DSH's `block-end` for a text block is authoritative and carries the complete
 * text, so it is rewritten to match the transformed text-deltas.
 */

import { parseDsml, redactionNote, stripRangesWithNote } from "./parse.js"
import { captureDelta, captureDrain, captureEmit } from "./debug-capture.js"
import { collapseLoop, detectLoop } from "./loopguard.js"

const DEFAULT_BUFFER_LIMIT = 64 * 1024
const EAGER_WINDOW = 1024
const LOOP_WINDOW = 1024

const WRAPPED_CANDIDATE = /<(?:[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*)?parameter\s+name\s*=\s*["']?[^\s>"']+/iu
const DSML_OPENER = /<[\uFF5C|]{1,2}\s*DSML/iu
const PARAM_OPEN = /<[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*parameter\s+name\s*=/iu

const TAG_PREFIX =
  /^(?:<)\/?[\uFF5C|]{0,2}\s*(?:D?S?M?L?[\uFF5C|]{0,2}\s*)?(?:p?a?r?a?m?e?t?e?r?|i?n?v?o?k?e?|t?o?o?l?_?c?a?l?l?s?|f?u?n?c?t?i?o?n?_?c?a?l?l?s?|c?a?l?l?s?)?(?:\s*n?a?m?e?\s*=?\s*["']?[^<>"']*)?\s*$/iu

/** Synthetic block indexes live far above ordinary provider indexes. */
const SYNTHETIC_INDEX_BASE = 1_000_000

let toolCallSequence = 0

function toolCallId(index) {
  const seq = toolCallSequence++
  const rand = Math.random().toString(36).slice(2, 8)
  return `dsml_${Date.now().toString(36)}_${seq}_${index}_${rand}`
}

function partialOpenerSuffix(buffer) {
  const lt = buffer.lastIndexOf("<")
  if (lt === -1) return 0
  const tail = buffer.slice(lt)
  if (tail.length > 64 || tail.includes(">")) return 0
  if (!TAG_PREFIX.test(tail)) return 0
  return tail.length
}

function holdStart(buffer) {
  let earliest = -1
  for (const re of [DSML_OPENER, WRAPPED_CANDIDATE]) {
    re.lastIndex = 0
    const found = re.exec(buffer)
    if (found && (earliest === -1 || found.index < earliest)) earliest = found.index
  }
  return earliest
}

function isMarkupNoise(text) {
  const stripped = text
    .replace(/<\/?[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*(?:tool_calls|function_calls|tool_call|calls|invoke|parameter)(?:\s+[^>\n]*)?>?/giu, "")
    .replace(/^[\uFF5C|]{1,2}\s*(?:tool_calls|function_calls|tool_call|calls|invoke|parameter)\s*>?/iu, "")
    .replace(/\s+/g, "")
  return stripped.length === 0 && text.length > 0
}

/** Per-stream stats reported once when the stream ends. */
export class DsmlStreamChunkRewriter {
  constructor(input = {}) {
    this.bufferLimit = input.bufferLimit ?? DEFAULT_BUFFER_LIMIT
    this.captureOn = input.capture ?? false
    this.loopGuardOn = input.loopGuard ?? false
    this.onSettled = input.onSettled
    this.parseOptions = {
      orphanInvoke: input.orphanInvoke,
      looseParameters: input.looseParameters,
      rawJsonBody: input.rawJsonBody,
      wrappedTool: input.wrappedTool,
      bareValueTool: input.bareValueTool,
      resolveBareValueKey: input.resolveBareValueKey,
    }

    this.textBuffer = ""
    this.activeTextIndex = null
    this.currentText = null
    this.recovered = false
    this.recoveredInBlock = false
    this.sawCandidate = false
    this.redacted = false
    this.looping = false
    this.settled = false
    this.counter = 0
    this.nextSyntheticIndex = SYNTHETIC_INDEX_BASE
  }

  get recoveredCalls() {
    return this.recovered
  }

  settle() {
    if (this.settled) return
    this.settled = true
    this.onSettled?.({
      calls: this.counter,
      sawCandidate: this.sawCandidate,
      redacted: this.redacted,
      looping: this.looping,
    })
  }

  /**
   * Feed one upstream chunk; returns zero or more chunks to emit downstream.
   */
  push(chunk) {
    const out = []
    switch (chunk.type) {
      case "block-start": {
        if (this.textBuffer) this.drain(out, this.activeTextIndex ?? chunk.index, true)
        out.push(chunk)
        if (chunk.blockType === "text") {
          this.activeTextIndex = chunk.index
          this.currentText = { index: chunk.index, emitted: "", sawDelta: false }
          this.recoveredInBlock = false
        }
        return out
      }
      case "text-delta": {
        if (this.activeTextIndex === null) {
          this.activeTextIndex = chunk.index
          this.currentText = { index: chunk.index, emitted: "", sawDelta: false }
        } else if (this.currentText === null || this.currentText.index !== chunk.index) {
          if (this.textBuffer) this.drain(out, this.activeTextIndex ?? chunk.index, true)
          this.activeTextIndex = chunk.index
          this.currentText = { index: chunk.index, emitted: "", sawDelta: false }
        }
        if (this.currentText) this.currentText.sawDelta = true
        this.textBuffer += chunk.text
        captureDelta(this.captureOn, "dsh", this.textBuffer.length, chunk.text.length, this.bufferLimit)
        this.drain(out, chunk.index, false)
        return out
      }
      case "reasoning-delta":
      case "tool-call-delta": {
        if (this.textBuffer) this.drain(out, this.activeTextIndex ?? chunk.index, true)
        out.push(chunk)
        return out
      }
      case "block-end": {
        if (chunk.block?.type === "text") {
          if (this.textBuffer) this.drain(out, chunk.index, true)
          const current = this.currentText
          if (current && current.sawDelta && current.emitted !== chunk.block.text) {
            out.push({ ...chunk, block: { ...chunk.block, text: current.emitted } })
          } else {
            out.push(chunk)
          }
          this.currentText = null
          this.activeTextIndex = null
          return out
        }
        if (this.textBuffer) this.drain(out, this.activeTextIndex ?? chunk.index, true)
        out.push(chunk)
        return out
      }
      case "usage": {
        out.push(chunk)
        return out
      }
      case "finish": {
        if (this.textBuffer) this.drain(out, this.activeTextIndex ?? 0, true)
        const rewritten =
          this.recovered && chunk.reason?.kind === "stop"
            ? { ...chunk, reason: { ...chunk.reason, kind: "tool-calls" } }
            : chunk
        out.push(rewritten)
        this.settle()
        return out
      }
      default: {
        out.push(chunk)
        return out
      }
    }
  }

  /** End of stream: resolve whatever remains and settle once. */
  flush() {
    const out = []
    if (this.textBuffer) this.drain(out, this.activeTextIndex ?? 0, true)
    this.settle()
    return out
  }

  emitText(out, text) {
    if (text.length > 0) {
      out.push({ type: "text-delta", index: this.activeTextIndex ?? 0, text })
      if (this.currentText) this.currentText.emitted += text
    }
  }

  enqueueCall(out, call) {
    const index = this.nextSyntheticIndex++
    const id = toolCallId(this.counter++)
    const args = JSON.stringify(call.arguments)
    out.push({ type: "block-start", index, blockType: "tool-call" })
    out.push({ type: "tool-call-delta", index, id, name: call.name, argumentsDelta: args })
    out.push({
      type: "block-end",
      index,
      block: { type: "tool-call", id, name: call.name, arguments: args },
    })
    this.recovered = true
    this.recoveredInBlock = true
  }

  decision(branch, closed, hasBlockOpen, insideValue, final, start) {
    return {
      len: this.textBuffer.length,
      cap: this.bufferLimit,
      holdStart: start,
      closed,
      hasBlockOpen,
      insideValue,
      overCap: this.textBuffer.length > this.bufferLimit,
      overEager: this.textBuffer.length > EAGER_WINDOW,
      branch,
      final,
    }
  }

  emitResolved(out, final) {
    const original = this.textBuffer
    const { calls, ranges } = parseDsml(original, this.parseOptions)
    this.textBuffer = ""
    if (calls.length === 0) {
      if (ranges.length > 0) {
        const redactedText = stripRangesWithNote(original, ranges, redactionNote([]))
        this.redacted = true
        captureEmit(this.captureOn, "dsh", "emit-resolved-unresolved-redacted", redactedText, {
          final,
          recoveredCalls: 0,
          ranges: ranges.length,
          cap: this.bufferLimit,
        })
        this.emitText(out, redactedText)
        return
      }
      captureEmit(this.captureOn, "dsh", "emit-resolved-no-call", original, {
        final,
        recoveredCalls: 0,
        cap: this.bufferLimit,
      })
      const loop = this.loopGuardOn ? detectLoop(original) : undefined
      if (loop?.looping) {
        this.looping = true
        const collapsed = collapseLoop(original, loop)
        captureEmit(this.captureOn, "dsh", "loop-collapsed", collapsed, {
          final,
          reason: loop.reason,
          repeats: loop.repeats,
          uniqueRatio: loop.uniqueRatio,
          originalLen: original.length,
        })
        this.emitText(out, collapsed)
        return
      }
      this.emitText(out, original)
      return
    }
    let cleaned = ""
    let cursor = 0
    for (const range of ranges) {
      if (range.start > cursor) cleaned += original.slice(cursor, range.start)
      cursor = Math.max(cursor, range.end)
    }
    cleaned += original.slice(cursor)
    if (!final) {
      const holdBack = partialOpenerSuffix(cleaned)
      if (holdBack > 0) {
        this.textBuffer = cleaned.slice(cleaned.length - holdBack)
        cleaned = cleaned.slice(0, cleaned.length - holdBack)
      }
    }
    this.emitText(out, cleaned)
    captureEmit(this.captureOn, "dsh", "emit-resolved", cleaned, {
      final,
      recoveredCalls: calls.length,
      names: calls.map((c) => c.name),
      originalLen: original.length,
    })
    for (const call of calls) this.enqueueCall(out, call)
  }

  drain(out, textIndex, final) {
    if (!this.textBuffer) return
    if (this.activeTextIndex === null) this.activeTextIndex = textIndex
    const start = holdStart(this.textBuffer)
    if (start === -1) {
      const keep = final ? 0 : partialOpenerSuffix(this.textBuffer)
      if (keep > 0) {
        this.sawCandidate = true
        captureDrain(this.captureOn, "dsh", this.decision("partial-opener-hold", false, false, false, final, start), this.textBuffer)
        const emit = this.textBuffer.slice(0, this.textBuffer.length - keep)
        this.textBuffer = this.textBuffer.slice(this.textBuffer.length - keep)
        this.emitText(out, emit)
        return
      }
      if (this.recoveredInBlock && isMarkupNoise(this.textBuffer)) {
        captureDrain(this.captureOn, "dsh", this.decision("markup-noise-drop", false, false, false, final, start), this.textBuffer)
        this.textBuffer = ""
        return
      }
      captureDrain(this.captureOn, "dsh", this.decision("emit-plain", false, false, false, final, start), this.textBuffer)
      if (this.loopGuardOn && !final && this.textBuffer.length < LOOP_WINDOW) {
        return
      }
      const drainLoop = this.loopGuardOn ? detectLoop(this.textBuffer) : undefined
      if (drainLoop?.looping) {
        this.looping = true
        const collapsed = collapseLoop(this.textBuffer, drainLoop)
        captureEmit(this.captureOn, "dsh", "loop-collapsed", collapsed, {
          final,
          reason: drainLoop.reason,
          repeats: drainLoop.repeats,
          uniqueRatio: drainLoop.uniqueRatio,
          originalLen: this.textBuffer.length,
        })
        this.emitText(out, collapsed)
        this.textBuffer = ""
        return
      }
      this.emitText(out, this.textBuffer)
      this.textBuffer = ""
      return
    }
    if (start > 0) {
      this.emitText(out, this.textBuffer.slice(0, start))
      this.textBuffer = this.textBuffer.slice(start)
    }
    this.sawCandidate = true
    const hasBlockOpen =
      /<[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*(?:tool_calls|function_calls|tool_call|calls)\s*>/iu.test(
        this.textBuffer,
      )
    const closed =
      /<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*(?:tool_calls|function_calls|tool_call|calls)\s*>/iu.test(
        this.textBuffer,
      ) ||
      (!hasBlockOpen &&
        /<\/[\uFF5C|]{1,2}\s*DSML\s*[\uFF5C|]{1,2}\s*(?:invoke|calls)\s*>/iu.test(this.textBuffer))
    const overCap = this.textBuffer.length > this.bufferLimit
    if (!final && closed) {
      captureDrain(this.captureOn, "dsh", this.decision("resolved-closed", closed, hasBlockOpen, false, final, start), this.textBuffer)
      this.emitResolved(out, false)
      return
    }
    PARAM_OPEN.lastIndex = 0
    const insideValue = PARAM_OPEN.test(this.textBuffer)
    if (!final && !overCap && !insideValue && !hasBlockOpen && this.textBuffer.length > EAGER_WINDOW) {
      captureDrain(this.captureOn, "dsh", this.decision("eager-flush", closed, hasBlockOpen, insideValue, final, start), this.textBuffer)
      this.emitText(out, this.textBuffer)
      this.textBuffer = ""
      return
    }
    if (!final && !overCap) {
      captureDrain(this.captureOn, "dsh", this.decision("hold-continue", closed, hasBlockOpen, insideValue, final, start), this.textBuffer)
      return
    }
    if (overCap && !closed) {
      captureDrain(this.captureOn, "dsh", this.decision("overcap-flush", closed, hasBlockOpen, insideValue, final, start), this.textBuffer)
      const { ranges: overRanges } = parseDsml(this.textBuffer, this.parseOptions)
      const redacted = overRanges.length > 0 ? stripRangesWithNote(this.textBuffer, overRanges, redactionNote([])) : this.textBuffer
      if (overRanges.length > 0) this.redacted = true
      captureEmit(this.captureOn, "dsh", "over-cap-flush", redacted, { cap: this.bufferLimit, len: this.textBuffer.length, ranges: overRanges.length })
      this.emitText(out, redacted)
      this.textBuffer = ""
      return
    }
    captureDrain(this.captureOn, "dsh", this.decision("resolved-final", closed, hasBlockOpen, insideValue, final, start), this.textBuffer)
    this.emitResolved(out, true)
  }
}

/**
 * Wrap an upstream DSH `AsyncIterable<StreamChunk>` with DSML recovery.
 */
export async function* rewriteDsmlStream(source, options) {
  const rewriter = new DsmlStreamChunkRewriter(options)
  try {
    for await (const chunk of source) {
      const out = rewriter.push(chunk)
      for (const item of out) yield item
    }
    const rest = rewriter.flush()
    for (const item of rest) yield item
  } catch (error) {
    rewriter.settle()
    throw error
  }
}
