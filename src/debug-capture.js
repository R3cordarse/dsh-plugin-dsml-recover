/**
 * Diagnostic capture sink (NDJSON) at /tmp/opencode/dsml-capture.log.
 * Observer only: never changes emitted chunks. Ported from opencode-plugin-dsml-recover.
 */

import { appendFileSync, mkdirSync } from "node:fs"

export const CAPTURE_DIR = "/tmp/opencode"
export const CAPTURE_FILE = `${CAPTURE_DIR}/dsml-capture.log`

const SAMPLE = 600

let ready = false
function ensureDir() {
  if (ready) return
  try {
    mkdirSync(CAPTURE_DIR, { recursive: true })
  } catch {
    // best effort
  }
  ready = true
}

function sample(text) {
  const len = text.length
  if (len <= SAMPLE * 2) return { len, head: text, tail: "", truncated: false }
  return { len, head: text.slice(0, SAMPLE), tail: text.slice(-SAMPLE), truncated: true }
}

export function capture(enabled, record) {
  if (!enabled) return
  try {
    ensureDir()
    appendFileSync(CAPTURE_FILE, `${JSON.stringify({ ts: new Date().toISOString(), ...record })}\n`)
  } catch {
    // best effort — a diagnostic never breaks the stream.
  }
}

export function captureDrain(enabled, src, decision, buffer, extra) {
  if (!enabled) return
  capture(enabled, {
    ev: "drain",
    src,
    ...decision,
    buf: sample(buffer),
    ...extra,
  })
}

export function captureEmit(enabled, src, reason, text, extra) {
  if (!enabled) return
  capture(enabled, { ev: "emit", src, reason, text: sample(text), ...extra })
}

export function captureDelta(enabled, src, bufferLen, deltaLen, cap) {
  if (!enabled) return
  capture(enabled, { ev: "delta", src, bufferLen, deltaLen, cap })
}
