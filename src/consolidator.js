/**
 * Background Knowledge Base Consolidator for Chat Mode (v1.0.5).
 *
 * Key guarantees:
 *   1. Strict schema & batch-membership validation (`parseConsolidationJson` + batch check):
 *      requires explicit `upserts` array, non-empty positive-integer `sourceTurnIds` per card,
 *      no duplicate batch slugs, and rejects ANY out-of-batch `processedTurnIds` or `sourceTurnIds`.
 *   2. Hard combined `system + user` prompt text budget (`<= MAX_TOTAL_PROMPT_CHARS = 56,000`
 *      JS code units) while guaranteeing `appendOnly` protection for any card clipped or omitted.
 *   3. Turn `contentVersion` CAS + overview reference-snapshot validation + in-transaction
 *      SQLite lease fencing + abort-racing timeout so stale or timed-out runs NEVER commit.
 *   4. Single-turn `EMAXTOKENS` adaptive slice-size stepdown (8000 -> 4000 -> 2000), orphaned
 *      lease follow-up wakeup, manual-to-auto continuation scheduling, live SQLite backoff sync
 *      (no stale per-instance backoff cache), and consistent manual failure feedback.
 */

import { familyLabelOf, sanitizeFamilyId } from './family.js'
import { MAX_CARD_CONTENT_CHARS, normalizeCardSlug } from './kb-store.js'
import { resolveSystemTimeZone } from './timezone.js'
import { formatLocalDateTime } from './tools.js'

export const CONSOLIDATOR_PURPOSE = 'chat-kb-consolidate'

const DEFAULT_BATCH_SIZE = 12
export const MAX_TOTAL_PROMPT_CHARS = 56_000
const TURN_BATCH_BUDGET_CHARS = 22_000
const TURN_SLICE_CHARS = 8_000
const MIN_TURN_SLICE_CHARS = 2_000
const TURN_SLICE_OVERLAP = 200
const MAX_FULL_CARD_CHARS = 12_000
const MAX_FULL_CARDS_PER_BATCH = 14
const BATCH_TIMEOUT_MS = 180_000
const LEASE_TTL_MS = BATCH_TIMEOUT_MS + 60_000
const CONTINUATION_DELAY_MS = 15_000
const MAX_AUTO_FAILURES_BEFORE_PAUSE = 4
const BACKOFF_MINUTES = [10, 30, 120, 360]

function contractError(message) {
  return Object.assign(new Error(message), { code: 'ECONTRACT' })
}

const CONSOLIDATOR_SYSTEM_PROMPT = `你是「对话模式」的知识库整理专家。你的任务是将用户与助手近期未整理的对话记录，提炼并合并为结构化的主题知识卡片（Wiki Cards），方便后续对话按需查阅记忆而不挤占上下文。

请严格遵守以下整理原则：
1. 只提取有长期留存价值的信息：用户的个人偏好、近期状态、重要观点共识、共同讨论过的专题结论（影视/音乐/书籍/科技/生活等）、创作设定、待办约定或关键事件纪要。纯寒暄或无实质内容的问答无需建卡，但必须显式返回空数组 "upserts": []，并在 processedTurnIds 中仅列出本批已阅的正整数对话轮 ID。
2. 优先合并更新（Upsert）：
   - 下方同时提供了「现有卡片目录索引」与「相关卡片正文」。
   - 若新对话属于某张已有卡片的同一主题：当该卡在「相关卡片正文」中标有 [完整正文] 时，复用相同 slug 将新信息融入原有内容（务必保留未过时的原有事实，切勿丢失旧事实！）；当该卡仅在目录索引中展示摘要或标有 [正文已节选] 时，复用相同 slug 仅输出本次新增补充的 Markdown 段落即可（系统会自动安全追加或创建无损续篇卡，不会覆盖原文）。
   - 同一批次的 upserts 数组中严禁出现重复的 slug。
3. 卡片分类（category）只能取以下五个值之一：
   - "profile"：用户长期画像、性格、身份背景、核心习惯（整个库建议只保留 1 张 slug 为 "user-profile" 的主画像卡）
   - "preference"：审美、饮食、表达风格、喜好与雷区偏好
   - "topic"：具体专题讨论、知识探讨、作品评价、创作世界观设定
   - "timeline"：按阶段汇总的重要事件或近期动态纪要（时间已转换为用户本地时间，请按所示本地日期归档）
   - "note"：用户明确叮嘱记住的具体事项或备忘
4. 每张卡片的 title 与 content 均必须是非空字符串；summary 控制在 80 字以内；每张卡片的 sourceTurnIds 必须是非空数组，且所有元素均必须属于本批提供的有效正整数轮次 ID。
5. overview 为整个模型家族记忆库的一段总览摘要（不超过 220 字）。
6. 必须只输出一个合法的 JSON 对象，不要附加任何解释文字，且必须同时包含 upserts 数组和 processedTurnIds 数组：
{
  "overview": "更新后的全局核心速览（字符串，无需更改时可省略）",
  "upserts": [
    {
      "slug": "英文或中文短横线标识，如 user-profile 或 topic-sci-fi-films",
      "category": "profile | preference | topic | timeline | note",
      "title": "卡片中文标题",
      "summary": "一句话精炼摘要（<=80字）",
      "content": "Markdown 知识卡片正文",
      "tags": ["标签1", "标签2"],
      "sourceTurnIds": [1, 2]
    }
  ],
  "processedTurnIds": [1, 2, 3]
}`

