import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize, parse, relative, sep } from 'node:path'

export const WORKSPACE_SAVE_TOOL = 'chat_workspace_save'

const IMAGE_TOOLS = new Set(['codex_image_generate', 'grok_imagine', 'grok_imagine_edit', 'agy_image'])
const EXTENSIONS = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']])
const MAX_IMAGE_BYTES = 32 * 1024 * 1024
const MAX_TEXT_BYTES = 64 * 1024
const LATEST_GENERATED = 'latest_generated'
const LATEST_UPLOAD = 'latest_upload'
const IMAGE_ID = /^sha256:[a-f0-9]{64}$/

// Do not forward backend errors (absolute host paths, attachment storage details) to the model.
class SaveError extends Error {}

function parseInput(args) {
  const keys = args && typeof args === 'object' && !Array.isArray(args) ? Reflect.ownKeys(args) : []
  if (keys.length !== 1 || !['text', 'attachmentId'].includes(keys[0])) {
    throw new SaveError('只能传 text 或 attachmentId 其中一项，不接受路径、文件名或其他参数。')
  }
  if (keys[0] === 'attachmentId') {
    const { attachmentId } = args
    if (typeof attachmentId !== 'string' || (![LATEST_GENERATED,LATEST_UPLOAD].includes(attachmentId) && !IMAGE_ID.test(attachmentId))) {
      throw new SaveError('请提供本会话图片的完整 sha256: 附件 ID，不接受路径或 URL。')
    }
    return { attachmentId }
  }
  const { text } = args
  if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_TEXT_BYTES || !text.trim()
    || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|[\ud800-\udfff]/u.test(text)
    || /:\/\/|\b(?:data|file|blob):/i.test(text)) {
    throw new SaveError('留言须为非空纯文本，不含 URL，UTF-8 最多 64 KiB。')
  }
  return { data: Buffer.from(text), ext: 'txt' }
}

// Only original, committed events owned by this session. A fork's prefix, context
// replacements, archive lookups and text that merely mentions a digest grant nothing.
async function sessionImage(session, id) {
  const latest = id === LATEST_GENERATED || id === LATEST_UPLOAD
  const start = session.inheritedEventCount
  if (!Number.isSafeInteger(start) || start < 0) throw new SaveError('无法确认本会话的图片来源。')
  const events = await session.readEvents(start)
  for (let i = events.length - 1; i >= 0; --i) {
    const event = events[i]
    if (event.surfaceOp !== 'append' || !session.isOwnSeq(event.seq)) continue
    const { data } = event
    let message
    if (id !== LATEST_GENERATED && event.type === 'user/message' && data.role === 'user' && data.source?.kind === 'user' && !data.source.form) {
      message = data
    } else if (id !== LATEST_UPLOAD && event.type === 'tool/result' && !data.error && event.sourceEventSeqs?.length === 1) {
      // DSH links a result to its exact tool/call seq; call IDs alone may repeat.
      const [seq] = event.sourceEventSeqs
      const call = events[seq - start]
      message = data.message
      if (call?.type !== 'tool/call' || call.seq !== seq || seq >= event.seq || !session.isOwnSeq(seq)
        || !IMAGE_TOOLS.has(call.data.name) || call.data.turn !== data.turn || call.data.step !== data.step
        || !call.data.callId || message?.role !== 'tool' || message.isError || message.source?.kind !== 'tool'
        || message.source.callId !== call.data.callId || message.toolCallId !== call.data.callId) continue
    }
    if (!Array.isArray(message?.content)) continue
    if (latest) {
      const images = message.content.filter(b => b?.type === 'image')
      if (!images.length && id === LATEST_UPLOAD) continue
      if (images.length !== 1 || !IMAGE_ID.test(images[0].attachment?.attachmentId)) {
        throw new SaveError('最近一次图片来源没有唯一附件，请明确指定本会话的图片 ID。')
      }
      id = images[0].attachment.attachmentId
    }
    for (const block of message.content) {
      const ref = block?.attachment
      if (block?.type !== 'image' || ref?.attachmentId !== id) continue
      if (['url', 'path', 'filePath', 'data'].some(key => Object.hasOwn(block, key) || Object.hasOwn(ref, key))) continue
      const { mediaType, bytes, width, height } = ref
      if (!EXTENSIONS.has(mediaType) || ![bytes, width, height].every(n => Number.isSafeInteger(n) && n > 0)
        || bytes > MAX_IMAGE_BYTES || width * height > 64 * 1024 * 1024) continue
      return Object.freeze({ attachmentId: id, mediaType, bytes, width, height })
    }
    if (latest) break
  }
  throw new SaveError('本会话未找到可保存的用户上传或生图工具图片，或图片超出限制。')
}

