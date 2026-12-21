# DSH port test matrix

Commands: `node --test test/*.test.js` (63 tests, all passing on Node 26.7.0).

| Area | File | Coverage |
|---|---|---|
| Parser variants | `test/parse.test.js` | V1–V27: complete blocks, doubled/ASCII markers, mangled block tags, orphan invoke/parameter, mis-closed closer, runaway/undeclared/empty names, unclosed/truncated, surrounding/multiple, fences, EOS, entities, multiline, JSON params, raw JSON body, wrapped tool, bare-value rescue (§22), reject arms |
| Streaming rewriter | `test/stream.test.js` | Plain pass-through, per-token recovery, finish rewrite, unclosed invocation, redaction runt, buffer cap under realistic chunking, eager-open guard, eager-stop, block transitions, synthetic block ordering, settled stats, loopGuard, per-request bare-value resolver |
| Request shaping | `test/request.test.js` | History sanitize + note + identity preservation, unchanged request identity, system nudge send-once, pending wake correction, per-layer switches |
| Config / fallback / loop | `test/config.test.js` | Defaults, granular switches, provider wildcard/scope, DSH ToolSchema bare-value keys, prompt guards, retry decisions, system nudge keys, turn ids, stalled-step parity helper, loop detection/collapse |
| Golden real-world leaks | `test/golden.test.js` | 9 synthetic byte-faithful DB leak fixtures through parser + stream rewriter |
| Plugin wiring | `test/plugin.test.js` | `apply` registration, history sanitize through re-entrant request, live call recovery, provider scope, turn-stopping wake send-once, system/user channels |
