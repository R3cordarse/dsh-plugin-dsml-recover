import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { parseDsml, stripRanges } from "../src/parse.js"
import { rewriteDsmlStream } from "../src/stream.js"

const raw = JSON.parse(
  readFileSync(new URL("./golden/db-messages.json", import.meta.url), "utf8"),
)

function splitDeltas(text, size) {
  const parts = []
  for (let i = 0; i < text.length; i += size) parts.push(text.slice(i, i + size))
  return parts
}

async function runStream(body) {
  const deltas = splitDeltas(body, 7)
  const src = (async function* () {
    yield { type: "block-start", index: 0, blockType: "text" }
    for (const delta of deltas) yield { type: "text-delta", index: 0, text: delta }
    yield { type: "block-end", index: 0, block: { type: "text", text: body } }
    yield { type: "finish", reason: { kind: "stop" } }
  })()
  const events = []
  for await (const event of rewriteDsmlStream(src)) events.push(event)
  return events
}

test("golden fixtures load with DSML content", () => {
  assert.equal(raw.length, 9)
  for (const m of raw) assert.match(m.text, /DSML/)
})

for (const m of raw) {
  test(`golden seq ${m.seq}: stream preserves text, recovers calls, flips finish`, async () => {
    const parsed = parseDsml(m.text)
    const events = await runStream(m.text)
    const textOut = events
      .filter((e) => e.type === "text-delta")
      .map((e) => e.text)
      .join("")
    const calls = events
      .filter((e) => e.type === "block-end" && e.block?.type === "tool-call")
      .map((e) => e.block)
    const finish = events.find((e) => e.type === "finish")

    const inputWords = m.text.replace(/<[^>]*>/g, " ").split(/\s+/).filter(Boolean)
    const haystacks = [textOut, JSON.stringify(calls)].map((h) => h.replace(/["\\]/g, ""))
    for (const word of inputWords) {
      if (word.length > 20) continue
      const bare = word.replace(/["\\]/g, "")
      assert.ok(haystacks.some((h) => h.includes(bare)), `missing word ${JSON.stringify(bare)}`)
    }
    assert.equal(calls.length, parsed.calls.length)
    if (parsed.calls.length > 0) assert.equal(finish.reason.kind, "tool-calls")
    else assert.equal(finish.reason.kind, "stop")
    assert.equal(/DSML/.test(stripRanges(m.text, parsed.ranges)), false)
  })
}

test("golden seq 5608 wrapped edit call", () => {
  const m = raw.find((x) => x.seq === 5608)
  const parsed = parseDsml(m.text)
  assert.ok(parsed.calls.length > 0)
  assert.equal(parsed.calls[0].name, "edit")
  assert.ok("newString" in parsed.calls[0].arguments)
})
