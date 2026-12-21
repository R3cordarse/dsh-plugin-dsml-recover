import { test } from "node:test"
import assert from "node:assert/strict"
import { DsmlStreamChunkRewriter, rewriteDsmlStream } from "../src/stream.js"
import { BAR, block, closeTag, invoke, marker, param, tag, text } from "./fixtures.js"

function source(deltas, finishKind = "stop") {
  return (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" }
    for (const delta of deltas) yield { type: "text-delta", index: 0, text: delta }
    yield { type: "block-end", index: 0, block: { type: "text", text: deltas.join("") } }
    yield { type: "finish", reason: { kind: finishKind } }
  })()
}

async function run(deltas, finishKind = "stop", options = {}) {
  const events = []
  for await (const event of rewriteDsmlStream(source(deltas, finishKind), options)) events.push(event)
  return events
}

const streamedText = (events) =>
  events
    .filter((e) => e.type === "text-delta")
    .map((e) => e.text)
    .join("")

const toolCalls = (events) =>
  events
    .filter((e) => e.type === "block-end" && e.block?.type === "tool-call")
    .map((e) => e.block)

const finishOf = (events) => events.find((e) => e.type === "finish")

test("stream-text-passthrough keeps text and finish", async () => {
  const events = await run(["Hello, ", "world!"])
  assert.equal(streamedText(events), "Hello, world!")
  assert.equal(toolCalls(events).length, 0)
  assert.equal(finishOf(events).reason.kind, "stop")
  const blockEnd = events.find((e) => e.type === "block-end" && e.block?.type === "text")
  assert.equal(blockEnd.block.text, "Hello, world!")
})

test("stream-v2-recovered doubled bars split per token", async () => {
  const doubles = marker(BAR, 2)
  const deltas = [
    "<", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, "tool", "_c", "alls", ">",
    "<", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, 'invoke name="bash">',
    "<", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, 'parameter name="command" string="true">ls -la',
    "</", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, "parameter>",
    "</", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, "invoke>",
    "</", `${BAR}${BAR}`, "DS", "ML", `${BAR}${BAR}`, "tool_calls>",
  ]
  assert.equal(doubles.includes("DSML"), true)
  const events = await run(deltas)
  const calls = toolCalls(events)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "bash")
  assert.deepEqual(JSON.parse(calls[0].arguments), { command: "ls -la" })
  assert.equal(streamedText(events), "")
  assert.equal(streamedText(events).includes("DSML"), false)
  assert.equal(finishOf(events).reason.kind, "tool-calls")
  assert.equal(events.some((e) => e.type === "block-end" && e.block?.type === "text" && e.block.text.includes("DSML")), false)
})

test("stream-finish-rewrite and untouched", async () => {
  const recovered = await run([block([invoke("bash", [param("command", "pwd")])])])
  assert.equal(finishOf(recovered).reason.kind, "tool-calls")
  const plain = await run(["no tools here"])
  assert.equal(finishOf(plain).reason.kind, "stop")
})

test("unclosed outer block with complete invoke recovers", async () => {
  const events = await run([tag("tool_calls"), invoke("bash", [param("command", "pwd")])])
  assert.equal(toolCalls(events).length, 1)
  assert.equal(finishOf(events).reason.kind, "tool-calls")
})

test("truncated invoke redacts instead of leaking", async () => {
  const events = await run([tag("tool_calls"), tag("invoke", 'name="bash"'), param("command", "pwd")])
  assert.equal(toolCalls(events).length, 0)
  assert.equal(streamedText(events).includes("DSML"), false)
  assert.equal(streamedText(events).includes("[removed malformed markup]"), true)
  assert.equal(finishOf(events).reason.kind, "stop")
})

test("empty invoke fallback", async () => {
  const events = await run([block([tag("invoke", 'name="x"')])])
  assert.equal(toolCalls(events).length, 0)
  assert.equal(finishOf(events).reason.kind, "stop")
})

test("stream-surrounding and orphan invoke", async () => {
  const events = await run(["a ", block([invoke("bash", [param("command", "pwd")])]), " b"])
  assert.equal(toolCalls(events).length, 1)
  assert.equal(streamedText(events), "a  b")
  const orphan = await run(["pre ", invoke("edit", [param("path", "Main.kt")]), " post"])
  assert.equal(toolCalls(orphan).length, 1)
  assert.equal(toolCalls(orphan)[0].name, "edit")
})

test("synthetic call chunks in order and block-end authoritative", async () => {
  const events = await run([block([invoke("a", [param("x", "1")])])])
  const tool = events.filter((e) => e.index >= 1_000_000)
  assert.deepEqual(tool.map((e) => e.type), ["block-start", "tool-call-delta", "block-end"])
  assert.equal(tool[0].blockType, "tool-call")
  assert.equal(tool[1].name, "a")
  assert.equal(tool[1].argumentsDelta, JSON.stringify({ x: "1" }))
  assert.equal(tool[2].block.name, "a")
  const textEnd = events.find((e) => e.type === "block-end" && e.index === 0)
  assert.equal(textEnd.block.text, "")
})

