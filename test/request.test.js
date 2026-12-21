import { test } from "node:test"
import assert from "node:assert/strict"
import { prepareOutgoingRequest, sanitizeHistoryMessages } from "../src/request.js"
import { resolveConfig } from "../src/config.js"
import { attemptKey } from "../src/fallback.js"
import { block, invoke, param } from "./fixtures.js"

const parseOptions = { orphanInvoke: true, looseParameters: true, rawJsonBody: true, wrappedTool: true, bareValueTool: true }

test("history sanitize strips leaked markup and leaves a note, preserving message identity", () => {
  const messages = [
    { id: "u1", role: "user", content: [{ type: "text", text: "do it" }], source: { kind: "user" } },
    {
      id: "a1",
      role: "assistant",
      content: [
        { type: "text", text: "lead " + block([invoke("bash", [param("command", "pwd")])]) + " tail" },
        { type: "tool-call", id: "c1", name: "bash", arguments: "{}" },
      ],
      source: { kind: "model", provider: "yeta", model: "m" },
    },
  ]
  const r = sanitizeHistoryMessages(messages, parseOptions)
  assert.equal(r.changed, true)
  assert.equal(r.sanitizedMsgs, 1)
  assert.equal(r.sanitizedParts, 1)
  assert.equal(r.messages[0], messages[0])
  assert.equal(r.messages[1].id, "a1")
  assert.deepEqual(r.messages[1].source, messages[1].source)
  assert.equal(r.messages[1].content[1], messages[1].content[1])
  assert.equal(r.messages[1].content[0].text.includes("DSML"), false)
  assert.ok(r.messages[1].content[0].text.includes("[removed malformed bash call]"))
  // original is untouched
  assert.ok(messages[1].content[0].text.includes("DSML"))
})

test("plain history returns the same messages reference and no change", () => {
  const messages = [{ id: "a1", role: "assistant", content: [{ type: "text", text: "clean" }] }]
  const r = sanitizeHistoryMessages(messages, parseOptions)
  assert.equal(r.changed, false)
  assert.equal(r.messages, messages)
})

test("prepareOutgoingRequest returns original options identity when nothing changes", () => {
  const options = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    messages: [{ id: "a1", role: "assistant", content: [{ type: "text", text: "clean" }] }],
    tools: [],
  }
  const state = { sentKeys: new Set(), pendingSystemNudges: new Map() }
  const r = prepareOutgoingRequest(options, resolveConfig(), parseOptions, state)
  assert.equal(r.changed, false)
  assert.equal(r.options, options)
})

test("nudge is injected as transient system text and is send-once per message", () => {
  const unrecoverable = "broken \uFF5CDSML\uFF5C tool_calls garbage"
  const options = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    system: "base system",
    messages: [{ id: "a1", role: "assistant", content: [{ type: "text", text: unrecoverable }] }],
  }
  const config = resolveConfig()
  const state = { sentKeys: new Set(), pendingSystemNudges: new Map() }
  const r1 = prepareOutgoingRequest(options, config, parseOptions, state, () => {})
  assert.equal(r1.changed, true)
  assert.equal(r1.nudge, true)
  assert.ok(r1.options.system.startsWith("base system\n\n"))
  assert.ok(r1.options.system.includes("outer"))
  assert.equal(r1.options.messages, options.messages)
  // original object not mutated
  assert.equal(options.system, "base system")
  const r2 = prepareOutgoingRequest(options, config, parseOptions, state, () => {})
  assert.equal(r2.nudge, false)
  assert.equal(r2.options, options)
})

test("pending system wake correction is consumed on the next request", () => {
  const options = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    messages: [{ id: "a1", role: "assistant", content: [{ type: "text", text: "[removed malformed markup]" }] }],
  }
  const config = resolveConfig()
  const state = { sentKeys: new Set(), pendingSystemNudges: new Map([["s1", "correction text"]]) }
  const r = prepareOutgoingRequest(options, config, parseOptions, state)
  assert.equal(r.changed, true)
  assert.equal(r.nudge, true)
  assert.equal(r.options.system, "correction text")
  assert.equal(state.pendingSystemNudges.has("s1"), false)
  const r2 = prepareOutgoingRequest(options, config, parseOptions, state)
  assert.equal(r2.changed, false)
})

test("sanitize and nudge can be disabled independently", () => {
  const messages = [
    {
      id: "a1",
      role: "assistant",
      content: [{ type: "text", text: "lead " + block([invoke("bash", [param("command", "pwd")])]) }],
    },
  ]
  const options = { provider: "yeta", model: "m", sessionId: "s1", messages }
  const state = { sentKeys: new Set(), pendingSystemNudges: new Map() }
  const r = prepareOutgoingRequest(options, resolveConfig({ history: { sanitize: false } }), parseOptions, state)
  assert.equal(r.changed, false)
  assert.equal(r.options, options)
  const r2 = prepareOutgoingRequest(options, resolveConfig({ retry: { nudge: false } }), parseOptions, state)
  assert.equal(r2.changed, true)
  assert.equal(r2.options.messages[0].content[0].text.includes("DSML"), false)
})

test("attemptKey namespacing used by sent keys", () => {
  const state = { sentKeys: new Set([attemptKey("s1", "a1")]), pendingSystemNudges: new Map() }
  const options = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    messages: [{ id: "a1", role: "assistant", content: [{ type: "text", text: "broken \uFF5CDSML\uFF5C tool_calls garbage" }] }],
  }
  const r = prepareOutgoingRequest(options, resolveConfig(), parseOptions, state)
  assert.equal(r.nudge, false)
})