function clipCardText(text, maxChars) {
  const s = String(text ?? '').trim()
  if (s.length <= maxChars) return { text: s, clipped: false }
  if (maxChars <= 40) {
    return { text: s.slice(0, Math.max(0, maxChars)), clipped: true }
  }
  const marker = '\n...[中间长文已省略]...\n'
  const avail = Math.max(10, maxChars - marker.length)
  const head = Math.floor(avail * 0.65)
  const tail = Math.max(0, avail - head)
  return {
    text: `${s.slice(0, head)}${marker}${tail > 0 ? s.slice(Math.max(0, s.length - tail)) : ''}`,
    clipped: true,
  }
}

function isStrictPositiveInt(val) {
  return typeof val === 'number' && Number.isInteger(val) && val > 0
}

/**
 * Extract and strictly validate a consolidation JSON payload from raw model text.
 * Requires explicit `upserts` array and non-empty positive-integer `sourceTurnIds`
 * on every card so partial/missing-field responses are NEVER silently accepted (fixes T2.2).
 */
export function parseConsolidationJson(rawText) {
  const trimmed = String(rawText ?? '').trim()
  if (!trimmed) throw contractError('整理模型返回了空响应')

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed)
  const candidate = fenceMatch ? fenceMatch[1].trim() : trimmed

  let parsed
  try {
    parsed = JSON.parse(candidate)
  } catch {
    const firstBrace = candidate.indexOf('{')
    const lastBrace = candidate.lastIndexOf('}')
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        parsed = JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
      } catch {
        throw contractError('整理模型未返回合法的 JSON 结构')
      }
    } else {
      throw contractError('整理模型未返回合法的 JSON 结构')
    }
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw contractError('整理结果根节点必须是 JSON 对象')
  }

  if (parsed.overview !== undefined && typeof parsed.overview !== 'string') {
    throw contractError('整理结果中的 overview 字段必须是字符串')
  }

  if (!Array.isArray(parsed.processedTurnIds) || parsed.processedTurnIds.length === 0) {
    throw contractError('整理结果缺少非空的 processedTurnIds 正整数数组，拒绝确认本批记录')
  }

  const processedTurnIds = []
  const seenTurnIds = new Set()
  for (const rawId of parsed.processedTurnIds) {
    if (!isStrictPositiveInt(rawId)) {
      throw contractError(`整理结果 processedTurnIds 包含非法轮次 ID (${JSON.stringify(rawId)})，必须是正整数`)
    }
    if (!seenTurnIds.has(rawId)) {
      seenTurnIds.add(rawId)
      processedTurnIds.push(rawId)
    }
  }

  // Strict requirement (T2.2): `upserts` MUST be explicitly present as an array (use [] for no-card turns)
  if (!Array.isArray(parsed.upserts)) {
    throw contractError('整理结果必须显式包含 upserts 数组（无需建卡时请传空数组 []）')
  }

  const rawUpserts = parsed.upserts
  const upserts = []
  const seenBatchSlugs = new Set()

  for (let i = 0; i < rawUpserts.length; i += 1) {
    const item = rawUpserts[i]
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw contractError(`整理结果 upserts[${i}] 必须是对象`)
    }
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    const content = typeof item.content === 'string' ? item.content.trim() : ''
    if (!title || !content) {
      throw contractError(`整理结果 upserts[${i}] 缺少非空的 title 或 content`)
    }
    if (content.length > MAX_CARD_CONTENT_CHARS) {
      throw contractError(`整理结果 upserts[${i}] 正文长度 (${content.length}) 超出单卡上限 (${MAX_CARD_CONTENT_CHARS})`)
    }

    // Strict provenance requirement: every card must cite non-empty positive integer `sourceTurnIds`
    if (!Array.isArray(item.sourceTurnIds) || item.sourceTurnIds.length === 0 || !item.sourceTurnIds.every(isStrictPositiveInt)) {
      throw contractError(`整理结果 upserts[${i}].sourceTurnIds 必须是非空正整数数组`)
    }
    const sourceTurnIds = [...new Set(item.sourceTurnIds)]

    const targetSlug = normalizeCardSlug(item.slug, title)
    if (seenBatchSlugs.has(targetSlug)) {
      throw contractError(`整理结果同一批次内存在重复的卡片标识 "${targetSlug}"`)
    }
    seenBatchSlugs.add(targetSlug)

    upserts.push({
      slug: targetSlug,
      category: typeof item.category === 'string' ? item.category : undefined,
      title,
      summary: typeof item.summary === 'string' ? item.summary : undefined,
      content,
      tags: Array.isArray(item.tags) ? item.tags : undefined,
      sourceTurnIds,
    })
  }

  const overview = typeof parsed.overview === 'string' ? parsed.overview.trim().slice(0, 600) : ''
  return { overview, upserts, processedTurnIds }
}

/**
 * Slice a turn at `consolidatedOffset` so >sliceChars turns are read in contiguous
 * overlapping windows without losing middle sections.
 */
function sliceTurnWindow(turn, sliceChars = TURN_SLICE_CHARS) {
  const effectiveSlice = Math.max(MIN_TURN_SLICE_CHARS, Math.round(Number(sliceChars) || TURN_SLICE_CHARS))
  const uFull = String(turn.userText ?? '')
  const aFull = String(turn.assistantText ?? '')
  const maxLen = Math.max(uFull.length, aFull.length)
  const start = Math.max(0, Math.min(Number(turn.consolidatedOffset || 0), Math.max(0, maxLen - 1)))
  const end = start + effectiveSlice

  const uSlice = start < uFull.length
    ? uFull.slice(start, Math.min(uFull.length, end))
    : (uFull.length <= 400 ? uFull : `[上文已阅，末段参考]: ${uFull.slice(-300)}`)
  const aSlice = start < aFull.length
    ? aFull.slice(start, Math.min(aFull.length, end))
    : (aFull.length <= 400 ? aFull : `[上文已阅，末段参考]: ${aFull.slice(-300)}`)

  const fullyRead = end >= maxLen
  const nextOffset = fullyRead ? 0 : Math.max(start + 1, end - TURN_SLICE_OVERLAP)

  return {
    turn,
    uSlice,
    aSlice,
    start,
    end: Math.min(maxLen, end),
    maxLen,
    isWindowed: start > 0 || !fullyRead,
    fullyRead,
    nextOffset,
    estimatedChars: uSlice.length + aSlice.length + 180,
  }
}

