/**
 * Model family resolution for Chat Mode.
 *
 * Groups concrete models into stable family buckets (deepseek, gpt, grok,
 * claude, gemini, etc.) so switching minor variants or upgrading model versions
 * within the same family seamlessly shares the same conversation knowledge base.
 */

export const BUILTIN_FAMILIES = Object.freeze([
  { id: 'deepseek', label: 'DeepSeek', description: 'DeepSeek 官方对话与推理模型系列' },
  { id: 'gpt', label: 'GPT / OpenAI', description: 'OpenAI GPT、Codex 与推理模型系列' },
  { id: 'grok', label: 'Grok', description: 'xAI Grok 模型系列' },
  { id: 'claude', label: 'Claude', description: 'Anthropic Claude 模型系列' },
  { id: 'gemini', label: 'Gemini', description: 'Google Gemini 模型系列' },
])

const FAMILY_LABELS = new Map(BUILTIN_FAMILIES.map(item => [item.id, item.label]))

/**
 * Normalize an arbitrary identifier into a safe directory-friendly family id.
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeFamilyId(raw) {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return cleaned && /^[a-z0-9]/.test(cleaned) ? cleaned : 'general'
}

/**
 * Human-readable label for a family id.
 * @param {string} familyId
 * @returns {string}
 */
export function familyLabelOf(familyId) {
  const normalized = sanitizeFamilyId(familyId)
  if (FAMILY_LABELS.has(normalized)) return FAMILY_LABELS.get(normalized)
  return normalized.charAt(0).toUpperCase() + normalized.slice(1)
}

/**
 * Resolve the model family id from { provider, model }.
 * Model name takes precedence over provider because bridge providers such as
 * `antigravity` host multiple model families (both Claude and Gemini).
 *
 * @param {{ provider?: string, model?: string }} route
 * @returns {string}
 */
export function resolveModelFamily(route = {}) {
  const model = String(route?.model ?? '').trim().toLowerCase()
  const provider = String(route?.provider ?? '').trim().toLowerCase()

  if (model) {
    if (model.includes('claude')) return 'claude'
    if (model.includes('gemini')) return 'gemini'
    if (model.includes('grok')) return 'grok'
    if (model.includes('deepseek')) return 'deepseek'
    if (/(?:^|[-_/.:])(?:gpt|chatgpt|codex|o[134](?:[-_.]|$))/i.test(model)) return 'gpt'
  }

  if (provider) {
    if (provider === 'deepseek' || provider.startsWith('deepseek-')) return 'deepseek'
    if (provider === 'openai-codex' || provider === 'openai' || provider === 'codex') return 'gpt'
    if (provider === 'xai-oauth' || provider === 'xai' || provider.includes('grok')) return 'grok'
    if (provider === 'anthropic' || provider.includes('claude')) return 'claude'
    if (provider === 'google' || provider.includes('gemini')) return 'gemini'
  }

  if (model) {
    const prefix = model.split(/[-_/.:\s]+/).find(Boolean)
    if (prefix) return sanitizeFamilyId(prefix)
  }
  if (provider && provider !== 'antigravity') {
    return sanitizeFamilyId(provider)
  }
  return 'general'
}

function pickSelection(candidate) {
  if (!candidate || typeof candidate !== 'object') return null
  const provider = String(candidate.provider ?? '').trim()
  const model = String(candidate.model ?? '').trim()
  if (!provider && !model) return null
  return { provider, model }
}

/**
 * Extract { provider, model, family, familyLabel } for an Agent.
 *
 * Timing rules verified against DSH `dsh-agent-loop/src/agent.ts`:
 *   - During `systemPrompt.assemble` (`preStep`), `promptCtx.modelSelection` and
 *     `agent.model.current()` already reflect the NEW model chosen for this step,
 *     whereas `session.requestHeader()` still holds the PREVIOUS step's header.
 *   - During `turn/end` archiving (`preferRecordedHeader: true`), the completed
 *     step's `requestHeader()` (or assistant message source) is authoritative.
 *
 * @param {any} agent
 * @param {any} [rootCtx]
 * @param {{
 *   modelSelection?: { provider?: string, model?: string },
 *   recordedSource?: { provider?: string, model?: string },
 *   preferRecordedHeader?: boolean,
 * }} [options]
 * @returns {{ provider: string, model: string, family: string, familyLabel: string }}
 */
export function resolveAgentRoute(agent, rootCtx, options = {}) {
  let provider = ''
  let model = ''

  const applyCandidate = (cand) => {
    const picked = pickSelection(cand)
    if (!picked) return
    if (!provider && picked.provider) provider = picked.provider
    if (!model && picked.model) model = picked.model
  }

  const readLiveModel = () => {
    try {
      applyCandidate(agent?.model?.current?.())
    } catch {
      // Ignore optional model controller errors.
    }
  }

  const readRecordedHeader = () => {
    try {
      applyCandidate(agent?.session?.requestHeader?.()?.config)
    } catch {
      // Ignore transient session read errors.
    }
  }

  // 1. Explicit step selection (`AssembleContext.modelSelection`) or recorded message source
  applyCandidate(options?.modelSelection)
  applyCandidate(options?.recordedSource)

  // 2. Live selection vs recorded request header depending on lifecycle phase
  if (options?.preferRecordedHeader) {
    if (!model) readRecordedHeader()
    if (!model) readLiveModel()
  } else {
    if (!model) readLiveModel()
    if (!model) readRecordedHeader()
  }

  // 3. Static agent creation options
  if (!model && agent?.options && typeof agent.options === 'object') {
    applyCandidate(agent.options)
  }

  // 4. Host default model service fallback
  if (!model && typeof rootCtx?.get === 'function') {
    try {
      applyCandidate(rootCtx.get('agentDefaultModel')?.currentSelection?.())
    } catch {
      // Optional service may be absent in tests or headless runs.
    }
  }

  const family = resolveModelFamily({ provider, model })
  return {
    provider,
    model,
    family,
    familyLabel: familyLabelOf(family),
  }
}
