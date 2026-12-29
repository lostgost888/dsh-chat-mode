// Opt-in acceptance using the installed Desktop runtime and dsh-mnemon@0.5.62.
// DSH_DESK_TEST_HOST: app.asar/dsh; DSH_MNEMON_TEST_PACKAGE: installed dsh-mnemon package directory.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import * as nodeModule from 'node:module'
import { Socket } from 'node:net'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { hostDependencies, initializeDataDir, isolatedPlugin, makeTemp, mockApi, PRIVATE_PRESET, TEMP_PARENT, TEST_API_PATH } from './host-fixture.mjs'

const hostRoot = process.env.DSH_DESK_TEST_HOST
const installedPackage = process.env.DSH_MNEMON_TEST_PACKAGE
const project = process.env.DSH_DESK_TEST_PLUGIN || fileURLToPath(new URL('../', import.meta.url))
const memoryMark = 'FIXTURE_MNEMON_HOT_011_LARK'
const personaMark = 'FIXTURE_CHAT_PERSONA_011_ROBIN'
const familyMark = 'FIXTURE_GROK_FAMILY_011_ORIOLE'
const foreignMark = 'FIXTURE_GPT_FAMILY_011_KITE'
const siblingMark = 'FIXTURE_NON_MNEMON_CONTEXT_011_TERN'
const legacySibling = 'FIXTURE_OLD_SIBLING_CONTEXT_011_PUFFIN'
const legacyMemory = 'FIXTURE_MNEMON_LEGACY_011_JAY'
const mnemonSource = ({source} = {}) => source?.kind === 'dsh-mnemon' || source?.kind === 'plugin:dsh-mnemon' || source?.kind === 'plugin' && source?.plugin === 'dsh-mnemon'
const blocksText = message => message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
const realUser = message => message.source?.kind === 'user'
const memoryText = /FIXTURE_MNEMON_(?:HOT_011_LARK|LEGACY_011_JAY)|MNEMON (?:RUNTIME MEMORY|VIEW TOOLS|VIEW ROUTES|OPTIONAL AUTO CAPTURE)|\[MNEMON\]|Mnemon memory snapshots|current Mnemon View/
const text = text => ({type:'text', text})

