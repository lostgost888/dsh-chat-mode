/**
 * Chat Mode Tool Allowlist & Exclusive Knowledge Base Tools (`chat_kb_search`, `chat_kb_note`).
 *
 * Uses pure canonical DSH `ToolDefinition` objects (strictly adhering to DSH's
 * `assertSupportedJsonSchema` keyword whitelist) so standalone installed packages
 * never depend on resolving `@deepseek-ai/dsh-tools` across package roots.
 */

import { familyLabelOf, resolveAgentRoute } from './family.js'
import { formatDateTimeInZone, resolveEffectiveTimeZone } from './timezone.js'
import { WORKSPACE_SAVE_TOOL } from './workspace-save.js'

export const CHAT_KB_SEARCH_TOOL = 'chat_kb_search'
export const CHAT_KB_NOTE_TOOL = 'chat_kb_note'

/**
 * Tools owned and registered directly onto each chat agent's own scope (`agent.ctx`).
 */
export const OWN_CHAT_KB_TOOLS = Object.freeze([
  CHAT_KB_SEARCH_TOOL,
  CHAT_KB_NOTE_TOOL,
])

/**
 * Fixed built-in allowlist for Chat (Local Memory) (`id: local-chat-kb`).
 */
export const BUILTIN_CHAT_ALLOWED_TOOLS = Object.freeze([
  // Web search & fetch
  'web_search',
  'web_fetch',
  'grok_web_search',
  'x_search',
  'x_keyword_search',
  'x_semantic_search',
  'x_user_search',
  'x_thread_fetch',

  // Image generation & editing
  'grok_imagine',
  'grok_imagine_edit',
  'codex_image_generate',
  'agy_image',

  // Video generation
  'grok_video_generate',
  'grok_video_status',
  'grok_video_resume',

  // Chat Mode exclusive family-scoped KB tools
  CHAT_KB_SEARCH_TOOL,
  CHAT_KB_NOTE_TOOL,
])

/**
 * Known dangerous shell, file-mutation, and subagent tools hard-blocked by name.
 * Mnemon tools are additionally blocked by prefix in isForbiddenChatTool.
 */
export const FORBIDDEN_CHAT_TOOLS = Object.freeze([
  'run_code',
  'cua', 'cua_run_code', 'cua_batch', 'cua_get_api_reference', 'cua_reset', 'computer_use',
  'batch', 'batch_tool', 'multi_tool_use.parallel', 'str_replace_editor',
  'terminal_open', 'terminal_send', 'terminal_read', 'terminal_signal', 'terminal_close', 'terminal_list',

  // Known local shell, filesystem mutation, and engineering subagent tools
  'bash',
  'pwsh',
  'ops_bash',
  'pty_exec',
  'pty_write',
  'write',
  'edit',
  'apply_patch',
  'ops_write_file',
  'ops_edit_file',
  'subagent',
  'subagent_codex',
  'subagent_fork',
  'subagent_rea',
  'send_message', 'interrupt_agent', 'wait_agent', 'list_agents',
  // Reading or waiting for a peer can return its content even without sending.
  'session_create', 'session_call', 'session_query', 'session_wait', 'session_read',
  'board_post', 'board_list', 'board_clear',
  'conversation_create', 'conversation_send', 'conversation_list', 'conversation_wait', 'conversation_read',
  'workflow',
  'plugin_manager',
  'pwsh7_install',
])

const FORBIDDEN_SET = new Set(FORBIDDEN_CHAT_TOOLS)

export function isMnemonTool(rawName) {
  return String(rawName ?? '').trim().startsWith('mnemon_')
}

export function isForbiddenChatTool(rawName) {
  const name = String(rawName ?? '').trim()
  return isMnemonTool(name) || FORBIDDEN_SET.has(name)
}

export function buildAllowedToolSet(extraAllowedTools = [], workspaceEnabled = false) {
  const allowed = new Set(BUILTIN_CHAT_ALLOWED_TOOLS)
  if (workspaceEnabled === true) allowed.add(WORKSPACE_SAVE_TOOL)
  if (Array.isArray(extraAllowedTools)) {
    for (const raw of extraAllowedTools) {
      const name = String(raw ?? '').trim()
      if (name && name !== WORKSPACE_SAVE_TOOL && !isForbiddenChatTool(name)) {
        allowed.add(name)
      }
    }
  }
  return allowed
}