function selectAdaptiveBatch(candidates, maxTurns, sliceChars = TURN_SLICE_CHARS) {
  const selected = []
  let totalTurnChars = 0
  const cap = Math.max(1, maxTurns)
  for (const turn of candidates) {
    if (selected.length >= cap) break
    const windowed = sliceTurnWindow(turn, sliceChars)
    if (selected.length > 0 && totalTurnChars + windowed.estimatedChars > TURN_BATCH_BUDGET_CHARS) {
      break
    }
    selected.push(windowed)
    totalTurnChars += windowed.estimatedChars
  }
  return selected
}

/**
 * Assemble the consolidation prompt strictly within `MAX_TOTAL_PROMPT_CHARS` (56,000 JS code units
 * across BOTH system prompt text AND user prompt text), while tracking `fullyProvidedSlugs`
 * ONLY for cards whose 100% unclipped content made it into the final prompt.
 */
function buildConsolidationPromptPayload(
  family,
  currentOverview,
  allCardSummaries,
  relevantFullCards,
  windowedTurns,
  maxTotalChars = MAX_TOTAL_PROMPT_CHARS,
  systemPromptChars = CONSOLIDATOR_SYSTEM_PROMPT.length,
  timeZone = resolveSystemTimeZone(),
) {
  const maxUserChars = Math.max(4_000, maxTotalChars - Math.max(0, systemPromptChars))
  const label = familyLabelOf(family)
  /** @type {Map<string, { cardUid: number, revision: number }>} */
  const snapshotCards = new Map()
  /** @type {Set<string>} slugs whose 100% UNCLIPPED content was emitted in this prompt */
  const fullyProvidedSlugs = new Set()

  for (const summary of allCardSummaries) {
    snapshotCards.set(summary.slug, {
      cardUid: Number(summary.cardUid ?? 0),
      revision: Number(summary.revision ?? 1),
    })
  }

  const turnsText = windowedTurns.map((w) => {
    const { turn } = w
    const localTimeStr = formatLocalDateTime(turn.createdAt, true, { timeZone })
    const statusNote = turn.endReason && turn.endReason !== 'complete'
      ? ` · 结束状态: ${turn.endReason}${turn.endReason === 'max-tokens' ? '（输出达上限截断，请勿将残句当最终结论）' : ''}`
      : ''
    const windowNote = w.isWindowed
      ? ` · [长文分段审阅 ${w.start}..${w.end}/${w.maxLen}${w.fullyRead ? ' 末段' : ' 未完待续'}]`
      : ''
    return [
      `--- 对话轮 #${turn.id} (本地时间 [${timeZone}]: ${localTimeStr}${turn.sessionTitle ? ` · 会话: ${turn.sessionTitle}` : ''}${statusNote}${windowNote}) ---`,
      `【用户】：\n${w.uSlice}`,
      `【助手】：\n${w.aSlice}`,
    ].join('\n')
  }).join('\n\n')

  const overviewBlock = (currentOverview || '（暂无）').slice(0, 600)
  const validTurnIdList = windowedTurns.map(w => w.turn.id).join(', ')

  const renderPrompt = (catalogText, fullCardsText) => [
    `当前整理的记忆库归属模型家族：${label} (${family})`,
    '',
    '=== 当前核心速览 (overview) ===',
    overviewBlock,
    '',
    `=== 现有卡片目录索引（共 ${allCardSummaries.length} 张，切勿盲目重复建卡） ===`,
    catalogText,
    '',
    '=== 相关卡片正文（标有 [完整正文] 的卡片可整卡融合更新；仅在目录或标有 [正文已节选] 的卡片，仅输出新增要点段落） ===',
    fullCardsText,
    '',
    `=== 待整理的增量对话记录（共 ${windowedTurns.length} 轮，有效正整数 turnId: ${validTurnIdList}） ===`,
    turnsText,
    '',
    '请输出整理后的 JSON 对象（必须显式包含 upserts 数组和 processedTurnIds 数组，所有 sourceTurnIds 均须来自本批有效 turnId）：',
  ].join('\n')

  const emptyBaseLen = renderPrompt('', '').length
  const contextBudget = Math.max(0, maxUserChars - emptyBaseLen)

  // 1. Allocate catalog section within bounded slice of remaining budget
  const catalogBudget = Math.min(12_000, Math.floor(contextBudget * 0.35))
  let catalogSection = '（当前暂无已有知识卡片）'
  if (allCardSummaries.length > 0) {
    const relevantSlugSet = new Set(relevantFullCards.map(c => c.slug))
    const prioritized = [
      ...allCardSummaries.filter(c => relevantSlugSet.has(c.slug)),
      ...allCardSummaries.filter(c => !relevantSlugSet.has(c.slug)),
    ]
    const catLines = []
    let usedCat = 0
    for (let i = 0; i < prioritized.length; i += 1) {
      const c = prioritized[i]
      const line = `- [${c.slug}] (${c.category} · #${c.cardUid ?? 0} · v${c.revision ?? 1}) ${c.title}：${c.summary}`
      const remainingCount = prioritized.length - (catLines.length + 1)
      const tailReserve = remainingCount > 0 ? 48 : 0
      const addLen = (catLines.length > 0 ? 1 : 0) + line.length
      if (usedCat + addLen + tailReserve > catalogBudget) {
        break
      }
      catLines.push(line)
      usedCat += addLen
    }
    const omitted = prioritized.length - catLines.length
    if (omitted > 0) {
      catLines.push(`- …其余 ${omitted} 张卡片受本批输入预算折叠`)
    }
    catalogSection = catLines.length > 0 ? catLines.join('\n') : '（目录因预算折叠）'
  }

  // 2. Allocate full cards strictly within exact remaining combined `system + user` character budget!
  const lenWithCatalog = renderPrompt(catalogSection, '').length
  let fullCardBudgetLeft = Math.max(0, maxUserChars - lenWithCatalog)
  const fullCardBlocks = []

  for (const card of relevantFullCards) {
    if (fullCardBudgetLeft < 240) break
    const sepLen = fullCardBlocks.length > 0 ? 2 : 0
    const metaHeaderFull = [
      `### [${card.slug}] (${card.category} · #${card.cardUid ?? 0} · v${card.revision ?? 1}) ${card.title} [完整正文]`,
      `摘要：${card.summary}`,
      `标签：${card.tags.join(', ') || '无'}`,
      '当前正文：',
    ].join('\n')
    const metaHeaderClipped = [
      `### [${card.slug}] (${card.category} · #${card.cardUid ?? 0} · v${card.revision ?? 1}) ${card.title} [正文已节选，若更新请仅输出新增要点]`,
      `摘要：${card.summary}`,
      `标签：${card.tags.join(', ') || '无'}`,
      '当前正文：',
    ].join('\n')

    const cleanBody = String(card.content ?? '').trim()
    const fullCandidate = `${metaHeaderFull}\n${cleanBody}`

    if (cleanBody.length <= MAX_FULL_CARD_CHARS && sepLen + fullCandidate.length <= fullCardBudgetLeft) {
      fullCardBlocks.push(fullCandidate)
      fullCardBudgetLeft -= (sepLen + fullCandidate.length)
      fullyProvidedSlugs.add(card.slug)
      continue
    }

    const availForBody = Math.min(
      MAX_FULL_CARD_CHARS,
      fullCardBudgetLeft - sepLen - metaHeaderClipped.length - 1,
    )
    if (availForBody >= 180) {
      const clippedResult = clipCardText(cleanBody, availForBody)
      const clippedBlock = `${metaHeaderClipped}\n${clippedResult.text}`
      if (sepLen + clippedBlock.length <= fullCardBudgetLeft) {
        fullCardBlocks.push(clippedBlock)
        fullCardBudgetLeft -= (sepLen + clippedBlock.length)
      }
    }
  }

  const fullCardsSection = fullCardBlocks.length > 0
    ? fullCardBlocks.join('\n\n')
    : (allCardSummaries.length > 0 ? '（本批输入预算优先保留当前对话原文，卡片请按目录增量补充）' : '（无）')

  let prompt = renderPrompt(catalogSection, fullCardsSection)
  if (prompt.length > maxUserChars) {
    prompt = renderPrompt(catalogSection, '（预算紧凑，请按目录增量补充）')
  }
  if (prompt.length > maxUserChars) {
    prompt = renderPrompt('（目录因预算折叠）', '（预算紧凑，请按目录增量补充）')
  }

  return {
    prompt,
    snapshotCards,
    fullyProvidedSlugs,
  }
}

