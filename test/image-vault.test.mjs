import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { deflateSync } from 'node:zlib'
import test from 'node:test'

import { ChatKnowledgeBaseManager } from '../src/kb-store.js'
import { ChatMediaStore } from '../src/media-store.js'
import { familyPaths } from '../src/storage.js'
import { createChatKbTools } from '../src/tools.js'

function crc32(data) {
  let crc = -1
  for (const byte of data) {
    crc ^= byte
    for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
  }
  return (crc ^ -1) >>> 0
}

function png(width, height, red) {
  const chunk = (name, data) => {
    const body = Buffer.concat([Buffer.from(name), data])
    const start = Buffer.alloc(4), checksum = Buffer.alloc(4)
    start.writeUInt32BE(data.length)
    checksum.writeUInt32BE(crc32(body))
    return Buffer.concat([start, body, checksum])
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const row = Buffer.alloc(1 + width * 3)
  for (let x = 0; x < width; x++) { row[1 + x * 3] = red; row[2 + x * 3] = 127 }
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: height }, () => row)))), chunk('IEND', Buffer.alloc(0)),
  ])
}

function hash(bytes) { return `sha256:${createHash('sha256').update(bytes).digest('hex')}` }
function makeImage(name, red, width = 2, height = 2) {
  const data = png(width, height, red)
  return { data, ref: { attachmentId: hash(data), name, mediaType: 'image/png', bytes: data.length, width, height } }
}
function image(ref, origin = 'user') { return { type: 'image', ref, origin } }
function record(kb, family, turnNumber, attachments, opts = {}) {
  return kb.recordTurn({
    family, sessionId: 'session-vault-fixture', sessionTitle: '合成会议', turnNumber, attachments,
    createdAt: new Date(2026, 11, turnNumber, 12).toISOString(),
    userText: '银杏街约见', assistantText: '仅用于临时测试', ...opts,
  }).id
}
function fixture(t, getAttachments, { split = false } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'DSH 图片 归档-'))
  const root = join(tmp, '家族 数据库')
  let mediaOffline = false
  const issues = []
  const layout = split ? {
    dataDir: root, mediaDir: join(tmp, '独立 图片目录'), personaDir: null, wikiDir: null,
    assertAvailable(kind) { if (kind === 'mediaDir' && mediaOffline) throw new Error('独立图片盘离线') },
    reportIssue(...args) { issues.push(args) },
  } : root
  let kb = new ChatKnowledgeBaseManager(layout)
  let media = new ChatMediaStore({ kb, getAttachments })
  t.after(() => {
    kb.closeAll()
    // The real attachment provider deliberately publishes immutable files as read-only.
    const writable = dir => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) writable(path)
        else if (entry.isFile()) chmodSync(path, 0o600)
      }
    }
    writable(tmp)
    rmSync(tmp, { recursive: true, force: true })
  })
  return {
    root, tmp, layout, issues,
    get kb() { return kb }, get media() { return media },
    setMediaOffline(value) { mediaOffline = value },
    restart() { kb.closeAll(); kb = new ChatKnowledgeBaseManager(layout); media = new ChatMediaStore({ kb, getAttachments }) },
    files(family) { const dir = familyPaths(layout, family).mediaDir; return existsSync(dir) ? readdirSync(dir) : [] },
  }
}
function modelAgent(provider, model, pending) {
  return { session: { requestHeader: () => ({ config: { provider, model } }) }, model: { current: () => pending } }
}
function syntheticHost(...images) {
  const objects = new Map(images.map(item => [item.ref.attachmentId, item]))
  return {
    objects, reads: [], saves: 0, projections: 0,
    async readImage(ref) {
      this.reads.push(ref)
      const stored = objects.get(ref.attachmentId)
      if (!stored) throw Object.assign(new Error('fixture absent'), { code: 'ATTACHMENT_NOT_FOUND' })
      for (const field of ['mediaType', 'width', 'height', 'bytes']) assert.equal(stored.ref[field], ref[field])
      return { data: stored.data, ref }
    },
    async saveImage(input) {
      this.saves++
      const matched = images.find(item => item.ref.attachmentId === hash(input.data))
      assert.ok(matched)
      objects.set(matched.ref.attachmentId, matched)
      return matched.ref
    },
    async readImageRequest(ref, target) {
      this.projections++
      assert.deepEqual(target, { width: 320, height: 320, maxBytes: 96 * 1024, maxImageBytes: 96 * 1024, imageTargetBytes: 96 * 1024 })
      assert.ok(objects.has(ref.attachmentId))
      return { data: png(4, 4, 25), width: 4, height: 4, mediaType: 'image/png' }
    },
  }
}