const BUILTIN_WEB_SET = new Set([
  'web_search',
  'web_fetch',
  'grok_web_search',
  'x_search',
  'x_keyword_search',
  'x_semantic_search',
  'x_user_search',
  'x_thread_fetch',
])

const BUILTIN_MEDIA_SET = new Set([
  'grok_imagine',
  'grok_imagine_edit',
  'codex_image_generate',
  'agy_image',
  'grok_video_generate',
  'grok_video_status',
  'grok_video_resume',
])

/**
 * Classify a tool name/description purely as an informational hint for the Settings UI
 * (especially helpful on bare DSH or custom bridge installations so users can spot their
 * own search/image/video/audio plugins and opt them in explicitly).
 * NEVER auto-allows any unknown tool!
 */
export function classifyToolCapability(name, description = '') {
  const n = String(name ?? '').trim()
  if (n === WORKSPACE_SAVE_TOOL) return 'workspace'
  if (n === CHAT_KB_SEARCH_TOOL || n === CHAT_KB_NOTE_TOOL) return 'chat-kb'
  if (BUILTIN_WEB_SET.has(n)) return 'web'
  if (BUILTIN_MEDIA_SET.has(n)) return 'media'

  const lowerName = n.toLowerCase()
  const lowerDesc = String(description ?? '').toLowerCase()
  const combined = `${lowerName} ${lowerDesc}`

  // Exclude local workspace/code/file tools from ever being hinted as chat-friendly web/media tools
  if (/\b(file|dir|directory|folder|path|shell|exec|terminal|bash|pwsh|grep|glob|patch|git|repo|workspace|codebase|lsp|computer|mouse|keyboard|window|click|subagent|workflow|schedule|goal|plan|todo)\b/i.test(lowerName)) {
    return 'local-engineering'
  }
  if (/(image|img|imagine|draw|paint|dalle|flux|midjourney|recraft|video|sora|veo|kling|runway|tts|speech|audio|music|suno|voice|生图|画图|图像|视频|配音|语音)/i.test(combined)) {
    return 'media'
  }
  if (/(web_?search|web_?fetch|tavily|brave|bing|exa|perplexity|serper|duckduckgo|google_?search|internet|browse|crawl|url|网页|联网|搜索)/i.test(combined)) {
    return 'web'
  }
  return 'other'
}

export function formatLocalDateTime(isoString, includeTime = true, options = {}) {
  return formatDateTimeInZone(isoString, includeTime, options?.timeZone)
}

function objectSchema(properties, required = []) {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length > 0 ? { required } : {}),
  }
}

function resolveCurrentSessionTurnHint(agent) {
  const session = agent?.session
  if (!session) return undefined
  const sessionId = String(agent?.id ?? session.id ?? session.header?.id ?? '').trim()
  if (!sessionId) return undefined
  let turnNumber = 0
  try {
    const events = typeof session.snapshotEvents === 'function'
      ? session.snapshotEvents(0)
      : (Array.isArray(session.events) ? session.events : [])
    if (Array.isArray(events)) {
      for (let i = events.length - 1; i >= 0; i -= 1) {
        const ev = events[i]
        if (ev?.type === 'turn/start' && Number.isInteger(ev.data?.turn) && ev.data.turn > 0) {
          turnNumber = ev.data.turn
          break
        }
        if (ev?.type === 'turn/end' && Number.isInteger(ev.data?.turn) && ev.data.turn >= 0) {
          turnNumber = ev.data.turn + 1
          break
        }
      }
    }
  } catch {
    // Ignore optional session snapshot inspection errors.
  }
  return { sessionId, turnNumber: turnNumber > 0 ? turnNumber : 1 }
}

