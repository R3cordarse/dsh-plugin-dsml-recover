/**
 * DSML marker grammar — the single source of truth for every regex in this plugin.
 *
 * Ported unchanged from opencode-plugin-dsml-recover. See docs/PATTERNS.md for
 * the catalogue of variants this grammar accepts.
 */

/** U+FF5C full-width vertical bar, or an ASCII pipe. */
const BAR = "[\\uFF5C|]"

/**
 * A DSML marker: one or two bars, the word DSML, one or two bars, optional
 * whitespace. Accepts `｜DSML｜`, `｜｜DSML｜｜`, `|DSML|` and spaced mangled forms.
 */
export const MARKER = `(?:${BAR}{1,2}\\s*DSML\\s*${BAR}{1,2}\\s*)`

/** Outer block tag names. `calls` is the mangled truncation of `tool_calls`. */
export const BLOCK_TAG = "(?:tool_calls|function_calls|tool_call|calls)"

/** Every tag name that carries a marker, for dangling-marker cleanup. */
const ANY_TAG = "(?:tool_calls|function_calls|tool_call|calls|invoke|parameter)"

/** `<MARKERtool_calls …>` and friends. */
export const blockOpenRe = () => new RegExp(`<${MARKER}${BLOCK_TAG}\\s*>`, "giu")

/** `</MARKERtool_calls>` and friends, tolerant of an omitted closing marker. */
export const blockCloseRe = () => new RegExp(`</${MARKER}${BLOCK_TAG}\\s*>`, "giu")

/** `<MARKERinvoke name="x">` with flexible spacing and quote style. */
export const invokeOpenRe = () =>
  new RegExp(`<${MARKER}invoke\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?\\s*>`, "giu")

/** `</MARKERinvoke>`. */
export const invokeCloseRe = () => new RegExp(`</${MARKER}invoke\\s*>`, "giu")

/** `<MARKERparameter name="k" string="true">value</MARKERparameter>`. */
export const parameterRe = () =>
  new RegExp(
    `<${MARKER}parameter\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?` +
      `(?:\\s+string\\s*=\\s*["']?(true|false)["']?)?\\s*>` +
      `([\\s\\S]*?)</${MARKER}parameter\\s*>`,
    "giu",
  )

/**
 * Tolerant parameter scan used as a fallback when a well-formed parameterRe
 * value ran away into the next parameter (the vLLM #54686 mis-closed closer leak).
 */
export const parameterLooseRe = () =>
  new RegExp(
    `<${MARKER}parameter\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?` +
      `(?:\\s+string\\s*=\\s*["']?(true|false)["']?)?\\s*>` +
      `([\\s\\S]*?)` +
      `(?=</${MARKER}(?:parameter|invoke|${BLOCK_TAG})\\b` +
      `|<${MARKER}parameter\\b` +
      `|</${MARKER}>` +
      `|$)`,
    "giu",
  )

/**
 * A single orphan parameter element (no enclosing invoke), captured with its body
 * and either a proper or malformed closer, so the leaked value is removed too.
 */
export const orphanParameterRe = () =>
  new RegExp(
    `<${MARKER}parameter\\b[^>]*>` +
      `([\\s\\S]*?)` +
      `(?=</${MARKER}(?:parameter|invoke|${BLOCK_TAG})\\b` +
      `|<${MARKER}parameter\\b` +
      `|</${MARKER}>` +
      `|$)`,
    "giu",
  )

/** An orphan invoke with no block, captured with its body. */
export const orphanInvokeRe = () =>
  new RegExp(
    `<${MARKER}invoke\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?\\s*>` +
      `([\\s\\S]*?)` +
      `(?=</${MARKER}invoke\\b|<${MARKER}invoke\\b|</${MARKER}${BLOCK_TAG}\\s*>|$)`,
    "giu",
  )

/**
 * A wrapped tool call (V26): an orphan `<parameter name="X">` — marker optional —
 * whose body contains at least one complete inner parameter element.
 */
export const wrappedToolRe = () =>
  new RegExp(
    `<(?:${MARKER})?parameter\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?[^>]*>` +
      `(?=[\\s\\S]*?${MARKER}parameter\\b)` +
      `([\\s\\S]*?)` +
      `(?=</${MARKER}(?:invoke|${BLOCK_TAG})\\b|$)`,
    "giu",
  )

/**
 * A bare-value orphan parameter (V27): `<parameter name="X">VALUE</parameter>`
 * with no inner marker-tagged children, closed by a real `</parameter>` and
 * followed by an orphan invoke/block closer.
 *
 * Grammar captures `(name, value)`; the caller binds the value to a key via
 * `ParseOptions.resolveBareValueKey` because the key is not in the bytes.
 */
export const bareValueParameterRe = () =>
  new RegExp(
    `<(?:${MARKER})?parameter\\s+name\\s*=\\s*["']?([^"'\\s>]+)["']?[^>]*>` +
      `([\\s\\S]*?)` +
      `</(?:${MARKER})?parameter\\s*>` +
      `(?=[\\s\\S]*?</(?:${MARKER})?(?:invoke|${BLOCK_TAG})\\b|$)`,
    "giu",
  )

/** Any DSML-looking tag at all — used to strip fragments that never formed a full call. */
export const danglingMarkerRe = () =>
  new RegExp(`</?${MARKER}${ANY_TAG}(?:\\s+[^>\\n]*)?>?`, "giu")

/** The end-of-sentence sentinel and its degraded spellings. */
export const endOfSentenceRe = () =>
  new RegExp(`<${BAR}{1,2}\\s*end[\\u2581_\\s]?of[\\u2581_\\s]?sentence\\s*${BAR}{1,2}>`, "giu")

/**
 * Cheap pre-check: skip the whole pipeline when the text cannot contain DSML.
 */
export const looksLikeDsml = (text) => /DSML|end[\u2581_]of[\u2581_]sentence/i.test(text)