test('家族独立留存：有序来源、相同字节去重、30 轮前查找、惰性预览与重启', async t => {
  const a = makeImage('上传 A.png', 12, 440, 400), b = makeImage('生成 B.png', 40), c = makeImage('修图 C.png', 80)
  const host = syntheticHost(a, b, c)
  let service = host
  const fx = fixture(t, () => service)
  const first = record(fx.kb, 'grok', 1, [image(a.ref), image(b.ref, 'generated'), image(c.ref, 'edited')], {
    userText: '银杏街约见 [图片附件: name=上传 A.png]',
  })
  record(fx.kb, 'grok', 2, [image(a.ref)])
  for (let i = 3; i <= 30; i++) record(fx.kb, 'grok', i, [])
  const other = record(fx.kb, 'gpt', 1, [image(a.ref)])
  assert.deepEqual((await fx.media.list('grok', { turnId: first })).images.map(x => x.status), ['pending', 'pending', 'pending'])
  assert.equal(host.reads.length, 0)
  await fx.media.captureTurn('grok', first)
  await fx.media.captureTurn('grok', 2)
  await fx.media.captureTurn('gpt', other)
  assert.equal(host.reads.length, 4)
  assert.equal(fx.files('grok').filter(x => x.endsWith('.png')).length, 3)
  assert.equal(fx.files('gpt').filter(x => x.endsWith('.png')).length, 1)
  assert.deepEqual((await fx.media.list('grok', { query: '银杏街', dateFrom: '2026-12-01', dateTo: '2026-12-01' })).images.map(x => x.origin), ['user', 'generated', 'edited'])
  assert.deepEqual((await fx.media.list('grok', { query: '上传 A.png', turnId: first })).images.map(x => x.imageId), [a.ref.attachmentId])
  assert.equal((await fx.media.list('grok', { offset: 2, limit: 1 })).total, 4)
  assert.equal((await fx.media.list('grok', { offset: 2, limit: 1 })).images[0].imageId, b.ref.attachmentId)
  assert.equal(host.projections, 2, 'capture warmed one thumbnail per family; listing added no projection')
  const projected = await fx.media.read('grok', first, a.ref.attachmentId, { thumbnail: true })
  assert.equal(projected.thumbnail, true)
  assert.notEqual(hash(projected.data), a.ref.attachmentId)
  assert.equal(host.projections, 2)
  service = undefined
  fx.restart()
  for (const item of [a, b, c]) {
    const archived = await fx.media.read('grok', first, item.ref.attachmentId)
    assert.deepEqual(archived.data, item.data)
    assert.equal(hash(readFileSync(join(fx.root, 'grok', 'media', `${item.ref.attachmentId.slice(7)}.png`))), item.ref.attachmentId)
  }
  assert.deepEqual((await fx.media.read('grok', first, a.ref.attachmentId, { thumbnail: true })).data, projected.data)
  assert.equal(await fx.media.read('gpt', 1, b.ref.attachmentId), null)
  assert.equal(await fx.media.read('grok', 2, c.ref.attachmentId), null)
})