function formatSearchOutput(result, timeZone) {
  const label = familyLabelOf(result.family)
  const tzOpt = timeZone ? { timeZone } : undefined
  const tzNote = timeZone ? `（时区：${timeZone}）` : ''

  if (result.exactCard !== undefined) {
    if (!result.exactCard) {
      return `[${label} 知识库] 未找到标识为指定 slug 的知识卡片。`
    }
    const c = result.exactCard
    return [
      `# [${c.slug}] ${c.title} (${c.category})`,
      `更新时间：${formatLocalDateTime(c.updatedAt, true, tzOpt)}${timeZone ? ` (${timeZone})` : ''} | 卡片ID：#${c.cardUid ?? 0} | 修订号：v${c.revision ?? 1}${c.continuedFromSlug ? ` | 承接主卡：${c.continuedFromSlug}` : ''} | 标签：${c.tags.join(', ') || '无'} | 关联对话轮 ID：${c.sourceTurnIds.join(', ') || '无'}`,
      '',
      c.content,
    ].join('\n')
  }

  if (result.exactTurn !== undefined) {
    if (!result.exactTurn) {
      return `[${label} 知识库] 未找到指定 turn_id 的原始对话记录。`
    }
    const t = result.exactTurn
    const blocks = t.neighbors.map(n => [
      `--- 轮次 #${n.id} (${formatLocalDateTime(n.createdAt, true, tzOpt)})${n.id === t.id ? ' [目标轮]' : ' [相邻上下文]'}${n.endReason && n.endReason !== 'complete' ? ` [状态: ${n.endReason}]` : ''} ---`,
      `用户：${n.userText}`,
      `助手：${n.assistantText}`,
    ].join('\n'))
    return [
      `# ${label} 原始对话回溯（会话：${t.sessionTitle || t.sessionId} · 模型：${t.model || '未知'}${timeZone ? ` · 时区：${timeZone}` : ''}）`,
      '',
      ...blocks,
    ].join('\n\n')
  }

  const sections = [`# ${label} 专属记忆检索结果${tzNote}`]
  if (result.cards.length === 0 && result.turns.length === 0) {
    sections.push('未检索到匹配的知识卡片或历史对话记录。可尝试更换关键词或放宽日期范围。')
    return sections.join('\n\n')
  }

  if (result.cards.length > 0) {
    sections.push('## 命中的知识卡片 (L1)')
    for (const c of result.cards) {
      sections.push([
        `- **[${c.slug}] (${c.category} · #${c.cardUid ?? 0} · v${c.revision ?? 1}) ${c.title}** · 更新于 ${formatLocalDateTime(c.updatedAt, false, tzOpt)}${c.sourceTurnIds?.length ? ` · 溯源轮次: ${c.sourceTurnIds.join(',')}` : ''}`,
        `  摘要：${c.summary}`,
        `  片段：${c.snippet}`,
      ].join('\n'))
    }
  }

  if (result.turns.length > 0) {
    sections.push('## 命中的历史对话原话 (L2)')
    for (const t of result.turns) {
      sections.push([
        `- **[turn_id=${t.turnId}] ${formatLocalDateTime(t.createdAt, true, tzOpt)}**${t.sessionTitle ? ` · 《${t.sessionTitle}》` : ''}`,
        `  用户：${t.userSnippet}`,
        `  助手：${t.assistantSnippet}`,
      ].join('\n'))
    }
    sections.push('（如需阅读某张卡片全文可传 `slug`，如需查看某轮完整前后文原话可传 `turn_id`。）')
  }

  return sections.join('\n\n')
}

const imageRefSchema = objectSchema({
  attachmentId: { type: 'string' }, mediaType: { type: 'string' }, bytes: { type: 'integer' },
  width: { type: 'integer' }, height: { type: 'integer' }, name: { type: 'string' },
  originalDimensions: objectSchema({ width: { type: 'integer' }, height: { type: 'integer' } }, ['width', 'height']),
}, ['attachmentId', 'mediaType', 'bytes', 'width', 'height'])

function imageSearchOutput(route, text, extra = {}) {
  return { family: route.family, text, cardCount: 0, turnCount: 0, ...extra }
}