async function boot(t, routeModes = {}) {
  const root = makeTemp('dsh-mnemon-030-')
  const parent = realpathSync(TEMP_PARENT)
  const home = join(root, 'home')
  const data = join(root, 'mnemon')
  const runtimeData = join(data, 'runtime')
  const env = { HOME:home, USERPROFILE:home, DSH_HOME:join(home, '.dsh'), MNEMON_DATA_DIR:data,
    GIT_CONFIG_GLOBAL:join(home, 'absent-gitconfig'), GIT_CONFIG_NOSYSTEM:'1', GIT_CEILING_DIRECTORIES:parent }
  const originalEnv = Object.fromEntries(Object.keys(env).map(name => [name, process.env[name]]))
  let ctx, hook
  const handles = [], stores = []
  const oldFetch = globalThis.fetch, oldConnect = Socket.prototype.connect
  const networkAttempts = []
  const noNetwork = (...args) => { networkAttempts.push(args.length); throw new Error('Offline acceptance: network transport attempted') }
  t.after(async () => {
    try {
      for (const handle of handles.reverse()) await handle.dispose()
      await ctx?.fiber.dispose()
      assert.deepEqual(networkAttempts, [], 'fixture must not attempt network transport')
    } finally {
      for (const store of stores) store.closeAll()
      hook?.deregister()
      globalThis.fetch = oldFetch
      Socket.prototype.connect = oldConnect
      for (const [name, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      const target = realpathSync(root)
      assert.equal(dirname(target), parent)
      assert.ok(basename(target).startsWith('dsh-mnemon-030-'))
      for (const entry of readdirSync(target, {withFileTypes:true, recursive:true})) {
        if (entry.isFile()) chmodSync(join(entry.parentPath, entry.name), 0o600)
      }
      await rm(target, {recursive:true, force:true, maxRetries:8, retryDelay:50})
    }
  })
  mkdirSync(home)
  mkdirSync(runtimeData, {recursive:true})
  Object.assign(process.env, env)
  assert.equal(realpathSync(homedir()), realpathSync(home), 'exercise no real Windows user home')
  globalThis.fetch = noNetwork
  Socket.prototype.connect = noNetwork
  const timestamp = new Date().toISOString()
  writeFileSync(join(runtimeData, 'memories.json'), JSON.stringify({version:1, entries:[{
    target:'memory', importance:'normal', content:memoryMark, created_at:timestamp, updated_at:timestamp,
  }]}))

  const {createRequire, registerHooks} = nodeModule
  const hostAnchor = pathToFileURL(join(hostRoot, 'package.json')).href
  const requireHost = createRequire(hostAnchor)
  const manifestPath = join(installedPackage, 'package.json')
  const requireMemory = createRequire(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  assert.equal(manifest.name, 'dsh-mnemon')
  assert.match(manifest.version, /^0\.5\.\d+$/)
  const dependencyRoot = pathToFileURL(dirname(resolve(installedPackage)) + '/').href
  // Mirror installed DSH's peer resolution without opening or modifying the real Profile.
  hook = registerHooks({resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(dependencyRoot) && specifier.startsWith('@deepseek-ai/')) {
      try { return next(specifier, {...context, parentURL:hostAnchor}) }
      catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error }
    }
    return next(specifier, context)
  }})
  const dsh = name => requireHost('@deepseek-ai/' + name)
  const mnemon = name => import(pathToFileURL(requireMemory.resolve(name)).href)
  const importChat = name => import(pathToFileURL(resolve(project, 'src', name + '.js')).href)
  ctx = new (dsh('cordis').Context)()
  const mount = async (mod, config={}, owner=ctx) => {
    const fiber = owner.plugin(mod.default || mod, config)
    await fiber
    await ctx.flush?.()
    assert.ok(fiber.state > 0, `${mod.name || mod.default?.name} did not activate`)
    return fiber
  }
  const publish = (name, value) => mount({name:'fixture-' + name, provide:[name], apply(scope) { scope.provide(name, value) }})
  // Small infrastructure ports only: agent loop, settings consumers, memory sources, strategy and prompt logic are real.
  await publish('settings', {writable:false, configure:() => () => {}, describe:() => []})
  await publish('fs', {
    async resolve(path) {
      const fromRoot = relative(root, path)
      assert.ok(isAbsolute(path) && !isAbsolute(fromRoot) && !fromRoot.startsWith('..'), 'fixture cwd must be under its temp root')
      return {targetKey:path, displayPath:path}
    },
    async stat() { return {type:'directory', version:'fixture'} },
    processPath(target) { return target.displayPath },
  })
  await publish('loader', {
    locate(fiber) { return 'include:' + fiber.runtime.name.replace(/^dsh-/, '') },
    entries() { return [] },
    import(name) {
      if (name === '@deepseek-ai/dsh-tool-registry-native') return dsh('dsh-tool-registry-native')
      assert.equal(name, 'dsh-mnemon-provider-mnemon-native')
      return mnemon(name)
    },
    unwrapExports(module) { return module.default || module },
  })
  for (const name of ['dsh-session-store','dsh-session-data-persisted','dsh-session-projection','dsh-agent','dsh-llm','dsh-system-prompt','dsh-tools',
    'dsh-tool-registry-native','dsh-working-directory','dsh-commands','dsh-subagent','dsh-agent-loop']) await mount(dsh(name))
  await mount(dsh('dsh-attachment-local'), {dshHome:join(home, 'attachments')})
  ctx.get('systemPrompt').context({name:'fixture:sibling', order:90, text:siblingMark})
  const attachments = ctx.get('attachments')
  const png = await requireHost('sharp')({create:{width:1,height:1,channels:3,background:'#a12467'}}).png().toBuffer()
  const image = await attachments.saveImage({data:png, mediaType:'image/png', name:'fixture-gallery-011.png'})
  for (const name of ['web_search','web_fetch','grok_imagine','fixture_standard_tool']) {
    ctx.get('tools').register({name, description:'Offline acceptance fixture', parameters:{type:'object', properties:{}},
      output:{schema:{type:'string'}, render:() => name === 'grok_imagine' ? [{type:'image', attachment:image}] : [text('FIXTURE_TOOL_RESULT_' + name)]},
      async execute() { return name },
    })
  }
  const {LlmAdapter, createUserMessage} = dsh('dsh-llm')
  const seen = [], planned = []
  let onResolveModel
  class Recorder extends LlmAdapter {
    async resolveModel(provider,id) {
      if (onResolveModel) await onResolveModel()
      return {provider,id,name:id,inputModalities:['text','image'], ...routeModes}
    }
    async *stream(request) {
      seen.push({
        provider: request.provider,
        model: request.model,
        agyAgent: request.agyAgent,
        purpose: request.purpose,
        tools:(request.tools || []).map(tool => tool.name),
        messages:structuredClone(request.messages),
      })
      const call = planned.shift()
      if (call) {
        const id = randomUUID(), args = JSON.stringify(call.args || {})
        yield {type:'block-start', index:0, blockType:'tool-call'}
        yield {type:'tool-call-delta', index:0, id, name:call.name, argumentsDelta:args}
        yield {type:'block-end', index:0, block:{type:'tool-call', id, name:call.name, arguments:args}}
        yield {type:'finish', reason:{kind:'tool-calls'}}
      } else {
        yield {type:'block-start', index:0, blockType:'text'}
        yield {type:'text-delta', index:0, text:'离线验收回复'}
        yield {type:'block-end', index:0, block:text('离线验收回复')}
        yield {type:'finish', reason:{kind:'stop'}}
      }
    }
  }
  ctx.get('llm').registerAdapter(['fixture', 'antigravity'], new Recorder())
  const dependencies = hostDependencies(home)
  const {createScope,bindScopeParent} = dsh('dsh-scope')
  const chatKey = {}, otherKey = {}, bindings = new WeakMap()
  async function mountChat() {
    // Exercise the executor actually declared by the current package.
    const rows = requireHost('js-yaml').load(readFileSync(join(project,'cordis.patch.yml'),'utf8'))[0].insert
    const privateRows = rows.filter(r => r.config?.id === PRIVATE_PRESET)
    assert.deepEqual(privateRows.map(r => r.id), ['preset-local-chat-kb'])
    assert.ok(rows.some(r => r.id === 'local-chat-kb-host'))
    assert.ok(!rows.some(r => r.config?.id === 'chat' || r.id === 'preset-chat'))
    const executor = privateRows[0].config.plugins.find(r => r.id === 'tool-executor-native').name
    const preset = createScope(ctx, chatKey)
    const chatManifest = JSON.parse(readFileSync(join(project,'package.json'),'utf8'))
    const executorModule = executor.startsWith(chatManifest.name + '/')
      ? await import(pathToFileURL(resolve(project, chatManifest.exports['.' + executor.slice(chatManifest.name.length)])).href)
      : requireHost(executor)
    await mount(executorModule, {}, preset.ctx)
    const [{ChatKnowledgeBaseManager}, {openStorage}] = await Promise.all([
      importChat('kb-store'), importChat('storage'),
    ])
    const kbRoot = initializeDataDir(openStorage, home, dir => {
      mkdirSync(join(dir, 'grok'), { recursive: true })
      writeFileSync(join(dir, 'grok', 'persona.md'), personaMark, 'utf8')
      const kb = new ChatKnowledgeBaseManager(dir)
      try {
        kb.applyConsolidationBatch('grok', {overview:familyMark})
        kb.applyConsolidationBatch('gpt', {overview:foreignMark})
        return ['grok', 'gpt']
      } finally { kb.closeAll() }
    })
    let handler
    await publish('webServer', { register(route) {
      assert.equal(route.path, TEST_API_PATH)
      handler = route.handler
      return () => { handler = undefined }
    } })
    await mount(isolatedPlugin(await importChat('index'), dependencies), {autoConsolidate:false})
    stores.push(new ChatKnowledgeBaseManager(kbRoot))
    const {current} = mockApi(() => handler)
    return async payload => {
      const {status,body} = await current({family:'grok', ...payload})
      assert.equal(status, 200, JSON.stringify(body))
      return body
    }
  }
  async function mountMnemon() {
    await mount(await mnemon('dsh-mnemon'), {
      dataDir:data, storageScope:'custom', lifecycleEnabled:true, routingGuidance:true,
      recallMode:'guided', writebackMode:'guided', idleReview:{enabled:false},
      embedding:{enabled:false}, syncEnabled:false,
      skills:{evolution:false, hints:false, dshHome:env.DSH_HOME, agentsHome:home},
    })
    for (const name of ['runtime','documents','memory-spaces']) {
      await mount(await mnemon('dsh-mnemon-source-' + name), name === 'memory-spaces' ? {
        providers:['dsh-mnemon-provider-mnemon-native'],
      } : {})
    }
    for (const name of ['default-three-tier', 'auto-capture']) await mount(await mnemon('dsh-mnemon-strategy-' + name))
    assert.ok(ctx.get('mnemonMemory'))
  }
  async function make(agentPreset, route = {provider:'fixture', model:'grok-011-fixture'}) {
    const handle = await ctx.get('agents').create({sessionId:'session-' + randomUUID(), meta:{agentPreset, cwd:root},
      agentOptions:route,
      setup:(_scope, agent) => {bindings.set(agent, bindScopeParent(agent, agentPreset === PRIVATE_PRESET ? chatKey : otherKey))},
    })
    handles.push(handle)
    return handle.agent
  }
  function select(agent, agentPreset) {
    // Real committed Session event, not a mutation of a mock agent or a Desktop UI preset transition.
    bindings.get(agent).rebind(agentPreset === PRIVATE_PRESET ? chatKey : otherKey)
    agent.session.append('agent-preset/selected', {agentPreset})
    assert.equal(agent.session.snapshotEvents().at(-1).data.agentPreset, agentPreset)
  }
  async function send(agent, userText, ...calls) {
    const start = seen.length
    planned.push(...calls)
    agent.followup(createUserMessage({source:{kind:'user'}, content:[text(userText)]}))
    await agent.whenIdle()
    const end = agent.session.snapshotEvents().filter(event => event.type === 'turn/end').at(-1)?.data.reason
    assert.equal(end?.kind, 'completed', JSON.stringify(end))
    assert.equal(seen.length - start, calls.length + 1, 'acceptance observes each real adapter request')
    assert.equal(planned.length, 0)
    return seen.slice(start)
  }
  function plantLegacyHistory(agent, before, v4Only = false) {
    const template = before.messages.find(message => message.source?.kind === 'runtime-context' &&
      message.source.sections?.some(section => section.name === 'fixture:sibling'))
    assert.ok(template, 'installed AgentLoop produced context message and section metadata')
    const sections = dsh('dsh-system-prompt').renderContextSections({variables:{}, contexts:[
      {name:'mnemon:runtime-memory', interpolate:false, text:legacyMemory},
      {name:'fixture:sibling', interpolate:false, text:legacySibling},
    ]})
    // Use the real AgentLoop wrapper and renderer output for the old mixed producer shape.
    const joinSections = entries => entries.map(entry => entry.text).join('\n\n')
    const body = blocksText(template)
    assert.ok(body.includes(joinSections(template.source.sections)))
    const mixedText = body.replace(joinSections(template.source.sections), () => joinSections(sections))
    const legacy = [
      createUserMessage({source:{kind:'runtime-context', form:'snapshot', sections}, content:[text(mixedText)]}),
      ...[{kind:'plugin:dsh-mnemon'}, v4Only ? {kind:'dsh-mnemon'} : {kind:'plugin', plugin:'dsh-mnemon'}].map((source, index) =>
        createUserMessage({source:{...source, form:'instructions'}, content:[text(`${legacyMemory} alias ${index}`)]})),
    ]
    for (const message of legacy) agent.session.append('user/message', message, {surfaceOp:'append'})
    const surface = new Set(agent.session.deriveMessages().map(message => message.id))
    assert.ok(legacy.every(message => surface.has(message.id)), 'legacy cases enter the real replay surface before switching')
    return mixedText
  }
  const memoryFixture = () => createUserMessage({source:{kind:'dsh-mnemon'}, content:[text(legacyMemory)]})
  const plantMemory = agent => agent.session.append('user/message', memoryFixture(), {surfaceOp:'append'})
  async function finish(agent) {
    const start = seen.length
    agent.followup(createUserMessage({source:{kind:'user'}, content:[text('临时防复发验证。')]}))
    await agent.whenIdle()
    return {requests:seen.slice(start), reason:agent.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason}
  }
  function coldRead(agent, file='strict-cold.jsonl') {
    const {sessionFormatCatalog: catalog} = dsh('dsh-session-format-catalog')
    const events = agent.session.snapshotEvents()
    const header = catalog.encodeCurrentHeader({delegationDepth:0, ...agent.session.header}, agent.session.inheritedEventCount)
    const rows = [header, ...events.map(event => catalog.encodeCurrentEvent(event))]
    const path = join(root, file)
    writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
    const [stored, ...body] = readFileSync(path, 'utf8').trimEnd().split('\n').map(row => JSON.parse(row))
    const restore = catalog.createRestore(stored, {recovery:'strict', validation:'current'})
    for (const row of body) restore.decodeRow(row)
    const restored = restore.finish()
    assert.equal(restored.header.version, 4)
    assert.deepEqual(restored.events, events)
    return restored
  }
  async function coldReopenZstd(agent) {
    // Use separate Cordis roots for the writer and reader: no live Session or parser cache can mask a bad log.
    const archive = join(root, 'cold-zstd')
    const events = agent.session.snapshotEvents()
    for (const access of ['write', 'read']) {
      const diskCtx = new (dsh('cordis').Context)()
      let handle
      try {
        const f = diskCtx.plugin(dsh('dsh-session-persistence-jsonl'), {root:archive,compression:'zstd',listConcurrency:2})
        await f; await diskCtx.flush?.(); assert.equal(f.state,2)
        const disk = diskCtx.get('sessionPersistence')
        if (access === 'write') {
          handle = await disk.create(agent.session.header, {inheritedEventCount:agent.session.inheritedEventCount})
          await handle.append(events); await handle.flush()
        } else {
          handle = await disk.open(agent.id,'read')
          assert.deepEqual((await handle.read()).events,events)
        }
      } finally { await handle?.close(); await diskCtx.fiber.dispose() }
    }
  }
  async function compactBeforeDecision(agent, next, turn) {
    // Fake only the summary producer: validate the real V4 compaction relationships.
    const compactionId = randomUUID()
    agent.session.append('compaction/start', {compactionId, turn})
    agent.session.append('compaction/end', {compactionId, turn, error:'fixture: no summary'})
    const decision = await next()
    plantMemory(agent) // Same phase as a restoring producer unwinding pre-step middleware.
    return decision
  }
  async function streamCompaction(agent, route = {provider:'fixture', model:'grok-011-fixture'}) {
    const stream = ctx.get('llm').stream({...route,
      sessionId:agent.id, purpose:'compaction', messages:agent.session.deriveMessages()})
    for await (const _ of stream) { /* consumed only by the local adapter */ }
    return seen.at(-1)
  }
  return {agyAgentsDir:dependencies.agyAgentsDir, getKb: () => stores[0], addPromptSection: section => ctx.get('systemPrompt').section(section),
    mountChat,mountMnemon,make,select,send,image,plantLegacyHistory,plantMemory,finish,coldRead,coldReopenZstd,compactBeforeDecision,
    streamCompaction, requestCount: () => seen.length, setOnResolveModel: fn => { onResolveModel = fn }}
}

