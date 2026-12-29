import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { createWorkspaceSaveTool, WORKSPACE_SAVE_TOOL } from '../src/workspace-save.js'

// One synthetic pixel. No profile, attachment store, network or user conversation.
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')
const attachmentId = `sha256:${createHash('sha256').update(png).digest('hex')}`
const ref = { attachmentId, mediaType: 'image/png', bytes: png.length, width: 1, height: 1 }
const image = { type: 'image', attachment: { ...ref, name: '../../不可信.exe' } }
const upload = { type: 'user/message', seq: 0, surfaceOp: 'append', data: { role: 'user', source: { kind: 'user' }, content: [image] } }
const generated = name => [
  { type: 'tool/call', seq: 0, data: { turn: 1, step: 1, name, callId: 'a' } },
  { type: 'tool/result', seq: 1, surfaceOp: 'append', sourceEventSeqs: [0], data: { turn: 1, step: 1,
    message: { role: 'tool', source: { kind: 'tool', callId: 'a' }, toolCallId: 'a', content: [image] } } },
]

function temporary(t) {
  const base = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(base, 'chat-save-'))
  t.after(() => {
    assert.equal(dirname(root), base)
    assert.equal(realpathSync.native(root), root)
    rmSync(root, { recursive: true, force: true, maxRetries: 4 })
    assert.ok(!existsSync(root))
  })
  return root
}

function fixture(t) {
  const root = temporary(t)
  const workspace = join(root, '工作 目录')
  mkdirSync(workspace)
  const state = { cwd: workspace, mode: 'workspace-write', enabled: true, reads: 0, writes: 0, events: [upload] }
  const session = {
    id: 'synthetic', header: { agentPreset: 'local-chat-kb', cwd: workspace }, inheritedEventCount: 0,
    readEvents: async start => state.events.slice(start), isOwnSeq: seq => seq >= session.inheritedEventCount,
  }
  const services = {
    sandboxPolicy: { resolve: req => {
      assert.deepEqual(req, { session })
      return { mode: state.mode, workspaceRoot: state.cwd, sessionId: session.id }
    } },
    workingDirectory: { get: () => state.cwd, host: () => undefined, ensure: async () => state.cwd },
    attachments: { async readImage(request) {
      state.reads++
      assert.deepEqual(request, ref)
      return { ref, data: png }
    } },
    fs: {
      sandboxMode: 'read-only', processPathFromHostPath: path => path,
      resolve: async (path, { cwd }) => ({ displayPath: resolve(cwd, path) }), processPath: t => t.displayPath,
      async writeBytes(target, data, intent, signal, policy) {
        assert.deepEqual(intent, { kind: 'createIfAbsent' })
        assert.deepEqual(policy, { sessionId: session.id, workspaceRoot: workspace, mode: state.mode })
        assert.equal(signal.aborted, false)
        assert.equal(dirname(dirname(dirname(target.displayPath))), workspace)
        assert.ok(['图片', '留言'].includes(dirname(target.displayPath).split(/[\\/]/).at(-1)))
        state.writes++
        mkdirSync(dirname(target.displayPath), { recursive: true })
        writeFileSync(target.displayPath, data, { flag: 'wx' })
        return { operation: 'create' }
      },
    },
  }
  const ctx = { get: key => services[key], waterfall: async (event, target, _exec, next) => {
    assert.equal(event, 'fs/write-intent')
    return state.intent ? state.intent(target) : next()
  } }
  const agent = { session, id: session.id, ctx }
  const controller = new AbortController()
  const exec = { agent, signal: controller.signal, name: WORKSPACE_SAVE_TOOL, callId: 'save' }
  const tool = createWorkspaceSaveTool({ agent, rootCtx: ctx, enabled: () => state.enabled })
  const run = (args, override) => tool.execute(args, { ...exec, ...override })
  return { root, workspace, services, state, agent, session, tool, controller, run }
}

test('只新建纯文本留言，返回可直接使用的相对路径，重复调用不覆盖', async t => {
  const { tool, run, state, workspace } = fixture(t)
  assert.equal(tool.name, 'chat_workspace_save')
  assert.equal(tool.isConcurrencySafe(), false)
  assert.equal(tool.parameters.additionalProperties, false)
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ['attachmentId', 'text'])
  const text = '  合成留言🌱\r\n原样保留\t空白  '
  const first = await run({ text })
  assert.match(first.path, /^聊天留存\/留言\/\d{4}-\d\d-\d\dT[\d-]+Z-[\da-f-]+\.txt$/)
  assert.deepEqual(tool.output.render({}, first), [{ type: 'text', text: `已保存：${first.path}` }])
  state.mode = 'danger-full-access'
  const second = await run({ text: '下一条' })
  assert.notEqual(first.path, second.path)
  assert.equal(readFileSync(join(workspace, first.path), 'utf8'), text)
  assert.equal(readFileSync(join(workspace, second.path), 'utf8'), '下一条')
  assert.equal(state.reads, 0)
})