test('独立图片目录贯穿原图、缩略图、离线诊断、恢复和最后引用回收', async t => {
  const a = makeImage('独立盘.png', 12, 440, 400)
  const host = syntheticHost(a)
  const fx = fixture(t, () => host, { split: true })
  assert.deepEqual((await fx.media.list('grok')).images, [])
  assert.equal(existsSync(fx.layout.mediaDir), false)
  assert.equal(existsSync(fx.root), false)
  const first = record(fx.kb, 'grok', 1, [image(a.ref)])
  const second = record(fx.kb, 'grok', 2, [image(a.ref)])
  fx.setMediaOffline(true)
  await assert.rejects(fx.media.captureTurn('grok', first), /图片盘离线/)
  assert.equal(fx.kb.getArchiveTurn('grok', first).attachments.length, 1)
  const unavailable = await fx.media.list('grok')
  assert.equal(unavailable.total, 2)
  assert.deepEqual(unavailable.images.map(item => item.status), ['missing', 'missing'])
  assert.match(unavailable.warning, /图片留存暂停/)
  assert.ok(fx.issues.some(([kind, , family]) => kind === 'mediaDir' && family === 'grok'))
  assert.equal(host.reads.length, 0)
  assert.equal(existsSync(fx.layout.mediaDir), false)
  assert.equal(existsSync(join(fx.root, 'grok', 'media')), false)

  fx.setMediaOffline(false)
  await fx.media.captureTurn('grok', first)
  await fx.media.captureTurn('grok', second)
  const key = a.ref.attachmentId.slice(7)
  assert.deepEqual(fx.files('grok').sort(), [`${key}.json`, `${key}.png`, `${key}.thumb`])
  assert.equal(hash(readFileSync(join(fx.layout.mediaDir, 'grok', `${key}.png`))), a.ref.attachmentId)
  host.objects.delete(a.ref.attachmentId)
  fx.restart()
  assert.equal((await fx.media.read('grok', first, a.ref.attachmentId, { thumbnail: true })).thumbnail, true)
  assert.deepEqual((await fx.media.read('grok', second, a.ref.attachmentId)).data, a.data)
  const detach = id => fx.kb.changeArchiveTurn('grok', id, { expectedVersion: 1, attachments: [] }).removedAttachments
  assert.deepEqual(await fx.media.collect('grok', detach(first)), [])
  assert.equal(await fx.media.read('grok', first, a.ref.attachmentId), null)
  assert.deepEqual(await fx.media.collect('grok', detach(second)), [a.ref.attachmentId])
  assert.deepEqual(fx.files('grok'), [])
  assert.equal(existsSync(join(fx.root, 'grok', 'media')), false)
})

test('浏览未使用的家族不创建库目录', async t => {
  const fx = fixture(t, () => assert.fail('Must not read host storage'))
  const id = hash(Buffer.from('not an image'))
  assert.deepEqual(await fx.media.list('grok'), { family: 'grok', images: [], total: 0, offset: 0, limit: 24 })
  assert.equal(await fx.media.read('grok', 1, id), null)
  assert.equal(fx.media.isAssociated('grok', 1, id), false)
  assert.deepEqual(await fx.media.captureTurn('grok', 1), [])
  assert.deepEqual(await fx.media.collect('grok', [{ type: 'image', id }]), [])
  assert.equal(existsSync(fx.root), false)
})

test('旧引用补存，拒绝字符串、路径、URL、伪造元数据及非图附件', async t => {
  const a = makeImage('旧附件.png', 20), late = makeImage('不存在.png', 25)
  const host = syntheticHost(a)
  const fx = fixture(t, () => host)
  const malformed = record(fx.kb, 'grok', 1, [
    a.ref.attachmentId, 'https://example.invalid/img.png', { type: 'file', ...a.ref },
    { type: 'image', path: 'D:/secret.png', ...a.ref }, { type: 'image', url: 'https://example.invalid/img.png', ...a.ref },
    { type: 'image', attachmentId: '../other/media/secret.png' }, { type: 'media-tool', ...a.ref },
  ])
  assert.deepEqual(await fx.media.captureTurn('grok', malformed), [])
  assert.equal(host.reads.length, 0)
  assert.equal(await fx.media.read('grok', malformed, a.ref.attachmentId), null)
  const idOnly = record(fx.kb, 'grok', 2, [{ type: 'image', id: a.ref.attachmentId }])
  const missing = record(fx.kb, 'grok', 3, [image(late.ref)])
  assert.equal((await fx.media.read('grok', idOnly, a.ref.attachmentId)).status, 'missing')
  assert.equal((await fx.media.read('grok', missing, late.ref.attachmentId)).status, 'missing')
  assert.equal(fx.files('grok').length, 0)
  const oldFormat = record(fx.kb, 'grok', 4, [{ type: 'image', ...a.ref }])
  assert.deepEqual((await fx.media.read('grok', idOnly, a.ref.attachmentId)).data, a.data)
  assert.deepEqual((await fx.media.read('grok', oldFormat, a.ref.attachmentId)).data, a.data)
  const wrong = record(fx.kb, 'grok', 5, [image({ ...a.ref, width: 999 })])
  assert.equal((await fx.media.read('grok', wrong, a.ref.attachmentId)).status, 'missing')
  const fakeHost = { readImage: async ref => ({ ref, data: Buffer.alloc(ref.bytes, 1) }) }
  const fakeStore = new ChatMediaStore({ kb: fx.kb, getAttachments: () => fakeHost })
  assert.equal((await fakeStore.read('grok', missing, late.ref.attachmentId)).status, 'missing')
  assert.equal(fx.files('grok').filter(x => x.endsWith('.png')).length, 1)
  const duplicates = record(fx.kb, 'grok', 6, [image({ ...a.ref, width: 900 }), image(a.ref)])
  assert.equal((await fx.media.list('grok', { turnId: duplicates })).images.length, 1)
  assert.deepEqual((await fx.media.read('grok', duplicates, a.ref.attachmentId)).data, a.data)
})