function assertStandard(request, fresh = false) {
  const memory = request.messages.filter(mnemonSource)
  const snapshot = memory.find(message => message.source.form === 'memory-snapshot')
  assert.match(blocksText(snapshot || {content:[]}), new RegExp(memoryMark), 'standard receives genuine seeded Mnemon snapshot')
  if (fresh) assert.ok(memory.some(message => message.source.form === 'instructions'), 'fresh standard receives the real guided message')
  assert.ok(request.tools.includes('mnemon_document_search') && request.tools.includes('mnemon_view_route'), 'standard keeps real Mnemon tools')
  assert.ok(request.tools.includes('fixture_standard_tool'))
  assert.ok(!request.tools.includes('chat_kb_search'))
  assert.ok(request.messages.some(message => message.role === 'system' && /Mnemon memory snapshots/.test(blocksText(message))), 'standard keeps real system guidance')
  return snapshot
}

function assertChat(request, literalUserText) {
  const leaks = []
  const tools = request.tools.filter(name => name.startsWith('mnemon_'))
  if (tools.length) leaks.push('tool schemas: ' + tools.join(', '))
  const pluginMessages = request.messages.filter(mnemonSource).map(message => message.source.form)
  if (pluginMessages.length) leaks.push('plugin messages: ' + pluginMessages.join(', '))
  const visibleAutomatic = request.messages.filter(message => !realUser(message) && memoryText.test(blocksText(message)))
  if (visibleAutomatic.length) leaks.push('automatic text: ' + visibleAutomatic.map(message => message.role + '/' + message.source?.kind).join(', '))
  for (const name of ['web_search','web_fetch','grok_imagine','chat_kb_search','chat_kb_note']) assert.ok(request.tools.includes(name), 'chat retains ' + name)
  assert.ok(!request.tools.includes('fixture_standard_tool'))
  const allText = request.messages.map(blocksText).join('\n')
  for (const marker of [personaMark, familyMark, siblingMark]) assert.ok(allText.includes(marker), 'chat retains ' + marker)
  assert.ok(!allText.includes(foreignMark), 'other model family remains isolated')
  if (literalUserText) assert.equal(request.messages.filter(realUser).find(message => blocksText(message) === literalUserText)?.content[0]?.text, literalUserText)
  // Host tool-registry add/remove blocks are structured history, not enabled schemas or Mnemon injections.
  assert.deepEqual(leaks, [], 'Mnemon must be absent in the recorded chat adapter request')
}

