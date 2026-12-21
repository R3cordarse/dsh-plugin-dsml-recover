import { test } from "node:test"
import assert from "node:assert/strict"
import { parseDsml, stripRanges } from "../src/parse.js"
import { BAR, block, closeTag, eos, invoke, marker, markerAscii, markerDoubled, param, tag, text } from "./fixtures.js"

const one = (result) => {
  assert.equal(result.calls.length, 1)
  return result.calls[0]
}

test("v1-canonical", () => {
  const src = text("before ", block([invoke("bash", [param("command", "ls -la")])]), " after")
  const r = parseDsml(src)
  assert.equal(one(r).name, "bash")
  assert.deepEqual(one(r).arguments, { command: "ls -la" })
  assert.equal(r.ranges.length, 1)
  assert.equal(stripRanges(src, r.ranges), "before  after")
})

test("v2-doubled-bars", () => {
  const m = markerDoubled()
  const r = parseDsml(block([invoke("bash", [param("command", "pwd", { m })], { m })], { m }))
  assert.equal(one(r).name, "bash")
})

test("v3-ascii-pipes", () => {
  const m = markerAscii()
  const r = parseDsml(block([invoke("bash", [param("command", "pwd", { m })], { m })], { m }))
  assert.equal(one(r).name, "bash")
})

test("v4-marker-space", () => {
  const open = `<${marker()} calls>`
  const close = `</${marker()} calls>`
  const src = open + invoke("bash", [param("command", "pwd")]) + close
  const r = parseDsml(src)
  assert.equal(one(r).name, "bash")
  assert.equal(stripRanges(src, r.ranges), "")
})

test("v5-v8 block tag variants", () => {
  for (const kind of ["calls", "tool_call", "function_calls"]) {
    const r = parseDsml(block([invoke("bash", [param("command", "pwd")])], { kind }))
    assert.equal(one(r).name, "bash")
  }
  const src = `${tag("tool_calls")}<${marker()}invoke name = "bash">${param("command", "pwd")}${closeTag("invoke")}${closeTag("tool_calls")}`
  assert.equal(one(parseDsml(src)).name, "bash")
})

test("v9-orphan-invoke", () => {
  const src = text("prose ", invoke("edit", [param("path", "Main.kt")]), " tail")
  const r = parseDsml(src)
  assert.equal(one(r).name, "edit")
  assert.equal(stripRanges(src, r.ranges), "prose  tail")
})

test("v10-orphan-parameter stripped, no call", () => {
  const src = text("x ", tag("parameter", 'name="edit" string="true"'), "body", closeTag("parameter"), " y")
  const r = parseDsml(src)
  assert.equal(r.calls.length, 0)
  assert.equal(stripRanges(src, r.ranges), "x  y")
})

test("v11-misspelled closer does not swallow next parameter", () => {
  const a = `<${marker()}parameter name="alpha" string="true">first</${marker()}>`
  const b = param("beta", "second")
  const r = parseDsml(block([invoke("record_item", [a, b])]))
  assert.deepEqual(one(r).arguments, { beta: "second" })
})

test("v12-v14 runaway, undeclared, empty name", () => {
  const runaway = parseDsml(text("x ", tag("invoke", 'name="record_item {"'), "\ncategory: Dexes</plan>"))
  assert.equal(runaway.calls.length, 0)
  assert.ok(runaway.ranges.length > 0)
  assert.equal(one(parseDsml(block([invoke("totally_made_up", [param("x", "y")])]))).name, "totally_made_up")
  assert.equal(parseDsml(block([invoke("", [param("x", "y")])])).calls.length, 0)
})

test("v15-v16 unclosed and truncated", () => {
  const open = tag("tool_calls")
  const unclosed = text("p ", open, invoke("bash", [param("command", "pwd")]), " trailing")
  assert.equal(one(parseDsml(unclosed)).name, "bash")
  assert.equal(stripRanges(unclosed, parseDsml(unclosed).ranges), "p")
  const truncated = text(open, invoke("a", [param("x", "1")]), tag("invoke", 'name="b"'), param("y", "2"))
  assert.deepEqual(parseDsml(truncated).calls.map((c) => c.name), ["a"])
})

test("v18-v21 surrounding, multiple, fence, eos", () => {
  const surrounding = text("hello ", block([invoke("bash", [param("command", "pwd")])]), " world")
  assert.equal(stripRanges(surrounding, parseDsml(surrounding).ranges), "hello  world")
  const multiple = text(
    block([invoke("a", [param("x", "1")]), invoke("b", [param("y", "2")])]),
    " mid ",
    block([invoke("c", [param("z", "3")]), invoke("d", [param("w", "4")])]),
  )
  assert.deepEqual(parseDsml(multiple).calls.map((c) => c.name), ["a", "b", "c", "d"])
  const fenced = text("```\n", block([invoke("bash", [param("command", "rm -rf /")])]), "\n```")
  assert.equal(parseDsml(fenced).calls.length, 0)
  assert.equal(parseDsml(fenced).ranges.length, 0)
  const withEos = text(block([invoke("a", [param("x", "1")])]), eos())
  assert.equal(one(parseDsml(withEos)).name, "a")
  assert.equal(stripRanges(withEos, parseDsml(withEos).ranges), "")
})

