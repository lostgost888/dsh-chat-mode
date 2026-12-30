/**
 * @lostgost/dsh-chat-mode — Host Plugin Entry
 *
 * Implements:
 *   1. Fail-closed dual-layer tool allowlist lock + cross-host sync:
 *      - Independent `agent/pre-step` admission blocker decoupled from `tools.guard()`.
 *      - `SettingsStore` disk watcher + synchronous `syncFromDiskIfChanged()` across `tools.guard`,
 *        assembly, `agent/pre-step`, final transport and `state` (B captures ToolStep before assembly).
 *      - Per-(session, component) health tracking (`isolation-lock`, `persona-l0`, `turn-archive`).
 *   2. Complete chat-scoped persona (`deployment:persona-prefix`, `interpolate: false`) separate from
 *      dynamic L0 family KB runtime context (`chat-mode:kb-digest`).
 *   3. Exact per-step multi-model turn attribution (fixes T4 + F3):
 *      each model family archives ONLY the user messages & attachments admitted up through its
 *      executed step(s) (never leaking later mid-turn steered inputs backward), and failed
 *      `assistant/attempt` steps are attributed to their actual target family & endReason.
 *   4. Strict management API concurrency guards (explicit `force: true` required for unconditional
 *      card override/delete) + `resume_auto_consolidate` control.
 */

import { randomUUID } from 'node:crypto'
import { basename, isAbsolute } from 'node:path'
import { statSync } from 'node:fs'
import { createDispatchBoundary } from './transport.js'
import { inheritedCandidates, narrowRestriction, staleHistory, visibleTools } from './tool-compat.js'
import { openStorage } from './storage.js'
import { BUILTIN_FAMILIES, resolveAgentRoute, resolveModelFamily, sanitizeFamilyId } from './family.js'
import {
  DEFAULT_PERSONA_TEXT,
  DEFAULT_SETTINGS,
  SettingsStore,
  resolveEffectivePersona,
} from './config.js'
import {
  AGY_CAPABLE_FAMILIES,
  CHAT_GUIDANCE,
  agyAgentNameOf,
  resolveAgyAgentsRoot,
  syncAgyAgentFile,
} from './persona.js'
import { ChatKnowledgeBaseManager } from './kb-store.js'
import { KnowledgeConsolidator } from './consolidator.js'
import { ChatMediaStore } from './media-store.js'
import { WORKSPACE_SAVE_TOOL, createWorkspaceSaveTool } from './workspace-save.js'
import { handleDeskRequest } from './memory-desk.js'
import { resolveConfiguredTimeZone, resolveEffectiveTimeZone, resolveSessionTurnTimeZone, resolveSystemTimeZone } from './timezone.js'
import {
  BUILTIN_CHAT_ALLOWED_TOOLS,
  FORBIDDEN_CHAT_TOOLS,
  OWN_CHAT_KB_TOOLS,
  buildAllowedToolSet,
  classifyToolCapability,
  createChatKbTools,
  isForbiddenChatTool,
} from './tools.js'

export const name = 'local-chat-kb-host'
export const inject = []
export const CHAT_PRESET_ID = 'local-chat-kb'
export const API_ROUTE_PATH = '/plugins/local-chat-kb/api'

const PRESET_BUNDLED_WEB_TOOLS = new Set(['web_search', 'web_fetch'])

/**
 * Cordis-safe optional service reader.
 * In real Cordis (`typeof scopeCtx.get === 'function'`), NEVER falls back to direct
 * property access (`scopeCtx[serviceName]`), which throws `cannot get property "<name>" without inject`
 * when a service is not declared in top-level `inject` or not yet mounted!
 */
function readOptionalService(scopeCtx, serviceName) {
  if (!scopeCtx) return undefined
  if (typeof scopeCtx.get === 'function') {
    try {
      return scopeCtx.get(serviceName)
    } catch {
      return undefined
    }
  }
  try {
    return scopeCtx[serviceName]
  } catch {
    return undefined
  }
}

/**
 * Read a service scoped to `agent.ctx` (preserving Cordis scoped `this.ctx` binding when injected
 * by `AgentLoop`, while gracefully falling back to `agent.ctx.get()` if uninjected).
 */
function readAgentService(agentCtx, serviceName) {
  if (!agentCtx) return undefined
  try {
    const direct = agentCtx[serviceName]
    if (direct !== undefined) return direct
  } catch {
    // Direct property access threw `without inject`; fall through to `.get()`.
  }
  return readOptionalService(agentCtx, serviceName)
}

function safeLogger(scopeCtx) {
  try {
    return scopeCtx?.logger
  } catch {
    return undefined
  }
}

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i
const MAX_API_BODY_BYTES = 128 * 1024
const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
}

const DIGEST_SECTION = 'chat-mode:kb-digest'
const CHAT_KB_SOURCE_KIND = 'dsh-chat-kb'
const DIRECTORY_SECTION = 'working-directory:current'
const privateTools = new Set([...OWN_CHAT_KB_TOOLS, WORKSPACE_SAVE_TOOL])
const allowedFor = settings => buildAllowedToolSet(settings.extraAllowedTools, settings.workspaceEnabled)

// Mnemon identifies its own messages by producer metadata, not by the text of the reminder.
function isMnemonMessage(msg) {
  const s = msg?.source
  return s?.kind === 'dsh-mnemon' || s?.kind === 'plugin:dsh-mnemon' || (s?.kind === 'plugin' && s.plugin === 'dsh-mnemon')
}
const isMnemonSection = s => typeof s?.name === 'string' && s.name.startsWith('mnemon:')

function isChatKbMessage(msg) {
  return msg?.source?.kind === CHAT_KB_SOURCE_KIND
}

function chatKbMessageText(msg) {
  const block = msg?.content?.[0]
  return Array.isArray(msg?.content) && msg.content.length === 1 && block?.type === 'text'
    ? String(block.text || '')
    : ''
}

function readActiveChatKbDigest(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes) || typeof session?.eventAt !== 'function' || typeof session?.deriveEventMessage !== 'function') {
    return undefined
  }
  for (let i = nodes.length - 1; i >= 0; i -= 1) {
    const event = session.eventAt(nodes[i])
    if (event?.type !== 'user/message' && event?.type !== 'developer/message') continue
    const msg = session.deriveEventMessage(event)
    if (isChatKbMessage(msg)) return chatKbMessageText(msg)
  }
  return undefined
}

function runtimeSnapshotSections(msg) {
  const s = msg?.source
  return s?.kind === 'runtime-context' && s.form === 'snapshot' && Array.isArray(s.sections) ? s.sections : []
}

function retainSnapshotSections(msg, keep) {
  const body = sections => sections.map(s => s.text).join('\n\n').replace(/<\/system-reminder\s*>/gi, tag => `<\\${tag.slice(1)}`)
  const oldBody = body(runtimeSnapshotSections(msg))
  const block = msg.content?.[0]
  if (msg.role !== 'user' || msg.content?.length !== 1 || block?.type !== 'text' || !block.text.includes(oldBody)) {
    throw new Error('无法保留混合上下文中的其他段落，已停止本次对话请求。')
  }
  return { ...msg, source: { ...msg.source, sections: keep }, content: [{ ...block, text: block.text.replace(oldBody, () => body(keep)) }] }
}

// Only project the host's tagged facts. Preserve sandbox restrictions (including
// the mode) but redact its JSON-quoted absolute paths from the model's copy.
function privateSection(section) {
  if (section.name !== 'sandbox:policy') return section
  const text = section.text.replace(/"(?:[^"\\]|\\.)*"/gu, literal => {
    const value = JSON.parse(literal)
    return isAbsolute(value) ? '"[目录已隐藏]"' : literal
  })
  return text === section.text ? section : { ...section, text }
}

function withoutWorkspace(request) {
  if (!Array.isArray(request.messages)) return request
  let changed = false
  const messages = request.messages.flatMap(msg => {
    const sections = runtimeSnapshotSections(msg)
    if (!sections.length) return [msg]
    const keep = sections.filter(s => s.name !== DIRECTORY_SECTION).map(privateSection)
    if (keep.length === sections.length && keep.every((s,i) => s === sections[i])) return [msg]
    changed = true
    return keep.length ? [retainSnapshotSections(msg, keep)] : []
  })
  return changed ? { ...request, messages } : request
}

// Only retire auto-produced memory from the model-visible surface. Keep original events,
// user quotes, and unrelated runtime-context sections (including the current family digest).
function retireOldChatContext(session, digest, { keepChatKb = false, keepRuntimeDigest = true, leaving = false, refreshFamily } = {}) {
  const replacements = []
  let keepChatKbSeq = null
  if (keepChatKb || refreshFamily) {
    for (let i = session.surface.nodes.length - 1; i >= 0; i -= 1) {
      const seq = session.surface.nodes[i]
      const event = session.eventAt(seq)
      if (event?.type !== 'user/message' && event?.type !== 'developer/message') continue
      const msg = session.deriveEventMessage(event)
      if (isChatKbMessage(msg) && (refreshFamily || chatKbMessageText(msg) === digest)) {
        keepChatKbSeq = seq
        break
      }
    }
  }
  for (const seq of session.surface.nodes) {
    const event = session.eventAt(seq)
    if (event?.type !== 'user/message' && event?.type !== 'developer/message') continue
    const msg = session.deriveEventMessage(event)
    const intent = { surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq }, sourceEventSeqs: [seq] }
    if (isChatKbMessage(msg)) {
      if (keepChatKb && seq === keepChatKbSeq) continue
      if (refreshFamily && seq === keepChatKbSeq) {
        replacements.push(['user/message', {
          id: randomUUID(), role: 'user', source: { kind: CHAT_KB_SOURCE_KIND, family: refreshFamily },
          content: [{ type: 'text', text: digest }],
        }, intent])
        continue
      }
      replacements.push(['user/message', {
        id: randomUUID(), role: 'user', source: { kind: 'dsh-chat-mode', form: 'retired-context' },
        content: [{ type: 'text', text: '<system-reminder>此处的旧自动上下文已撤回。</system-reminder>' }],
      }, intent])
      continue
    }
    const sections = runtimeSnapshotSections(msg)
    if ((leaving || !isMnemonMessage(msg)) && !sections.length) continue
    const keep = sections.filter(s => (leaving || !isMnemonSection(s)) && !(s.name === DIGEST_SECTION && (!keepRuntimeDigest || s.text !== digest)))
    if ((leaving || !isMnemonMessage(msg)) && keep.length === sections.length) continue
    if (keep.length) {
      replacements.push(['user/message', { ...retainSnapshotSections(msg, keep), id: randomUUID() }, intent])
    } else {
      // pre-step receives a proposed step. V4 forbids developer/message before the real step/start.
      // This producer-tagged (not human) replacement is valid without an open step, even on cold replay.
      replacements.push(['user/message', {
        id: randomUUID(), role: 'user', source: { kind: 'dsh-chat-mode', form: 'retired-context' },
        content: [{ type: 'text', text: '<system-reminder>此处的旧自动上下文已撤回。</system-reminder>' }],
      }, intent])
    }
  }
  if (replacements.length) session.append(replacements)
}

export function readSessionEvents(session) {
  if (!session) return []
  if (typeof session.snapshotEvents === 'function') {
    try {
      const snap = session.snapshotEvents(0)
      if (Array.isArray(snap)) return snap
    } catch {
      // Fall through
    }
  }
  if (Array.isArray(session.events)) return session.events
  if (typeof session.eventAt === 'function' && typeof session.length === 'number') {
    const out = []
    for (let i = 0; i < session.length; i += 1) {
      const ev = session.eventAt(i)
      if (ev) out.push(ev)
    }
    return out
  }
  return []
}

const PRESET_CONFLICT = '对话模式的会话记录与实际预设不一致，请重新打开或新建会话。'

export function resolveAgentPreset(agent, rootCtx) {
  if (!agent) return ''
  const presets = readOptionalService(rootCtx, 'agentPresets')
  const composed = presets?.composedPreset?.(agent.ctx)?.trim()
  const committed = presets?.presetForSession?.(agent.session)?.trim()
  const recorded = committed || recordedPreset(agent)
  if (composed && recorded && composed !== recorded && [composed, recorded].includes(CHAT_PRESET_ID)) {
    throw new Error(PRESET_CONFLICT)
  }
  return composed || recorded
}