const enabled = Boolean(process.versions.electron && hostRoot && installedPackage)
const options = {skip:!enabled, timeout:60000}

test('an in-history adapter starts a clean system prompt when entering chat even if the old preset only contributed static guidance', options, async t => {
  const rig = await boot(t,{systemPromptUpdate:'in-history',toolUpdate:'in-history'})
  await rig.mountChat()
  rig.addPromptSection({name:'mnemon:routing',order:150,text:'FIXTURE_OLD_MNEMON_STATIC_ONLY'})
  const a=await rig.make('standard')
  const before=(await rig.send(a,'标准模式对照。'))[0]
  assert.ok(before.messages.some(m=>blocksText(m).includes('FIXTURE_OLD_MNEMON_STATIC_ONLY')))
  rig.select(a,PRIVATE_PRESET)
  const after=(await rig.send(a,'只按聊天人设回复。'))[0]
  assertChat(after)
  assert.ok(!after.messages.some(m=>m.role==='system' && blocksText(m).includes('FIXTURE_OLD_MNEMON_STATIC_ONLY')))
})

test('a late agent-local Mnemon registration is neither advertised nor executed in chat; standard retains the native tool', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const local = 'mnemon_fixture_scoped_read'
  let calls = 0
  function register(agent) {
    agent.ctx.tools.register({name:local, description:'A direct scope fixture', parameters:{type:'object',properties:{}},
      output:{schema:{type:'string'},render:(_,v)=>[text(v)]}, async execute(){calls++;return 'fixture local read'}})
  }
  const chat = await rig.make(PRIVATE_PRESET); register(chat)
  const chatRequests = await rig.send(chat, '模拟模型请求了未声明的工具。', {name:local})
  assert.equal(calls,0); assert.ok(chatRequests.every(r=>!r.tools.includes(local)))
  const standard = await rig.make('standard'); register(standard)
  const standardRequests = await rig.send(standard,'执行本会话工具作对照。',{name:local})
  assert.equal(calls,1); assert.ok(standardRequests[0].tools.includes(local))
})

