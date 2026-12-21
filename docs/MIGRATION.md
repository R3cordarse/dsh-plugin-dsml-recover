# OpenCode → DSH migration map

Source: `opencode-plugin-dsml-recover` v1.2.0 (OpenCode V2 API).
Target: DeepSeek Harness 0.3.0-alpha.1 Host bundle.

## Seams

| OpenCode original | DSH replacement |
|---|---|
| `ctx.aisdk.hook("language")` + AI SDK `LanguageModelV3` stream middleware | `ctx.on("llm/stream", ...)` wrapping the provider-neutral `AsyncIterable<StreamChunk>` |
| `ctx.session.hook("http.response")` SSE rewriter | same `llm/stream` chunk path (`StreamChunk` text-delta / block-end) |
| `ctx.session.hook("http.request")` wire probe | request line in `llm/stream` (`options.tools` is the actual request tool array) |
| `ctx.session.hook("context")` history sanitize + system nudge | request copy in `llm/stream`: sanitized `messages` + transient `system` text |
| `ctx.session.hook("context")` live tool schemas | `GenerateOptions.tools` (`ToolSchema.parameters`) per request |
| `ctx.session.hook("...")` synthetic user turn | `agent.followup(createUserMessage(...))` from `agent/turn-stopping` |
| `session.step.ended {finish:"stop"}` wake trigger | `agent/turn-stopping` serial event |
| `ctx.storage` send-once flags | plugin-memory `Set` (`dsml/resume/<session>/<message>`) |

## Request sanitization detail

DSH's loop builds an immutable, deep-frozen `GenerateOptions` request and documents
that `llm/stream` listeners read it. To sanitize replayed history without touching the
session log, the plugin creates a shallow copy with a fresh `messages` array (and
`system` when a nudge is attached), marks that request object, and re-dispatches it
through `ctx.llm.stream`. The re-entered listener sees the marker and calls `next()`,
so the rest of the waterfall receives the sanitized request exactly once. Unchanged
requests call the original `next()` and keep the exact original object.

## Live response detail

Recovered calls are emitted as canonical DSH blocks:

```text
block-start { index, blockType: "tool-call" }
tool-call-delta { index, id, name, argumentsDelta }
block-end { index, block: { type: "tool-call", id, name, arguments } }
```

Synthetic block indexes start at 1,000,000 to avoid native indexes. DSH's text
`block-end` carries the complete text block, so it is rewritten to the transformed
emitted text; the DSH `BlockAssembler` then produces the same text and tool-call blocks
the streaming deltas showed.

## Preserved behavior

- Same grammar (`src/grammar.js`), parser (`src/parse.js`), bare-value rescue, entity
  decoding, code-fence guard, loop guard (`src/loopguard.js`) and prompt text.
- Same config namespaces and defaults except `providers` defaulting to `["*"]`.
- Pass-through invariant: plain text is emitted byte-for-byte unchanged and the
  original request object is reused when nothing needs sanitizing/nudging.
- History never synthesizes calls; recovered live calls flip `stop` to `tool-calls`.
- Send-once correction and wake per assistant message; pure loop gets `loopNudge()`,
  marker/redaction gets `recoveryNudge()`.

## Known differences

- Send-once state is in memory rather than a durable storage service, so it resets on
  plugin reload.
- There is no OpenCode-style separate `http.response` SSE transport; all providers go
  through DSH's `llm/stream`.
- The wake listener treats an assistant message containing a `tool-call` block as
  already active (matching OpenCode's `finish !== "stop"` guard).
- Requests carrying an explicit `purpose` (session-title, compaction, and other
  auxiliary model calls) pass through untouched; primary agent-loop requests have
  no purpose.
