/**
 * Small, JSON-safe projection of DSH's whole-session statistics for the relay
 * footer. Values come from DSH's own projections; the relay only sanitizes
 * and transports them, so turns, step timing and token accounting keep the
 * same meaning as the native composer status pills.
 */

const PROJECTION_KEYS = new Set(['sessionStats', 'tokenUsage', 'contextPressure', 'contextBreakdown'])

const SESSION_FIELDS = ['turns', 'steps', 'llmMs', 'toolMs', 'ttftMs', 'ttftSteps', 'decodeMs', 'decodeTokens']
const USAGE_FIELDS = ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']

function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
}

function integer(value) {
  return Math.round(number(value))
}

function record(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
}

function normalizeSessionStats(value) {
  const source = record(value)
  if (!source) return null
  const out = {}
  for (const field of SESSION_FIELDS) out[field] = number(source[field])
  return out
}

function normalizeUsage(value) {
  const source = record(value)
  if (!source) return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  const out = {}
  for (const field of USAGE_FIELDS) out[field] = integer(source[field])
  return out
}

function normalizePressure(value) {
  const source = record(value)
  if (!source) return { pressureTokens: null, projectedTokens: null, contextWindow: null }
  const optional = (field) => typeof source[field] === 'number' && Number.isFinite(source[field]) && source[field] >= 0
    ? Math.round(source[field]) : null
  const contextWindow = optional('contextWindow')
  return {
    pressureTokens: optional('pressureTokens'),
    projectedTokens: optional('projectedTokens'),
    contextWindow: contextWindow !== null && contextWindow > 0 ? contextWindow : null,
  }
}

function normalizeBreakdown(value) {
  const source = record(value)
  if (!source) return null
  return {
    systemTokens: integer(source.systemTokens),
    toolsTokens: integer(source.toolsTokens),
    messageTokens: integer(source.messageTokens),
  }
}

export function createRelayStats() {
  return {
    session: normalizeSessionStats({}),
    usage: normalizeUsage({}),
    pressure: normalizePressure(null),
    breakdown: null,
  }
}

/**
 * Apply one DSH projection baseline. Missing keys keep their previous values,
 * so both the opening snapshot and explicit baseline reads are safe.
 */
export function applyStatsProjections(stats, values) {
  const source = record(values)
  if (!source) return false
  let changed = false
  if (Object.hasOwn(source, 'sessionStats')) {
    const next = normalizeSessionStats(source.sessionStats)
    if (next) {
      const serialized = JSON.stringify(next)
      if (JSON.stringify(stats.session) !== serialized) {
        stats.session = next
        changed = true
      }
    }
  }
  if (Object.hasOwn(source, 'tokenUsage')) {
    const next = normalizeUsage(source.tokenUsage)
    if (JSON.stringify(stats.usage) !== JSON.stringify(next)) {
      stats.usage = next
      changed = true
    }
  }
  if (Object.hasOwn(source, 'contextPressure')) {
    const next = normalizePressure(source.contextPressure)
    if (JSON.stringify(stats.pressure) !== JSON.stringify(next)) {
      stats.pressure = next
      changed = true
    }
  }
  if (Object.hasOwn(source, 'contextBreakdown')) {
    const next = normalizeBreakdown(source.contextBreakdown)
    if (JSON.stringify(stats.breakdown) !== JSON.stringify(next)) {
      stats.breakdown = next
      changed = true
    }
  }
  return changed
}

/** Apply the wire `changes` array from a session projection frame. */
export function applyStatsChanges(stats, changes) {
  if (!Array.isArray(changes)) return false
  const values = {}
  let selected = false
  for (const change of changes) {
    if (!change || typeof change.key !== 'string' || !PROJECTION_KEYS.has(change.key)) continue
    values[change.key] = change.val
    selected = true
  }
  return selected ? applyStatsProjections(stats, values) : false
}

export function relayStatsView(stats) {
  return {
    session: { ...stats.session },
    usage: { ...stats.usage },
    pressure: { ...stats.pressure },
    breakdown: stats.breakdown ? { ...stats.breakdown } : null,
  }
}
