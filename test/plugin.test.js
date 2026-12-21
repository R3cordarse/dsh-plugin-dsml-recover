import { test } from "node:test"
import assert from "node:assert/strict"
import { apply, inject } from "../src/index.js"
import { block, invoke, param, tag } from "./fixtures.js"

function createFakeCtx(adapterChunks) {
  const listeners = new Map()
  const seenOptions = []
  const ctx = {
    logger: () => ({ info() {}, warn() {}, error() {} }),
    on(name, fn) {
      listeners.set(name, fn)
      return () => listeners.delete(name)
    },
    llm: {
      stream(options) {
        seenOptions.push(options)
        const listener = listeners.get("llm/stream")
        const next = () => {
          const chunks = typeof adapterChunks === "function" ? adapterChunks(options) : adapterChunks
          return (async function* () {
            for (const c of chunks) yield c
          })()
        }
        return listener ? listener(options, next) : next()
      },
    },
  }
  return { ctx, listeners, seenOptions }
}

async function collect(iterable) {
  const out = []
  for await (const item of iterable) out.push(item)
  return out
}

function plainStream(deltas, finishKind = "stop") {
  return [
    { type: "block-start", index: 0, blockType: "text" },
    ...deltas.map((text) => ({ type: "text-delta", index: 0, text })),
    { type: "block-end", index: 0, block: { type: "text", text: deltas.join("") } },
    { type: "finish", reason: { kind: finishKind } },
  ]
}

test("apply wires llm/stream: sanitizes history and recovers live calls", async () => {
  const leakedHistory = "old " + block([invoke("shell", [param("command", "pwd")])])
  const liveLeak = block([invoke("bash", [param("command", "ls")])])
  const { ctx, seenOptions } = createFakeCtx(plainStream([liveLeak]))
  apply(ctx, { providers: ["yeta"] })
  // Invoke through ctx.llm.stream so re-entrant request shaping works.
  const options = {
    provider: "yeta",
    model: "deepseek",
    sessionId: "s1",
    messages: [
      { id: "u1", role: "user", content: [{ type: "text", text: "hi" }], source: { kind: "user" } },
      { id: "a1", role: "assistant", content: [{ type: "text", text: leakedHistory }], source: { kind: "model", provider: "yeta", model: "deepseek" } },
    ],
    tools: [
      {
        name: "bash",
        description: "",
        parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      },
    ],
  }
  const events = await collect(ctx.llm.stream(options))
  // The adapter (innermost next) saw sanitized history, not raw DSML.
  const adapterOptions = seenOptions[seenOptions.length - 1]
  assert.notEqual(adapterOptions, options)
  assert.equal(adapterOptions.messages[1].content[0].text.includes("DSML"), false)
  assert.ok(adapterOptions.messages[1].content[0].text.includes("[removed malformed shell call]"))
  // The live response got its leaked call converted.
  const calls = events.filter((e) => e.type === "block-end" && e.block?.type === "tool-call")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].block.name, "bash")
  const finish = events.find((e) => e.type === "finish")
  assert.equal(finish.reason.kind, "tool-calls")
})

test("plugin declares the DSH llm service injection", () => {
  assert.deepEqual(inject, ["llm"])
})

test("provider out of scope passes through untouched", async () => {
  const liveLeak = block([invoke("bash", [param("command", "ls")])])
  const { ctx } = createFakeCtx(plainStream([liveLeak]))
  apply(ctx, { providers: ["yeta"] })
  const options = {
    provider: "other",
    model: "m",
    messages: [],
  }
  const events = await collect(ctx.llm.stream(options))
  assert.equal(events.some((e) => e.type === "block-end" && e.block?.type === "tool-call"), false)
  assert.equal(events.find((e) => e.type === "finish").reason.kind, "stop")
})

test("auxiliary calls with an explicit purpose pass through untouched", async () => {
  const liveLeak = block([invoke("bash", [param("command", "ls")])])
  const { ctx } = createFakeCtx(plainStream([liveLeak]))
  apply(ctx, { providers: ["yeta"] })
  const events = await collect(
    ctx.llm.stream({
      provider: "yeta",
      model: "m",
      purpose: "session-title",
      sessionId: "s1",
      messages: [
        { id: "a1", role: "assistant", content: [{ type: "text", text: liveLeak }] },
      ],
    }),
  )
  assert.equal(events.some((e) => e.type === "block-end" && e.block?.type === "tool-call"), false)
  assert.equal(events.find((e) => e.type === "finish").reason.kind, "stop")
})

test("redacted response wakes via agent/turn-stopping, send-once, system channel pending nudge", async () => {
  const redactedBody = tag("tool_calls") + tag("invoke", 'name="bash"') + param("command", "pwd")
  const { ctx, listeners, seenOptions } = createFakeCtx(plainStream([redactedBody]))
  apply(ctx, { providers: ["yeta"] })
  const options = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    messages: [
      { id: "u1", role: "user", content: [{ type: "text", text: "run" }], source: { kind: "user" } },
    ],
  }
  const events = await collect(ctx.llm.stream(options))
  assert.equal(events.some((e) => e.type === "text-delta" && e.text.includes("[removed malformed markup]")), true)

  const wakeups = []
  const agent = {
    id: "s1",
    session: {
      id: "s1",
      deriveMessages: () => [
        { id: "a1", role: "assistant", content: [{ type: "text", text: "[removed malformed markup]" }] },
      ],
    },
    followup(message) {
      wakeups.push(message)
    },
  }
  const stopping = listeners.get("agent/turn-stopping")
  await stopping({ agent })
  assert.equal(wakeups.length, 1)
  assert.equal(wakeups[0].role, "user")
  assert.ok(wakeups[0].content[0].text.length < 60)
  // Same last assistant message is not woken twice.
  await stopping({ agent })
  assert.equal(wakeups.length, 1)

  // The wake ping entered the session; the next request gets the correction
  // transiently as system text.
  const nextOptions = {
    provider: "yeta",
    model: "m",
    sessionId: "s1",
    messages: [
      { id: "u2", role: "user", content: [{ type: "text", text: wakeups[0].content[0].text }], source: { kind: "user" } },
      { id: "a1", role: "assistant", content: [{ type: "text", text: "[removed malformed markup]" }], source: { kind: "model", provider: "yeta", model: "m" } },
    ],
  }
  seenOptions.length = 0
  const events2 = await collect(ctx.llm.stream(nextOptions))
  assert.ok(events2.length > 0)
  const adapterOptions = seenOptions[seenOptions.length - 1]
  assert.ok(adapterOptions.system.includes("outer"))
})

test("user channel wake carries the full correction as a synthetic user message", async () => {
  const redactedBody = tag("tool_calls") + tag("invoke", 'name="bash"') + param("command", "pwd")
  const { ctx, listeners } = createFakeCtx(plainStream([redactedBody]))
  apply(ctx, { providers: ["yeta"], retry: { channel: "user" } })
  await collect(
    ctx.llm.stream({
      provider: "yeta",
      model: "m",
      sessionId: "s1",
      messages: [],
    }),
  )
  const wakeups = []
  const agent = {
    id: "s1",
    session: {
      id: "s1",
      deriveMessages: () => [
        { id: "a1", role: "assistant", content: [{ type: "text", text: "[removed malformed markup]" }] },
      ],
    },
    followup(message) {
      wakeups.push(message)
    },
  }
  await listeners.get("agent/turn-stopping")({ agent })
  assert.equal(wakeups.length, 1)
  assert.ok(wakeups[0].content[0].text.includes("outer"))
})