test('installed Mnemon before chat: new chat omits automatic Mnemon; independent standard and other presets keep it', options, async t => {
  const rig = await boot(t)
  await rig.mountMnemon()
  const gallery = await rig.mountChat()
  for (const preset of ['standard', 'chat', 'fixture-other']) assertStandard((await rig.send(await rig.make(preset), '独立非 chat 对照'))[0], true)
  const chat = await rig.make(PRIVATE_PRESET)
  const chatRequests = await rig.send(chat, '新 chat：离线搜索并生成图库验证图。', {name:'web_search'}, {name:'grok_imagine'})
  assert.ok(chatRequests[1].messages.some(message => blocksText(message).includes('FIXTURE_TOOL_RESULT_web_search')), 'offline web tool executed')
  const images = (await gallery({op:'image_list'})).items
  assert.ok(images.some(item => item.imageId === rig.image.attachmentId && item.origin === 'generated'), 'real chat gallery archives generated image')
  const galleryRequests = await rig.send(await rig.make(PRIVATE_PRESET), '只查图库条目。', {name:'chat_kb_search', args:{scope:'images', query:'fixture-gallery-011.png'}})
  assert.ok(galleryRequests.at(-1).messages.some(message => blocksText(message).includes('fixture-gallery-011.png')), 'chat gallery query still returns metadata')
  assert.ok(galleryRequests.every(request => !request.messages.some(message => message.content.some(block => block.type === 'image'))), 'metadata lookup does not load image bytes')
  t.diagnostic('standard/other real Mnemon controls, chat web execution, gallery archive and metadata lookup passed')
  for (const request of [...chatRequests, ...galleryRequests]) assertChat(request)
})