export class KnowledgeConsolidator {
  constructor(deps) {
    this.kb = deps.kb
    this.settings = deps.settings
    this.resolveLlm = deps.resolveLlm
    this.resolveFallbackRoute = deps.resolveFallbackRoute ?? (() => undefined)
    this.resolveTimeZone = deps.resolveTimeZone ?? resolveSystemTimeZone
    this.isFamilyBusy = deps.isFamilyBusy ?? (() => false)
    this.logger = deps.logger
    this.instanceId = `consolidator-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    /** @type {Map<string, ReturnType<typeof setTimeout>>} */
    this.timers = new Map()
    /** @type {Set<string>} */
    this.runningFamilies = new Set()
    /** @type {Set<AbortController>} */
    this.controllers = new Set()
    this.disposed = false
  }

  isRunning(family) {
    return this.runningFamilies.has(sanitizeFamilyId(family))
  }

  runningList() {
    return [...this.runningFamilies]
  }

  /**
   * Distinguish between starting a fresh auto-consolidation batch (`>= consolidateTurnThreshold`)
   * and finishing an already-started multi-slice long turn (`inProgressTurns > 0`, fixes T3.3).
   */
  hasAutoEligibleWork(family, cfg = this.settings.get()) {
    const id = sanitizeFamilyId(family)
    if (this.kb.countInProgressTurns(id) > 0) return true
    return this.kb.countUnconsolidatedTurns(id) >= cfg.consolidateTurnThreshold
  }

  /**
   * Always read live backoff state directly from SQLite so cross-instance clears
   * or manual recoveries take effect immediately without stale in-memory cache (fixes F5).
   */
  readBackoffState(family) {
    const id = sanitizeFamilyId(family)
    const raw = this.kb.getMeta(id, 'consolidation_backoff_json')
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && Number.isInteger(parsed.failures) && parsed.failures > 0) {
        return {
          failures: parsed.failures,
          nextAllowedAt: Number(parsed.nextAllowedAt || 0),
          paused: Boolean(parsed.paused),
          errorKind: typeof parsed.errorKind === 'string' ? parsed.errorKind : 'runtime',
          lastError: String(parsed.lastError ?? ''),
        }
      }
    } catch {
      // Ignore corrupt metadata.
    }
    return null
  }

  writeBackoffState(family, state) {
    const id = sanitizeFamilyId(family)
    if (!state) {
      this.kb.setMeta(id, 'consolidation_backoff_json', '')
      return
    }
    this.kb.setMeta(id, 'consolidation_backoff_json', JSON.stringify(state))
  }

  getBackoffStatus(family) {
    const state = this.readBackoffState(family)
    if (!state) return null
    return {
      failures: state.failures,
      nextAllowedAt: state.nextAllowedAt ? new Date(state.nextAllowedAt).toISOString() : null,
      paused: state.paused,
      errorKind: state.errorKind || 'runtime',
      lastError: state.lastError,
    }
  }

  /**
   * Explicitly unpause & clear failure backoff for a family, scheduling auto continuation
   * if eligible backlog exists.
   */
  resumeAutoConsolidation(family) {
    const id = sanitizeFamilyId(family)
    this.clearFailureBackoff(id)
    this.kb.setMeta(id, 'last_consolidation_error', '')
    if (!this.disposed) {
      const cfg = this.settings.get()
      if (cfg.autoConsolidate && this.hasAutoEligibleWork(id, cfg) && !this.runningFamilies.has(id)) {
        this.scheduleIdle(id, CONTINUATION_DELAY_MS)
      }
    }
    return { family: id, resumed: true }
  }

  bootstrapBacklogTimers() {
    if (this.disposed) return
    const cfg = this.settings.get()
    if (!cfg.autoConsolidate) {
      for (const timer of this.timers.values()) clearTimeout(timer)
      this.timers.clear()
      return
    }
    const summaries = this.kb.listFamilySummaries()
    for (const item of summaries) {
      if (!item.initialized) continue
      const hasInProgress = Number(item.inProgressTurns ?? 0) > 0
      const meetsThreshold = item.unconsolidatedTurns >= cfg.consolidateTurnThreshold
      if ((hasInProgress || meetsThreshold) && !this.timers.has(item.family) && !this.runningFamilies.has(item.family)) {
        const bState = this.readBackoffState(item.family)
        if (bState?.paused) continue
        const now = Date.now()
        const backoffRemaining = bState?.nextAllowedAt && bState.nextAllowedAt > now
          ? bState.nextAllowedAt - now
          : 0
        const defaultWait = hasInProgress
          ? CONTINUATION_DELAY_MS
          : cfg.consolidateIdleMinutes * 60_000
        this.scheduleIdle(item.family, Math.max(defaultWait, backoffRemaining))
      }
    }
  }

  notifyTurnCompleted(family) {
    if (this.disposed) return
    const id = sanitizeFamilyId(family)
    const cfg = this.settings.get()
    if (!cfg.autoConsolidate) return

    const bState = this.readBackoffState(id)
    if (bState?.paused) return

    if (!this.hasAutoEligibleWork(id, cfg)) return

    const baseDelay = cfg.consolidateIdleMinutes * 60_000
    const backoffDelay = bState?.nextAllowedAt ? Math.max(0, bState.nextAllowedAt - Date.now()) : 0
    this.scheduleIdle(id, Math.max(baseDelay, backoffDelay))
  }

  scheduleIdle(family, delayMs) {
    if (this.disposed) return
    const id = sanitizeFamilyId(family)
    const prev = this.timers.get(id)
    if (prev !== undefined) clearTimeout(prev)

    const waitMs = Math.max(5_000, delayMs)
    const timer = setTimeout(() => {
      this.timers.delete(id)
      if (this.disposed) return
      void this.runIdle(id).catch(err => {
        this.logger?.warn?.(`[local-chat-kb] 自动整理已暂停 (${id})：`, err)
      })
    }, waitMs)
    timer.unref?.()
    this.timers.set(id, timer)
  }

  async runIdle(id) {
    this.kb.layout?.assertAvailable?.('dataDir', id)
    const cfg = this.settings.get()
    if (!cfg.autoConsolidate) return
    const bState = this.readBackoffState(id)
    if (bState?.paused) return
    if (bState?.nextAllowedAt && Date.now() < bState.nextAllowedAt) {
      this.scheduleIdle(id, bState.nextAllowedAt - Date.now())
      return
    }
    if (this.isFamilyBusy(id)) {
      this.scheduleIdle(id, 60_000)
      return
    }
    if (this.hasAutoEligibleWork(id, cfg)) await this.consolidateFamily(id, { manual: false })
  }

  resolveRouteForFamily(family) {
    const cfg = this.settings.get()
    if (cfg.consolidatorRouteMode === 'fixed') {
      const provider = String(cfg.consolidatorProvider ?? '').trim()
      const model = String(cfg.consolidatorModel ?? '').trim()
      if (!provider || !model) {
        throw Object.assign(
          new Error('固定整理模型配置不完整：必须同时指定 provider 与 model，拒绝静默回退到其他模型通道'),
          { code: 'EBADROUTE' },
        )
      }
      return { provider, model }
    }
    const last = this.kb.getLastRoute(family)
    if (last) return last
    return this.resolveFallbackRoute()
  }

  recordFailureBackoff(family, errorMessage, forcePause = false, errorKind = 'runtime') {
    const id = sanitizeFamilyId(family)
    const prev = this.readBackoffState(id) ?? { failures: 0, nextAllowedAt: 0, paused: false, errorKind: 'runtime', lastError: '' }
    const failures = prev.failures + 1
    const paused = forcePause || failures >= MAX_AUTO_FAILURES_BEFORE_PAUSE
    const backoffMin = BACKOFF_MINUTES[Math.min(failures - 1, BACKOFF_MINUTES.length - 1)]
    const nextAllowedAt = Date.now() + backoffMin * 60_000
    const nextState = {
      failures,
      nextAllowedAt,
      paused,
      errorKind,
      lastError: errorMessage,
    }
    this.writeBackoffState(id, nextState)
    return nextState
  }

  clearFailureBackoff(family) {
    this.writeBackoffState(family, null)
  }

  classifyErrorKind(error) {
    if (error?.code === 'EBADROUTE' || error?.code === 'ENOROUTE') return 'route'
    if (error?.code === 'ECONTRACT') return 'contract'
    return 'runtime'
  }

  handleConsolidationFailure(id, error, isManual) {
    if (this.disposed) return
    // Lost lease means another active instance owns the family: do NOT pollute error/backoff state!
    if (error?.code === 'ELEASELOST') return

    const msg = (error instanceof Error ? error.message : String(error)).slice(0, 500)
    const errorKind = this.classifyErrorKind(error)
    this.kb.setMeta(id, 'last_consolidation_error', msg)

    const cfg = this.settings.get()
    if (!isManual) {
      const forcePause = error?.code === 'EBADROUTE'
      const bState = this.recordFailureBackoff(id, msg, forcePause, errorKind)
      if (cfg.autoConsolidate && !bState.paused && this.hasAutoEligibleWork(id, cfg)) {
        this.scheduleIdle(id, Math.max(5_000, bState.nextAllowedAt - Date.now()))
      }
      return
    }

    // Manual attempt failed: preserve consistent visible status (NEVER wipe pause into limbo — fixes F5)!
    const prev = this.readBackoffState(id)
    if (prev) {
      const updated = {
        ...prev,
        paused: prev.paused || error?.code === 'EBADROUTE',
        errorKind,
        lastError: msg,
      }
      this.writeBackoffState(id, updated)
      if (cfg.autoConsolidate && !updated.paused && this.hasAutoEligibleWork(id, cfg)) {
        const waitMs = Math.max(5_000, (updated.nextAllowedAt || Date.now() + BACKOFF_MINUTES[0] * 60_000) - Date.now())
        this.scheduleIdle(id, waitMs)
      }
    } else if (error?.code === 'EBADROUTE') {
      this.recordFailureBackoff(id, msg, true, 'route')
    } else if (cfg.autoConsolidate && this.hasAutoEligibleWork(id, cfg)) {
      const bState = this.recordFailureBackoff(id, msg, false, errorKind)
      if (!bState.paused) {
        this.scheduleIdle(id, Math.max(5_000, bState.nextAllowedAt - Date.now()))
      }
    }
  }

  async consolidateFamily(family, options = {}) {
    if (this.disposed) throw new Error('插件已停用，无法执行整理')
    const id = sanitizeFamilyId(family)
    const isManual = options.manual === true

    if (this.runningFamilies.has(id)) {
      return { family: id, skipped: true, reason: 'already-running' }
    }

    const pendingTotal = this.kb.countUnconsolidatedTurns(id)
    if (pendingTotal === 0) {
      if (isManual) this.clearFailureBackoff(id)
      return { family: id, skipped: true, reason: 'nothing-to-consolidate', processedTurns: 0, upsertedCards: 0, remainingTurns: 0 }
    }

    // Acquire cross-instance SQLite lease before claiming work (fixes T6.2).
    // If blocked by another/orphaned lease, schedule a follow-up probe right after lease expiry (fixes F5)!
    const leaseAcquired = this.kb.tryAcquireConsolidationLease(id, this.instanceId, LEASE_TTL_MS)
    if (!leaseAcquired) {
      if (!this.disposed) {
        const cfg = this.settings.get()
        const bState = this.readBackoffState(id)
        if (cfg.autoConsolidate && !bState?.paused && this.hasAutoEligibleWork(id, cfg)) {
          const existingLease = this.kb.getConsolidationLease(id)
          const remainingMs = existingLease?.expiresAt
            ? Math.max(5_000, existingLease.expiresAt - Date.now() + 2_000)
            : CONTINUATION_DELAY_MS
          this.scheduleIdle(id, Math.min(remainingMs, LEASE_TTL_MS + 5_000))
        }
      }
      return { family: id, skipped: true, reason: 'already-running' }
    }

    this.runningFamilies.add(id)
    const runController = new AbortController()
    this.controllers.add(runController)

    try {
      const llm = this.resolveLlm()
      if (!llm || typeof llm.stream !== 'function') {
        throw new Error('宿主 LLM 服务当前不可用，无法执行知识库整理')
      }

      const route = this.resolveRouteForFamily(id)
      if (!route || !route.provider || !route.model) {
        throw Object.assign(
          new Error(`未找到可用于整理「${familyLabelOf(id)}」记忆库的模型路由，请先在该家族进行一轮对话或在面板指定固定整理模型`),
          { code: 'ENOROUTE' },
        )
      }

      const maxBatches = isManual ? 6 : 2
      let currentBatchCap = DEFAULT_BATCH_SIZE
      let currentSliceChars = TURN_SLICE_CHARS
      let totalProcessed = 0
      let totalUpserted = 0
      let totalPartialSlices = 0
      let conflictsSkipped = 0
      let overviewSkippedCount = 0

      for (let batchIndex = 0; batchIndex < maxBatches; batchIndex += 1) {
        runController.signal.throwIfAborted()
        const renewedBefore = this.kb.renewConsolidationLease(id, this.instanceId, LEASE_TTL_MS)
        if (!renewedBefore) {
          throw Object.assign(new Error('知识库整理租约已过期或已被其他实例接管'), { code: 'ELEASELOST' })
        }

        // Capture before any prompt input: a human edit/forget can invalidate even the unconfirmed sources.
        const expectedArchiveMutationVersion = this.kb.getArchiveMutationVersion(id)
        const rawCandidates = this.kb.listUnconsolidatedTurns(id, currentBatchCap)
        if (rawCandidates.length === 0) break

        const windowedTurns = selectAdaptiveBatch(rawCandidates, currentBatchCap, currentSliceChars)
        if (windowedTurns.length === 0) break

        const prelimQuery = windowedTurns
          .map(w => `${w.turn.sessionTitle} ${w.uSlice.slice(0, 2000)} ${w.aSlice.slice(0, 2000)}`)
          .join('\n')
        const currentOverview = this.kb.getMeta(id, 'overview') ?? ''
        const allCardSummaries = this.kb.listCardSummaries(id)
        const relevantFullCards = this.kb.selectRelevantFullCards(id, prelimQuery, MAX_FULL_CARDS_PER_BATCH)

        const overviewSnapshot = {
          expectedOverview: currentOverview,
          expectedCards: allCardSummaries.map(c => ({
            slug: c.slug,
            cardUid: Number(c.cardUid ?? 0),
            revision: Number(c.revision ?? 1),
          })),
        }

        const {
          prompt,
          snapshotCards,
          fullyProvidedSlugs,
        } = buildConsolidationPromptPayload(
          id,
          currentOverview,
          allCardSummaries,
          relevantFullCards,
          windowedTurns,
          MAX_TOTAL_PROMPT_CHARS,
          CONSOLIDATOR_SYSTEM_PROMPT.length,
          this.resolveTimeZone(windowedTurns),
        )

        let responseText
        try {
          responseText = await this.callBatchWithTimeout(llm, {
            provider: route.provider,
            model: route.model,
            system: CONSOLIDATOR_SYSTEM_PROMPT,
            userPrompt: prompt,
            parentSignal: runController.signal,
          })
        } catch (err) {
          if (err?.code === 'EMAXTOKENS') {
            if (windowedTurns.length > 1) {
              currentBatchCap = Math.max(1, Math.floor(windowedTurns.length / 2))
              batchIndex -= 1
              continue
            }
            if (currentSliceChars > MIN_TURN_SLICE_CHARS) {
              currentSliceChars = Math.max(MIN_TURN_SLICE_CHARS, Math.floor(currentSliceChars / 2))
              batchIndex -= 1
              continue
            }
          }
          throw err
        }

        runController.signal.throwIfAborted()

        const parsed = parseConsolidationJson(responseText)
        const batchWindowById = new Map(windowedTurns.map(w => [w.turn.id, w]))

        // Strict batch membership validation (fixes T2.2): reject ANY out-of-batch processedTurnIds!
        const unknownProcessedIds = parsed.processedTurnIds.filter(tid => !batchWindowById.has(tid))
        if (unknownProcessedIds.length > 0) {
          throw contractError(
            `整理模型返回的 processedTurnIds 包含不属于本批的轮次 ID (${unknownProcessedIds.join(', ')})，有效本批轮次为 (${[...batchWindowById.keys()].join(', ')})`,
          )
        }

        const confirmedWindows = parsed.processedTurnIds.map(tid => batchWindowById.get(tid))
        const confirmedTurnIdSet = new Set(parsed.processedTurnIds)

        // Strict provenance validation (fixes T2.2): EVERY card's sourceTurnIds must belong to this batch's confirmed turns!
        for (const card of parsed.upserts) {
          const invalidSourceIds = card.sourceTurnIds.filter(tid => !confirmedTurnIdSet.has(tid))
          if (invalidSourceIds.length > 0) {
            throw contractError(
              `整理模型卡片 "${card.slug}" 引用了不属于本批已确认轮次的 sourceTurnIds (${invalidSourceIds.join(', ')})，拒绝降级提交`,
            )
          }
        }

        const cardOperations = parsed.upserts.map((card) => {
          const snap = snapshotCards.get(card.slug)
          const wasExisting = Boolean(snap)
          const wasFullyProvided = fullyProvidedSlugs.has(card.slug)

          return {
            cardInput: {
              slug: card.slug,
              category: card.category,
              title: card.title,
              summary: card.summary,
              content: card.content,
              tags: card.tags,
              sourceTurnIds: card.sourceTurnIds,
            },
            options: {
              expectedCardUid: wasExisting ? snap.cardUid : undefined,
              expectedRevision: wasExisting ? snap.revision : 0,
              allowCreateSentinel: !wasExisting,
              ifExistsOnly: wasExisting,
              appendOnly: wasExisting && !wasFullyProvided,
            },
          }
        })

        const turnCompletions = confirmedWindows.map(win => ({
          turnId: win.turn.id,
          expectedOffset: win.turn.consolidatedOffset,
          expectedContentVersion: win.turn.contentVersion,
          fullyRead: win.fullyRead,
          nextOffset: win.nextOffset,
        }))

        const commitRes = this.kb.applyConsolidationBatch(id, {
          expectedArchiveMutationVersion,
          overview: parsed.overview,
          overviewSnapshot,
          leaseOwnerId: this.instanceId,
          cardOperations,
          turnCompletions,
        })

        totalProcessed += commitRes.markedCompletedCount
        totalUpserted += commitRes.upsertedCount
        totalPartialSlices += commitRes.advancedPartialCount
        conflictsSkipped += commitRes.conflictsSkipped
        if (commitRes.overviewSkipped) overviewSkippedCount += 1

        if (
          commitRes.markedCompletedCount === 0
          && commitRes.advancedPartialCount === 0
          && (commitRes.conflictsSkipped > 0 || commitRes.staleTurnsSkipped > 0)
        ) {
          break
        }
      }

      const finishedAt = new Date().toISOString()
      const remainingTurns = this.kb.countUnconsolidatedTurns(id)
      this.clearFailureBackoff(id)
      this.kb.setMeta(id, 'last_consolidated_at', finishedAt)
      this.kb.setMeta(id, 'last_consolidation_error', '')

      // Schedule automatic continuation after BOTH auto AND manual runs when eligible tail work remains (fixes F5)!
      if (!this.disposed) {
        const cfg = this.settings.get()
        if (cfg.autoConsolidate && this.hasAutoEligibleWork(id, cfg)) {
          this.scheduleIdle(id, CONTINUATION_DELAY_MS)
        }
      }

      return {
        family: id,
        skipped: false,
        route,
        processedTurns: totalProcessed,
        partialSlicesAdvanced: totalPartialSlices,
        upsertedCards: totalUpserted,
        conflictsSkipped,
        overviewSkippedCount,
        remainingTurns,
        finishedAt,
      }
    } catch (error) {
      if (!this.disposed) this.handleConsolidationFailure(id, error, isManual)
      throw error
    } finally {
      this.controllers.delete(runController)
      if (!this.controllers.size) this.onIdle?.()
      this.runningFamilies.delete(id)
      try {
        this.kb.releaseConsolidationLease(id, this.instanceId)
      } catch {
        // Ignore lease release errors during shutdown.
      }
    }
  }

  async callBatchWithTimeout(llm, req) {
    const batchController = new AbortController()
    const onParentAbort = () => batchController.abort(req.parentSignal?.reason ?? new Error('整理任务已取消'))
    if (req.parentSignal) {
      if (req.parentSignal.aborted) onParentAbort()
      else req.parentSignal.addEventListener('abort', onParentAbort, { once: true })
    }
    const timer = setTimeout(() => batchController.abort(new Error('单批知识库整理请求超时')), BATCH_TIMEOUT_MS)
    timer.unref?.()

    let onBatchAbort
    const abortPromise = new Promise((_resolve, reject) => {
      onBatchAbort = () => {
        const reason = batchController.signal.reason
        reject(reason instanceof Error ? reason : new Error(String(reason || '整理任务已中止')))
      }
      if (batchController.signal.aborted) {
        onBatchAbort()
      } else {
        batchController.signal.addEventListener('abort', onBatchAbort, { once: true })
      }
    })

    const llmPromise = this.callLlmText(llm, {
      provider: req.provider,
      model: req.model,
      system: req.system,
      userPrompt: req.userPrompt,
      signal: batchController.signal,
    })
    // Prevent unhandled rejection if abortPromise wins before a non-cooperative adapter settles
    llmPromise.catch(() => {})

    try {
      const result = await Promise.race([llmPromise, abortPromise])
      batchController.signal.throwIfAborted()
      return result
    } finally {
      clearTimeout(timer)
      if (onBatchAbort) {
        batchController.signal.removeEventListener('abort', onBatchAbort)
      }
      if (req.parentSignal) {
        req.parentSignal.removeEventListener('abort', onParentAbort)
      }
    }
  }

  async callLlmText(llm, req) {
    const stream = llm.stream({
      provider: req.provider,
      model: req.model,
      purpose: CONSOLIDATOR_PURPOSE,
      system: req.system,
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: req.userPrompt }],
        },
      ],
      maxTokens: 8192,
      signal: req.signal,
    })

    /** @type {Map<number, { deltaText: string, finalText?: string, closed: boolean }>} */
    const blocks = new Map()
    const order = []
    let finishReason

    const ensureBlock = (rawIndex) => {
      const idx = Number.isInteger(rawIndex) ? rawIndex : 0
      let entry = blocks.get(idx)
      if (!entry) {
        entry = { deltaText: '', closed: false }
        blocks.set(idx, entry)
        order.push(idx)
      }
      return entry
    }

    for await (const chunk of stream) {
      if (!chunk || typeof chunk !== 'object') continue
      if (chunk.type === 'block-start' && chunk.blockType === 'text') {
        ensureBlock(chunk.index)
      } else if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        const entry = ensureBlock(chunk.index)
        if (!entry.closed) {
          entry.deltaText += chunk.text
        }
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        const entry = ensureBlock(chunk.index)
        if (!entry.closed) {
          if (typeof chunk.block.text === 'string') {
            entry.finalText = chunk.block.text
          }
          entry.closed = true
        }
      } else if (chunk.type === 'finish') {
        finishReason = chunk.reason
      }
    }

    if (!finishReason) {
      throw new Error('模型流异常中断：未收到 finish 完成事件')
    }

    const kind = finishReason.kind
    if (kind === 'error' || kind === 'aborted') {
      const detail = finishReason.failure?.message || `模型流异常终止 (${kind})`
      throw new Error(detail)
    }
    if (kind === 'max-tokens' || kind === 'length') {
      throw Object.assign(
        new Error('整理模型输出达到最大 Token 限制被截断，已拒绝不完整响应'),
        { code: 'EMAXTOKENS' },
      )
    }
    if (kind !== 'stop') {
      throw new Error(`整理模型流返回不支持的终止状态 (${String(kind)})`)
    }

    const assembledParts = []
    for (const idx of order) {
      const entry = blocks.get(idx)
      if (!entry) continue
      const piece = entry.finalText !== undefined ? entry.finalText : entry.deltaText
      if (piece) assembledParts.push(piece)
    }

    return assembledParts.join('')
  }

  dispose() {
    this.disposed = true
    for (const timer of this.timers.values()) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const controller of this.controllers) {
      try {
        controller.abort(new Error('Chat Mode plugin disposed'))
      } catch {
        // Ignore abort errors.
      }
    }
  }

  whenIdle() {
    if (!this.controllers.size) return Promise.resolve()
    return new Promise(resolve => { this.onIdle = resolve })
  }
}