test("v22-v25 entities, multiline, json, raw json body", () => {
  const r22 = parseDsml(block([invoke("bash", [param("command", "a &amp; b &quot;q&quot;")])]))
  assert.deepEqual(one(r22).arguments, { command: 'a & b "q"' })
  const r23 = parseDsml(block([invoke("edit", [param("content", "\nline1\n  line2\n")])]))
  assert.deepEqual(one(r23).arguments, { content: "line1\n  line2" })
  const r24 = parseDsml(block([invoke("q", [param("questions", '[{"a":1}]', { json: true })])]))
  assert.deepEqual(one(r24).arguments, { questions: [{ a: 1 }] })
  const r25 = parseDsml(`${tag("tool_calls")}<${marker()}invoke name="q">{"questions":[1,2]}${closeTag("invoke")}${closeTag("tool_calls")}`)
  assert.deepEqual(one(r25).arguments, { questions: [1, 2] })
})

test("v26 wrapped tool shapes", () => {
  const src = text(
    "prose ",
    `<parameter name="edit">`,
    param("newString", "a"),
    param("oldString", "b"),
    param("path", "f.kt"),
    `${closeTag("invoke")}`,
  )
  const r = parseDsml(src)
  assert.equal(one(r).name, "edit")
  assert.deepEqual(one(r).arguments, { newString: "a", oldString: "b", path: "f.kt" })
  assert.equal(stripRanges(src, r.ranges), "prose")
  const m = marker()
  const marked = parseDsml(text(`<${m}parameter name="shell">`, param("command", "pwd"), `</${m}invoke>`))
  assert.equal(one(marked).name, "shell")
  const prose = parseDsml("the <parameter> element holds a value")
  assert.equal(prose.calls.length, 0)
  assert.equal(prose.ranges.length, 0)
  const incomplete = parseDsml(text(`<parameter name="edit">`, tag("parameter", 'name="newString" string="true"'), "half-written"))
  assert.equal(incomplete.calls.length, 0)
})

test("§22 bare-value orphan rescue", () => {
  const realLeak = text(
    `<parameter name="shell">`,
    "cd /path/to/my-project && .venv/bin/python -m pytest ",
    "tests/test_deploy_scripts.py::test_archive_excludes_secrets_and_state -q 2>&1 | tail -18",
    `</parameter>`,
    "\n</invoke>\n",
    closeTag("calls"),
  )
  const r = parseDsml(realLeak, { resolveBareValueKey: (n) => (n === "shell" ? "command" : undefined) })
  assert.equal(one(r).name, "shell")
  assert.deepEqual(one(r).arguments, {
    command:
      "cd /path/to/my-project && .venv/bin/python -m pytest " +
      "tests/test_deploy_scripts.py::test_archive_excludes_secrets_and_state -q 2>&1 | tail -18",
  })
  assert.equal(stripRanges(realLeak, r.ranges), "")
  const declined = parseDsml(realLeak)
  assert.equal(declined.calls.length, 0)
  const shapeB = parseDsml(`<parameter name="path">x</parameter>\n</invoke>`, { resolveBareValueKey: (n) => (n === "path" ? "path" : undefined) })
  assert.equal(shapeB.calls.length, 0)
})

test("code fences and reject arms", () => {
  const fenced = parseDsml("```\n" + block([invoke("bash", [param("command", "pwd")])]) + "\n```")
  assert.equal(fenced.calls.length, 0)
  assert.equal(fenced.ranges.length, 0)
  const plain = parseDsml("hello world")
  assert.deepEqual(plain, { calls: [], ranges: [] })
  const emptyArgs = parseDsml(block([tag("invoke", 'name="bash"')]))
  assert.equal(emptyArgs.calls.length, 0)
})

test("stripRangesWithNote / redactionNote", async () => {
  const { stripRangesWithNote, redactionNote } = await import("../src/parse.js")
  assert.equal(stripRangesWithNote("a <b>c", [{ start: 2, end: 7 }], "[removed malformed edit call]"), "a [removed malformed edit call]")
  assert.equal(stripRangesWithNote("a <b>c", [{ start: 2, end: 5 }]), "a [malformed tool call removed]c")
  assert.equal(redactionNote(["edit"]), "[removed malformed edit call]")
  assert.equal(redactionNote([]), "[removed malformed markup]")
  assert.equal(redactionNote(["edit", "shell", "read", "x"]), "[removed malformed edit,shell,read call]")
})
