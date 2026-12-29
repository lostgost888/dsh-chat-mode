// Offline host contract checks. DSH_CHAT_NPM_HOST points to one isolated npm installation.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { normalizeSettings, SettingsStore } from '../src/config.js'
import { createDispatchBoundary } from '../src/transport.js'
import { createRequire } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import * as native from '../src/chat-native.js'
import { resolveAgentPreset } from '../src/index.js'
import { narrowRestriction, visibleTools } from '../src/tool-compat.js'
import { buildAllowedToolSet, isForbiddenChatTool } from '../src/tools.js'
import { handleDeskRequest } from '../src/memory-desk.js'
import { hostDependencies, isolatedPlugin, makeTemp, mockApi, PRIVATE_PRESET } from './host-fixture.mjs'

const npmRoot = process.env.DSH_CHAT_NPM_HOST
const collaboration = ['session_create','session_call','session_query','session_read','session_wait','board_list','board_post','board_clear',
  'conversation_create','conversation_send','conversation_list','conversation_read','conversation_wait','subagent_rea']
const blocked = ['run_code','cua','cua_run_code','cua_batch','terminal_send','terminal_open','terminal_list','str_replace_editor','apply_patch','batch','subagent','bash','mnemon_read','mnemon_future', ...collaboration]

test('历史白名单和超过上限的显式编辑不能授权跨会话工具', () => {
  assert.deepEqual(normalizeSettings({extraAllowedTools:[...collaboration,'fixture']}).extraAllowedTools,['fixture'])
  for(const name of collaboration) {
    const extraAllowedTools=[...Array.from({length:64},(_,i)=>`local_${i}`),` ${name} `]
    assert.throws(()=>normalizeSettings({extraAllowedTools},{strict:true}),e=>e.code==='EBADOP'&&e.message.includes(name))
  }
})

test('不能证明最终适配器边界时不包装上层 stream，也不放行', () => {
  const boundary=createDispatchBoundary({})
  const stream=()=>{}
  assert.equal(boundary.ensure({stream},'x'),false)
  const adapter={stream}
  assert.equal(boundary.ensure({adapters:new Map([['x',{adapter}]])},'x'),false)
  assert.equal(adapter.stream,stream)
})

test('白名单只从已授权集合减项，不信任诊断后缀或另一代错误', () => {
  assert.ok(blocked.every(name => isForbiddenChatTool(name) && !buildAllowedToolSet(blocked).has(name)))
  const names = ['web_search','custom.voice','custom-draw']
  const message = 'tools.restrict() names unknown inherited tools "custom.voice", "custom-draw"; known inherited tools: bash, other'
  assert.deepEqual(narrowRestriction(Error(message), names), ['web_search'])
  for (const bad of ['prefix '+message, message.replace('custom.voice','other'), message.replace('custom.voice','custom-draw'), message+'; bad',message.replaceAll('inherited','global')]) {
    assert.throws(() => narrowRestriction(Error(bad), names))
  }
  const a = { session:{header:{}}, ctx:{} }
  const service = { composedPreset: () => PRIVATE_PRESET, presetForSession: () => null }
  assert.equal(resolveAgentPreset(a, { agentPresets:service }), PRIVATE_PRESET)
  service.presetForSession = () => 'chat'
  assert.throws(() => resolveAgentPreset(a, { agentPresets:service }), /重新打开/)
  assert.throws(() => visibleTools({ getAll:()=>[{name:'same'}], get:()=>({name:'same'}) }, a), /不一致/)
})

test('策略读取期间原子替换：不得将旧权限绑定到新签名', t=>{
  const dir=makeTemp('cm031-policy-'),file=join(dir,'settings.json')
  const publish=names=>{writeFileSync(file+'.tmp',JSON.stringify({_overrides:{extraAllowedTools:names}}));renameSync(file+'.tmp',file)}
  publish(['stale']);const store=new SettingsStore(dir)
  t.after(()=>{store.dispose();rmSync(dir,{recursive:true,force:true})})
  const signature=store.getDiskFileSignature.bind(store);let reads=0
  store.getDiskFileSignature=()=>{if(++reads===2)publish([]);return signature()}
  assert.deepEqual(store.reloadFromDiskAndCordis().extraAllowedTools,[])
  assert.equal(store.lastDiskSig,signature())
  store.getDiskFileSignature=()=>String(++reads)
  assert.throws(()=>store.readDiskState(),/并发替换/)
})