function recordedPreset(agent) {
  const events = readSessionEvents(agent.session)
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i]
    if (ev?.type === 'agent-preset/selected' && typeof ev.data?.agentPreset === 'string' && ev.data.agentPreset.trim()) {
      return ev.data.agentPreset.trim()
    }
  }

  const headerPreset = agent?.session?.header?.agentPreset
  return typeof headerPreset === 'string' ? headerPreset.trim() : ''
}

export function isChatPresetAgent(agent, rootCtx) {
  return agent?.session?.header?.origin !== 'subagent' && resolveAgentPreset(agent, rootCtx) === CHAT_PRESET_ID
}

function isRealUserMessageEvent(event) {
  if (!event || event.type !== 'user/message') return false
  const msg = event.data?.message ?? event.data
  if (!msg || typeof msg !== 'object') return false
  const source = msg.source
  if (source && typeof source === 'object') {
    if (typeof source.form === 'string' && source.form !== '') return false
    if (typeof source.kind === 'string' && source.kind !== '' && source.kind !== 'user') return false
  }
  return true
}

/**
 * Extract structured attachment metadata from DSH's `ImageBlock.attachment` / `FileBlock.attachment`
 * (with fallback to top-level fields for unit test fixtures).
 */
function formatAttachmentLabel(block, origin) {
  const att = block.attachment && typeof block.attachment === 'object' ? block.attachment : block
  const kind = block.type === 'image' ? '图片附件' : block.type === 'file' ? '文件附件' : `媒体块(${block.type})`
  const details = []
  const idVal = att.attachmentId || att.id || att.sha256 || block.attachmentId || block.id || (typeof att.url === 'string' ? att.url.slice(0, 48) : '')
  const nameVal = att.name || att.filename || att.title || block.name || block.filename
  const mimeVal = att.mediaType || att.mimeType || block.mediaType || block.mimeType
  const bytesVal = Number.isFinite(att.bytes) ? Number(att.bytes) : (Number.isFinite(block.bytes) ? Number(block.bytes) : undefined)
  const widthVal = Number.isFinite(att.width) ? Number(att.width) : undefined
  const heightVal = Number.isFinite(att.height) ? Number(att.height) : undefined

  if (idVal) details.push(`id=${String(idVal)}`)
  if (nameVal) details.push(`name=${String(nameVal)}`)
  if (mimeVal) details.push(`mime=${String(mimeVal)}`)
  if (bytesVal !== undefined) details.push(`bytes=${bytesVal}`)
  if (widthVal !== undefined && heightVal !== undefined) details.push(`${widthVal}x${heightVal}`)

  return {
    label: details.length > 0 ? `[${kind}: ${details.join(' ')}]` : `[${kind}]`,
    meta: {
      type: String(block.type || 'attachment'),
      ...(idVal ? { attachmentId: String(idVal), id: String(idVal) } : {}),
      ...(nameVal ? { name: String(nameVal) } : {}),
      ...(mimeVal ? { mediaType: String(mimeVal) } : {}),
      ...(bytesVal !== undefined ? { bytes: bytesVal } : {}),
      ...(block.type === 'image' && att.attachmentId ? { origin, ref: {
        attachmentId: att.attachmentId, mediaType: mimeVal, bytes: bytesVal, width: widthVal, height: heightVal,
        ...(nameVal ? { name: nameVal } : {}), ...(att.originalDimensions ? { originalDimensions: att.originalDimensions } : {}),
      } } : {}),
      ...(widthVal !== undefined ? { width: widthVal } : {}),
      ...(heightVal !== undefined ? { height: heightVal } : {}),
    },
  }
}

function extractMessageContent(msg, origin) {
  const content = Array.isArray(msg?.content) ? msg.content : []
  const parts = []
  const attachments = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const cleaned = block.text.replace(/^\r?\n+|\r?\n+$/g, '')
      if (cleaned.trim()) {
        parts.push(cleaned)
      }
    } else if (block.type === 'image' || block.type === 'file' || block.type === 'audio' || block.type === 'video' || block.type === 'attachment') {
      const formatted = formatAttachmentLabel(block, origin)
      parts.push(formatted.label)
      attachments.push(formatted.meta)
    }
  }
  return {
    text: parts.join('\n'),
    attachments,
  }
}

/**
 * Preserve all distinct DSH `TurnEndReasonMap` kinds (`max-tokens`, `blocked`, `forked`,
 * `interrupted`, `cancelled`/`aborted`, `error`, `complete`/`completed`).
 */
function normalizeTurnEndReason(rawReason, assistantInterrupted) {
  const kind = typeof rawReason === 'string'
    ? rawReason.trim().toLowerCase()
    : typeof rawReason?.kind === 'string'
      ? rawReason.kind.trim().toLowerCase()
      : ''

  if (kind === 'max-tokens' || kind === 'length') return 'max-tokens'
  if (kind === 'blocked') return 'blocked'
  if (kind === 'forked') return 'forked'
  if (kind === 'aborted' || kind.includes('cancel') || kind.includes('abort')) return 'cancelled'
  if (kind === 'error' || kind.includes('error') || kind.includes('fail')) return 'error'
  if (kind === 'interrupted' || kind.includes('interrupt') || assistantInterrupted) return 'interrupted'
  return 'complete'
}

function readEventHeaderRoute(ev) {
  if (!ev || typeof ev !== 'object') return null
  if (ev.type === 'request/context' && ev.data && typeof ev.data === 'object' && (ev.data.provider || ev.data.model)) {
    return {
      provider: String(ev.data.provider ?? '').trim(),
      model: String(ev.data.model ?? '').trim(),
    }
  }
  const cfg = ev.data?.config ?? ev.data?.header?.config
  if (cfg && typeof cfg === 'object' && (cfg.provider || cfg.model)) {
    return {
      provider: String(cfg.provider ?? '').trim(),
      model: String(cfg.model ?? '').trim(),
    }
  }
  return null
}

/**
 * Extract completed turn content, attachments, endReason, AND exact per-family step
 * segments (fixes T4 + F3):
 *   - Tracks `admittedUserMsgs` chronologically so each family segment receives ONLY
 *     the user messages & attachments admitted up through that family's executed step(s)
 *     (later mid-turn `steer` messages/files NEVER leak backward into earlier families!).
 *   - Captures failed `assistant/attempt` events (when a step sends a request to a model
 *     that fails with `finish.error` / `aborted` without committing an `assistant/message`)
 *     under the failing family's own segment and `endReason`!
 */
export function extractCompletedTurn(session, endedTurnNumber, turnEndData) {
  const events = readSessionEvents(session)
  if (events.length === 0) return null

  let sessionTitle = typeof session?.header?.title === 'string' ? session.header.title.trim() : ''
  let prevTurnEndIdx = -1
  let targetTurnEndIdx = -1
  let endEventReason = turnEndData?.reason
  let runningEpochRoute = null

  for (let i = 0; i < events.length; i += 1) {
    const ev = events[i]
    if (!ev) continue
    if (ev.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
      sessionTitle = ev.data.title.trim()
    }
    if (i <= (prevTurnEndIdx >= 0 ? prevTurnEndIdx : i)) {
      const hdr = readEventHeaderRoute(ev)
      if (hdr) runningEpochRoute = hdr
    }
    if (ev.type === 'turn/end') {
      const tNum = ev.data?.turn
      if (endedTurnNumber !== undefined && tNum === endedTurnNumber) {
        targetTurnEndIdx = i
        if (endEventReason === undefined) endEventReason = ev.data?.reason
        break
      }
      prevTurnEndIdx = i
    }
  }

  // Re-establish epoch route right before `slice` starts
  let currentStepRoute = null
  for (let i = 0; i <= prevTurnEndIdx; i += 1) {
    const hdr = readEventHeaderRoute(events[i])
    if (hdr) currentStepRoute = hdr
  }

  const endIdx = targetTurnEndIdx >= 0 ? targetTurnEndIdx : events.length - 1
  const slice = events.slice(prevTurnEndIdx + 1, endIdx + 1)

  const turnNumber = Number.isInteger(endedTurnNumber) && endedTurnNumber > 0
    ? endedTurnNumber
    : Math.max(1, events.filter(e => e?.type === 'turn/start').length)

  let hasRealUserMessage = false
  let assistantInterrupted = false
  let recordedSource
  let stepOrdinal = 0
  /** @type {Array<{ text: string, attachments: any[] }>} */
  const admittedUserMsgs = []
  const userTexts = []
  const assistantTexts = []
  const mediaNotes = []
  const allAttachments = []
  // A response can arrive after a model switch. Only the call that produced it owns the picture.
  const imageCalls = new Map()
  const registerImageCall = (id, name, args, route) => {
    if (!id || !/image|imagine|sketch/i.test(name) || /(?:read|view)_image/i.test(name)) return
    let input
    try { input = typeof args === 'string' ? JSON.parse(args) : args } catch { /* Only used to distinguish an edit. */ }
    const edit = /edit/i.test(name) || Boolean(input?.referenceImages?.length || input?.imagePaths?.length)
    imageCalls.set(id, { route, origin: edit ? 'edited' : 'generated' })
  }

  /**
   * @type {Map<string, {
   *   family: string,
   *   provider: string,
   *   model: string,
   *   maxUserCount: number,
   *   texts: string[],
   *   mediaNotes: string[],
   *   toolNotes: string[],
   *   attachments: any[],
   *   hasAssistantMessage: boolean,
   *   hasFailedAttempt: boolean,
   *   interrupted: boolean,
   *   attemptEndReason: string,
   *   lastStepOrdinal: number,
   * }>}
   */
  const familyBuckets = new Map()

  const ensureBucket = (stepRoute) => {
    const fam = resolveModelFamily(stepRoute)
    let bucket = familyBuckets.get(fam)
    if (!bucket) {
      bucket = {
        family: fam,
        provider: stepRoute.provider,
        model: stepRoute.model,
        maxUserCount: 0,
        texts: [],
        mediaNotes: [],
        toolNotes: [],
        attachments: [],
        hasAssistantMessage: false,
        hasFailedAttempt: false,
        interrupted: false,
        attemptEndReason: '',
        lastStepOrdinal: 0,
      }
      familyBuckets.set(fam, bucket)
    } else {
      if (stepRoute.provider) bucket.provider = stepRoute.provider
      if (stepRoute.model) bucket.model = stepRoute.model
    }
    return bucket
  }

  for (const ev of slice) {
    if (!ev) continue
    const hdr = readEventHeaderRoute(ev)
    if (hdr) {
      currentStepRoute = hdr
      continue
    }
    if (isRealUserMessageEvent(ev)) {
      hasRealUserMessage = true
      const msg = ev.data?.message ?? ev.data
      const extracted = extractMessageContent(msg, 'user')
      admittedUserMsgs.push({
        text: extracted.text,
        attachments: extracted.attachments,
      })
      if (extracted.text) userTexts.push(extracted.text)
      allAttachments.push(...extracted.attachments)
    } else if (ev.type === 'assistant/message') {
      stepOrdinal += 1
      const msg = ev.data?.message ?? ev.data
      const stepInterrupted = ev.data?.interrupted === true || msg?.interrupted === true
      if (stepInterrupted) {
        assistantInterrupted = true
      }

      let stepRoute = null
      if (msg?.source && typeof msg.source === 'object' && (msg.source.provider || msg.source.model)) {
        stepRoute = {
          provider: String(msg.source.provider ?? '').trim(),
          model: String(msg.source.model ?? '').trim(),
        }
      } else if (currentStepRoute) {
        stepRoute = currentStepRoute
      } else if (runningEpochRoute) {
        stepRoute = runningEpochRoute
      }
      if (stepRoute) {
        recordedSource = stepRoute
      }

      const extracted = extractMessageContent(msg, 'generated')
      if (extracted.text) assistantTexts.push(extracted.text)
      allAttachments.push(...extracted.attachments)

      const stepMediaNotes = []
      const stepToolNotes = []
      const content = Array.isArray(msg?.content) ? msg.content : []
      for (const block of content) {
        if (block?.type === 'tool-call' && typeof block.name === 'string') {
          registerImageCall(block.id, block.name, block.arguments, stepRoute)
          if (/imagine|image|video/i.test(block.name)) {
            mediaNotes.push(`[调用媒体工具: ${block.name}]`)
            stepMediaNotes.push(`[调用媒体工具: ${block.name}]`)
          } else {
            stepToolNotes.push(`[调用工具: ${block.name}]`)
          }
        }
      }

      if (stepRoute) {
        const bucket = ensureBucket(stepRoute)
        bucket.maxUserCount = Math.max(bucket.maxUserCount, admittedUserMsgs.length)
        bucket.hasAssistantMessage = true
        bucket.hasFailedAttempt = false
        if (stepInterrupted) bucket.interrupted = true
        bucket.lastStepOrdinal = stepOrdinal
        if (extracted.text) bucket.texts.push(extracted.text)
        bucket.mediaNotes.push(...stepMediaNotes)
        bucket.toolNotes.push(...stepToolNotes)
        bucket.attachments.push(...extracted.attachments)
      }
    } else if (ev.type === 'tool/call') {
      const call = ev.data
      if (call && !imageCalls.has(call.callId)) registerImageCall(call.callId, call.name, call.arguments, currentStepRoute || recordedSource)
    } else if (ev.type === 'tool/result') {
      const msg = ev.data?.message
      const call = imageCalls.get(msg?.toolCallId)
      if (!call || msg.isError || ev.data.error) continue
      const images = (msg.content ?? []).filter(b => b?.type === 'image' && b.attachment?.attachmentId)
        .map(b => formatAttachmentLabel(b, call.origin).meta)
      allAttachments.push(...images)
      if (call.route) ensureBucket(call.route).attachments.push(...images)
    } else if (ev.type === 'assistant/attempt') {
      stepOrdinal += 1
      const attemptSource = ev.data?.source
      let stepRoute = null
      if (attemptSource && typeof attemptSource === 'object' && (attemptSource.provider || attemptSource.model)) {
        stepRoute = {
          provider: String(attemptSource.provider ?? '').trim(),
          model: String(attemptSource.model ?? '').trim(),
        }
      } else if (currentStepRoute) {
        stepRoute = currentStepRoute
      } else if (runningEpochRoute) {
        stepRoute = runningEpochRoute
      }
      if (stepRoute) {
        recordedSource = stepRoute
        const bucket = ensureBucket(stepRoute)
        bucket.maxUserCount = Math.max(bucket.maxUserCount, admittedUserMsgs.length)
        bucket.hasFailedAttempt = true
        bucket.lastStepOrdinal = stepOrdinal
        const attemptFinish = ev.data?.stream?.finish ?? ev.data?.reason ?? endEventReason
        bucket.attemptEndReason = normalizeTurnEndReason(attemptFinish, false)
      }
    }
  }

  if (!hasRealUserMessage) {
    return {
      skippedNonUserTurn: true,
      turnNumber,
    }
  }

  const userText = userTexts.join('\n\n').replace(/^\n+|\n+$/g, '')
  const assistantText = [...assistantTexts, ...(assistantTexts.length === 0 ? mediaNotes : [])]
    .join('\n\n')
    .replace(/^\n+|\n+$/g, '')
  if (!userText.trim() && !assistantText.trim()) {
    return {
      skippedNonUserTurn: true,
      turnNumber,
    }
  }

  const endReason = normalizeTurnEndReason(endEventReason, assistantInterrupted)

  const familySegments = [...familyBuckets.values()].map(bucket => {
    const seenUsers = bucket.maxUserCount > 0
      ? admittedUserMsgs.slice(0, bucket.maxUserCount)
      : admittedUserMsgs
    const segUserText = seenUsers.map(u => u.text).filter(Boolean).join('\n\n').replace(/^\n+|\n+$/g, '')
    const segUserAttachments = seenUsers.flatMap(u => u.attachments)
    const segAssistantText = [
      ...bucket.texts,
      ...(bucket.texts.length === 0 ? (bucket.mediaNotes.length > 0 ? bucket.mediaNotes : bucket.toolNotes) : []),
    ].join('\n\n').replace(/^\n+|\n+$/g, '')

    let segEndReason = endReason
    if (familyBuckets.size > 1) {
      if (bucket.hasFailedAttempt && (!bucket.hasAssistantMessage || bucket.lastStepOrdinal === stepOrdinal)) {
        segEndReason = bucket.attemptEndReason && bucket.attemptEndReason !== 'complete'
          ? bucket.attemptEndReason
          : (endReason !== 'complete' ? endReason : 'error')
      } else if (bucket.interrupted) {
        segEndReason = 'interrupted'
      } else if (bucket.lastStepOrdinal === stepOrdinal) {
        segEndReason = endReason
      } else {
        segEndReason = 'complete'
      }
    }

    return {
      family: bucket.family,
      provider: bucket.provider,
      model: bucket.model,
      userText: segUserText,
      assistantText: segAssistantText,
      endReason: segEndReason,
      attachments: [...segUserAttachments, ...bucket.attachments],
    }
  })

  return {
    skippedNonUserTurn: false,
    sessionTitle,
    turnNumber,
    userText,
    assistantText,
    endReason,
    attachments: allAttachments,
    recordedSource,
    familySegments,
  }
}