test("stream-buffer-cap redacts runt in realistic chunks", async () => {
  const huge = tag("tool_calls") + "x".repeat(70 * 1024)
  const events = await run([huge])
  assert.equal(toolCalls(events).length, 0)
  assert.equal(streamedText(events).includes("DSML"), false)

  const huge2 = tag("tool_calls") + tag("invoke", 'name="big"') + "x".repeat(70 * 1024)
  for (const size of [4096, 900, 300]) {
    const chunks = []
    for (let i = 0; i < huge2.length; i += size) chunks.push(huge2.slice(i, i + size))
    const ev = await run(chunks)
    assert.equal(toolCalls(ev).length, 0)
    const out = streamedText(ev)
    assert.equal(out.includes("DSML"), false)
    assert.equal(out.includes(BAR), false)
  }
})

test("eager-open guard holds block opener past eager window", async () => {
  const mangled = tag("tool_calls") + "\n" + tag("invoke", 'name="edit"') + "\n" + "y".repeat(8 * 1024)
  const chunks = []
  for (let i = 0; i < mangled.length; i += 250) chunks.push(mangled.slice(i, i + 250))
  const events = await run(chunks)
  const out = streamedText(events)
  assert.equal(toolCalls(events).length, 0)
  assert.equal(out.includes(BAR), false)
  assert.equal(out.includes("DSML"), false)
})

test("eager-stop flushes prose candidate early", async () => {
  const events = await run(['<parameter name="oops"> just prose, no structure here'])
  assert.equal(toolCalls(events).length, 0)
  assert.equal(streamedText(events), '<parameter name="oops"> just prose, no structure here')
  assert.equal(finishOf(events).reason.kind, "stop")
})

test("transition flushes held text before reasoning", async () => {
  const events = []
  const src = (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" }
    yield { type: "text-delta", index: 0, text: "hello " }
    yield { type: "block-start", index: 1, blockType: "reasoning" }
    yield { type: "reasoning-delta", index: 1, text: "thinking" }
    yield { type: "block-end", index: 1, block: { type: "reasoning", text: "thinking" } }
    yield { type: "block-end", index: 0, block: { type: "text", text: "hello " } }
    yield { type: "finish", reason: { kind: "stop" } }
  })()
  for await (const event of rewriteDsmlStream(src)) events.push(event)
  const order = events.map((e) => e.type)
  const reasoningStart = events.findIndex((e) => e.type === "block-start" && e.blockType === "reasoning")
  assert.ok(order.indexOf("text-delta") < reasoningStart)
  assert.equal(streamedText(events), "hello ")
})

test("settled stats reported once", async () => {
  const seen = []
  const events = await run([block([invoke("bash", [param("command", "pwd")])])], "stop", {
    onSettled: (s) => seen.push(s),
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].calls, 1)
  assert.equal(seen[0].sawCandidate, true)
  assert.equal(seen[0].redacted, false)
  const seen2 = []
  await run(["plain text here"], "stop", { onSettled: (s) => seen2.push(s) })
  assert.deepEqual(seen2[0], { calls: 0, sawCandidate: false, redacted: false, looping: false })
})

test("loopGuard collapses degenerate repetitions and flags looping", async () => {
  const filler = Array.from({ length: 60 }, () => "Let me do it.").join("\n")
  const seen = []
  const events = await run([filler], "stop", { loopGuard: true, onSettled: (s) => seen.push(s) })
  assert.equal(seen[0].looping, true)
  assert.equal(streamedText(events).includes("loop suppressed"), true)
  assert.equal(streamedText(events).includes("repeated 60×"), true)
  const off = await run([filler], "stop", { loopGuard: false })
  assert.equal(streamedText(off), filler)
})

test("bare-value rescue uses per-request schema resolver", async () => {
  const leak = `<parameter name="read">/etc/hosts</parameter>\n</invoke>\n${closeTag("calls")}`
  const events = await run([leak], "stop", {
    resolveBareValueKey: (name) => (name === "read" ? "filePath" : undefined),
  })
  const calls = toolCalls(events)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].name, "read")
  assert.deepEqual(JSON.parse(calls[0].arguments), { filePath: "/etc/hosts" })
})

test("rewriter is reusable and reads chunk sequence", () => {
  const r = new DsmlStreamChunkRewriter()
  const out = [
    ...r.push({ type: "block-start", index: 0, blockType: "text" }),
    ...r.push({ type: "text-delta", index: 0, text: "plain" }),
    ...r.push({ type: "block-end", index: 0, block: { type: "text", text: "plain" } }),
    ...r.push({ type: "finish", reason: { kind: "stop" } }),
    ...r.flush(),
  ]
  assert.equal(out.filter((e) => e.type === "text-delta").map((e) => e.text).join(""), "plain")
  assert.equal(r.recoveredCalls, false)
})