test('拒绝多参、缺参、路径、URL、超限留言和非文本，不读附件、不留目录', async t => {
  const { run, state, workspace } = fixture(t)
  for (const args of [null, [], {}, { text: 3 }, { text: ' \n' }, { text: 'x\0' }, { text: '你'.repeat(22000) },
    { text: 'https://invalid.example/a' }, { attachmentId, text: 'x' }, { attachmentId: attachmentId.slice(7) },
    { attachmentId: 'file:///x' }, { attachmentId: '../../x' }, { path: 'x', text: 'y' }, { attachmentId, outPath: 'x' },
    { text: 'x', sandbox_permissions: 'danger-full-access' }]) await assert.rejects(run(args))
  assert.equal(state.reads + state.writes, 0)
  assert.deepEqual(readdirSync(workspace), [])
})

test('用户上传与本会话成功的生图工具结果按附件字节原样保存，不采纳显示名', async t => {
  const { state, run, workspace, session } = fixture(t)
  for (const events of [[upload], ...['codex_image_generate', 'grok_imagine', 'grok_imagine_edit', 'agy_image'].map(generated)]) {
    state.events = events
    const { path } = await run({ attachmentId })
    assert.match(path, /^聊天留存\/图片\/[\da-fTZ.-]+\.png$/)
    assert.deepEqual(readFileSync(join(workspace, path)), png)
  }
  session.inheritedEventCount = 1
  state.events = [upload, { ...upload, seq: 1 }]
  await run({ attachmentId })
  assert.equal(state.writes, 6)
})

test('无附件 ID 时仅允许选最近一次成功生图的唯一附件', async t => {
  const {state,run,workspace}=fixture(t)
  const save=()=>run({attachmentId:'latest_generated'})
  state.events=[upload]
  await assert.rejects(save())
  const [call,result]=generated('grok_imagine')
  state.events=[call,result]
  const {path}=await save()
  assert.deepEqual(readFileSync(join(workspace,path)),png)
  state.events=[call,{...result,data:{...result.data,message:{...result.data.message,content:[image,image]}}}]
  await assert.rejects(save(),/唯一/)
  assert.equal(state.writes,1)
})

test('不借用分叉继承、隐藏上下文、文件、文字、记忆库图片、错误结果和错配调用证据', async t => {
  const { state, session, run } = fixture(t)
  const [call, result] = generated('grok_imagine')
  const user = data => [{ ...upload, data: { ...upload.data, ...data } }]
  for (const events of [[], user({ source: { kind: 'system-prompt' } }), user({ content: [{ type: 'text', text: attachmentId }] }),
    user({ content: [{ ...image, type: 'file' }] }), [{ ...upload, surfaceOp: { op: 'replace' } }],
    generated('chat_kb_search'), generated('read_image'), generated('fake_image'), [result], [call, { ...result, sourceEventSeqs: [1] }],
    [call, { ...result, data: { ...result.data, error: {} } }], [call, { ...result, data: { ...result.data, step: 2 } }],
    ...[{ isError: true }, { toolCallId: 'b' }].map(m => [call, { ...result, data: { ...result.data, message: { ...result.data.message, ...m } } }]),
    ...[{ mediaType: 'image/svg+xml' }, { bytes: 33 * 1024 * 1024 }, { width: 0 }, { path: 'x' }, { url: 'x' }]
      .map(m => user({ content: [{ ...image, attachment: { ...ref, ...m } }] }))]) {
    state.events = events
    await assert.rejects(run({ attachmentId }))
  }
  session.inheritedEventCount = 1
  for (const events of [[upload], [call, result]]) {
    state.events = events
    await assert.rejects(run({ attachmentId }))
  }
  assert.equal(state.reads + state.writes, 0)
})

test('拒绝损坏附件、伪造元数据、缺服务；错误不泄露宿主路径', async t => {
  const { services, state, run, root } = fixture(t)
  for (const data of [Buffer.alloc(png.length), png.subarray(1), 'not bytes']) {
    services.attachments.readImage = async () => ({ ref, data })
    await assert.rejects(run({ attachmentId }))
  }
  services.attachments.readImage = async () => ({ ref: { ...ref, width: 9 }, data: png })
  await assert.rejects(run({ attachmentId }))
  const wrongType = { ...ref, mediaType: 'image/jpeg' }
  state.events = [{ ...upload, data: { ...upload.data, content: [{ type: 'image', attachment: wrongType }] } }]
  services.attachments.readImage = async () => ({ ref: wrongType, data: png })
  await assert.rejects(run({ attachmentId }))
  state.events = [upload]
  services.attachments.readImage = async () => { throw new Error(root) }
  await assert.rejects(run({ attachmentId }), err => !err.message.includes(root))
  delete services.attachments
  await assert.rejects(run({ attachmentId }))
  assert.equal(state.writes, 0)
})