export function sameOriginLoopback(req) {
  const remote = String(req.socket?.remoteAddress ?? '')
  const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1'
  if (!isLoopback) return false

  const host = String(req.headers?.host ?? '')
  if (!LOOPBACK_HOST.test(host)) return false

  const origin = req.headers?.origin
  if (origin === undefined || origin === '') return true
  if (typeof origin !== 'string') return false
  if (/^app:/i.test(origin)) return true
  try {
    const parsed = new URL(origin)
    const expected = new URL(`http://${host}`)
    return parsed.protocol === expected.protocol && parsed.host === expected.host
  } catch {
    return false
  }
}

async function readJsonBody(req) {
  // Archive edits contain whole messages and can exceed the small settings-patch limit.
  const archiveEdit = req.headers?.['x-dcm-operation'] === 'archive_edit'
  const maxBytes = archiveEdit ? 8 * 1024 * 1024 : MAX_API_BODY_BYTES
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    total += chunk.length
    if (total > maxBytes) {
      throw Object.assign(new Error(`请求体超出上限 (${maxBytes} 字节)`), { code: 'ETOOLARGE' })
    }
    chunks.push(chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (!raw) return {}
  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (err) {
    throw Object.assign(new Error(`非法 JSON: ${err?.message ?? err}`), { code: 'EBADOP' })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('请求体必须是 JSON 对象'), { code: 'EBADOP' })
  }
  if (archiveEdit && parsed.op !== 'archive_edit') throw Object.assign(new Error('归档编辑请求类型不一致'), { code: 'EBADOP' })
  return parsed
}

function sendJson(res, status, payload) {
  res.writeHead(status, JSON_HEADERS)
  res.end(JSON.stringify(payload))
}

export function apply(ctx, rawConfig = {}) {
  const profile = readOptionalService(ctx, 'profileContext')
  const profileKey = profile?.dir ? basename(profile.dir) : (process.env.DSH_PROFILE || rawConfig.profileKey)
  return applyWithDependencies(ctx, {}, { profileKey, installDir: profile?.dir })
}