test('installed Mnemon after chat: an existing session switches standard → chat → standard without rewriting durable user text', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const alreadyChat = await rig.make(PRIVATE_PRESET)
  assertChat((await rig.send(alreadyChat, 'Mnemon 尚未挂载的 chat 对照。'))[0])
  await rig.mountMnemon()
  const late = (await rig.send(alreadyChat, '同一个 chat，Mnemon 源及策略已迟到挂载。'))[0]
  const switching = await rig.make('standard')
  const beforeRequest = (await rig.send(switching, '写入真实标准模式快照的第一轮。'))[0]
  const before = assertStandard(beforeRequest, true)
  const mixed = rig.plantLegacyHistory(switching, beforeRequest)
  const priorEvents = structuredClone(switching.session.snapshotEvents())
  const literal = '这是真实用户按字面引用的测试文本：\n' + blocksText(before) + '\n' + mixed + '\n保留这个段落原样。'
  rig.select(switching, PRIVATE_PRESET)
  const inChat = (await rig.send(switching, literal))[0]
  rig.select(switching, 'standard')
  const back = (await rig.send(switching, '切回 standard 后仍可读真实 Mnemon。'))[0]
  assertStandard(back)
  const events = switching.session.snapshotEvents()
  assert.deepEqual(events.slice(0, priorEvents.length), priorEvents, 'old snapshots stay unchanged in the append-only ledger')
  assert.ok(events.some(event => event.type === 'user/message' && realUser(event.data) && blocksText(event.data) === literal))
  await t.test('late Mnemon on an already-live chat', () => assertChat(late))
  await t.test('all three Mnemon source shapes are invisible in chat; mixed sibling and identical user text survive', () => {
    const oldSibling = inChat.messages.find(message => message.source?.kind === 'runtime-context' &&
      message.source.sections?.some(section => section.name === 'fixture:sibling' && section.text === legacySibling))
    assert.ok(blocksText(oldSibling || {content:[]}).includes(legacySibling), 'surviving sibling stays in the actual named legacy snapshot')
    assertChat(inChat, literal)
    assert.deepEqual(oldSibling.source.sections.map(section => section.name), ['fixture:sibling'])
  })
  t.diagnostic('same Session, real committed preset events, replay surface and append-only history checked separately; obsolete generic plugin source is live-only in native V4')
})