function imageType(data) {
  if (data.length < 12) return undefined
  if (data.readUInt32BE(0) === 0x89504e47 && data.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png'
  if (data.readUIntBE(0, 3) === 0xffd8ff) return 'image/jpeg'
  if (data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp'
  if (/^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) return 'image/gif'
}

async function readImage(ctx, ref, signal) {
  // readImage verifies the admitted raster's format and dimensions. Keep the
  // stored object unchanged, not the smaller request variant or a display path.
  const stored = await ctx.get('attachments').readImage(ref, signal)
  if (!(stored?.data instanceof Uint8Array) || stored.data.byteLength !== ref.bytes
    || !Object.keys(ref).every(key => stored.ref?.[key] === ref[key])) throw new SaveError('图片附件与本会话记录不符。')
  const data = Buffer.from(stored.data)
  if (imageType(data) !== ref.mediaType || `sha256:${createHash('sha256').update(data).digest('hex')}` !== ref.attachmentId) {
    throw new SaveError('图片附件完整性校验失败。')
  }
  return { data, ext: EXTENSIONS.get(ref.mediaType) }
}

function samePath(actual, expected) {
  return typeof actual === 'string' && isAbsolute(actual) && relative(actual, expected) === ''
}

// Probe the local directory chain without following a junction/symlink. Do not
// create directories here: the sandboxed backend owns *all* filesystem effects.
function checkDirectories(cwd, folder) {
  const root = parse(cwd).root
  let current = root
  for (const part of cwd.slice(root.length).split(sep).filter(Boolean)) {
    current = join(current, part)
    const entry = lstatSync(current)
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new SaveError('工作目录不能经过链接或联接。')
  }
  if (!samePath(realpathSync.native(cwd), cwd)) throw new SaveError('无法确认工作目录的真实位置。')
  for (const part of ['聊天留存', folder]) {
    current = join(current, part)
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (!entry) break
    if (!entry.isDirectory() || entry.isSymbolicLink() || !samePath(realpathSync.native(current), current)) {
      throw new SaveError('留存目录必须为本地普通目录，不能使用链接或联接。')
    }
  }
}

async function save(input, exec, { agent, session, ctx, enabled }) {
  const { signal } = exec
  const folder = input.attachmentId ? '图片' : '留言'
  const cwd = ctx.get('workingDirectory').get(session)

  // tools/pre-execute already handled any ask decision. Never request a wider
  // mode, fall back to process.cwd(), or accept a root passed by the model.
  function authorize() {
    signal.throwIfAborted()
    if (exec.agent !== agent || agent.session !== session || !session.id || agent.id !== session.id
      || session.header?.origin === 'subagent' || exec.parent !== undefined || enabled() !== true) {
      throw new SaveError('本次对话没有工作目录留存权限。')
    }
    const working = ctx.get('workingDirectory')
    const fs = ctx.get('fs')
    // The experimental host selectors are optional. Every available source must
    // agree with both the actual execution and the committed working directory.
    const current = ctx.get('execHostPolicy')
    const selected = current === undefined ? undefined : current.currentHost(session)
    const previous = ctx.get('toolExecHosts')
    if (exec.host !== undefined || working.host(session) !== undefined
      || (current !== undefined && (selected?.kind !== 'local' || selected.id !== undefined || selected.cwd !== undefined))
      || (previous !== undefined && previous.selectionOf(session) !== undefined)) {
      throw new SaveError('仅支持当前会话的本地工作目录。')
    }
    const policy = ctx.get('sandboxPolicy').resolve({ session })
    if (policy.sessionId !== session.id || !['workspace-write', 'danger-full-access'].includes(policy.mode)
      || !['read-only', 'workspace-write', 'danger-full-access'].includes(fs.sandboxMode)
      || cwd !== working.get(session) || cwd !== policy.workspaceRoot || !isAbsolute(cwd)
      || /^[/\\]{2}/.test(cwd) || cwd.includes('\0') || cwd !== normalize(cwd)
      || (process.platform === 'win32' && !/^[A-Za-z]:\\/.test(cwd))
      || !samePath(fs.processPathFromHostPath(cwd), cwd)) {
      throw new SaveError('未确认当前工作目录及其写入授权，或工作目录已变化。')
    }
    return { fs, policy, working }
  }

  const { working } = authorize()
  checkDirectories(cwd, folder)
  if (await working.ensure(agent, signal) !== cwd) throw new SaveError('工作目录已变化，请重新确认。')
  if (input.attachmentId) {
    authorize()
    const ref = await sessionImage(session, input.attachmentId)
    authorize()
    input = await readImage(ctx, ref, signal)
  }
  const path = `聊天留存/${folder}/${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID()}.${input.ext}`
  const absolute = join(cwd, path)
  const { fs } = authorize()
  checkDirectories(cwd, folder)
  const target = await fs.resolve(path, { cwd, signal })
  authorize()
  const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
  if (intent !== undefined && intent?.kind !== 'createIfAbsent') throw new SaveError('只允许新建，不能替换已有文件。')
  const { fs: writer, policy } = authorize()
  checkDirectories(cwd, folder)
  if (!samePath(target.displayPath, absolute) || !samePath(writer.processPath(target), absolute)
    || lstatSync(absolute, { throwIfNoEntry: false })) throw new SaveError('留存位置异常或文件已存在。')
  const outcome = await writer.writeBytes(target, input.data, { kind: 'createIfAbsent' }, signal, policy)
  if (outcome?.operation !== 'create') throw new SaveError('无法确认文件已新建，请检查留存目录。')
  return { path }
}

export function createWorkspaceSaveTool({ agent, rootCtx, enabled }) {
  const owner = { agent, session: agent.session, ctx: agent.ctx ?? rootCtx, enabled }
  return {
    name: WORKSPACE_SAVE_TOOL,
    description: '按需在当前工作目录的「聊天留存」中新建一份留言或本会话图片，返回相对路径。每次只传一项。',
    parameters: {
      type: 'object', additionalProperties: false,
      properties: {
        text: { type: 'string', description: '非空纯文本留言，不含 URL，UTF-8 最多 64 KiB。' },
        attachmentId: { type: 'string', description: '本会话图片的完整 sha256: 附件 ID；也可用 latest_upload 选最近一次上传，或 latest_generated 选最近一次成功生图/改图。仅限来源中有唯一图片，最多 32 MiB。' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: false, properties: { path: { type: 'string' } }, required: ['path'] },
      render: (_args, value) => [{ type: 'text', text: `已保存：${value.path}` }],
    },
    isConcurrencySafe: () => false,
    presentCall: args => ({ card: 'generic', title: args?.attachmentId ? '保存本会话图片' : '保存纯文本留言', kind: 'other' }),
    async execute(args, exec) {
      try {
        return await save(parseInput(args), exec, owner)
      } catch (err) {
        exec?.signal?.throwIfAborted()
        if (err instanceof SaveError) throw err
        throw new SaveError('无法完成留存，请检查宿主的本地文件服务、会话权限和图片附件是否可用。')
      }
    },
  }
}