test('最后真引用删除才清理；异步读取和预览不能在忘记后写回', async t => {
  const a = makeImage('共享.png', 41, 440, 400), b = makeImage('竞争.png', 49), c = makeImage('慢缩略.png', 18, 440, 400)
  const host = syntheticHost(a, b, c)
  const readImage = host.readImage.bind(host), readPreview = host.readImageRequest.bind(host)
  let release, started
  const began = () => new Promise(resolve => { started = resolve })
  host.readImage = async ref => {
    if (ref.attachmentId === b.ref.attachmentId) await new Promise(resolve => { release = resolve; started() })
    return readImage(ref)
  }
  host.readImageRequest = async (ref, target) => {
    if (ref.attachmentId === c.ref.attachmentId) await new Promise(resolve => { release = resolve; started() })
    return readPreview(ref, target)
  }
  const fx = fixture(t, () => host)
  const first = record(fx.kb, 'grok', 1, [image(a.ref)])
  const second = record(fx.kb, 'grok', 2, [image(a.ref)])
  record(fx.kb, 'grok', 3, [{ type: 'file', ...a.ref }, { type: 'image', ...b.ref, name: a.ref.attachmentId }])
  record(fx.kb, 'grok', 4, [image({ ...a.ref, width: 1 })])
  const other = record(fx.kb, 'gpt', 1, [image(a.ref)])
  await fx.media.captureTurn('grok', first)
  await fx.media.captureTurn('gpt', other)
  await fx.media.read('grok', first, a.ref.attachmentId, { thumbnail: true })
  const detach = (id, deleteTurn = false) => {
    const { contentVersion } = fx.kb.getArchiveTurn('grok', id)
    return fx.kb.changeArchiveTurn('grok', id, {
      expectedVersion: contentVersion, ...(deleteTurn ? { delete: true } : { attachments: [] }),
    }).removedAttachments
  }
  assert.deepEqual(await fx.media.collect('grok', detach(first)), [])
  assert.equal(await fx.media.read('grok', first, a.ref.attachmentId), null)
  assert.deepEqual((await fx.media.read('grok', second, a.ref.attachmentId)).data, a.data)
  assert.deepEqual(await fx.media.collect('grok', detach(second)), [a.ref.attachmentId])
  assert.deepEqual(fx.files('grok'), [])
  assert.deepEqual((await fx.media.read('gpt', other, a.ref.attachmentId)).data, a.data)
  assert.ok(host.objects.has(a.ref.attachmentId))

  const race = record(fx.kb, 'grok', 5, [image(b.ref)])
  let waiting = began()
  const capture = fx.media.captureTurn('grok', race)
  await waiting
  await fx.media.collect('grok', detach(race, true))
  release()
  assert.deepEqual(await capture, [])
  assert.equal(fx.kb.recordTurn({ family: 'grok', sessionId: 'session-vault-fixture', turnNumber: 5, userText: '重放', attachments: [image(b.ref)] }), null)
  assert.deepEqual(fx.files('grok'), [])
  assert.equal(await fx.media.read('grok', race, b.ref.attachmentId), null)

  const previewTurn = record(fx.kb, 'grok', 6, [image(c.ref)])
  await fx.media.read('grok', previewTurn, c.ref.attachmentId)
  waiting = began()
  const pending = fx.media.read('grok', previewTurn, c.ref.attachmentId, { thumbnail: true })
  await waiting
  await fx.media.collect('grok', detach(previewTurn))
  release()
  assert.equal(await pending, null)
  assert.deepEqual(fx.files('grok'), [])
})