test('standard → private → literal chat → private: first requests and archive follow the committed preset', options, async t => {
  const rig = await boot(t)
  await rig.mountMnemon()
  const desk = await rig.mountChat()
  const agent = await rig.make('standard')
  assertStandard((await rig.send(agent, '首次标准请求'))[0], true)
  rig.select(agent, PRIVATE_PRESET)
  assertChat((await rig.send(agent, '首次私有请求'))[0], '首次私有请求')
  const prior = structuredClone(agent.session.snapshotEvents())
  rig.select(agent, 'chat')
  const official = (await rig.send(agent, '首次官方标识请求'))[0]
  assertStandard(official)
  assert.equal(official.agyAgent, undefined)
  assert.doesNotMatch(official.messages.filter(m => m.role === 'system' || m.source?.kind === 'runtime-context').map(blocksText).join('\n'), new RegExp(`${personaMark}|${familyMark}`))
  rig.select(agent, PRIVATE_PRESET)
  assertChat((await rig.send(agent, '再次进入私有模式'))[0], '再次进入私有模式')
  const archived = (await desk({op:'archive_list'})).items.filter(item => item.sessionId === agent.id)
  assert.deepEqual(archived.map(item => item.userText).sort(), ['再次进入私有模式', '首次私有请求'].sort())
  assert.deepEqual(agent.session.snapshotEvents().slice(0, prior.length), prior)
  rig.coldRead(agent, 'coexistence.jsonl')
})

test('cold V4: valid legacy history stays strictly readable after the live model accepts chat', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const agent = await rig.make('standard')
  const before = (await rig.send(agent, '建立标准模式历史。'))[0]
  rig.plantLegacyHistory(agent, before, true)
  rig.coldRead(agent,'before.jsonl')
  rig.select(agent, PRIVATE_PRESET)
  const request = (await rig.send(agent, '进入对话模式。'))[0]
  assertChat(request)
  const events = agent.session.snapshotEvents()
  const chatStep = events.findLast(e=>e.type==='step/start')
  const retired = events.filter(e=>e.surfaceOp?.op==='replace' && (e.type==='developer/message' && e.data.message.source.kind==='dsh-chat-mode' || e.type==='user/message' && e.data.source.kind==='dsh-chat-mode'))
  t.diagnostic(JSON.stringify({chatStep:chatStep.seq, retired:retired.map(e=>[e.seq,e.type])}))
  await rig.coldReopenZstd(agent)
  rig.coldRead(agent)
  assert.equal(retired.length,2)
  assert.ok(retired.every(e=>e.type==='user/message' && e.data.content.length>0 && e.data.role==='user'))
})

for (const decision of [{kind:'reject'}, {kind:'enter', messages:[]}]) {
  test(`no synthetic step on ${decision.kind} decision`, options, async t => {
    const rig = await boot(t)
    await rig.mountChat()
    const agent = await rig.make(PRIVATE_PRESET)
    const original = rig.plantMemory(agent)
    agent.ctx.on('agent/pre-step', async () => decision)
    const result = await rig.finish(agent)
    assert.equal(result.reason.kind,decision.kind==='reject' ? 'blocked' : 'completed')
    assert.equal(result.requests.length,0)
    assert.ok(!agent.session.snapshotEvents().some(e=>e.type==='step/start'))
    rig.coldRead(agent)
    assert.ok(agent.session.surface.nodes.includes(original.seq), 'do not retire history for a rejected or provably empty first step')
  })
}

test('pre-step compaction can restore Mnemon while unwinding; current request still excludes it', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const agent = await rig.make(PRIVATE_PRESET)
  await rig.send(agent, '先建立可压缩历史。')
  agent.ctx.on('agent/pre-step', ({turn}, next) => rig.compactBeforeDecision(agent, next, turn))
  assertChat((await rig.send(agent, '压缩后检查本次请求。'))[0])
  rig.coldRead(agent)
})

test('the same guard blocks dirty chat compaction transport but leaves standard alone', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const agent = await rig.make('standard')
  await rig.send(agent, '建立可压缩历史。')
  rig.plantMemory(agent)
  await rig.streamCompaction(agent)
  const before = rig.requestCount()
  rig.select(agent, PRIVATE_PRESET)
  await assert.rejects(rig.streamCompaction(agent), /未隔离的自动内存上下文/)
  assert.equal(rig.requestCount(), before)
  assertChat((await rig.send(agent, '完成密度正常的 chat 请求。'))[0])
  rig.coldRead(agent)
})

test('post-admission restore cannot reach adapter; next clean turn can retry', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const agent = await rig.make(PRIVATE_PRESET)
  await rig.send(agent, '先建立可压缩历史。')
  const boundaryEvents = []
  rig.setOnResolveModel(() => {
    const last = agent.session.snapshotEvents().at(-1)
    if (last?.type === 'step/start') {
      boundaryEvents.push(last.seq)
      rig.plantMemory(agent)
    }
  })
  const first = await rig.finish(agent)
  assert.equal(boundaryEvents.length,1, 'late restore happens after the real step opens')
  assert.equal(first.requests.length,0)
  assert.equal(first.reason.kind,'error')
  rig.coldRead(agent,'blocked.jsonl')
  rig.setOnResolveModel(undefined)
  assertChat((await rig.send(agent, '隔离后重试。'))[0])
  rig.coldRead(agent)
})