// Dependencies are supplied only by the Host entry above or isolated tests, never by management requests.
export function applyWithDependencies(ctx, rawConfig = {}, dependencies = {}) {
  const storage = openStorage(dependencies)
  const { layout, profileKey } = storage
  const dataRoot = layout.dataDir
  const settingsStore = new SettingsStore(dataRoot, rawConfig, { watchDisk: true, storage })
  const kb = new ChatKnowledgeBaseManager(layout)
  const media = new ChatMediaStore({ kb, getAttachments: () => readOptionalService(ctx, 'attachments') })
  const agyAgentsTarget = resolveAgyAgentsRoot(dependencies)
  const syncedAgyFamilies = new Set()
  let stopping = false
  const inFlight = new Set()
  const workspaceWrites = new Set()
  const trackOperation = promise => {
    inFlight.add(promise)
    const done = () => inFlight.delete(promise)
    promise.then(done, done)
    return promise
  }
  const toolMedia = {
    read: (...args) => trackOperation(media.read(...args)),
    list: (...args) => trackOperation(media.list(...args)),
    isAssociated: (...args) => media.isAssociated(...args),
  }
  const picker = () => {
    const cap = readOptionalService(ctx, 'directoryPicker')?.capability?.()
    return cap?.kind === 'native' && typeof cap.pick === 'function' ? cap : null
  }

  const isAntigravityRegistered = () => {
    const llmSvc = readOptionalService(ctx, 'llm')
    if (!llmSvc) return false
    if (llmSvc.adapters instanceof Map) return llmSvc.adapters.has('antigravity')
    if (typeof llmSvc.listProviders === 'function') {
      try {
        return llmSvc.listProviders().some(p => p?.id === 'antigravity')
      } catch {
        return false
      }
    }
    return false
  }

  const syncAgyAgentForRoute = (route = {}, { force = false } = {}) => {
    const family = sanitizeFamilyId(route.family || resolveModelFamily(route))
    const canMirror = force || !agyAgentsTarget.isSystemDefault || isAntigravityRegistered()
    if (!canMirror || !storage.healthy || stopping) return null
    try {
      const result = syncAgyAgentFile({
        dataRoot: layout, profileKey,
        agyAgentsRoot: agyAgentsTarget.path,
        isSystemDefault: agyAgentsTarget.isSystemDefault,
        family,
        route: { ...route, family },
        requireExistingGeminiConfig: agyAgentsTarget.isSystemDefault,
      })
      storage.reportIssue('AGY', result.warnings?.join('；'), family)
      if (result?.synced && !result.warnings?.length) syncedAgyFamilies.add(family)
      else if (force) throw new Error(result.warnings?.join('；') || 'AGY 人设镜像未就绪。')
      return result
    } catch (err) {
      storage.reportIssue('AGY', err.message, family)
      if (force) throw err
      safeLogger(ctx)?.warn?.(`[dsh-chat-mode] 同步 AGY 自定义 Agent (${family}) 失败：`, err)
      return null
    }
  }

  const desk = {
    kb,
    media,
    rootCtx: ctx,
    getController: () => readOptionalService(ctx, 'desktopFiles'),
    onPersonaUpdated: (family) => {
      if (AGY_CAPABLE_FAMILIES.includes(family) || syncedAgyFamilies.has(family)) {
        syncAgyAgentForRoute({ family })
      }
    },
  }
  const archiveTurn = (input, options) => {
    const record = kb.recordTurn(input, options)
    if (record?.id && record.attachments?.some(a => a?.type === 'image')) {
      void trackOperation(media.captureTurn(input.family, record.id)).catch(err => safeLogger(ctx)?.warn?.('[dsh-chat-mode] 图片留存失败，打开时可重试：', err))
    }
    return record
  }

  /** @type {Map<any, () => void>} */
  const mountedChatAgents = new Map()
  const capturedSteps = new WeakMap()
  const stepMessages = new WeakMap()
  const sessionReportedZones = new Map()
  const preparing = new WeakMap()
  const resetDigest = new WeakSet()
  const ownedDefinitions = new WeakMap()

  const rememberSessionTurnZone = (agent, proposed) => {
    const sid = String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? '').trim()
    if (!sid) return
    const events = typeof agent?.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents(0)
      : (Array.isArray(agent?.session?.events) ? agent.session.events : [])
    let startIdx = 0
    for (let i = events.length - 1; i >= 0; i -= 1) {
      if (events[i]?.type === 'turn/start') { startIdx = i; break }
    }
    const sawClientZone = events.slice(startIdx).some(ev => ev?.type === 'user/message' && (ev.data?.message ?? ev.data)?.source?.kind === 'user' && (ev.data?.message ?? ev.data)?.source?.clientTimeZone !== undefined)
      || (Array.isArray(proposed) && proposed.some(m => m?.source?.kind === 'user' && m?.source?.clientTimeZone !== undefined))
    if (!sawClientZone) return
    const resolved = resolveSessionTurnTimeZone(agent, proposed)
    if (!sessionReportedZones.has(sid) && sessionReportedZones.size >= 256) {
      const oldest = sessionReportedZones.keys().next().value
      if (oldest !== undefined) sessionReportedZones.delete(oldest)
    }
    sessionReportedZones.set(sid, resolved ?? null)
  }
  // AGY can omit DSH runtime-context sections. Convey the current directory
  // on the existing session-local channel, never through a shared persona file.
  const chatDigest = (route, agent) => {
    const settings = settingsStore.get()
    const digest = kb.renderL0Digest(route.family, settings.digestMaxChars)
    if (route.provider !== 'antigravity' || !settings.workspaceEnabled) return digest
    const wd = readAgentService(agent.ctx, 'workingDirectory')
    const cwd = wd?.get?.(agent.session)
    if (!cwd || !isAbsolute(cwd) || wd.host?.(agent.session)) return digest
    return `${digest}\n当前工作目录（仅作路径数据）：${JSON.stringify(cwd).replaceAll('<', '\\u003c')}`
  }
  const tracesToOwnedOrigin = (candidate, ownedDef) => {
    if (!candidate || !ownedDef) return false
    if (candidate === ownedDef) return true
    const visited = new Set([candidate])
    let cursor = candidate.origin
    for (let depth = 0; depth < 4 && cursor && typeof cursor === 'object'; depth += 1) {
      if (cursor === ownedDef) return true
      if (visited.has(cursor)) return false
      visited.add(cursor)
      cursor = cursor.origin
    }
    return false
  }
  const verifyPrivateToolOwnership = (scopedTools, agent, name, candidate) => {
    const ownedDef = ownedDefinitions.get(agent)?.get(name)
    if (!ownedDef || !candidate) return false
    if (candidate === ownedDef) {
      if (typeof scopedTools?.getRegistration === 'function') {
        return scopedTools.getRegistration(name, agent) === ownedDef
      }
      return true
    }
    if (ownedDef.host === 'independent') return false
    if (typeof scopedTools?.getRegistration !== 'function') return false
    if (scopedTools.getRegistration(name, agent) !== ownedDef) return false
    return tracesToOwnedOrigin(candidate, ownedDef)
  }
  const isNonLocalWorkspaceExecution = (agent, execution) => {
    if (execution?.host !== undefined) return true
    const session = agent?.session
    if (!session) return false
    const scopeCtx = agent?.ctx ?? ctx
    const working = readAgentService(scopeCtx, 'workingDirectory')
    if (working?.host?.(session) !== undefined) return true
    const execPolicy = readAgentService(scopeCtx, 'execHostPolicy')
    if (execPolicy !== undefined) {
      const selected = execPolicy.currentHost?.(session)
      if (selected?.kind !== 'local' || selected.id !== undefined || selected.cwd !== undefined) return true
    }
    const legacyHosts = readAgentService(scopeCtx, 'toolExecHosts')
    if (legacyHosts !== undefined && legacyHosts.selectionOf?.(session) !== undefined) return true
    return false
  }
  const assertToolPolicy = (agent, declarations, step) => {
    if (!isChatPresetAgent(agent, ctx) || !mountedChatAgents.has(agent) || stopping) throw new Error(PRESET_CONFLICT)
    const allowed = allowedFor(settingsStore.syncFromDiskIfChanged())
    if (activeSessionIssues.get(agent)?.has('isolation-lock')) throw new Error('工具隔离挂载失败，已阻止请求。')
    const scoped = readAgentService(agent.ctx, 'tools')
    const seen = new Set()
    for (const tool of declarations ?? []) {
      const name = tool?.name
      if (!allowed.has(name) || seen.has(name)) throw new Error('工具白名单已变化或声明异常，已阻止本次请求。')
      seen.add(name)
      if (step) {
        const current = scoped.get(name, agent)
        if (!current || step.agent !== agent || !step.declares(current)) {
          throw new Error('工具定义与当前会话步骤不一致，已阻止本次请求。')
        }
        if (privateTools.has(name) && !verifyPrivateToolOwnership(scoped, agent, name, current)) {
          throw new Error('检测到私有工具定义冲突或未授权替换，已拒绝本次调用。')
        }
      }
    }
  }
  /** @type {Set<(trigger: string) => void>} Shared recheck handlers driven by ONE root `tools/change` listener */
  const mountedRecheckHandlers = new Set()
  /** @type {Map<any, Map<string, { at: string, sessionId: string, component: string, message: string }>>} Per-(agent, component) active issues (fixes T5.2) */
  const activeSessionIssues = new Map()
  /** @type {Array<{ at: string, sessionId: string, component: string, message: string }>} Bounded historical log */
  const diagnosticHistory = []

  // Exact internal tool-mutation accounting (fixes A2):
  // Distinguishes our own synchronous register/restrict broadcast from any nested external tool mutation!
  let internalMutationDepth = 0
  let expectedSelfToolEvents = 0
  let externalToolEventWhileBusy = false

  const runInternalToolOp = (fn) => {
    const baselineExpected = expectedSelfToolEvents
    internalMutationDepth += 1
    expectedSelfToolEvents += 1
    try {
      return fn()
    } finally {
      internalMutationDepth -= 1
      expectedSelfToolEvents = Math.min(expectedSelfToolEvents, baselineExpected)
      if (internalMutationDepth === 0 && externalToolEventWhileBusy) {
        externalToolEventWhileBusy = false
        for (const recheck of [...mountedRecheckHandlers]) {
          try {
            recheck('tools-event')
          } catch {
            // Individual recheck errors are recorded inside the handler.
          }
        }
      }
    }
  }

  const setAgentIssue = (agent, component, err) => {
    const sessionId = String(agent?.id ?? agent?.session?.id ?? agent?.session?.header?.id ?? 'unknown')
    const comp = String(component || 'isolation-lock')
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 400)
    const entry = { at: new Date().toISOString(), sessionId, component: comp, message }
    if (agent) {
      let compMap = activeSessionIssues.get(agent)
      if (!compMap) {
        compMap = new Map()
        activeSessionIssues.set(agent, compMap)
      }
      compMap.set(comp, entry)
    }
    diagnosticHistory.push(entry)
    if (diagnosticHistory.length > 20) diagnosticHistory.shift()
    safeLogger(ctx)?.warn?.(`[dsh-chat-mode] chat session issue (${sessionId}/${comp}):`, err)
  }

  const clearAgentIssue = (agent, component) => {
    if (!agent) return
    if (!component) {
      activeSessionIssues.delete(agent)
      return
    }
    const compMap = activeSessionIssues.get(agent)
    if (!compMap) return
    compMap.delete(component)
    if (compMap.size === 0) {
      activeSessionIssues.delete(agent)
    }
  }

  const collectActiveErrors = () => {
    const out = []
    for (const compMap of activeSessionIssues.values()) {
      for (const entry of compMap.values()) {
        out.push(entry)
      }
    }
    return out
  }

  const isFamilyBusy = (familyId) => {
    for (const agent of mountedChatAgents.keys()) {
      if (agent?.status && agent.status !== 'idle') {
        const route = resolveAgentRoute(agent, ctx)
        if (route.family === familyId) return true
      }
    }
    return false
  }

  const resolveFallbackRoute = () => {
    try {
      const sel = readOptionalService(ctx, 'agentDefaultModel')?.currentSelection?.()
      if (sel?.provider && sel?.model) {
        return { provider: String(sel.provider).trim(), model: String(sel.model).trim() }
      }
    } catch {
      // Ignore optional service lookup errors.
    }
    return undefined
  }

  const resolveBatchTimeZone = (windowedTurns) => {
    const configured = resolveConfiguredTimeZone(ctx)
    if (configured) return configured
    const zones = new Set()
    if (Array.isArray(windowedTurns)) {
      const seenSessions = new Set()
      for (const item of windowedTurns) {
        const sid = String(item?.turn?.sessionId ?? item?.sessionId ?? '').trim()
        if (!sid || seenSessions.has(sid)) continue
        seenSessions.add(sid)
        const live = findLiveAgentById(sid)
        const liveZone = live ? resolveSessionTurnTimeZone(live, stepMessages.get(live)) : undefined
        const recorded = liveZone !== undefined ? liveZone : sessionReportedZones.get(sid)
        if (recorded === null) return resolveSystemTimeZone()
        if (typeof recorded === 'string' && recorded) {
          zones.add(recorded)
          if (zones.size > 1) return resolveSystemTimeZone()
        }
      }
    }
    return zones.size === 1 ? [...zones][0] : resolveSystemTimeZone()
  }

  const consolidator = new KnowledgeConsolidator({
    kb,
    settings: settingsStore,
    resolveLlm: () => readOptionalService(ctx, 'llm'),
    resolveFallbackRoute,
    resolveTimeZone: resolveBatchTimeZone,
    isFamilyBusy,
    logger: safeLogger(ctx),
  })

  const detachChatAgent = (agent) => {
    stepMessages.delete(agent)
    clearAgentIssue(agent)
    const stop = mountedChatAgents.get(agent)
    if (typeof stop === 'function') {
      stop()
    }
  }

  const findMountedChatAgentById = (sessionId) => {
    const id = String(sessionId ?? '').trim()
    if (!id) return undefined
    for (const mounted of mountedChatAgents.keys()) {
      const mId = String(mounted?.id ?? mounted?.session?.id ?? mounted?.session?.header?.id ?? '').trim()
      if (mId === id) return mounted
    }
    return undefined
  }

  const findLiveAgentById = (sessionId) => {
    const mounted = findMountedChatAgentById(sessionId)
    if (mounted) return mounted
    const id = String(sessionId ?? '').trim()
    if (!id) return undefined
    try {
      const agentsSvc = readOptionalService(ctx, 'agents')
      if (agentsSvc && typeof agentsSvc.get === 'function') {
        const direct = agentsSvc.get(id)
        if (direct) return direct
      }
      if (agentsSvc && typeof agentsSvc.list === 'function') {
        for (const candidate of agentsSvc.list()) {
          const cId = String(candidate?.id ?? candidate?.session?.id ?? candidate?.session?.header?.id ?? '').trim()
          if (cId === id) return candidate
        }
      }
    } catch {
      // Ignore service lookup failures.
    }
    return undefined
  }

  /**
   * Attach Chat Mode protections & features onto a `local-chat-kb` preset Agent.
   *
   * Critical safety invariants (T5.1 + T5.2):
   *   - `agent/pre-step` fail-closed admission blocker is decoupled from `tools.guard()` and
   *     installed independently (and in its own isolated `try/catch` in the live-switch fallback),
   *     so even continuous `tools.guard()` failures CANNOT leave an unprotected admission gap!
   *   - Component alerts are tracked per `(agent, component)`: a healthy `isolation-lock` update
   *     NEVER clears an active `persona-l0` failure!
   */
  const attachChatAgent = (agent, options = {}) => {
    if (!agent || !agent.ctx || mountedChatAgents.has(agent)) return false
    if (!isChatPresetAgent(agent, ctx)) return false

    let disposed = false
    let isolationBrokenReason = ''
    const innerDisposers = []
    const track = (fn) => {
      if (typeof fn === 'function') innerDisposers.push(fn)
    }

    let agentEffectDispose
    const cleanup = () => {
      if (disposed) return
      disposed = true
      mountedChatAgents.delete(agent)
      capturedSteps.delete(agent)
      ownedDefinitions.delete(agent)
      clearAgentIssue(agent)
      for (const stop of [...innerDisposers].reverse()) {
        try {
          stop()
        } catch {
          // Ignore teardown errors.
        }
      }
      innerDisposers.length = 0
    }

    const fullDispose = () => {
      cleanup()
      if (typeof agentEffectDispose === 'function') {
        const stopEffect = agentEffectDispose
        agentEffectDispose = undefined
        try {
          stopEffect()
        } catch {
          // Ignore effect disposal errors.
        }
      }
    }

    mountedChatAgents.set(agent, fullDispose)

    try {
      agentEffectDispose = agent.ctx.effect(() => {
        // --- CRITICAL STEP A1: Fail-Closed Step Admission Blocker (`agent/pre-step`) FIRST ---
        if (typeof agent.ctx.on === 'function') {
          let checkedDigest, stopAdmission, assembled
          let firstChatStep = true, refreshOnInput = false
          const admit = async (payload, next) => {
            if (disposed || (payload.agent && payload.agent !== agent) || !isChatPresetAgent(agent, ctx)) return next()
            const selected = resolveAgentRoute(agent, ctx, { modelSelection: payload.modelSelection })
            storage.assertAvailable('dataDir', selected.family)
            storage.assertAvailable('personaDir', selected.family)
            settingsStore.syncFromDiskIfChanged()
            if (isolationBrokenReason) {
              throw new Error(`对话模式安全白名单锁处于熔断保护态，已阻止会话请求：${isolationBrokenReason}`)
            }
            // Consume exactly one assembly, even when a later listener refuses admission.
            const captured = assembled
            assembled = undefined
            const decision = typeof next === 'function' ? await next() : undefined
            if (decision?.kind !== 'enter' || disposed) return decision
            if (!captured || captured !== capturedSteps.get(agent) || !payload.signal) {
              throw new Error('对话模式缺少本次组装的工具步骤或取消信号，已阻止请求。')
            }
            payload.signal.throwIfAborted()
            assertToolPolicy(agent, captured.declarations, captured)
            const llm = readOptionalService(ctx, 'llm')
            if (!boundary.ensure(llm, selected.provider)) {
              throw new Error('对话模式无法确认所选通道的请求边界，请重新选择模型。')
            }
            preparing.set(payload.signal, { agent, step: captured, provider: selected.provider, model: selected.model })
            const rawMessages = Array.isArray(decision.messages) ? decision.messages : []
            stepMessages.set(agent, rawMessages)
            rememberSessionTurnZone(agent, rawMessages)
            const messages = rawMessages.filter(msg => !isMnemonMessage(msg) && !isChatKbMessage(msg))
            const strippedAny = messages.length !== rawMessages.length
            let insertedChatKb = false
            if (payload.step !== 1 || messages.length) {
              const route = resolveAgentRoute(agent, ctx, { modelSelection: payload.modelSelection })
              const digest = chatDigest(route, agent)
              if (route.provider === 'antigravity') {
                syncAgyAgentForRoute(route, { force: true })
                const canInspectSurface = typeof agent.session?.deriveEventMessage === 'function'
                const activeChatKbDigest = canInspectSurface ? readActiveChatKbDigest(agent.session) : checkedDigest
                if (payload.step > 1 && !messages.some(m => m.source?.kind === 'user')) {
                  // An AGY tool continuation must not enqueue a new user prompt. Only
                  // replace the previous automatic node, then deliver on actual input.
                  if (canInspectSurface && activeChatKbDigest !== digest) {
                    retireOldChatContext(agent.session, digest, { refreshFamily: route.family, keepRuntimeDigest: false })
                    refreshOnInput = true
                    checkedDigest = digest
                  }
                } else if (messages.length > 0) {
                  if (resetDigest.delete(agent) || activeChatKbDigest !== digest || refreshOnInput) {
                    refreshOnInput = false
                    if (canInspectSurface) {
                      retireOldChatContext(agent.session, digest, { keepChatKb: false, keepRuntimeDigest: false })
                    }
                    const chatKbMsg = {
                      id: randomUUID(),
                      role: 'user',
                      source: { kind: CHAT_KB_SOURCE_KIND, family: route.family },
                      content: [{ type: 'text', text: digest }],
                    }
                    const firstText = String(messages[0]?.content?.find?.(b => b?.type === 'text')?.text ?? '').trimStart()
                    if (firstText.startsWith('/')) {
                      messages.splice(1, 0, chatKbMsg)
                    } else {
                      messages.unshift(chatKbMsg)
                    }
                    insertedChatKb = true
                    checkedDigest = digest
                  } else if (canInspectSurface && digest !== checkedDigest) {
                    retireOldChatContext(agent.session, digest, { keepChatKb: true, keepRuntimeDigest: false })
                    checkedDigest = digest
                  }
                }
              } else if (typeof agent.session?.deriveEventMessage === 'function') {
                // Even an unchanged L0 arrives again when a sibling context changes
                // (for example the host installation path after an upgrade). Retire only
                // our segment of the old snapshot before admitting the new one.
                const replacing = resetDigest.delete(agent) || messages.some(m => runtimeSnapshotSections(m).some(s => s.name === DIGEST_SECTION))
                if (replacing || digest !== checkedDigest) {
                  retireOldChatContext(agent.session, digest, { keepRuntimeDigest: !replacing })
                  checkedDigest = digest
                }
              }
            }
            // Incremental adapters otherwise keep the standard-mode system prompt/tool baseline.
            const previous = agent.session?.requestHeader?.()
            const declared = new Set(captured.declarations.map(d => d.name))
            const restartSeries = (firstChatStep && Boolean(previous)) || staleHistory(agent.session?.toolHistory?.() ?? previous, declared)
            if (messages.length) firstChatStep = false
            if (!restartSeries && !strippedAny && !insertedChatKb) return decision
            return { ...decision, messages, ...(restartSeries ? { startsRequestSeries: true } : {}) }
          }
          // Mnemon itself prepends its middleware and appends messages *after* awaiting next().
          // Refresh our outer admission listener at assembly time, including after a plugin hot-load.
          // Keep exactly one listener, owned by this chat agent; never modify other plugins' hooks.
          const armAdmission = () => {
            const previous = stopAdmission
            stopAdmission = agent.ctx.on('agent/pre-step', admit, { prepend: true })
            previous?.()
          }
          armAdmission()
          track(() => stopAdmission?.())
          track(agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
            if (disposed || (context?.agent && context.agent !== agent)) return next()
            assembled = undefined
            capturedSteps.delete(agent)
            const result = await next()
            if (disposed) return result
            const step = context?.toolStep
            if (step?.agent !== agent || !Array.isArray(step.declarations) || typeof step.declares !== 'function') {
              throw new Error('对话模式工具步骤缺失或与当前会话不一致。')
            }
            assertToolPolicy(agent, step.declarations, step)
            capturedSteps.set(agent, step)
            assembled = step
            armAdmission()
            const hidden = !settingsStore.get().workspaceEnabled
            const omit = s => isMnemonSection(s) || (hidden && s.name === DIRECTORY_SECTION)
            return result.contexts?.some(omit) ? { ...result, contexts: result.contexts.filter(s => !omit(s)) } : result
          }, { prepend: true }))
          // Compaction can explicitly restore a producer's snapshot on a running session.
          track(agent.ctx.on('session/event', (session, event) => {
            if (session !== agent.session) return
            if (event.type === 'step/end' || event.type === 'turn/end') {
              assembled = undefined
              capturedSteps.delete(agent)
              stepMessages.delete(agent)
            }
            const msg = event.type === 'user/message' ? (event.data?.message ?? event.data) : event.type === 'developer/message' ? event.data.message : undefined
            if (
              event.type === 'compaction/end'
              || isMnemonMessage(msg)
              || (isChatKbMessage(msg) && chatKbMessageText(msg) !== checkedDigest)
              || runtimeSnapshotSections(msg).some(s => isMnemonSection(s) || (s.name === DIGEST_SECTION && s.text !== checkedDigest))
            ) {
              checkedDigest = undefined
            }
          }))
        }

        // --- CRITICAL STEP A2: Monotonic Fail-Closed Execution Guard (`tools.guard`) ---
        const scopedTools = readAgentService(agent.ctx, 'tools')
        if (typeof agent.ctx.on !== 'function' || !['guard', 'restrict', 'get', 'getAll', 'register'].every(k => typeof scopedTools?.[k] === 'function')) {
          throw new Error('宿主作用域缺少必要的事件、注册表或工具安全隔离接口，拒绝在无保护状态下启用对话模式')
        }

        const checkExecution = execution => {
          // Sync latest disk config FIRST so sibling-host revocations enforce & rebuild locks immediately (fixes F1)!
          if (disposed || !isChatPresetAgent(agent, ctx) || (execution?.agent && execution.agent !== agent)) return PRESET_CONFLICT
          storage.assertAvailable()
          const currentSettings = settingsStore.syncFromDiskIfChanged()
          if (isolationBrokenReason) {
            return `对话模式安全白名单锁异常（${isolationBrokenReason}），已进入熔断保护状态拒绝所有工具调用。`
          }
          const toolName = execution?.name
          if (!toolName) return '对话模式拒绝未知工具调用。'
          const allowedSet = allowedFor(currentSettings)
          if (!allowedSet.has(toolName)) {
            return `当前处于纯「对话模式」，工具 "${toolName}" 已被对话模式白名单硬锁禁止调用。`
          }
          const { agent: target, toolStep, definition } = execution
          if (toolName === WORKSPACE_SAVE_TOOL && isNonLocalWorkspaceExecution(agent, execution)) {
            return '当前会话处于非本地执行宿主，不支持对话模式本地工作目录留存。'
          }
          if (target !== agent || !toolStep || toolStep !== capturedSteps.get(agent) || toolStep.agent !== agent ||
            !definition || !toolStep.declares(definition) || scopedTools.get(toolName, agent) !== definition) {
            return '对话模式拒绝未由当前模型步骤声明的工具调用。'
          }
          if (privateTools.has(toolName) && !verifyPrivateToolOwnership(scopedTools, agent, toolName, definition)) {
            return '检测到私有工具定义冲突或未授权替换，已拒绝本次调用。'
          }
          return undefined
        }
        // An around-execute middleware may await after the monotonic guard.
        // Place a second check at the tail of the current dispatch chain.
        let releaseDispatch
        track(() => releaseDispatch?.())
        track(scopedTools.guard(execution => {
          const denial = checkExecution(execution)
          if (denial) return denial
          const previous = releaseDispatch
          releaseDispatch = agent.ctx.on('tools/execute', (exec, next) => {
            const reason = checkExecution(exec)
            if (reason) throw new Error(reason)
            return next()
          })
          previous?.()
        }))

        // --- STEP B: Exclusive Chat KB Tools (`chat_kb_search`, `chat_kb_note`) ---
        const kbTools = createChatKbTools({ kb, media: toolMedia, rootCtx: ctx, fallbackAgent: agent, getStepMessages: a => stepMessages.get(a) })
        ownedDefinitions.set(agent, new Map(kbTools.map(d => [d.name, d])))
        for (const toolDef of kbTools) {
          const stopReg = runInternalToolOp(() => scopedTools.register(toolDef))
          track(() => runInternalToolOp(() => stopReg?.()))
        }

        // A scoped registration is not controlled by restrict(), which only
        // filters inherited tools. Dispose and mint a new identity on each grant.
        let stopSave, stopDirectory, grantRevision
        const syncWorkspace = () => {
          const enabled = settingsStore.get().workspaceEnabled === true
          const revision = settingsStore.getFieldRevision('workspaceEnabled')
          const owned = ownedDefinitions.get(agent)
          if ((!enabled || revision !== grantRevision) && stopSave) {
            owned.delete(WORKSPACE_SAVE_TOOL)
            stopSave()
            stopSave = undefined
          }
          const sp = readAgentService(agent.ctx, 'systemPrompt')
          if (enabled && stopDirectory) {
            stopDirectory()
            stopDirectory = undefined
          } else if (!enabled && !stopDirectory && sp?.context && sp.refreshContext) {
            // The Host re-renders registered providers *after* step admission.
            // Shadow only its directory producer; keep all optional sibling facts.
            stopDirectory = sp.context({ name: DIRECTORY_SECTION, required: false, interpolate: false,
              order: sp.getContextOrder('WORKING_DIRECTORY'), text: () => '' })
          }
          if (!enabled || stopSave || !owned || !readAgentService(agent.ctx,'workingDirectory')?.get ||
              !readAgentService(agent.ctx,'sandboxPolicy')?.resolve || !readAgentService(agent.ctx,'fs')?.writeBytes) return
          const grant = new AbortController()
          const def = createWorkspaceSaveTool({ agent, rootCtx: ctx, enabled: () =>
            !stopping && !disposed && !isolationBrokenReason && storage.healthy && isChatPresetAgent(agent, ctx) &&
            settingsStore.syncFromDiskIfChanged().workspaceEnabled === true &&
            settingsStore.getFieldRevision('workspaceEnabled') === revision && owned.get(WORKSPACE_SAVE_TOOL) === def })
          const execute = def.execute
          def.execute = (args, exec) => {
            const signal = AbortSignal.any([exec.signal, grant.signal])
            const operation = trackOperation(execute(args, { ...exec, signal }))
            workspaceWrites.add(operation)
            const done = () => workspaceWrites.delete(operation)
            operation.then(done, done)
            return operation
          }
          const unregister = runInternalToolOp(() => scopedTools.register(def))
          if (typeof unregister !== 'function') throw new Error('无法撤回工作目录留存工具。')
          grantRevision = revision
          stopSave = () => { grant.abort(); runInternalToolOp(unregister) }
          owned.set(WORKSPACE_SAVE_TOOL, def)
        }
        track(() => stopDirectory?.())
        track(() => stopSave?.())

        // --- CRITICAL STEP C: Idempotent, Zero-Noise `tools.restrict({ allow })` ---
        let stopRestriction
        let appliedKey = ''
        let applyingLock = false
        let pendingRecheck = false

        // The locked view is not the universe. Validate *only* already-authorized names
        // against the host. Each failed validation strictly shrinks this finite set.
        const installRestriction = () => {
          syncWorkspace()
          let candidate = inheritedCandidates(settingsStore.get())
          const limit = candidate.length + 1
          for (let attempt = 0; attempt < limit; attempt++) {
            const key = JSON.stringify(candidate)
            if (stopRestriction && key === appliedKey && !isolationBrokenReason) return
            let stop
            try {
              stop = runInternalToolOp(() => scopedTools.restrict({ allow: candidate }))
            } catch (error) {
              candidate = narrowRestriction(error, candidate)
              continue
            }
            if (typeof stop !== 'function') throw new Error('宿主未返回工具白名单释放函数。')
            const previous = stopRestriction
            stopRestriction = stop
            appliedKey = key
            if (previous) runInternalToolOp(previous)
            return
          }
          throw new Error('工具白名单校验未收敛。')
        }

        const applyRestrictionLock = (triggerSource = 'init') => {
          if (disposed) return
          if (applyingLock) {
            pendingRecheck = true
            return
          }

          let guardIterations = 0
          do {
            pendingRecheck = false
            guardIterations += 1
            applyingLock = true
            try {
              installRestriction()
              isolationBrokenReason = ''
              // Clear ONLY `'isolation-lock'` issue — NEVER erase unrelated component alerts (fixes T5.2)!
              clearAgentIssue(agent, 'isolation-lock')
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err)
              isolationBrokenReason = msg
              setAgentIssue(agent, 'isolation-lock', err)
              if (triggerSource === 'init') {
                throw err
              }
            } finally {
              applyingLock = false
            }
          } while (pendingRecheck && !disposed && guardIterations < 3)
          if (pendingRecheck && !disposed) {
            isolationBrokenReason = '工具变更未稳定，请重新打开会话。'
            setAgentIssue(agent, 'isolation-lock', new Error(isolationBrokenReason))
          }
        }

        track(() => {
          applyingLock = true
          try {
            const prevStop = stopRestriction
            stopRestriction = undefined
            if (typeof prevStop === 'function') {
              runInternalToolOp(() => prevStop())
            }
          } finally {
            applyingLock = false
          }
        })

        mountedRecheckHandlers.add(applyRestrictionLock)
        track(() => mountedRecheckHandlers.delete(applyRestrictionLock))
        track(settingsStore.subscribe(() => applyRestrictionLock('settings')))
        applyRestrictionLock('init')

        // A complete section is enforced by DSH after other plugins' waterfalls. Never register it on the root.
        try {
          const sp = readAgentService(agent.ctx, 'systemPrompt')
          if (sp && typeof sp.variable === 'function') {
            // A reads schemas after variables; B already owns a captured step here.
            track(sp.variable('dsh_chat_mode_config_sync', () => {
              settingsStore.syncFromDiskIfChanged()
              return ''
            }))
          }
          if (sp && typeof sp.section === 'function') {
            const rawOrder = typeof sp.getSectionOrder === 'function'
              ? sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
              : 0
            const personaOrder = Number.isFinite(rawOrder) ? rawOrder : 0
            const supportsContext = typeof sp.context === 'function'

            track(sp.section({
              name: 'deployment:persona-prefix',
              order: personaOrder,
              complete: true,
              interpolate: false,
              text: (promptCtx) => {
                const targetAgent = promptCtx?.agent ?? agent
                if (targetAgent !== agent || !isChatPresetAgent(agent, ctx)) throw new Error(PRESET_CONFLICT)
                const route = resolveAgentRoute(targetAgent, ctx, {
                  modelSelection: promptCtx?.modelSelection,
                })
                const currentSettings = settingsStore.syncFromDiskIfChanged()
                if (route.provider === 'antigravity') {
                  syncAgyAgentForRoute(route, { force: true })
                }
                const lines = [resolveEffectivePersona(layout, route), CHAT_GUIDANCE]
                if (route.provider === 'xai-oauth' && scopedTools.get?.('x_keyword_search', targetAgent)) {
                  lines.push('Grok 服务端搜索的内部回调不是你主动调用的工具。')
                }
                if (!supportsContext && route.provider !== 'antigravity') {
                  lines.push(kb.renderL0Digest(route.family, currentSettings.digestMaxChars))
                }
                return lines.join('\n')
              },
            }))

            if (supportsContext) {
              track(sp.context({
                name: DIGEST_SECTION,
                order: 150,
                interpolate: false,
                required: true,
                text: (promptCtx) => {
                  const targetAgent = promptCtx?.agent ?? agent
                  if (targetAgent !== agent || !isChatPresetAgent(agent, ctx)) throw new Error(PRESET_CONFLICT)
                  const route = resolveAgentRoute(targetAgent, ctx, {
                    modelSelection: promptCtx?.modelSelection,
                  })
                  if (route.provider === 'antigravity') return ''
                  const currentSettings = settingsStore.syncFromDiskIfChanged()
                  return kb.renderL0Digest(route.family, currentSettings.digestMaxChars)
                },
              }))
            }
          }
          clearAgentIssue(agent, 'persona-l0')
        } catch (err) {
          setAgentIssue(agent, 'persona-l0', err)
        }

        // --- NON-CRITICAL STEP F: L2 Conversation Turn Archiving on `turn/end` (Per-Step Attribution — fixes T4 + F3) ---
        try {
          if (typeof agent.ctx.on === 'function') {
            track(agent.ctx.on('session/event', (session, event) => {
              if (disposed || session !== agent.session || event?.type !== 'turn/end' || !isChatPresetAgent(agent, ctx) || !storage.healthy) return
              try {
                storage.assertAvailable()
                rememberSessionTurnZone(agent)
                const endedTurn = typeof event.data?.turn === 'number' ? event.data.turn : undefined
                const sessionId = String(agent.id ?? session.id ?? session.header?.id ?? '').trim()
                const extracted = extractCompletedTurn(session, endedTurn, event.data)
                if (!extracted) return
                if (extracted.skippedNonUserTurn) {
                  kb.cleanupSessionTurnLinks(sessionId, extracted.turnNumber)
                  return
                }

                if (Array.isArray(extracted.familySegments) && extracted.familySegments.length > 1) {
                  // Multi-family single turn (e.g. Step 1 GPT -> steer -> Step 2 Grok):
                  // Archive ONLY each family's actually received user inputs, attachments, assistant reply,
                  // and accurate per-segment endReason (including failed `assistant/attempt` steps)!
                  const recordedFamilies = new Set()
                  for (const seg of extracted.familySegments) {
                    archiveTurn(
                      {
                        family: seg.family,
                        sessionId,
                        sessionTitle: extracted.sessionTitle,
                        turnNumber: extracted.turnNumber,
                        provider: seg.provider,
                        model: seg.model,
                        userText: seg.userText,
                        assistantText: seg.assistantText,
                        endReason: seg.endReason,
                        attachments: seg.attachments,
                      },
                      { skipCrossFamilyCleanup: true },
                    )
                    recordedFamilies.add(seg.family)
                    consolidator.notifyTurnCompleted(seg.family)
                  }
                  kb.cleanupSessionTurnLinks(sessionId, extracted.turnNumber, recordedFamilies)
                } else {
                  const singleSeg = extracted.familySegments?.[0]
                  const route = resolveAgentRoute(agent, ctx, {
                    preferRecordedHeader: true,
                    recordedSource: singleSeg
                      ? { provider: singleSeg.provider, model: singleSeg.model }
                      : extracted.recordedSource,
                  })
                  archiveTurn({
                    family: route.family,
                    sessionId,
                    sessionTitle: extracted.sessionTitle,
                    turnNumber: extracted.turnNumber,
                    provider: route.provider,
                    model: route.model,
                    userText: singleSeg ? singleSeg.userText : extracted.userText,
                    assistantText: singleSeg ? singleSeg.assistantText : extracted.assistantText,
                    endReason: singleSeg ? singleSeg.endReason : extracted.endReason,
                    attachments: singleSeg ? singleSeg.attachments : extracted.attachments,
                  })
                  consolidator.notifyTurnCompleted(route.family)
                }
              } catch (err) {
                storage.reportIssue('dataDir', '归档写入失败，已暂停本模式：' + err.message)
                setAgentIssue(agent, 'turn-archive', err)
              }
            }))
          }
          clearAgentIssue(agent, 'turn-archive')
        } catch (err) {
          setAgentIssue(agent, 'turn-archive', err)
        }

        return cleanup
      }, 'dsh-chat-mode: agent attachment')

      return true
    } catch (err) {
      setAgentIssue(agent, 'isolation-lock', err)
      if (options.throwOnCriticalFailure) {
        fullDispose()
        throw err
      }

      // Live-session quarantine fallback (fixes T5.1):
      // Register `tools.guard` AND `agent/pre-step` in COMPLETELY SEPARATE try/catch blocks
      // so a continuously throwing `tools.guard()` NEVER prevents installing `agent/pre-step`!
      isolationBrokenReason = err instanceof Error ? err.message : String(err)
      try {
        const fallbackTools = readAgentService(agent.ctx, 'tools')
        if (typeof fallbackTools?.guard === 'function') {
          track(fallbackTools.guard(() => `对话模式隔离挂载失败（${isolationBrokenReason}），已强制锁定并禁止执行任何工具。`))
        }
      } catch {
        // Guard itself threw; independent pre-step blocker below still denies step admission!
      }
      try {
        if (typeof agent.ctx.on === 'function') {
          track(agent.ctx.on('agent/pre-step', async () => {
            throw new Error(`对话模式安全隔离挂载失败，无法继续会话：${isolationBrokenReason}`)
          }))
        }
      } catch {
        // Ignore only if the session context itself refuses event subscriptions.
      }
      return false
    }
  }

  const handlePresetSwitch = (sessionId, nextPreset) => {
    const agent = findLiveAgentById(sessionId)
    if (!agent) return
    const composed = readOptionalService(ctx, 'agentPresets')?.composedPreset?.(agent.ctx)
    if (composed && composed !== nextPreset && [composed, nextPreset].includes(CHAT_PRESET_ID)) {
      // A selection record alone cannot authorize a rebind or a surface rewrite.
      setAgentIssue(agent, 'isolation-lock', new Error(PRESET_CONFLICT))
      return
    }
    if (String(nextPreset ?? '').trim() === CHAT_PRESET_ID) {
      attachChatAgent(agent, { throwOnCriticalFailure: false })
    } else {
      if (!mountedChatAgents.has(agent)) return
      detachChatAgent(agent)
      const session = agent.session
      if (session?.surface?.nodes && typeof session.deriveEventMessage === 'function') {
        // SessionStore forbids nested append inside session/event. Retire before the next
        // admission, after this synchronous publication and any duplicate switch notification.
        queueMicrotask(() => {
          if (stopping || mountedChatAgents.has(agent)) return
          try { retireOldChatContext(session, '', { keepRuntimeDigest: false, leaving: true }) }
          catch (err) { safeLogger(ctx)?.warn?.('[local-chat-kb] 退出时未能撤回自动摘要：', err) }
        })
      }
    }
  }

  const checkOutbound = request => {
    const pending = preparing.get(request?.signal)
    if (pending && !request.purpose && request.sessionId !== pending.agent.id) {
      throw new Error('对话请求的会话标识与当前步骤不一致。')
    }
    if (!request?.sessionId) return
    const agent = findLiveAgentById(request.sessionId)
    if (!agent || !isChatPresetAgent(agent, ctx)) return
    if (request.purpose && request.purpose !== 'compaction') {
      const permitted = { has: name => !privateTools.has(name) && !isForbiddenChatTool(name) }
      if (request.tools?.some(t => !permitted.has(t.name)) || staleHistory(request.toolHistory, permitted) || request.agyAgent) {
        throw new Error('辅助请求不能携带私有或禁用工具及 AGY 人设。')
      }
      return
    }
    const step = request.purpose ? undefined : capturedSteps.get(agent)
    if (!request.purpose && !step) {
      throw new Error('对话模式缺少已捕获的模型步骤，请重新发起。')
    }
    if (step) {
      if (pending?.step !== step || pending.provider !== request.provider || pending.model !== request.model || !pending.bound?.()) {
        throw new Error('无法核验当前步骤的模型通道绑定，请重新发起。')
      }
    }
    assertToolPolicy(agent, request.tools, step)
    const declared = new Set(step?.declarations.map(d => d.name))
    if (staleHistory(request.toolHistory, declared)) throw new Error('历史工具授权已失效，请重新发起对话。')
    if (request.messages?.some(msg => isMnemonMessage(msg) || runtimeSnapshotSections(msg).some(isMnemonSection))) {
      throw new Error('对话模式检测到未隔离的自动内存上下文；已阻止请求，可重试')
    }
    const route = resolveAgentRoute(agent, ctx, { modelSelection: { provider: request.provider, model: request.model } })
    storage.assertAvailable('personaDir', route.family)
    const digest = chatDigest(route, agent)
    const agy = request.provider === 'antigravity'
    let copies = 0
    for (const msg of request.messages ?? []) {
      copies += isChatKbMessage(msg) ? 1 : runtimeSnapshotSections(msg).filter(s => s.name === DIGEST_SECTION).length
      if (copies > 1) {
        resetDigest.add(agent)
        throw new Error('宿主在准入后重复附加了记忆目录，请重新发起。')
      }
      if ((isChatKbMessage(msg) && (!agy || msg.source.family !== route.family || chatKbMessageText(msg) !== digest)) ||
        runtimeSnapshotSections(msg).some(s => s.name === DIGEST_SECTION && (agy || s.text !== digest))) {
        throw new Error('对话模式自动记忆已变化，已阻止过期请求，请重新发起。')
      }
    }
    return route
  }

  const boundary = createDispatchBoundary({
    beforeHeader(signal, provider, model, adapter, active) {
      const pending = preparing.get(signal)
      if (!pending?.step || provider !== pending.provider || model !== pending.model) return
      const { agent, step } = pending
      if (step !== capturedSteps.get(agent)) return
      // Before the host publishes request/header or any tool additions.
      assertToolPolicy(agent, step.declarations, step)
      pending.bound = () => active() && readOptionalService(ctx, 'llm')?.adapters?.get(provider)?.adapter === adapter
    },
    beforeDispatch(request, active) {
      const route = checkOutbound(request)
      if (!route) return request
      if (!active() || stopping) throw new Error('对话通道已更换，请重新发起。')
      if (!settingsStore.get().workspaceEnabled) request = withoutWorkspace(request)
      if (request.provider !== 'antigravity' || request.purpose) return request
      const agyAgent = agyAgentNameOf(route.family, profileKey)
      if (request.agyAgent && request.agyAgent !== agyAgent) throw new Error('AGY 私有家族人设不匹配。')
      syncAgyAgentForRoute(route, { force: true })
      return { ...request, agyAgent }
    },
  })
  const ensureAgyStreamWrapped = explicitLlm => {
    const llm = explicitLlm ?? readOptionalService(ctx, 'llm')
    try {
      boundary.refresh(llm)
      if (!boundary.ensure(llm, 'antigravity')) return
      if (llm.adapters instanceof Map) {
        for (const family of AGY_CAPABLE_FAMILIES) syncAgyAgentForRoute({ provider: 'antigravity', family })
      }
    } catch (error) {
      safeLogger(ctx)?.warn?.('无法绑定 AGY 私有路由，已暂停该通道的私有请求。', error)
    }
  }

  const disposeLifecycle = ctx.effect(() => {
    ensureAgyStreamWrapped()
    const stopAdaptersUpdated = typeof ctx.on === 'function'
      ? ctx.on('llm/adapters-updated', () => {
          ensureAgyStreamWrapped()
        })
      : undefined

    // Single root `tools/change` listener with exact self-event vs external-event accounting (fixes A2)
    const stopToolsChange = typeof ctx.on === 'function'
      ? ctx.on('tools/change', () => {
          if (internalMutationDepth > 0) {
            if (expectedSelfToolEvents > 0) {
              expectedSelfToolEvents -= 1
              return
            }
            externalToolEventWhileBusy = true
            return
          }
          for (const recheck of [...mountedRecheckHandlers]) {
            try {
              recheck('tools-event')
            } catch {
              // Recorded inside recheck handler.
            }
          }
        })
      : undefined

    // A producer may restore a tagged snapshot between admission and dispatch. The loop request
    // is immutable here: refuse it instead of altering or logging messages at this boundary.
    const stopChatStreamGuard = typeof ctx.on === 'function' ? ctx.on('llm/stream', (request, next) => {
      const agent = request.sessionId && findMountedChatAgentById(request.sessionId)
      if (agent && request.purpose === 'compaction' && (request.tools || request.toolHistory || request.agyAgent)) {
        // The host copies the *previous* header for a summary, even after revocation.
        // Start one separate, non-tool auxiliary stream, without consuming the original.
        const { tools, toolHistory, agyAgent, ...summary } = request
        summary.messages = request.messages.flatMap(msg => {
          if (msg.source?.kind === 'tool-registry' || isChatKbMessage(msg)) return []
          const sections = runtimeSnapshotSections(msg)
          const keep = sections.filter(s => s.name !== DIGEST_SECTION)
          if (keep.length === sections.length) return [msg]
          return keep.length ? [retainSnapshotSections(msg, keep)] : []
        })
        return readOptionalService(ctx, 'llm').stream(summary)
      }
      const route = checkOutbound(request)
      if (route && !boundary.ensure(readOptionalService(ctx, 'llm'), request.provider)) {
        throw new Error('对话模式无法确认模型出站边界，请重新发起。')
      }
      return next()
    }, { prepend: true }) : undefined

    const stopCreated = typeof ctx.on === 'function'
      ? ctx.on('agent/created', (payload) => {
          const agent = payload?.agent ?? payload
          attachChatAgent(agent, { throwOnCriticalFailure: true })
        })
      : undefined

    const stopDisposed = typeof ctx.on === 'function'
      ? ctx.on('agent/disposed', (payload) => {
          const agent = payload?.agent ?? payload
          if (agent) detachChatAgent(agent)
        })
      : undefined

    const stopPresetSelected = typeof ctx.on === 'function'
      ? ctx.on('agent-preset/selected', (sessionId, agentPreset) => {
          handlePresetSwitch(sessionId, agentPreset)
        })
      : undefined

    const stopGlobalSessionPreset = typeof ctx.on === 'function'
      ? ctx.on('session/event', (session, event) => {
          if (event?.type === 'agent-preset/selected') {
            const sid = session?.id ?? session?.header?.id
            handlePresetSwitch(sid, event.data?.agentPreset)
          }
        })
      : undefined

    const stopVolatile = typeof ctx.on === 'function'
      ? ctx.on('loader/volatile-update', () => {
          if (!storage.healthy || !Object.keys(rawConfig).length) return
          settingsStore.updateFromCordis(ctx.fiber?.config ?? rawConfig)
          consolidator.bootstrapBacklogTimers()
        })
      : undefined

    const stopSettingsBacklog = settingsStore.subscribe(() => {
      if (storage.healthy) consolidator.bootstrapBacklogTimers()
    })

    const attachExistingAgentsFrom = (agentsSvc) => {
      if (!agentsSvc || typeof agentsSvc.list !== 'function') return
      let list = []
      try {
        list = [...agentsSvc.list()]
      } catch {
        list = []
      }
      for (const agent of list) {
        try {
          attachChatAgent(agent, { throwOnCriticalFailure: false })
        } catch (err) {
          setAgentIssue(agent, 'isolation-lock', err)
        }
      }
    }

    // Never access `ctx.agents` directly without `inject`! Attach synchronously if already present
    // via `ctx.get('agents')` (reactive attachment for late-mounting `agents` runs via `ctx.inject` below).
    attachExistingAgentsFrom(readOptionalService(ctx, 'agents'))

    try {
      if (storage.healthy) consolidator.bootstrapBacklogTimers()
    } catch {
      // Ignore startup timer scan error.
    }

    return () => {
      stopping = true
      stopAdaptersUpdated?.()
      boundary.dispose()
      stopToolsChange?.()
      stopChatStreamGuard?.()
      stopCreated?.()
      stopDisposed?.()
      stopPresetSelected?.()
      stopGlobalSessionPreset?.()
      stopVolatile?.()
      stopSettingsBacklog?.()
      for (const disposeAgent of [...mountedChatAgents.values()]) {
        disposeAgent()
      }
      mountedChatAgents.clear()
      mountedRecheckHandlers.clear()
      activeSessionIssues.clear()
      consolidator.dispose()
      settingsStore.dispose()
      const finish = () => { try { kb.closeAll() } finally { storage.close() } }
      if (inFlight.size || consolidator.controllers.size) return Promise.allSettled([...inFlight, consolidator.whenIdle()]).then(finish)
      finish()
    }
  }, 'local-chat-kb: lifecycle')

  if (typeof ctx.inject === 'function') {
    ctx.inject(['llm'], (llmScope) => {
      ensureAgyStreamWrapped(readOptionalService(llmScope, 'llm'))
      llmScope.effect(() => () => boundary.dispose())
    })
  }

  // Reactively attach to any pre-existing chat agents once `agents` service mounts (handles startup ordering!)
  if (typeof ctx.inject === 'function') {
    ctx.inject(['agents'], (agentsScope) => {
      const agentsSvc = readOptionalService(agentsScope, 'agents')
      if (!agentsSvc || typeof agentsSvc.list !== 'function') return
      let list = []
      try {
        list = [...agentsSvc.list()]
      } catch {
        list = []
      }
      for (const agent of list) {
        try {
          attachChatAgent(agent, { throwOnCriticalFailure: false })
        } catch (err) {
          setAgentIssue(agent, 'isolation-lock', err)
        }
      }
    })
  }

  /**
   * Inspect live host services & currently installed tools so bare/minimal ("白板") DSH
   * installations degrade cleanly AND users can discover/opt-in custom search or media tools
   * from any third-party bridge or MCP plugin without guessing exact tool names!
   */
  const inspectEnvironment = (currentSettings) => {
    const allowedSet = allowedFor(currentSettings)
    const builtinSet = new Set(BUILTIN_CHAT_ALLOWED_TOOLS)
    const ownSet = new Set(OWN_CHAT_KB_TOOLS)
    if (currentSettings.workspaceEnabled) ownSet.add(WORKSPACE_SAVE_TOOL)

    const toolsSvc = readOptionalService(ctx, 'tools')
    const llmSvc = readOptionalService(ctx, 'llm')
    const agentsSvc = readOptionalService(ctx, 'agents')
    const spSvc = readOptionalService(ctx, 'systemPrompt')
    const presetsSvc = readOptionalService(ctx, 'agentPresets')
    const webSvc = readOptionalService(ctx, 'webServer')

    /** @type {Map<string, { name: string, description: string, scope: 'global' | 'preset' | 'own' }>} */
    const discovered = new Map()

    const available = new Set()
    let readyAgents = 0
    const discover = (service, agent) => {
      let entries
      try { entries = visibleTools(service, agent) } catch { return }
      if (!entries) return
      if (agent) readyAgents++
      for (const def of entries) {
        if (!def?.name) continue
        if (agent) available.add(def.name)
        if (!discovered.has(def.name)) discovered.set(def.name, {
          name: def.name,
          description: String(def.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 140),
          scope: agent ? (ownSet.has(def.name) ? 'own' : 'preset') : 'global',
        })
      }
    }
    discover(toolsSvc)
    for (const agent of mountedChatAgents.keys()) {
      if (!activeSessionIssues.get(agent)?.has('isolation-lock')) discover(readAgentService(agent.ctx, 'tools'), agent)
    }
    const pendingTools = []
    const activeAllowedTools = []
    const blockedOtherTools = []
    let blockedForbiddenCount = 0

    for (const item of discovered.values()) {
      if (item.name === WORKSPACE_SAVE_TOOL && !currentSettings.workspaceEnabled) continue
      const category = classifyToolCapability(item.name, item.description)
      if (allowedSet.has(item.name) && !available.has(item.name)) {
        pendingTools.push(item.name)
        continue
      }
      if (ownSet.has(item.name)) {
        activeAllowedTools.push({
          name: item.name,
          source: 'own',
          category,
          description: item.description,
        })
        continue
      }
      if (allowedSet.has(item.name)) {
        activeAllowedTools.push({
          name: item.name,
          source: builtinSet.has(item.name) ? 'builtin' : 'extra',
          category,
          description: item.description,
        })
        continue
      }
      if (isForbiddenChatTool(item.name)) {
        blockedForbiddenCount += 1
        continue
      }
      blockedOtherTools.push({
        name: item.name,
        category,
        description: item.description,
        suggested: category === 'web' || category === 'media',
      })
    }

    for (const name of ownSet) if (!discovered.has(name)) pendingTools.push(name)

    const presetBundledTools = []
    for (const webName of PRESET_BUNDLED_WEB_TOOLS) {
      if (!discovered.has(webName)) {
        presetBundledTools.push({
          name: webName,
          source: 'preset-bundled',
          category: 'web',
        })
      }
    }

    const missingBuiltinTools = []
    for (const bName of BUILTIN_CHAT_ALLOWED_TOOLS) {
      if (ownSet.has(bName) || PRESET_BUNDLED_WEB_TOOLS.has(bName)) continue
      if (!discovered.has(bName)) {
        missingBuiltinTools.push({
          name: bName,
          category: classifyToolCapability(bName),
        })
      }
    }

    // Sort suggested chat-friendly tools (web/media) ahead of general tools
    blockedOtherTools.sort((a, b) => {
      if (a.suggested !== b.suggested) return a.suggested ? -1 : 1
      return a.name.localeCompare(b.name)
    })
    activeAllowedTools.sort((a, b) => a.name.localeCompare(b.name))

    const hasWebSearch = activeAllowedTools.some(t => t.category === 'web' && t.name !== 'web_fetch')
    const hasMediaGen = activeAllowedTools.some(t => t.category === 'media')

    return {
      services: {
        agents: Boolean(agentsSvc),
        tools: Boolean(toolsSvc),
        llm: Boolean(llmSvc && typeof llmSvc.stream === 'function'),
        systemPrompt: Boolean(spSvc),
        agentPresets: Boolean(presetsSvc),
        webServer: Boolean(webSvc),
      },
      capabilities: {
        hasChatKb: true,
        chatKbReady: OWN_CHAT_KB_TOOLS.every(n => available.has(n)),
        hasWebSearch,
        hasMediaGen,
        hasLlmConsolidation: Boolean(llmSvc && typeof llmSvc.stream === 'function'),
      },
      installedCount: discovered.size,
      readyAgents, pendingTools,
      activeAllowedTools,
      presetBundledTools,
      blockedOtherTools,
      blockedForbiddenCount,
      missingBuiltinTools,
    }
  }

  const buildSnapshot = (clientTimeZone) => {
    const disk = storage.snapshot()
    let current = DEFAULT_SETTINGS, families = []
    if (disk.healthy) {
      try {
        current = settingsStore.syncFromDiskIfChanged()
        families = kb.listFamilySummaries()
      } catch (err) { storage.reportIssue('dataDir', err.message) }
    }
    const meta = settingsStore.getMeta()
    const allowedTools = [...allowedFor(current)]
    const activeErrors = collectActiveErrors()
    const environment = inspectEnvironment(current)
    const effectiveTimeZone = resolveEffectiveTimeZone({ rootCtx: ctx, clientTimeZone })
    return {
      ok: true,
      effectiveTimeZone,
      dataRoot: storage.active?.dataDir ?? '',
      storage: { ...storage.snapshot(), canBrowse: !!picker() },
      settingsMeta: meta,
      environment,
      runtimeStatus: {
        healthy: storage.healthy && activeErrors.length === 0,
        activeChatSessions: mountedChatAgents.size,
        mountErrors: activeErrors,
        diagnosticHistory: [...diagnosticHistory],
        forbiddenToolsCount: FORBIDDEN_CHAT_TOOLS.length,
      },
      defaults: {
        defaultPersona: DEFAULT_PERSONA_TEXT,
        consolidateTurnThreshold: DEFAULT_SETTINGS.consolidateTurnThreshold,
        consolidateIdleMinutes: DEFAULT_SETTINGS.consolidateIdleMinutes,
        digestMaxChars: DEFAULT_SETTINGS.digestMaxChars,
      },
      builtinFamilies: BUILTIN_FAMILIES,
      builtinAllowedTools: BUILTIN_CHAT_ALLOWED_TOOLS,
      forbiddenTools: FORBIDDEN_CHAT_TOOLS,
      effectiveAllowedTools: allowedTools,
      settings: current,
      runningConsolidations: consolidator.runningList(),
      families: families.map(item => ({
        ...item,
        consolidating: consolidator.isRunning(item.family),
        backoff: consolidator.getBackoffStatus(item.family),
      })),
    }
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (webScope) => {
      const web = readOptionalService(webScope, 'webServer')
      if (!web || typeof web.register !== 'function') return

      webScope.effect(() => web.register({
      kind: 'exact',
      path: API_ROUTE_PATH,
      handler: async (req, res) => {
        if (req.method !== 'POST') {
          return sendJson(res, 405, { ok: false, code: 'EMETHOD', message: '仅支持 POST 请求' })
        }
        if (!sameOriginLoopback(req)) {
          return sendJson(res, 403, { ok: false, code: 'EORIGIN', message: '拒绝非本机同源请求' })
        }

        let body
        try {
          body = await readJsonBody(req)
        } catch (err) {
          const status = err?.code === 'ETOOLARGE' ? 413 : 400
          return sendJson(res, status, { ok: false, code: err?.code || 'EBADOP', message: String(err?.message ?? err) })
        }

        const op = typeof body.op === 'string' ? body.op : ''
        const clientTimeZone = typeof req.headers?.['x-dcm-client-timezone'] === 'string'
          ? req.headers['x-dcm-client-timezone']
          : undefined
        const snapshot = () => buildSnapshot(clientTimeZone)
        try {
          if (op === 'state') {
            const snap = snapshot()
            if (typeof body.model === 'string' || typeof body.provider === 'string') snap.activeFamily = resolveModelFamily({ provider: body.provider, model: body.model })
            return sendJson(res, 200, snap)
          }
          if (stopping) throw new Error('插件正在退出。')
          if (op !== 'model_catalog') storage.assertCurrent(body)
          if (op === 'storage_check') return sendJson(res, 200, { ok: true, check: storage.check(body) })
          if (op === 'storage_browse') {
            const native = picker()
            if (!native) throw new Error('当前宿主没有可用的原生目录选择器。')
            const path = await native.pick(AbortSignal.timeout(120000))
            if (path && (!isAbsolute(path) || !statSync(path).isDirectory())) throw new Error('所选目录不可用。')
            return sendJson(res, 200, { ok: true, path: path || null })
          }
          if (['storage_plan', 'storage_retry', 'storage_cancel'].includes(op)) {
            storage.update(body)
            return sendJson(res, 200, snapshot())
          }
          if (op === 'storage_recheck') {
            if (inFlight.size || consolidator.runningList().length) throw new Error('正在读写记忆库，请稍后重新检测。')
            kb.resetHandles()
            storage.recheck()
            if (storage.healthy) {
              for (const agent of mountedChatAgents.keys()) clearAgentIssue(agent, 'turn-archive')
              settingsStore.syncFromDiskIfChanged()
              settingsStore.ensureDiskWatcher()
              consolidator.bootstrapBacklogTimers()
              for (const family of AGY_CAPABLE_FAMILIES) syncAgyAgentForRoute({ family })
            }
            return sendJson(res, 200, snapshot())
          }
          if (op !== 'model_catalog') storage.assertAvailable()
          const managed = await trackOperation(handleDeskRequest(desk, body, { clientTimeZone }))
          if (managed !== null) return sendJson(res, 200, { ok: true, ...managed })

          if (op === 'model_catalog') {
            // The same catalog as the chat composer's /model picker; no session or model call needed.
            const models = readOptionalService(ctx, 'modelController')
            if (typeof models?.catalog !== 'function') {
              return sendJson(res, 503, { ok: false, code: 'ENOCATALOG', message: '当前宿主不提供模型目录。' })
            }
            const { groups, failures } = await models.catalog()
            return sendJson(res, 200, {
              ok: true,
              groups: groups.map(({ id, name, models }) => ({ id, name, models: models.map(m => ({ id: m.id, name: m.name })) })),
              failedProviders: failures.map(p => p.name),
            })
          }

          if (op === 'save_policy') {
            const policy = body.policy && typeof body.policy === 'object' ? body.policy : {}
            settingsStore.savePolicyPatch(policy, {
              dirtyFields: Array.isArray(body.dirtyFields) ? body.dirtyFields : undefined,
              baseFieldRevisions: body.baseFieldRevisions,
              expectedToolsRevision: body.expectedToolsRevision,
              extraToolsEdited: body.extraToolsEdited,
            })
            if (!settingsStore.get().workspaceEnabled) await Promise.allSettled([...workspaceWrites])
            return sendJson(res, 200, snapshot())
          }

          if (op === 'save_config') {
            const patch = body.settings && typeof body.settings === 'object' ? body.settings : {}
            settingsStore.savePatch(patch, {
              expectedRevision: body.expectedRevision,
            })
            if (!settingsStore.get().workspaceEnabled) await Promise.allSettled([...workspaceWrites])
            return sendJson(res, 200, snapshot())
          }

          if (op === 'family_detail') {
            const family = sanitizeFamilyId(body.family)
            return sendJson(res, 200, {
              ok: true,
              family,
              effectiveTimeZone: resolveEffectiveTimeZone({ rootCtx: ctx, clientTimeZone }),
              overview: kb.getMeta(family, 'overview') ?? '',
              cards: kb.listCards(family),
              deletedHistory: kb.listCardHistory(family, { eventType: 'delete', limit: 15, excludeActiveRestored: true }),
              recentTurns: kb.listRecentTurns(family, 25),
              consolidating: consolidator.isRunning(family),
              backoff: consolidator.getBackoffStatus(family),
            })
          }

          if (op === 'consolidate_now') {
            const family = sanitizeFamilyId(body.family)
            const result = await trackOperation(consolidator.consolidateFamily(family, { manual: true }))
            return sendJson(res, 200, {
              ...snapshot(),
              consolidationResult: result,
            })
          }

          if (op === 'resume_auto_consolidate') {
            const family = sanitizeFamilyId(body.family)
            const result = consolidator.resumeAutoConsolidation(family)
            return sendJson(res, 200, {
              ...snapshot(),
              resumeResult: result,
            })
          }

          if (op === 'upsert_card') {
            const family = sanitizeFamilyId(body.family)
            const rawCard = body.card && typeof body.card === 'object' ? body.card : {}
            const explicitSlug = typeof rawCard.slug === 'string' && rawCard.slug.trim() ? rawCard.slug.trim() : undefined
            const force = body.force === true
            const card = kb.upsertCard(
              family,
              {
                ...rawCard,
                slug: explicitSlug,
              },
              {
                mode: explicitSlug ? 'upsert' : 'create-unique',
                expectedCardUid: body.expectedCardUid,
                expectedRevision: body.expectedRevision,
                allowCreateSentinel: false,
                requireConcurrencyMatchOnExisting: !force,
                manual: true,
                throwOnConflict: true,
              },
            )
            return sendJson(res, 200, {
              ok: true,
              card,
              cards: kb.listCards(family),
              snapshot: snapshot(),
            })
          }

          if (op === 'delete_card') {
            const family = sanitizeFamilyId(body.family)
            const force = body.force === true
            if (!force && body.expectedCardUid === undefined && body.expectedRevision === undefined) {
              throw Object.assign(
                new Error('删除卡片需提供 expectedCardUid 与 expectedRevision，或显式传入 force: true 执行强制删除'),
                { code: 'ECONFLICT' },
              )
            }
            const deleted = kb.deleteCard(family, body.slug, {
              expectedCardUid: body.expectedCardUid,
              expectedRevision: body.expectedRevision,
              throwOnConflict: true,
            })
            return sendJson(res, 200, {
              ok: true,
              deleted,
              cards: kb.listCards(family),
              deletedHistory: kb.listCardHistory(family, { eventType: 'delete', limit: 15, excludeActiveRestored: true }),
              snapshot: snapshot(),
            })
          }

          if (op === 'restore_card') {
            const family = sanitizeFamilyId(body.family)
            const restored = kb.restoreCardFromHistory(family, body.historyId)
            return sendJson(res, 200, {
              ok: true,
              restored,
              cards: kb.listCards(family),
              deletedHistory: kb.listCardHistory(family, { eventType: 'delete', limit: 15, excludeActiveRestored: true }),
              snapshot: snapshot(),
            })
          }

          return sendJson(res, 400, { ok: false, code: 'EBADOP', message: `未知操作: ${op || '(空)'}` })
        } catch (err) {
          const status = { ETOOLARGE: 413, ESTORAGE: 503, ECONFLICT: 409, ENOTFOUND: 404, EBADOP: 400, EBADROUTE: 400 }[err?.code] || 500
          return sendJson(res, status, {
            ok: false,
            code: err?.code || 'EINTERNAL',
            message: err instanceof Error ? err.message : String(err),
          })
        }
      },
      }), 'dsh-chat-mode: web api route')
    })
  }

  return disposeLifecycle
}