test('禁用、越权、非本地、非本会话、无策略或未知模式一律拒绝', async t => {
  const { services, state, session, agent, run } = fixture(t)
  for (const override of [{ agent: undefined }, { agent: { ...agent } }, { host: { id: 'remote' } }, { parent: {} }]) {
    await assert.rejects(run({ attachmentId }, override))
  }
  for (const mode of ['read-only', 'unrecognized', undefined]) {
    state.mode = mode
    await assert.rejects(run({ attachmentId }))
  }
  state.mode = 'workspace-write'
  for (const [obj, key, value] of [
    [state, 'enabled', false], [state, 'enabled', Promise.resolve(true)], [session.header, 'origin', 'subagent'], [agent, 'session', { ...session }],
    [services.workingDirectory, 'host', () => ({ id: 'remote' })], [services, 'toolExecHosts', { selectionOf: () => ({ host: 'r' }) }],
    [services, 'sandboxPolicy', undefined], [services, 'workingDirectory', undefined], [services, 'fs', undefined],
    [services.fs, 'sandboxMode', undefined], [services.fs, 'processPathFromHostPath', () => undefined],
    [services.sandboxPolicy, 'resolve', () => ({ mode: state.mode, sessionId: 'other', workspaceRoot: state.cwd })],
    [services.sandboxPolicy, 'resolve', () => ({ mode: state.mode, sessionId: session.id, workspaceRoot: dirname(state.cwd) })],
  ]) {
    const old = obj[key]
    obj[key] = value
    await assert.rejects(run({ attachmentId }))
    obj[key] = old
  }
  assert.equal(state.reads + state.writes, 0)
})

test('执行主机选择与会话目录须一致；残缺、冲突、未知状态一律拒绝', async t => {
  const { services, session, state, run, workspace } = fixture(t)
  const local = { currentHost: s => { assert.equal(s, session); return { kind:'local' } } }
  const oldLocal = { selectionOf: s => { assert.equal(s, session); return undefined } }
  const remote = { currentHost: () => ({kind:'exec-host', id:'other', cwd:workspace}) }
  const oldRemote = { selectionOf: () => ({host:'other', cwd:workspace}) }
  for (const [current, previous] of [[remote], [remote,oldLocal], [local,oldRemote], [null], [{}], [local,{}],
    [{currentHost:()=>undefined}], [{currentHost:()=>({kind:'unknown'})}], [{currentHost:()=>Promise.resolve({kind:'local'})}],
    [{currentHost:()=>({kind:'local',id:'other',cwd:workspace})}],
    [{currentHost:()=>{throw Error('unavailable')}}], [undefined,{selectionOf:()=>null}]]) {
    Object.assign(services, {execHostPolicy:current,toolExecHosts:previous})
    await assert.rejects(run({attachmentId}))
  }
  assert.equal(state.reads + state.writes, 0)
  for (const [current, previous] of [[local], [undefined,oldLocal], [local,oldLocal], []]) {
    Object.assign(services, {execHostPolicy:current,toolExecHosts:previous})
    await run({text:'本地目录'})
  }
  assert.equal(state.writes,4)
})

test('同路径下在目录确认、查附件、读原件、解析目标、写意图等待中切到远端均不落盘', async t => {
  for (const stage of ['ensure','readEvents','readImage','resolve','intent']) {
    const { services, session, state, run, workspace } = fixture(t)
    let selected = {kind:'local'}
    services.execHostPolicy = {currentHost:()=>selected}
    const move = () => { selected = {kind:'exec-host',id:'other',cwd:workspace} }
    if (stage === 'intent') state.intent = move
    else {
      const owner = {ensure:services.workingDirectory,readEvents:session,readImage:services.attachments,resolve:services.fs}[stage]
      const previous = owner[stage]
      owner[stage] = async (...args) => { const result = await previous(...args); move(); return result }
    }
    await assert.rejects(run({attachmentId}),/本地工作目录/)
    assert.equal(state.writes,0)
    assert.deepEqual(readdirSync(workspace),[])
  }
})

test('附件与策略等待期间撤权、切换目录、切为只读、拒绝或取消时不写入', async t => {
  const { services, state, root, workspace, run, controller } = fixture(t)
  services.attachments.readImage = async () => { state.enabled = false; return { ref, data: png } }
  await assert.rejects(run({ attachmentId }))
  state.enabled = true
  for (const change of [() => { state.cwd = root }, () => { state.mode = 'read-only' }, () => { state.enabled = false },
    () => ({ kind: 'replaceIfVersion' }), () => { throw new Error('denied') }, () => controller.abort()]) {
    Object.assign(state, { cwd: workspace, mode: 'workspace-write', enabled: true, intent: change })
    await assert.rejects(run({ text: '不写入' }))
  }
  assert.equal(state.writes, 0)
  assert.deepEqual(readdirSync(root), ['工作 目录'])
  assert.deepEqual(readdirSync(workspace), [])
})