test('私有入口拒绝残缺注册表、重复根和缺包；绝不降级到另一代', async () => {
  let attempts = 0
  const fn=()=>{}
  const tools={get:fn,register:fn,guard:fn,restrict:fn,getAll:fn,setRoot:fn}
  const loader={import: async name=>{attempts++;assert.equal(name,'@deepseek-ai/dsh-tool-registry-native');throw Error('missing registry')}}
  await assert.rejects(native.apply({tools:{...tools,setRoot:undefined},loader}), /缺少/)
  await assert.rejects(native.apply({tools:{...tools,getAll:undefined},loader}), /缺少/)
  await assert.rejects(native.apply({tools,loader:{import:async()=>({NativeToolRegistry:class {}})}}), /注册表/)
  await assert.rejects(native.apply({tools:{...tools,get:undefined},loader}), /缺少/)
  await assert.rejects(native.apply({tools,loader}), /missing registry/)
  assert.equal(attempts,1)
  class Registry { register(){} include(){} get(){} getAll(){return []} }
  const conflict={...tools,setRoot(){throw Error('duplicate root')}}
  await assert.rejects(native.apply({tools:conflict,loader:{import:async()=>({NativeToolRegistry:Registry})}}), /duplicate root/)
})

test('桌面文件服务只打开生效目录，拒绝或缺服务仍能复制路径', async t=>{
  const dataRoot=makeTemp('cm031-open-')
  t.after(()=>rmSync(dataRoot,{recursive:true,force:true}))
  const calls=[]
  const svc={canOpen:()=>true,open({path},signal){assert.equal(this,svc);assert.equal(signal.aborted,false);calls.push(path);return {opened:true}}}
  const invoke=(service,payload={})=>handleDeskRequest({kb:{dataRoot},getController:()=>service},{op:'open_folder',...payload})
  assert.deepEqual(await invoke(svc),{path:dataRoot,opened:true})
  await assert.rejects(invoke(svc,{path:tmpdir()}),/自定义路径/)
  for(const service of [null,{...svc,canOpen:()=>false},{...svc,open(){throw Error('refused')}}]) {
    const result=await invoke(service);assert.equal(result.opened,false);assert.equal(result.path,dataRoot);assert.match(result.message,/复制路径/)
  }
  assert.deepEqual(calls,[dataRoot])
})