async function searchImages(media, rootCtx, route, args, signal, timeZone) {
  const output = (text, extra) => imageSearchOutput(route, text, extra)
  if (!media) return output('当前宿主没有图片归档服务；未读取任何图片。')
  if (args.read_image === true) {
    if (!Number.isSafeInteger(args.turn_id) || args.turn_id <= 0 || typeof args.image_id !== 'string'
      || !/^sha256:[a-f0-9]{64}$/.test(args.image_id)) {
      return output('精确读图需要同时提供图库返回的 turn_id 和 image_id；未读取任何图片。')
    }
    if (!media.isAssociated(route.family, args.turn_id, args.image_id)) return output('当前家族的该轮没有这条图片关联。')
    const llm = rootCtx?.get?.('llm')
    let info
    try {
      if (route.provider && route.model) info = await llm?.resolveModelInfo?.(route.provider, route.model, signal)
      signal?.throwIfAborted()
    } catch { signal?.throwIfAborted() }
    if (!info?.inputModalities?.includes('image')) {
      return output('当前模型未明确声明支持图片输入，或无法核实其视觉能力；未读取或发送原图。可先用 scope="images" 查找条目。')
    }
    const selected = await media.read(route.family, args.turn_id, args.image_id, { signal })
    if (!selected || selected.status !== 'available' || !selected.ref || !selected.data) {
      return output('该轮图片关联已不存在或原图不可用；未发送图片。')
    }
    const attachments = rootCtx?.get?.('attachments')
    const authorized = () => media.isAssociated(route.family, args.turn_id, args.image_id, selected.ref)
    if (!attachments?.readImage || !authorized()) return output('宿主附件服务不可用或关联已移除；未发送图片。')
    let stored
    try {
      try {
        stored = await attachments.readImage(selected.ref, signal)
      } catch (err) {
        signal?.throwIfAborted()
        if (err?.code !== 'ATTACHMENT_NOT_FOUND' || !attachments.saveImage || !authorized()) throw err
        // The independent KB copy can re-register an absent object for this explicit visual read.
        const saved = await attachments.saveImage({ data: selected.data, mediaType: selected.ref.mediaType, name: selected.ref.name })
        if (saved?.attachmentId !== selected.ref.attachmentId || !authorized()) return output('宿主无法恢复这张原图的同一附件；未发送图片。')
        stored = await attachments.readImage(saved, signal)
      }
      signal?.throwIfAborted()
    } catch {
      signal?.throwIfAborted()
      return output('宿主未能验证这张原图的附件引用；未发送图片。')
    }
    if (stored?.ref?.attachmentId !== args.image_id || !authorized()) return output('未能确认选中图片，或关联已移除；未发送图片。')
    return output(`已附上选定的一张归档图片（轮次 #${args.turn_id}）：${selected.name || selected.imageId}。`, {
      image: selected.ref, imageTurnId: args.turn_id,
    })
  }
  if (args.image_id !== undefined) return output('如确需查看该图，请明确传入 read_image=true，并同时提供列表返回的 turn_id 与 image_id；未发送图片。')
  const { images, total } = await media.list(route.family, {
    query: args.query, turnId: args.turn_id, dateFrom: args.date_from, dateTo: args.date_to, timeZone,
    limit: Number.isSafeInteger(args.limit) ? Math.min(Math.max(args.limit, 1), 20) : 6,
  })
  if (!images.length) return output(`[${route.familyLabel} 图片归档] 未找到符合条件的图片条目${timeZone ? `（时区：${timeZone}）` : ''}。`)
  const tzOpt = timeZone ? { timeZone } : undefined
  return output([
    `# ${route.familyLabel} 图片归档（匹配 ${total} 张，仅列元数据${timeZone ? ` · 时区：${timeZone}` : ''}）`,
    ...images.map(item => `- turn_id=${item.turnId} image_id=${item.imageId} | ${formatLocalDateTime(item.createdAt, true, tzOpt)} | ${item.sessionTitle || item.sessionId} | ${item.name || '未命名'} | ${item.origin} | ${item.status === 'available' ? '已留存' : item.status === 'pending' ? '待核验' : '原图不可用'}`),
    '只有用户明确要求看某张图时，才传 read_image=true、该条目的 turn_id 与 image_id。',
  ].join('\n'))
}

