import { buildAllowedToolSet, OWN_CHAT_KB_TOOLS } from './tools.js'

// A discovery result is not an authorization. In particular the global root can
// be absent, be PTC, or hide entries that a private preset supplies independently.
export function visibleTools(tools, scope) {
  const definitions = tools.getAll(scope)
  for (const def of definitions) {
    if (!def?.name || tools.get(def.name, scope) !== def) throw new Error('宿主工具注册表查询结果不一致。')
  }
  return definitions
}

// Only the unknown list may narrow an existing proposal. The host's diagnostic
// suffix is not a source of permission, even when the visible set is empty.
export function narrowRestriction(error, candidate) {
  const match = /^tools\.restrict\(\) names unknown inherited tool(s?) ("[\w.:-]+"(?:, "[\w.:-]+")*); known inherited tools: [^;\r\n]+$/.exec(error?.message ?? '')
  if (!match) throw error
  const unknown = match[2].slice(1, -1).split('", "')
  const rejected = new Set(unknown)
  if (Boolean(match[1]) !== (unknown.length > 1) || rejected.size !== unknown.length || unknown.some(n => !candidate.includes(n))) throw error
  return candidate.filter(n => !rejected.has(n))
}

export function inheritedCandidates(settings) {
  return [...buildAllowedToolSet(settings.extraAllowedTools)].filter(n => !OWN_CHAT_KB_TOOLS.includes(n)).sort()
}

export function staleHistory(history, allowed) {
  const stale = tool => !allowed.has(tool.name)
  return history?.tools?.some(stale) || history?.updates?.some(update => update.additions?.some(stale))
}