test('真实宿主：两预设作用域、延迟继承、撤权三时序、增量、同名替换、AGY 预绑定与卸载', {skip:!npmRoot,timeout:90000}, async t=>{
  const load=createRequire(join(npmRoot,'package.json')), dsh=n=>load('@deepseek-ai/dsh-'+n)
  const version=dsh('tools/package.json').version
  assert.equal(version,load('@deepseek-ai/dsh/package.json').version)
  const root=makeTemp('cm031-双宿主-'),home=join(root,'home')
  mkdirSync(home)
  const deps=hostDependencies(home)
  assert.ok(deps.agyAgentsDir.startsWith(root+sep))
  const saved={HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE,DSH_HOME:process.env.DSH_HOME,DSH_STATE_DIR:process.env.DSH_STATE_DIR}
  Object.assign(process.env,{HOME:home,USERPROFILE:home,DSH_HOME:join(home,'.dsh'),DSH_STATE_DIR:join(home,'.state')})
  assert.equal(homedir(),home)
  const source=resolve(process.env.DSH_DESK_TEST_PLUGIN || join(import.meta.dirname,'..'))
  const product=file=>import(pathToFileURL(join(source,'src',file+'.js')))
  const ctx=new (load('@deepseek-ai/cordis').Context)(),handles=[]
  t.after(async()=>{
    for(const h of handles.reverse()) await h.dispose()
    await ctx.fiber.dispose()
    for(const [k,v] of Object.entries(saved)) {if(v===undefined)delete process.env[k];else process.env[k]=v}
    assert.equal(dirname(root),tmpdir());rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  const mount=async (mod,owner=ctx,config={})=>{
    const f=owner.plugin(mod.default??mod,config);await f;await ctx.flush?.();if(f.error)throw f.error
    assert.ok(f.state>0,mod.name);return f
  }
  const publish=(name,service)=>mount({name:'test-'+name,provide:[name],apply(scope){scope.provide(name,service)}})
  const registry='tool-registry-native'
  const sessionModules=['session-store','session-data-persisted']
  for(const name of [...sessionModules,'session-projection','agent','llm','system-prompt','tools',registry,'agent-loop'])await mount(dsh(name))
  await publish('loader',{import(specifier){assert.equal(specifier,'@deepseek-ai/dsh-'+registry);return load(specifier)}})
  const {createScope,bindScopeParent}=dsh('scope')
  const key={},privateScope=createScope(ctx,key),tools=ctx.get('tools')
  const rootFiber=await mount(await product('chat-native'),privateScope.ctx)
  const {createUserMessage,LlmAdapter}=dsh('llm')
  const requests=[],hits=[],planned=[]
  let atPrepare,atDispatch,handler
  class Recorder extends LlmAdapter {
    async prepareCall(provider,id){
      await atPrepare?.()
      // A connection-bound closure intentionally does not invoke this.stream().
      return {model:{provider,id,name:id,toolUpdate:'in-history'},stream:r=>this.record(r)}
    }
    async *record(r){
      requests.push({names:(r.tools??[]).map(x=>x.name),history:r.toolHistory,agy:r.agyAgent,purpose:r.purpose,messages:r.messages})
      await atDispatch?.()
      const name=planned.shift(),id=randomUUID()
      const args=name==='chat_kb_note'?JSON.stringify({title:'合成首张卡',content:'合成卡片内容'}):'{}'
      const block=name?{type:'tool-call',id,name,arguments:args}:{type:'text',text:'离线完成'}
      yield {type:'block-start',index:0,blockType:block.type}
      yield name?{type:'tool-call-delta',index:0,id,name,argumentsDelta:args}:{type:'text-delta',index:0,text:block.text}
      yield {type:'block-end',index:0,block};yield {type:'finish',reason:{kind:name?'tool-calls':'stop'}}
    }
    stream(){throw Error('must dispatch bound closure')}
  }
  const adapter=new Recorder(),initial=[adapter.prepareCall,adapter.stream]
  ctx.get('llm').registerAdapter(['antigravity'],adapter)
  let direct=ctx.get('llm').registerAdapter(['fixture'],new Recorder())
  await publish('webServer',{register(route){handler=route.handler;return()=>{handler=undefined}}})
  const catalog={groups:[{name:'可用',id:'ok',models:[{id:'gpt-unit',name:'GPT'}]}],failures:[{name:'离线'}]}
  await publish('modelController',{catalog:async()=>catalog})
  const host=await product('index'),install=()=>mount(isolatedPlugin(host,deps),ctx,{autoConsolidate:false})
  let fiber=await install()
  const {current}=mockApi(()=>handler)
  const api=async body=>{const r=await current(body);assert.equal(r.status,200,JSON.stringify(r.body));return r.body}
  const modelList=await api({op:'model_catalog'});assert.deepEqual(modelList.groups,catalog.groups);assert.deepEqual(modelList.failedProviders,['离线'])
  const state=()=>api({op:'state'})
  const settingsPath=join((await state()).dataRoot,'settings.json');assert.ok(settingsPath.startsWith(home+sep))
  const policy=async names=>{const m=(await state()).settingsMeta;return api({op:'save_policy',policy:{extraAllowedTools:names},extraToolsEdited:true,expectedToolsRevision:m.toolsRevision})}
  const revokeDisk=()=>{const raw=JSON.parse(readFileSync(settingsPath));raw._overrides.extraAllowedTools=[];raw._revision++;raw._fieldRevisions.extraAllowedTools++;writeFileSync(settingsPath,JSON.stringify(raw))}
  const name='extra_lookup'
  const def=(name,tag=name)=>({name,description:'合成工具',parameters:{type:'object',properties:{}},output:{schema:{type:'string'},render:()=>[{type:'text',text:'ok'}]},execute:async()=>{hits.push(tag);return 'ok'}})
  const make=async (preset=PRIVATE_PRESET,model='gpt-031',provider='fixture',origin)=>{
    const h=await ctx.get('agents').create({sessionId:'session-'+randomUUID(),meta:{cwd:root,agentPreset:preset,...origin?{origin}:{}},agentOptions:{provider,model},setup:(_,a)=>{if(preset===PRIVATE_PRESET)bindScopeParent(a,key)}})
    handles.push(h);return h.agent
  }
  const send=async (a,call,text='离线合成输入')=>{
    const start=requests.length;if(call)planned.push(call)
    a.followup(createUserMessage({source:{kind:'user'},content:[{type:'text',text}]}));await a.whenIdle()
    const reason=a.session.snapshotEvents().findLast(e=>e.type==='turn/end').data.reason
    planned.length=0;return {reason,sent:requests.slice(start)}
  }
  const ok=async (...args)=>{const result=await send(...args);assert.equal(result.reason.kind,'completed',JSON.stringify(result.reason));assert.ok(result.sent.length);return result.sent}
  const refused=async a=>{const r=await send(a);assert.equal(r.sent.length,0);assert.notEqual(r.reason.kind,'completed');return r.reason}
  const a=await make(),b=await make(),standard=await make('standard'),official=await make('chat')
  const offered=a=>visibleTools(a.ctx.get('tools'),a).map(d=>d.name)
  for(const target of [standard,official])assert.ok(!offered(target).includes('chat_kb_search'))
  const unregister=tools.register(def('bash'))
  assert.ok(offered(standard).includes('bash'));assert.ok(!offered(a).includes('bash'))
  for(const n of ['mnemon_future','terminal_open','cua_run_code',...collaboration])a.ctx.get('tools').register(def(n))
  for (const n of ['session_wait','session_read']) {
    const drop=tools.register(def(n))
    assert.ok(offered(standard).includes(n))
    assert.ok(!offered(b).includes(n))
    const r=await current({op:'save_policy',policy:{extraAllowedTools:[n]}})
    assert.equal(r.status,400)
    drop()
    const calls=await ok(a,n)
    assert.equal(calls.length,2)
    assert.ok(calls.every(c=>!c.names.includes(n)))
    assert.ok(a.session.snapshotEvents().findLast(e=>e.type==='tool/result').data.message.isError)
    assert.deepEqual(hits,[])
  }
  assert.ok((await ok(a))[0].names.every(n=>!blocked.includes(n)))
  // Upgrading changes the host path and publishes a new mixed context even if L0 did not change.
  let sibling='host-path-A'
  ctx.get('systemPrompt').context({name:'fixture:host',order:90,text:()=>sibling})
  await ok(a);sibling='host-path-B'
  const switched=(await ok(a))[0].messages.flatMap(m=>m.source?.sections??[])
  assert.equal(switched.filter(s=>s.name==='chat-mode:kb-digest').length,1)
  assert.deepEqual(switched.filter(s=>s.name==='fixture:host').map(s=>s.text),['host-path-A','host-path-B'])
  {
    atPrepare=()=>{atPrepare=undefined;sibling='late-sibling-refresh'}
    await refused(a)
    const retried=(await ok(a))[0].messages.flatMap(m=>m.source?.sections??[])
    assert.equal(retried.filter(s=>s.name==='chat-mode:kb-digest').length,1)
    assert.ok(retried.some(s=>s.text==='late-sibling-refresh'))
  }
  await policy([name]);assert.ok(!offered(a).includes(name))
  const presetTools=privateScope.ctx.get('tools')
  let remove=presetTools.register(def(name))
  assert.ok(offered(a).includes(name)&&offered(b).includes(name))
  const grant=(await ok(a,name))[0];assert.ok(grant.names.includes(name));assert.deepEqual(hits,[name]);hits.length=0
  const forbidden=a.ctx.get('tools').register(def('unconfirmed_mcp'))
  await refused(a);await ok(b);forbidden()
  const header=()=>a.session.requestHeader().tools.map(t=>t.name)
  await policy([]);assert.ok(!(await ok(a))[0].names.includes(name));assert.ok(!header().includes(name))
  await policy([name]);let first=true
  const stop=a.ctx.on('agent/pre-step',async (_,next)=>{if(first){first=false;await policy([])}return next()})
  await refused(a);stop();assert.ok(!(await ok(a))[0].names.includes(name))
  await policy([name]);atPrepare=()=>{atPrepare=undefined;revokeDisk()}
  await refused(a);assert.ok(!header().includes(name));assert.ok(!(await ok(a))[0].names.includes(name))
  // Later middleware can still change policy before the lazy adapter starts.
  await policy([name]);let lastGap=true
  const stopStream=ctx.on('llm/stream',async function* (request,next){
    await Promise.resolve()
    if(lastGap&&request.sessionId===a.id){lastGap=false;revokeDisk()}
    yield* next()
  })
  await refused(a);assert.equal(lastGap,false)
  await policy([name]);lastGap=true
  let swapped=false
  const stopSwap=a.ctx.on('agent/request',async (_,next)=>{
    const value=await next()
    if(!swapped){direct();direct=ctx.get('llm').registerAdapter(['fixture'],new Recorder());swapped=true}
    return value
  })
  await refused(a);assert.ok(swapped);assert.equal(lastGap,false)
  stopSwap();stopStream();assert.ok(!(await ok(a))[0].names.includes(name))
  atPrepare=async()=>{atPrepare=undefined;await policy([name])}
  assert.ok(!(await ok(a))[0].names.includes(name),'permission granted after capture waits for another step')
  atDispatch=async()=>{atDispatch=undefined;await policy([])}
  const result=await ok(a,name);assert.equal(result.length,2);assert.ok(!result[1].names.includes(name));assert.deepEqual(hits,[])
  await policy([name]);atDispatch=()=>{atDispatch=undefined;remove();remove=presetTools.register(def(name,'replaced'))}
  await ok(a,name);assert.deepEqual(hits,[])
  await ok(a,name);assert.deepEqual(hits,['replaced']);hits.length=0
  let late=false
  const stopExecute=ctx.on('tools/execute',async (exec,next)=>{
    if(exec.agent===a&&exec.name===name){await policy([]);late=true}
    return next()
  })
  await ok(a,name);assert.ok(late);assert.deepEqual(hits,[]);stopExecute()
  const manual=await tools.execute({agent:a,signal:new AbortController().signal,calls:['bash','terminal_open','cua_run_code','mnemon_future',name,...collaboration].map(n=>({type:'tool-call',id:randomUUID(),name:n,arguments:'{}'}))})
  assert.ok(manual.results.every(r=>r.result.isError));assert.deepEqual(hits,[])
  const agy=await make(PRIVATE_PRESET,'gemini-031','antigravity')
  const req=(await ok(agy,undefined,'/synthetic'))[0]
  assert.equal(req.agy,'local-chat-kb-test-gemini')
  assert.equal(req.messages.filter(m=>m.source?.kind==='dsh-chat-kb').length,1)
  assert.ok(req.messages.findIndex(m=>m.source?.kind==='user')<req.messages.findIndex(m=>m.source?.kind==='dsh-chat-kb'))
  const note=await ok(agy,'chat_kb_note');assert.equal(note.length,2)
  const l0=note[1].messages.filter(m=>m.source?.kind==='dsh-chat-kb')
  assert.equal(l0.length,1);assert.match(JSON.stringify(l0),/合成首张卡/)
  a.model.select({provider:'antigravity',model:'gemini-031'})
  const bridgeTurn=await ok(a)
  assert.equal(bridgeTurn.length,1);assert.equal(bridgeTurn[0].agy,'local-chat-kb-test-gemini')
  assert.match(JSON.stringify(bridgeTurn[0].messages),/合成首张卡/)
  a.model.select({provider:'fixture',model:'gpt-031'})
  const directTurn=await ok(a)
  assert.equal(directTurn.length,1);assert.equal(directTurn[0].agy,undefined)
  assert.ok(!directTurn[0].messages.some(m=>m.source?.kind==='dsh-chat-kb'))
  for(const name of ['session_read','session_wait']) {
    const count=requests.length
    await assert.rejects(async()=>{
      for await(const _ of ctx.get('llm').stream({provider:'fixture',model:'gpt-031',sessionId:a.id,purpose:'title',signal:new AbortController().signal,messages:[],toolHistory:{tools:[],updates:[{messageId:'prior',additions:[{name}]}]}})){}
    }, /禁用工具/)
    assert.equal(requests.length,count)
  }
  for await(const _ of ctx.get('llm').stream({provider:'fixture',model:'gpt-031',sessionId:a.id,purpose:'compaction',signal:new AbortController().signal,messages:grant.messages,tools:grant.names.map(name=>({name})),toolHistory:grant.history})){}
  assert.deepEqual(requests.at(-1).names,[]);assert.equal(requests.at(-1).history,undefined)
  const stdAgy=await make('standard','gemini-031','antigravity');assert.equal((await ok(stdAgy))[0].agy,undefined)
  for(const purpose of ['compaction','title','chat-kb-consolidate']){
    for await(const _ of ctx.get('llm').stream({provider:'antigravity',model:'gemini-031',sessionId:agy.id,purpose,signal:new AbortController().signal,messages:[]})){}
    assert.equal(requests.at(-1).purpose,purpose);assert.equal(requests.at(-1).agy,undefined)
  }
  {
    const wd={ get:()=>root, ensure:()=>root, host:()=>undefined }
    await publish('workingDirectory',wd)
    const entered=Promise.withResolvers()
    let writers=0
    await publish('fs',{
      sandboxMode:'workspace-write',processPathFromHostPath:value=>value,processPath:target=>target.displayPath,
      resolve:async file=>({displayPath:join(root,file)}),
      writeBytes:async(_target,_bytes,_intent,signal)=>{
        writers++
        entered.resolve(signal)
        return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}))
      },
    })
    await mount(dsh('sandbox-policy'),ctx,{mode:'workspace-write',workspaceRoot:root})
    await mount(dsh('working-directory-context'))
    const save='chat_workspace_save'
    const setting=async workspaceEnabled=>{
      const {settingsMeta}=await state()
      const saved=await api({op:'save_policy',policy:{workspaceEnabled},dirtyFields:['workspaceEnabled'],baseFieldRevisions:settingsMeta.fieldRevisions})
      assert.equal(saved.settings.workspaceEnabled,workspaceEnabled)
    }
    const chat=await make(), bridge=await make(PRIVATE_PRESET,'gemini-031','antigravity')
    const snapshot=r=>r.messages.flatMap(m=>m.source?.sections??[])
    const directory=r=>snapshot(r).filter(s=>s.name==='working-directory:current')
    const bridgeKb=r=>r.messages.find(m=>m.source?.kind==='dsh-chat-kb')?.content[0].text
    const before=(await ok(chat))[0]
    assert.ok(before.names.includes(save))
    assert.ok(directory(before).some(s=>s.text.includes(JSON.stringify(root))))
    assert.ok(bridgeKb((await ok(bridge))[0]).includes(JSON.stringify(root)))
    const old=tools.get(save,chat)
    const underway=old.execute({text:'尚未提交'},{agent:chat,signal:new AbortController().signal})
    const writing=await Promise.race([entered.promise,underway])
    const aborted=assert.rejects(underway,{name:'AbortError'})
    await setting(false)
    await aborted
    assert.equal(writing.aborted,true)
    assert.ok(!offered(chat).includes(save))
    await assert.rejects(async()=>old.execute({text:'已撤权'},{agent:chat,signal:new AbortController().signal}))
    const off=(await ok(chat))[0]
    assert.deepEqual(directory(off),[])
    assert.ok(!off.messages.some(m=>m.content?.some(b=>b.text?.includes(JSON.stringify(root)))))
    assert.ok(snapshot(off).some(s=>s.name==='sandbox:policy' && s.text.includes('workspace-write')))
    assert.ok(!off.names.includes(save))
    assert.ok(snapshot(off).some(s=>s.name==='chat-mode:kb-digest'))
    assert.ok(snapshot(off).some(s=>s.name==='fixture:host'))
    const fresh=await make()
    const hidden=await ok(fresh)
    assert.equal(hidden.length,1)
    assert.equal(directory(hidden[0]).length,0)
    assert.ok(!bridgeKb((await ok(bridge))[0]).includes(JSON.stringify(root)))
    assert.ok(directory((await ok(standard))[0]).length)
    assert.ok(!offered(standard).includes(save) && !offered(official).includes(save))
    await setting(true)
    assert.ok((await ok(chat))[0].names.includes(save))
    assert.notEqual(tools.get(save,chat),old)
    await assert.rejects(async()=>old.execute({text:'旧授权'},{agent:chat,signal:new AbortController().signal}))
    const granted=tools.get(save,chat)
    const otherWindow=new SettingsStore(dirname(settingsPath))
    try {
      otherWindow.savePolicyPatch({workspaceEnabled:false},{dirtyFields:['workspaceEnabled']})
      otherWindow.savePolicyPatch({workspaceEnabled:true},{dirtyFields:['workspaceEnabled']})
      await state()
      assert.notEqual(tools.get(save,chat),granted)
      await assert.rejects(async()=>granted.execute({text:'错过了中间关闭'},{agent:chat,signal:new AbortController().signal}))
    } finally { otherWindow.dispose() }
    assert.equal(writers,1)
  }
  await fiber.dispose();assert.deepEqual([adapter.prepareCall,adapter.stream],initial);assert.equal(handler,undefined);assert.ok(!offered(a).includes('chat_kb_note'))
  fiber=await install();assert.equal(offered(a).filter(n=>n==='chat_kb_note').length,1);await ok(a)
  await rootFiber.dispose();assert.throws(()=>offered(a));await ok(standard)
  await fiber.dispose();remove();unregister()
  t.diagnostic(JSON.stringify({version,transport:'offline',requests:requests.length,unapprovedBodies:hits.length}))
})