export function createChatKbTools({ kb, rootCtx, fallbackAgent, media, getStepMessages }) {
  const searchTool = {
    name: CHAT_KB_SEARCH_TOOL,
    host: 'independent',
    description: '检索当前模型家族专属知识卡片、历史对话原话或归档图片。传 query 按关键词检索，slug 读卡片，turn_id 回溯原话。找图用 scope="images"，可按聊天文字、文件名或日期筛选，只返回元数据；只有用户明确要求看某张图时，才用 read_image=true 与列表返回的 turn_id、image_id 精确读取。日期参数按当前对话有效时区的公历日解释。',
    parameters: objectSchema({
      query: {
        type: 'string',
        description: '搜索关键词（支持中文单字/词句、生僻字/日韩文与英文词元；只按日期浏览时可省略）。',
      },
      scope: {
        type: 'string',
        enum: ['all', 'cards', 'turns', 'images'],
        description: '检索范围：all（同时搜知识卡片与原始对话，默认）、cards（知识卡片）、turns（历史原话）、images（图片列表，不发送图像）。',
      },
      slug: {
        type: 'string',
        description: '精确读取指定 slug 的知识卡片全文（来自知识库目录或上一次搜索结果）。',
      },
      turn_id: {
        type: 'integer',
        description: '精确回溯历史原话；图片检索可限定来源轮。精确读图必须同时提供本字段和 image_id。',
      },
      image_id: {
        type: 'string',
        description: '从图片归档列表取得的图片 ID；不是路径或 URL。',
      },
      read_image: {
        type: 'boolean',
        description: '仅当用户明确要求看选中的图时设为 true，且同时传 turn_id、image_id；当前目标模型必须支持图片输入。',
      },
      date_from: {
        type: 'string',
        description: '可选起始本地日期过滤（合法 YYYY-MM-DD，如 2026-12-01）。',
      },
      date_to: {
        type: 'string',
        description: '可选截止本地日期过滤（合法 YYYY-MM-DD，如 2026-12-31，含当日全天）。',
      },
      limit: {
        type: 'integer',
        description: '最多返回条数（1-20，默认 6）。',
      },
    }),
    output: {
      schema: objectSchema(
        {
          family: { type: 'string' },
          text: { type: 'string' },
          cardCount: { type: 'integer' },
          turnCount: { type: 'integer' },
          image: imageRefSchema,
          imageTurnId: { type: 'integer' },
        },
        ['family', 'text', 'cardCount', 'turnCount'],
      ),
      render: (args, value) => {
        const text = [{ type: 'text', text: String(value?.text ?? '') }]
        if (args?.read_image !== true || args.turn_id !== value?.imageTurnId
          || !value?.image || args.image_id !== value.image.attachmentId) return text
        if (!media?.isAssociated(value.family, value.imageTurnId, value.image.attachmentId, value.image)) {
          return [{ type: 'text', text: '图片关联已移除；未发送图片。' }]
        }
        return [...text, { type: 'image', attachment: value.image }]
      },
    },
    isConcurrencySafe: () => true,
    presentCall: args => ({
      card: 'generic',
      title: args?.read_image === true ? `读取归档图片（轮次 #${args.turn_id ?? '？'}）`
        : args?.scope === 'images' ? `检索归档图片: ${args.query || '近期记录'}`
          : args?.slug ? `读取知识卡片: ${args.slug}`
            : args?.turn_id !== undefined ? `回溯历史对话 #${args.turn_id}`
              : `检索对话记忆: ${args?.query || '近期记录'}`,
      kind: 'search',
    }),
    async execute(args = {}, exec) {
      const safeArgs = args && typeof args === 'object' ? args : {}
      const activeAgent = exec?.agent ?? fallbackAgent
      // R2a fix: use the current step's recorded request header rather than next-step pending selection!
      const route = resolveAgentRoute(activeAgent, rootCtx, { preferRecordedHeader: true })
      const timeZone = resolveEffectiveTimeZone({
        rootCtx,
        agent: activeAgent,
        proposedMessages: typeof getStepMessages === 'function' ? getStepMessages(activeAgent) : undefined,
      })
      if (safeArgs.scope === 'images' || safeArgs.image_id !== undefined || safeArgs.read_image === true) {
        return searchImages(media, rootCtx, route, safeArgs, exec?.signal, timeZone)
      }
      const result = kb.search(route.family, {
        query: safeArgs.query,
        scope: safeArgs.scope,
        slug: safeArgs.slug,
        turnId: safeArgs.turn_id,
        dateFrom: safeArgs.date_from,
        dateTo: safeArgs.date_to,
        limit: safeArgs.limit,
        timeZone,
      })
      const text = formatSearchOutput(result, timeZone)
      return {
        family: result.family,
        text,
        cardCount: result.cards.length,
        turnCount: result.turns.length,
      }
    },
  }

  const noteTool = {
    name: CHAT_KB_NOTE_TOOL,
    host: 'independent',
    description: '将用户明确要求记住的偏好、设定、近况或备忘立即写入当前模型家族的对话专属知识库卡片。未传 slug 时总是安全新建独立卡片；若传 slug 更新已有卡片，必须先用 chat_kb_search 读取最新内容，并同时传入 expected_card_uid 与 expected_revision（缺少任一条件将被拒绝，防止盲覆盖用户更正或同名重建卡片）。',
    parameters: objectSchema(
      {
        title: {
          type: 'string',
          description: '知识卡片标题。',
        },
        content: {
          type: 'string',
          description: '完整的 Markdown 内容（单卡上限 32000 字符；更新已有卡片时请整合保留原有有效信息）。',
        },
        slug: {
          type: 'string',
          description: '可选卡片唯一标识（新建时可省略；更新已有卡片时显式传入原 slug，并必须同时提供 expected_card_uid 与 expected_revision）。',
        },
        expected_revision: {
          type: 'integer',
          description: '更新已有卡片时必填的期望修订号（如 chat_kb_search 返回 v2 则传 2），防止覆盖并发更正。',
        },
        expected_card_uid: {
          type: 'integer',
          description: '更新已有卡片时必填的期望卡片内部 ID（如 chat_kb_search 返回 #3 则传 3），防止误覆盖同名重建的新卡片。',
        },
        category: {
          type: 'string',
          enum: ['profile', 'preference', 'topic', 'timeline', 'note'],
          description: '卡片类别（新建默认 note；更新已有卡片省略时保留原类别）。',
        },
        summary: {
          type: 'string',
          description: '一句话精简摘要（<=80字，用于目录索引展示）。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选关键词标签列表。',
        },
      },
      ['title', 'content'],
    ),
    output: {
      schema: objectSchema(
        {
          family: { type: 'string' },
          slug: { type: 'string' },
          title: { type: 'string' },
          text: { type: 'string' },
        },
        ['family', 'slug', 'title', 'text'],
      ),
      render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({
      card: 'generic',
      title: `记录对话记忆: ${args?.title || args?.slug || ''}`,
      kind: 'other',
    }),
    async execute(args = {}, exec) {
      const safeArgs = args && typeof args === 'object' ? args : {}
      const title = String(safeArgs.title ?? '').trim()
      const content = String(safeArgs.content ?? '').trim()
      if (!title || !content) {
        throw new Error('chat_kb_note 需要提供非空的 title 与 content')
      }
      const activeAgent = exec?.agent ?? fallbackAgent
      // R2a fix: bind write strictly to the model route of the step that issued this tool call!
      const route = resolveAgentRoute(activeAgent, rootCtx, { preferRecordedHeader: true })
      const explicitSlug = typeof safeArgs.slug === 'string' && safeArgs.slug.trim() ? safeArgs.slug.trim() : undefined
      const turnHint = resolveCurrentSessionTurnHint(activeAgent)

      let expectedRevision
      if (safeArgs.expected_revision !== undefined) {
        if (typeof safeArgs.expected_revision !== 'number' || !Number.isSafeInteger(safeArgs.expected_revision) || safeArgs.expected_revision <= 0) {
          throw Object.assign(
            new Error(`expected_revision 必须是正安全整数（收到 ${JSON.stringify(safeArgs.expected_revision)}）`),
            { code: 'EBADOP' },
          )
        }
        expectedRevision = safeArgs.expected_revision
      }

      let expectedCardUid
      if (safeArgs.expected_card_uid !== undefined) {
        if (typeof safeArgs.expected_card_uid !== 'number' || !Number.isSafeInteger(safeArgs.expected_card_uid) || safeArgs.expected_card_uid <= 0) {
          throw Object.assign(
            new Error(`expected_card_uid 必须是正安全整数（收到 ${JSON.stringify(safeArgs.expected_card_uid)}）`),
            { code: 'EBADOP' },
          )
        }
        expectedCardUid = safeArgs.expected_card_uid
      }

      const saved = kb.upsertCard(
        route.family,
        {
          slug: explicitSlug,
          category: safeArgs.category,
          defaultCategory: 'note',
          title,
          summary: safeArgs.summary,
          content,
          tags: safeArgs.tags,
        },
        {
          mode: explicitSlug ? 'upsert' : 'create-unique',
          expectedRevision,
          expectedCardUid,
          allowCreateSentinel: false,
          requireConcurrencyMatchOnExisting: true,
          throwOnConflict: true,
          pendingTurnHint: turnHint,
        },
      )

      const collisionNote = saved.collisionResolvedFrom
        ? `（检测到已有同名卡片 \`${saved.collisionResolvedFrom}\`，已安全新建为独立标识 \`${saved.slug}\`，未覆盖原卡片）`
        : ''
      const text = `已存入「${route.familyLabel}」专属知识库：[\`${saved.slug}\`] (#${saved.cardUid} · v${saved.revision}) ${saved.title}${collisionNote}`
      return {
        family: route.family,
        slug: saved.slug,
        title: saved.title,
        text,
      }
    },
  }

  return [searchTool, noteTool]
}
