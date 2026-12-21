import { test } from "node:test"
import assert from "node:assert/strict"
import {
  appliesToProvider,
  mergeBareValueKeysFromToolSchemas,
  resolveConfig,
  schemaBareValueKeysFromToolSchemas,
} from "../src/config.js"
import {
  alreadySent,
  attemptKey,
  decideResume,
  messageText,
  needsSystemNudge,
  nudgeCapKey,
  turnId,
  wakeText,
} from "../src/fallback.js"
import { stalledStepSession } from "../src/index.js"
import { containsLiveMarker, recoveryNudge } from "../src/prompt.js"
import { detectLoop, collapseLoop } from "../src/loopguard.js"
import { block, invoke, param } from "./fixtures.js"

test("defaults: protective layers on, providers wildcard", () => {
  const c = resolveConfig()
  assert.deepEqual(c.providers, ["*"])
  assert.equal(c.orphanInvoke, true)
  assert.equal(c.looseParameters, true)
  assert.equal(c.rawJsonBody, true)
  assert.equal(c.wrappedTool, true)
  assert.equal(c.responseFixEnabled, true)
  assert.equal(c.bufferLimit, 64 * 1024)
  assert.equal(c.sanitizeEnabled, true)
  assert.equal(c.retryEnabled, true)
  assert.equal(c.retryNudgeEnabled, true)
  assert.equal(c.retryChannel, "system")
  assert.equal(c.debug, false)
  assert.equal(c.capture, false)
  assert.equal(c.loopGuardEnabled, false)
})

test("granular parse flags and whole layers switch off", () => {
  const c = resolveConfig({
    parse: { wrappedTool: false },
    responseFix: { enabled: false },
    history: { sanitize: false },
    retry: { enabled: false, nudge: false, channel: "user" },
    loopGuard: true,
    debug: true,
    capture: true,
  })
  assert.equal(c.wrappedTool, false)
  assert.equal(c.orphanInvoke, true)
  assert.equal(c.responseFixEnabled, false)
  assert.equal(c.sanitizeEnabled, false)
  assert.equal(c.retryEnabled, false)
  assert.equal(c.retryNudgeEnabled, false)
  assert.equal(c.retryChannel, "user")
  assert.equal(c.loopGuardEnabled, true)
  assert.equal(c.debug, true)
  assert.equal(c.capture, true)
})

test("provider scoping supports wildcard and empty disable", () => {
  const c = resolveConfig()
  assert.equal(appliesToProvider(c, "yeta"), true)
  assert.equal(appliesToProvider(c, "deepseek"), true)
  assert.equal(appliesToProvider(c, undefined), false)
  const scoped = resolveConfig({ providers: ["yeta"] })
  assert.equal(appliesToProvider(scoped, "yeta"), true)
  assert.equal(appliesToProvider(scoped, "deepseek"), false)
  assert.equal(appliesToProvider(resolveConfig({ providers: [] }), "yeta"), false)
})

test("schema-aware bare-value keys from DSH ToolSchema[]", () => {
  const tools = [
    {
      name: "shell",
      description: "",
      parameters: {
        type: "object",
        properties: { command: { type: "string" }, workdir: { type: "string" } },
        required: ["command"],
      },
    },
    {
      name: "read",
      description: "",
      parameters: { type: "object", properties: { filePath: { type: "string" } }, required: ["filePath"] },
    },
    {
      name: "edit",
      description: "",
      parameters: {
        type: "object",
        properties: { filePath: { type: "string" }, oldString: { type: "string" }, newString: { type: "string" } },
        required: ["filePath", "oldString", "newString"],
      },
    },
    {
      name: "grep",
      description: "",
      parameters: { type: "object", properties: { pattern: { type: "string" } } },
    },
    {
      name: "start",
      description: "",
      parameters: { type: "object", properties: { n: { type: "number" } }, required: ["n"] },
    },
  ]
  const keys = schemaBareValueKeysFromToolSchemas(tools)
  assert.equal(keys.shell, "command")
  assert.equal(keys.read, "filePath")
  assert.equal(keys.edit, undefined)
  assert.equal(keys.grep, undefined)
  assert.equal(keys.start, undefined)
  const merged = mergeBareValueKeysFromToolSchemas(resolveConfig(), tools)
  assert.equal(merged.read, "filePath")
  assert.equal(merged.websearch, "query")
})

test("prompt and retry decisions", () => {
  assert.equal(containsLiveMarker(recoveryNudge("edit")), false)
  assert.equal(recoveryNudge().includes("outer"), true)
  assert.deepEqual(decideResume("hello world", false), { send: false, reason: "no-marker" })
  assert.deepEqual(
    decideResume(block([invoke("bash", [param("command", "pwd")])]), false),
    { send: false, reason: "already-recoverable" },
  )
  const unrecoverable = "broken \uFF5CDSML\uFF5C tool_calls garbage"
  assert.equal(decideResume(unrecoverable, false).send, true)
  assert.equal(decideResume(unrecoverable, false).text.includes("outer"), true)
  assert.deepEqual(decideResume(unrecoverable, true), { send: false, reason: "already-sent" })
  const redactedText = "…| tail -18[removed malformed markup]"
  assert.deepEqual(decideResume(redactedText, false, false), { send: false, reason: "no-marker" })
  assert.equal(decideResume(redactedText, false, true).send, true)
  assert.deepEqual(decideResume(redactedText, true, true), { send: false, reason: "already-sent" })
  assert.notEqual(attemptKey("s1", "m1"), attemptKey("s1", "m2"))
  assert.equal(alreadySent(undefined), false)
  assert.equal(alreadySent(false), false)
  assert.equal(alreadySent(true), true)
  assert.equal(alreadySent(1), true)
  assert.equal(messageText({ role: "user", content: [{ type: "text", text: "hi" }] }), undefined)
  assert.equal(messageText({ role: "assistant", content: [{ type: "text", text: "a" }] }), "a")
  assert.equal(messageText({ role: "assistant", content: [{ type: "text", text: null }] }), undefined)
  assert.ok(wakeText().length < 60)
})