test('查图只回元数据：明确选择、同家族、真实能力三条件成立才输出原生图片块', async t => {
  const a = makeImage('选中.png', 25), b = makeImage('未选.png', 99)
  const host = syntheticHost(a, b)
  const fx = fixture(t, () => host)
  const turn = record(fx.kb, 'grok', 1, [image(a.ref), image(b.ref, 'edited')])
  await fx.media.captureTurn('grok', turn)
  const reads = host.reads.length
  const gate = []
  const llm = { async resolveModelInfo(provider, model) {
    gate.push([provider, model])
    if (model === 'grok-unknown') throw new Error('no catalog')
    return { inputModalities: model === 'grok-vision' ? ['text', 'image'] : ['text'] }
  } }
  const rootCtx = { get: name => ({ llm, attachments: host })[name] }
  const [tool] = createChatKbTools({ kb: fx.kb, rootCtx, media: fx.media })
  const newSession = modelAgent('xai', 'grok-vision', { provider: 'openai', model: 'gpt-pending' })
  const invoke = async (args, agent = newSession) => {
    const value = await tool.execute(args, { agent })
    assert.doesNotMatch(JSON.stringify(value), /base64|"data"/)
    return tool.output.render(args, value)
  }
  const gallery = await invoke({ scope: 'images', query: '选中.png' })
  assert.equal(gallery.length, 1)
  assert.match(gallery[0].text, new RegExp(a.ref.attachmentId))
  assert.doesNotMatch(gallery[0].text, new RegExp(b.ref.attachmentId))
  assert.equal((await invoke({ query: '银杏' })).filter(x => x.type === 'image').length, 0)
  assert.equal((await invoke({ turn_id: turn, image_id: a.ref.attachmentId })).length, 1)
  assert.equal((await invoke({ read_image: true, turn_id: turn })).length, 1)
  assert.equal((await invoke({ read_image: true, turn_id: turn, image_id: '../a.png' })).length, 1)
  assert.deepEqual(gate, [])
  assert.equal(host.reads.length, reads)

  const args = { read_image: true, turn_id: turn, image_id: a.ref.attachmentId }
  const textOnly = await invoke(args, modelAgent('xai', 'grok-text'))
  assert.equal(textOnly.length, 1)
  assert.match(textOnly[0].text, /未读取或发送原图/)
  assert.equal((await invoke(args, modelAgent('xai', 'grok-unknown'))).length, 1)
  assert.equal((await invoke(args, modelAgent('openai', 'gpt-other'))).length, 1)
  assert.equal(host.reads.length, reads)
  assert.deepEqual((await invoke(args)).slice(1), [{ type: 'image', attachment: a.ref }])
  assert.deepEqual(gate.at(-1), ['xai', 'grok-vision'])
  host.objects.delete(a.ref.attachmentId)
  assert.deepEqual((await invoke(args)).slice(1), [{ type: 'image', attachment: a.ref }])
  assert.equal(host.saves, 1)

  const result = await tool.execute(args, { agent: newSession })
  fx.kb.openFamily('grok').db.prepare("UPDATE turns SET attachments_json = '[]' WHERE id = ?").run(turn)
  assert.deepEqual(tool.output.render(args, result).map(x => x.type), ['text'])
})

const runtimeRoot = process.env.DSH_IMAGE_VAULT_INSTALLED_ROOT

