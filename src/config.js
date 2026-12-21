/**
 * Plugin configuration, ported from opencode-plugin-dsml-recover.
 *
 * Namespaces match the four features in the README: `parse`, `history`,
 * `responseFix`, `retry`. Top level holds only general settings.
 *
 * DSH migration note: `providers` defaults to ["*"] (every provider) because
 * DSH provider routes are user-configured; an empty list still disables the
 * plugin, and an explicit list restricts it to those exact provider IDs.
 */

/**
 * OpenCode's static fallback for bare-value rescue. Kept for compatibility;
 * DSH's live tool schemas supply the primary map on every request.
 */
const DEFAULT_BARE_VALUE_KEYS = {
  shell: "command",
  websearch: "query",
}

export function resolveConfig(input = {}) {
  const parse = input.parse ?? {}
  const history = input.history ?? {}
  const responseFix = input.responseFix ?? {}
  const retry = input.retry ?? {}
  return {
    providers: input.providers ?? ["*"],
    orphanInvoke: parse.orphanInvoke ?? true,
    looseParameters: parse.looseParameters ?? true,
    rawJsonBody: parse.rawJsonBody ?? true,
    wrappedTool: parse.wrappedTool ?? true,
    bareValueTool: parse.bareValueTool ?? true,
    bareValueKeys: { ...DEFAULT_BARE_VALUE_KEYS, ...(parse.bareValueKeys ?? {}) },
    bufferLimit: responseFix.bufferLimit ?? 64 * 1024,
    responseFixEnabled: responseFix.enabled ?? true,
    sanitizeEnabled: history.sanitize ?? true,
    retryEnabled: retry.enabled ?? true,
    retryNudgeEnabled: retry.nudge ?? true,
    retryChannel: retry.channel ?? "system",
    debug: input.debug ?? false,
    capture: input.capture ?? false,
    loopGuardEnabled: input.loopGuard ?? false,
  }
}

export function bareValueKeyResolver(config) {
  return (toolName) => config.bareValueKeys[toolName]
}

/**
 * Derive the tool-name → argument-key map from DSH ToolSchema objects
 * (`GenerateOptions.tools`). A tool qualifies ONLY when its parameters schema
 * is a plain object with exactly one required property, and that property is a
 * string.
 */
export function schemaBareValueKeysFromToolSchemas(toolSchemas) {
  const out = {}
  if (!Array.isArray(toolSchemas)) return out
  for (const tool of toolSchemas) {
    if (!tool || typeof tool.name !== "string" || !tool.parameters) continue
    const schema = tool.parameters
    if (schema.type !== "object") continue
    const required = Array.isArray(schema.required) ? schema.required : []
    if (required.length !== 1) continue
    const key = required[0]
    if (typeof key !== "string") continue
    const prop = schema.properties?.[key]
    if (!prop || prop.type !== "string") continue
    out[tool.name] = key
  }
  return out
}

/** Legacy OpenCode-shaped helper retained for unit tests / compatibility. */
export function schemaBareValueKeys(tools) {
  const out = {}
  if (!tools) return out
  for (const [toolName, tool] of Object.entries(tools)) {
    const schema = tool?.input
    if (!schema || schema.type !== "object") continue
    const required = Array.isArray(schema.required) ? schema.required : []
    if (required.length !== 1) continue
    const key = required[0]
    if (typeof key !== "string") continue
    const prop = schema.properties?.[key]
    if (!prop || prop.type !== "string") continue
    out[toolName] = key
  }
  return out
}

export function mergeBareValueKeys(config, tools) {
  return { ...config.bareValueKeys, ...schemaBareValueKeys(tools) }
}

/** Build the key resolver for one DSH request from config + live tool schemas. */
export function mergeBareValueKeysFromToolSchemas(config, toolSchemas) {
  return { ...config.bareValueKeys, ...schemaBareValueKeysFromToolSchemas(toolSchemas) }
}

/**
 * Whether this provider is in scope. Matches provider ID exactly, or any ID
 * when the list contains "*". An empty list matches nothing.
 */
export function appliesToProvider(config, providerID) {
  if (!providerID) return false
  return config.providers.includes("*") || config.providers.includes(providerID)
}