test("system nudge and keys", () => {
  const unrecoverable = `trailing \uFF5CDSML\uFF5C tool_calls garbage without structure`
  const nudge = needsSystemNudge([{ role: "assistant", content: [{ type: "text", text: unrecoverable }] }])
  assert.ok(nudge?.text.includes("outer"))
  assert.ok(nudge?.key)
  assert.equal(needsSystemNudge([{ role: "assistant", content: [{ type: "text", text: "done" }] }]), undefined)
  assert.equal(
    needsSystemNudge([
      { role: "assistant", content: [{ type: "text", text: block([invoke("bash", [param("command", "pwd")])]) }] },
    ]),
    undefined,
  )
  assert.equal(nudgeCapKey({ id: "msg-1", role: "assistant", content: [{ type: "text", text: "x" }] }), "msg-1")
  const a = nudgeCapKey({ role: "assistant", content: [{ type: "text", text: "same" }] })
  const b = nudgeCapKey({ role: "assistant", content: [{ type: "text", text: "same" }] })
  const c = nudgeCapKey({ role: "assistant", content: [{ type: "text", text: "different" }] })
  assert.equal(a, b)
  assert.notEqual(a, c)
  assert.equal(
    turnId([
      { role: "user", content: [{ type: "text", text: "first" }], id: "msg-aaa" },
      { role: "assistant", content: [{ type: "text", text: "reply" }], id: "msg-bbb" },
      { role: "user", content: [{ type: "text", text: "second" }], id: "msg-ccc" },
    ]),
    "msg-ccc",
  )
})

test("stalledStepSession parity helper", () => {
  const ended = (finish) => ({
    type: "session.step.ended",
    data: { sessionID: "ses_x", assistantMessageID: "msg_1", finish },
  })
  assert.deepEqual(stalledStepSession(ended("stop")), { sessionID: "ses_x", legacyIdle: false })
  assert.equal(stalledStepSession(ended("tool-calls")), undefined)
  assert.equal(stalledStepSession({ type: "session.text.ended", data: { sessionID: "ses_x" } }), undefined)
  assert.deepEqual(stalledStepSession({ type: "session.idle", sessionID: "ses_y" }), { sessionID: "ses_y", legacyIdle: true })
  assert.deepEqual(stalledStepSession({ type: "session.status", status: { type: "idle" }, sessionID: "ses_y" }), { sessionID: "ses_y", legacyIdle: true })
  assert.equal(stalledStepSession({ type: "session.step.ended", data: { finish: "stop" } }), undefined)
})

test("loopguard detects repeated and rotating filler, declines prose/code/table", () => {
  const loopBlock = (line, n, head) => `${head ? head + "\n\n" : ""}${Array.from({ length: n }, () => line).join("\n")}`
  const s = detectLoop(loopBlock("Let me do it.", 100))
  assert.equal(s.looping, true)
  assert.equal(s.reason, "line-repeat")
  assert.equal(s.repeats, 100)
  const lines = ["Let me do it.", "OK.", "Running:", "Let me grep.", "Let me run.", "Let me check.", "Let me view.", "Let me look.", "Let me proceed.", "Let me wait.", "Let me run it."]
  const rotating = detectLoop(Array.from({ length: 77 }, (_, i) => lines[i % lines.length]).join("\n"))
  assert.equal(rotating.looping, true)
  assert.equal(rotating.reason, "low-unique")
  assert.equal(detectLoop(loopBlock("Let me do it.", 5)).looping, false)
  const prose = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} discusses observation ${i} with numbers ${i * 7}.`).join("\n")
  assert.equal(detectLoop(prose).looping, false)
  const code = Array.from({ length: 80 }, (_, i) => `  const value_${i} = compute(${i}, { deep: ${i} })`).join("\n")
  assert.equal(detectLoop(code).looping, false)
  const table = Array.from({ length: 60 }, (_, i) => `| row ${i} | metric_${i} | ${i * 3}.5 | note ${i} |`).join("\n")
  assert.equal(detectLoop(table).looping, false)
  const head = "Now let me update the Q31 entry, then commit."
  const out = collapseLoop(`${head}\n\n${loopBlock("Let me do it.", 60)}`, detectLoop(loopBlock("Let me do it.", 60)))
  assert.ok(out.includes(head))
  assert.ok(out.includes("loop suppressed"))
  assert.ok(out.includes("repeated 60×"))
  assert.equal(out.endsWith("Let me do it."), false)
  assert.ok(collapseLoop("x".repeat(5000), { looping: true, reason: "line-repeat", repeats: 10, length: 6000 }).length < 600)
})
