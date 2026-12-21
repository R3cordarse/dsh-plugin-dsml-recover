/**
 * Recovery-failure nudge and loop-breaker wake text. Model-facing text contains
 * no live DSML token.
 * Ported unchanged from opencode-plugin-dsml-recover.
 */

export function recoveryNudge(toolHint) {
  const target = toolHint ? ` (${toolHint})` : ""
  return [
    `Your last tool call${target} arrived malformed and was not executed.`,
    "Re-issue it exactly once, using the correct format: a complete outer",
    "tool_calls block layer wrapping one invoke element per call, with each",
    "parameter element inside its invoke element. Do not emit bare parameter",
    "elements and do not omit the outer block layer.",
  ].join(" ")
}

export function loopNudge() {
  return [
    "Your previous reply repeated the same sentence many times instead of",
    "taking an action, so nothing moved forward. Do not narrate what you are",
    "about to do. Choose the single most useful concrete action for the current",
    "task and emit it now as one tool call.",
  ].join(" ")
}

export function containsLiveMarker(text) {
  return /[\uFF5C|]\s*DSML\s*[\uFF5C|]/i.test(text)
}