test('retirement append failure stops model request and permits clean retry', options, async t => {
  const rig = await boot(t)
  await rig.mountChat()
  const agent = await rig.make('standard')
  await rig.send(agent, '先建立系统提示词节点。')
  rig.select(agent, PRIVATE_PRESET)
  const memory = rig.plantMemory(agent)
  const append = agent.session.append
  agent.session.append = function (type, data, intent) {
    if (Array.isArray(type) || intent?.surfaceOp?.op === 'replace') throw new Error('FIXTURE_APPEND_FAILURE')
    return append.call(this, type, data, intent)
  }
  const first = await rig.finish(agent)
  assert.equal(first.reason.kind,'error')
  assert.match(first.reason.error.message,/FIXTURE_APPEND_FAILURE/)
  assert.equal(first.requests.length,0)
  assert.ok(agent.session.surface.nodes.includes(memory.seq))
  rig.coldRead(agent,'append-failure.jsonl')
  agent.session.append = append
  assertChat((await rig.send(agent, '写入恢复后重试。'))[0])
  rig.coldRead(agent)
})

test('antigravity route on installed DSH host: chat-only agyAgent injection, isolated agent.md mirror, Qm-safe L0 kb-digest retirement, & V4 cold replay', options, async t => {
  const rig = await boot(t)
  await rig.mountMnemon()
  const desk = await rig.mountChat()
  await desk({ family: 'gemini', op: 'persona_save', text: '你是 {{model}}（{{family}}），沙盒人设 {{ keep_literal }}。', expectedRevision: 'default' })
  rig.getKb().applyConsolidationBatch('gemini', { overview: 'GEMINI_KB_V1_OVERVIEW' })

  const agyRoute = { provider: 'antigravity', model: 'gemini-2.5-pro' }
  const chatAgent = await rig.make(PRIVATE_PRESET, agyRoute)
  const turn1 = (await rig.send(chatAgent, '第一轮问候 Gemini。'))[0]
  assert.equal(turn1.agyAgent, 'local-chat-kb-test-gemini')
  const agentMdPath = join(rig.agyAgentsDir, 'local-chat-kb-test-gemini', 'agent.md')
  assert.equal(existsSync(agentMdPath), true)
  const agentMd = readFileSync(agentMdPath, 'utf8')
  assert.match(agentMd, /excludeDefaultComponents: true/)
  assert.match(agentMd, /tools: \[\]/)
  assert.match(agentMd, /inheritMcp: true/)
  assert.match(agentMd, /你是 gemini-2\.5-pro（Gemini），沙盒人设 \{\{ keep_literal \}\}。/)

  const kbMsgs1 = turn1.messages.filter(m => m.source?.kind === 'dsh-chat-kb')
  assert.equal(kbMsgs1.length, 1)
  assert.match(blocksText(kbMsgs1[0]), /GEMINI_KB_V1_OVERVIEW/)
  assert.equal(turn1.messages.some(mnemonSource), false)

  // Turn 2 with unchanged KB: must NOT inject duplicate dsh-chat-kb message
  const turn2 = (await rig.send(chatAgent, '第二轮不变记忆继续聊。'))[0]
  assert.equal(turn2.messages.filter(m => m.source?.kind === 'dsh-chat-kb').length, 1)

  // Update KB overview -> Turn 3 retires old dsh-chat-kb and injects updated digest
  rig.getKb().applyConsolidationBatch('gemini', { overview: 'GEMINI_KB_V2_UPDATED' })
  const turn3 = (await rig.send(chatAgent, '第三轮记忆已刷新。'))[0]
  const kbMsgs3 = turn3.messages.filter(m => m.source?.kind === 'dsh-chat-kb')
  assert.equal(kbMsgs3.length, 1)
  assert.match(blocksText(kbMsgs3[0]), /GEMINI_KB_V2_UPDATED/)
  assert.doesNotMatch(blocksText(kbMsgs3[0]), /GEMINI_KB_V1_OVERVIEW/)
  assert.equal(turn3.messages.some(m => blocksText(m).includes('GEMINI_KB_V1_OVERVIEW')), false)

  // Archive in kb.sqlite must contain ONLY the 3 real human messages, never dsh-chat-kb digest text!
  const archived = (await desk({ family: 'gemini', op: 'archive_list' })).items
  assert.equal(archived.length, 3)
  assert.equal(archived.some(row => row.userText.includes('GEMINI_KB_')), false)

  // Compaction on chat session and standard session on antigravity must NOT receive agyAgent!
  const compactReq = await rig.streamCompaction(chatAgent, agyRoute)
  assert.equal(compactReq.agyAgent, undefined)

  const stdAgent = await rig.make('standard', agyRoute)
  const stdTurn = (await rig.send(stdAgent, '标准模式 AGY 对照。'))[0]
  assert.equal(stdTurn.agyAgent, undefined)

  rig.coldRead(chatAgent, 'agy-chat-v4.jsonl')
  await rig.coldReopenZstd(chatAgent)
})