test('拒绝目录联接、目录替换及文件冲突，不写到留存目录之外', async t => {
  for (const place of ['cwd', 'top', 'leaf', 'late']) {
    const { root, workspace, state, run } = fixture(t)
    const elsewhere = join(root, '隔离目标')
    mkdirSync(elsewhere)
    const link = path => symlinkSync(elsewhere, path, process.platform === 'win32' ? 'junction' : 'dir')
    const top = join(workspace, '聊天留存')
    if (place === 'cwd') link(state.cwd = join(root, '联接'))
    if (place === 'top') link(top)
    if (place === 'leaf') { mkdirSync(top); link(join(top, '留言')) }
    if (place === 'late') state.intent = () => link(top)
    await assert.rejects(run({ text: '不应写入' }), /链接|联接/)
    assert.deepEqual(readdirSync(elsewhere), [])
    assert.equal(state.writes, 0)
  }
  const { state, run } = fixture(t)
  let file
  state.intent = target => {
    file = target.displayPath
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, '原件', { flag: 'wx' })
  }
  await assert.rejects(run({ text: '冲突' }))
  assert.equal(readFileSync(file, 'utf8'), '原件')
  assert.equal(state.writes, 0)
})

// Optional contract check: pass an official runtime root explicitly, not a user profile.
if (process.env.DSH_WORKSPACE_SAVE_HOST) test('官方本地沙箱与会话目录：临时合成会话的独占创建与撤权', async t => {
  const root = temporary(t)
  const load = createRequire(join(process.env.DSH_WORKSPACE_SAVE_HOST, 'package.json'))
  const ctx = new (load('@deepseek-ai/cordis').Context)()
  t.after(() => ctx.fiber.dispose())
  const mount = async (mod, config = {}) => {
    const fiber = ctx.plugin(mod.default ?? mod, config)
    await fiber
    await ctx.flush?.()
    if (fiber.error) throw fiber.error
  }
  const events = []
  await mount({ name: 'synthetic-projections', provide: ['sessionProjections'], apply(scope) {
    scope.provide('sessionProjections', { register: unit => ({ stateOf: s => events.reduce(unit.apply, unit.init(s.header)) }) })
  } })
  await mount(load('@deepseek-ai/dsh-sandbox-policy'), { mode: 'workspace-write', workspaceRoot: root })
  await mount(load('@deepseek-ai/dsh-fs-sandbox'), { cwd: root })
  await mount(load('@deepseek-ai/dsh-working-directory'), { defaultDirectory: root })
  await mount(load('@deepseek-ai/dsh-system-prompt'))
  await mount(load('@deepseek-ai/dsh-tools'))
  await mount(load('@deepseek-ai/dsh-tool-registry-native'))
  const agent = { id: 'test', ctx, session: { id: 'test', header: { cwd: root } } }
  const tool = createWorkspaceSaveTool({ agent, rootCtx: ctx, enabled: () => true })
  const exec = { agent, signal: new AbortController().signal, name: tool.name, callId: 'test' }
  const tools = ctx.get('tools')
  tools.register(tool)
  const invoke = async () => (await tools.execute({ agent, signal: exec.signal, calls: [
    { type: 'tool-call', id: 'test', name: tool.name, arguments: JSON.stringify({ text: '合成留言' }) },
  ] })).results[0].result
  const off = ctx.on('tools/pre-execute', () => ({ kind: 'ask' }))
  const denied = await invoke()
  assert.equal(denied.isError, true)
  assert.match(denied.content[0].text, /approval/i)
  assert.deepEqual(readdirSync(root), [])
  off()
  const saved = await invoke()
  assert.ok(!saved.isError, JSON.stringify(saved))
  const { path } = saved.value
  const fs = ctx.get('fs')
  const target = await fs.resolve(path, { cwd: root })
  const policy = ctx.get('sandboxPolicy').resolve({ session: agent.session })
  await assert.rejects(fs.writeBytes(target, png, { kind: 'createIfAbsent' }, exec.signal, policy), { code: 'FS_NOT_OBSERVED' })
  assert.equal(readFileSync(join(root, path), 'utf8'), '合成留言')
  events.push({ type: 'sandbox/mode', data: { mode: 'read-only' } })
  await assert.rejects(tool.execute({ text: '只读' }, exec), /写入授权/)
  assert.equal(readdirSync(join(root, '聊天留存', '留言')).length, 1)
})