test('安装版真实 Host：临时 saveImage/readImage/readImageRequest + 实际工具图片块', { skip: !runtimeRoot }, async t => {
  const load = name => import(pathToFileURL(join(runtimeRoot, 'node_modules', '@deepseek-ai', name, 'lib', 'index.js')).href)
  const { LocalAttachmentStore } = await load('dsh-attachment-local')
  const { Context } = await load('cordis')
  const { LlmAdapter } = await load('dsh-llm')
  let host
  const fx = fixture(t, () => host)
  const ctx = new Context()
  host = new LocalAttachmentStore(ctx, { dshHome: join(fx.tmp, '宿主 附件临时库') })
  const originals = await Promise.all([['真实上传.png', 13], ['合成生图结果.png', 36], ['合成修图结果.png', 69]].map(([name, color]) =>
    host.saveImage({ name, mediaType: 'image/png', data: png(500, 400, color) })))
  const [a, b, c] = originals
  const turn = record(fx.kb, 'grok', 1, [image(a), image(b, 'generated'), image(c, 'edited')])
  const captured = await fx.media.captureTurn('grok', turn)
  assert.deepEqual(captured.map(x => x.status), ['available', 'available', 'available'])
  const preview = await fx.media.read('grok', turn, a.attachmentId, { thumbnail: true })
  assert.equal(preview.status, 'available')
  assert.ok(preview.data.length <= 96 * 1024)
  fx.restart()
  const offline = new ChatMediaStore({ kb: fx.kb })
  for (const ref of originals) {
    const raw = (await host.readImage(ref)).data
    assert.equal(hash(raw), ref.attachmentId)
    assert.equal(hash((await offline.read('grok', turn, ref.attachmentId)).data), hash(raw))
  }
  assert.deepEqual((await offline.read('grok', turn, a.attachmentId, { thumbnail: true })).data, preview.data)
  t.after(() => ctx.fiber.dispose())
  for (const name of ['session-store','session-data-persisted','session-projection','system-prompt','tools','tool-registry-native','llm']) {
    const service = await load('dsh-' + name)
    const fiber = ctx.plugin(service.default ?? service, {})
    await fiber
    await ctx.flush?.()
    if (fiber.error) throw fiber.error
  }
  const tools = ctx.get('tools')
  const llm = ctx.get('llm')
  let request
  class LocalSink extends LlmAdapter {
    async resolveModel(provider, model) { return { provider, id: model, name: model, inputModalities: ['text', 'image'] } }
    async *stream(options) { request = options; yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  llm.registerAdapter(['local-vault-test'], new LocalSink())
  const fallbackAgent = modelAgent('local-vault-test', 'grok-vision')
  const rootCtx = { get: service => ({ attachments: host, llm })[service] }
  const [tool] = createChatKbTools({ kb: fx.kb, media: fx.media, rootCtx, fallbackAgent })
  tools.register(tool)
  const args = { read_image: true, turn_id: turn, image_id: a.attachmentId }
  const signal = new AbortController().signal
  const run = async (id, parameters) => {
    const call = { type: 'tool-call', id, name: tool.name, arguments: JSON.stringify(parameters) }
    const batch = await tools.execute({ calls: [call], signal })
    const outcome = batch.results[0].result
    assert.equal(outcome.isError, false, JSON.stringify(outcome))
    return { call, content: outcome.content }
  }
  const listing = await run('list-vault-image', { scope: 'images', query: '合成' })
  assert.deepEqual(listing.content.map(x => x.type), ['text'])
  const picked = await run('read-vault-image', args)
  assert.deepEqual(picked.content.map(x => x.type), ['text', 'image'])
  for await (const _ of llm.stream({ provider: 'local-vault-test', model: 'grok-vision', signal, messages: [
    { id: 'assistant-fixture', role: 'assistant', source: { kind: 'model', provider: 'local-vault-test', model: 'grok-vision' }, content: [picked.call] },
    { id: 'tool-fixture', role: 'tool', source: { kind: 'tool', callId: picked.call.id }, toolCallId: picked.call.id, content: picked.content },
  ] })) { /* local adapter records only the request */ }
  const blocks = request.messages.flatMap(x => x.content).filter(x => x.type === 'image')
  assert.deepEqual(blocks.map(x => x.attachment.attachmentId), [a.attachmentId])
  assert.equal(hash((await host.readImage(blocks[0].attachment)).data), a.attachmentId)
  const removed = fx.kb.changeArchiveTurn('grok', turn, { expectedVersion: fx.kb.getArchiveTurn('grok', turn).contentVersion, delete: true })
  await fx.media.collect('grok', removed.removedAttachments)
  assert.deepEqual(fx.files('grok'), [])
  assert.equal(hash((await host.readImage(a)).data), a.attachmentId)
})
