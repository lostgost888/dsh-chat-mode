// Opt-in offline acceptance on the installed Electron runtime. No provider or user profile is contacted.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import test from 'node:test'
import { hostDependencies, initializeDataDir, isolatedPlugin, makeTemp, mockApi, PRIVATE_PRESET, TEMP_PARENT, TEST_API_PATH } from './host-fixture.mjs'

function runtimeModule(name) {
  const installed = process.env.DSH_DESK_TEST_PLUGIN
  return import(installed ? pathToFileURL(join(installed,'src',name+'.js')).href : new URL('../src/' + name + '.js', import.meta.url).href)
}

function tinyPng(red) {
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const head = Buffer.alloc(4), tail = Buffer.alloc(4); head.writeUInt32BE(data.length); tail.writeUInt32BE(crc32(body)); return Buffer.concat([head, body, tail]) }
  const header = Buffer.alloc(13); header.writeUInt32BE(1); header.writeUInt32BE(1,4); header[8]=8; header[9]=2
  return Buffer.concat([Buffer.from('89504e470d0a1a0a','hex'),chunk('IHDR',header),chunk('IDAT',deflateSync(Buffer.from([0,red,12,22]))),chunk('IEND',Buffer.alloc(0))])
}

const hostRoot = process.env.DSH_DESK_TEST_HOST
const enabled = Boolean(hostRoot && process.versions.electron)
const npmHost = process.env.DSH_CHAT_NPM_HOST
for (const [label, runtime] of [['installed Desktop', enabled && hostRoot], ['isolated npm', npmHost]])
test(`${label}: real AgentLoop archives A/B/C then returns only the explicitly requested picture; forgotten text stays out of the next request`, {skip: !runtime,timeout:60000}, async t=>{
  const hostRoot = runtime
  const [plugin,{ChatKnowledgeBaseManager},{openStorage}]=await Promise.all(['index','kb-store','storage'].map(runtimeModule))
  const root=makeTemp('dsh-030-临时 库-'), handles=[], seen=[], commands=[]
  const dependencies=hostDependencies(join(root,'home'))
  const env={HOME:dependencies.home,USERPROFILE:dependencies.home,DSH_HOME:join(dependencies.home,'.dsh')}
  const previousEnv=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]))
  let ctx,kb
  t.after(async()=>{
    try {for(const h of handles.reverse())await h.dispose();await ctx?.fiber.dispose()} finally {
      kb?.closeAll()
      for(const [key,value] of Object.entries(previousEnv)) {
        if(value===undefined) delete process.env[key]
        else process.env[key]=value
      }
      const target=realpathSync(root);assert.equal(dirname(target),realpathSync(TEMP_PARENT));assert.ok(basename(target).startsWith('dsh-030-'))
      for(const e of readdirSync(target,{withFileTypes:true,recursive:true}))if(e.isFile())chmodSync(join(e.parentPath,e.name),0o600)
      rmSync(target,{recursive:true,force:true})
    }
  })
  Object.assign(process.env,env)
  const kbRoot=initializeDataDir(openStorage, dependencies.home)
  assert.equal(realpathSync(homedir()),realpathSync(dependencies.home),'fixture must not use the real user home')
  kb=new ChatKnowledgeBaseManager(kbRoot)
  const load=createRequire(join(hostRoot,'package.json')), dsh=n=>load('@deepseek-ai/'+n)
  ctx=new (dsh('cordis').Context)()
  const { LlmAdapter,createUserMessage }=dsh('dsh-llm')
  async function mount(m,c={}) {const f=ctx.plugin(m.default||m,c);if(f.ready)await f.ready;await ctx.flush?.();if(f.error)throw f.error}
  const sessions = ['dsh-session-store', 'dsh-session-data-persisted']
  const native = 'dsh-tool-registry-native'
  for(const n of [...sessions,'dsh-session-projection','dsh-agent','dsh-llm','dsh-system-prompt','dsh-tools',native,'dsh-agent-loop']) await mount(dsh(n))
  await mount(dsh('dsh-attachment-local'),{dshHome:join(root,'独立宿主附件')})
  const saveTest = process.env.DSH_WORKSPACE_SAVE_HOST === hostRoot
  if (saveTest) {
    await mount(dsh('dsh-sandbox-policy'), {mode:'workspace-write',workspaceRoot:root})
    await mount(dsh('dsh-fs-sandbox'), {cwd:root})
    await mount(dsh('dsh-working-directory'), {defaultDirectory:root})
    await mount(dsh('dsh-working-directory-context'))
  }
  const attachments=ctx.get('attachments'), fixture=Object.create(null)
  for(const [i,name] of ['上传A','生成B','修图C'].entries())fixture[name]=await attachments.saveImage({data:tinyPng(90+i),mediaType:'image/png',name:name+'.png'})
  const reg=ctx.get('tools')
  for(const [name,label] of [['grok_imagine','生成B'],['grok_imagine_edit','修图C']]) reg.register({name,description:'隔离验收图像夹具，不访问网络',parameters:{type:'object',properties:{},additionalProperties:false},output:{schema:{type:'string'},render:(_,v)=>[{type:'image',attachment:fixture[v]}]},async execute(){return label}})
  class Sink extends LlmAdapter {
    async resolveModel(provider,id){return {provider,id,name:id,inputModalities:id==='grok-text'?['text']:['text','image']}}
    async *stream(r){
      const blocks=(r.messages||[]).flatMap(m=>m.content||[])
      seen.push({tools:r.tools.map(x=>x.name),text:blocks.filter(b=>b.type==='text').map(b=>b.text).join('\n'),images:blocks.filter(b=>b.type==='image'&&!b.offloaded).map(b=>b.attachment.attachmentId)})
      const next=commands.shift()
      if(next){const id='fixture-'+randomUUID(), args=JSON.stringify(next.args||{});yield {type:'block-start',index:0,blockType:'tool-call'};yield {type:'tool-call-delta',index:0,id,name:next.name,argumentsDelta:args};yield {type:'block-end',index:0,block:{type:'tool-call',id,name:next.name,arguments:args}};yield {type:'finish',reason:{kind:'tool-calls'}};return}
      yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text:'收到'};yield {type:'block-end',index:0,block:{type:'text',text:'收到'}};yield {type:'finish',reason:{kind:'stop'}}
    }
  }
  ctx.get('llm').registerAdapter(['fixture'],new Sink())
  let handler
  await mount({name:'fixture-web-server',provide:['webServer'],apply(scope){scope.provide('webServer',{register(route){assert.equal(route.path,TEST_API_PATH);handler=route.handler;return()=>{handler=undefined}}})}})
  await mount(isolatedPlugin(plugin, dependencies),{autoConsolidate:false})
  async function make(model='grok-vision',agentPreset=PRIVATE_PRESET){const h=await ctx.get('agents').create({sessionId:'session-'+randomUUID(),meta:{agentPreset,cwd:root},agentOptions:{provider:'fixture',model}});handles.push(h);return h.agent}
  async function send(agent,content,...planned){commands.push(...planned);const first=seen.length;agent.followup(createUserMessage({source:{kind:'user'},content}));await agent.whenIdle();const end=agent.session.snapshotEvents().filter(e=>e.type==='turn/end').at(-1)?.data?.reason;assert.equal(end?.kind,'completed',JSON.stringify(end));assert.equal(commands.length,0);return seen.slice(first)}
  const text=text=>({type:'text',text}), tool=(name,args={})=>({name,args})
  const original=await make();await send(original,[text('测试安排：周三，地点银杏书店，代号青柠47。'),{type:'image',attachment:fixture.上传A}],tool('grok_imagine'),tool('grok_imagine_edit'))
  if (saveTest) {
    const dir=join(root,'聊天留存')
    assert.ok(!existsSync(dir),'生图不自动复制到工作目录')
    const save=args=>tool('chat_workspace_save',args)
    const result=await send(original,[text('请保存这三张图并给我留言。')],save({text:'下次见！'}),
      save({attachmentId:'latest_upload'}),save({attachmentId:fixture.生成B.attachmentId}),save({attachmentId:'latest_generated'}))
    const saved=original.session.snapshotEvents().filter(e=>e.type==='tool/result').slice(-4)
    assert.ok(result[0].tools.includes('chat_workspace_save'))
    for(const item of saved)assert.equal(item.data.message.isError,false,JSON.stringify(item.data.message.content))
    assert.equal(readFileSync(join(dir,'留言',readdirSync(join(dir,'留言'))[0]),'utf8'),'下次见！')
    const copies=readdirSync(join(dir,'图片')).map(file=>readFileSync(join(dir,'图片',file)))
    assert.equal(copies.length,3)
    for(const ref of Object.values(fixture)) {
      const stored=await attachments.readImage(ref)
      assert.ok(copies.some(copy=>copy.equals(stored.data)))
    }
    const other=await make()
    await send(other,[text('不允许跨会话复制。')],save({attachmentId:fixture.生成B.attachmentId}))
    assert.equal(other.session.snapshotEvents().findLast(e=>e.type==='tool/result').data.message.isError,true)
    assert.equal(readdirSync(join(dir,'图片')).length,3)
  }
  const {current}=mockApi(()=>handler)
  const desk=async payload=>{const {status,body}=await current({family:'grok',...payload});assert.equal(status,200,JSON.stringify(body));return body}
  const images=(await desk({op:'image_list'})).items
  assert.deepEqual(images.map(x=>[x.origin,x.imageId]),[['user',fixture.上传A.attachmentId],['generated',fixture.生成B.attachmentId],['edited',fixture.修图C.attachmentId]])
  const first=(await desk({op:'archive_list'})).items.find(x=>x.sessionId===original.id && x.id===images[0].turnId);assert.ok(first)
  for(const entry of images){const data=await desk({op:'image_read',turnId:first.id,imageId:entry.imageId});assert.deepEqual(Buffer.from(data.data,'base64'),Buffer.from((await attachments.readImage(Object.values(fixture).find(v=>v.attachmentId===entry.imageId))).data))}
  const card=kb.upsertCard('grok',{slug:'meeting',title:'例会',summary:'错误安排周三',content:'错误安排周三',sourceTurnIds:[first.id]})
  kb.applyConsolidationBatch('grok',{overview:'旧目录验收词：周三'})
  const same=await make();const beforeEdit=await send(same,[text('读取日程目录，不调用工具。')]);assert.match(beforeEdit[0].text,/旧目录验收词：周三/)
  kb.upsertCard('grok',{slug:card.slug,title:'例会',summary:'新安排周五',content:'新安排周五'},{manual:true,expectedCardUid:card.cardUid,expectedRevision:card.revision})
  const afterCard=await send(same,[text('再看日程目录。')]);assert.doesNotMatch(afterCard[0].text,/旧目录验收词|错误安排周三/);assert.match(afterCard[0].text,/新安排周五/)
  const cleared=await desk({op:'clear_overview'});assert.ok(cleared.overviewCleared);const rebuilt=await desk({op:'rebuild_overview'});assert.match(rebuilt.overview,/新安排周五/)
  const edited=await desk({op:'archive_edit',turnId:first.id,expectedVersion:first.contentVersion,userText:'测试安排：周五，地点银杏书店。'});assert.equal(edited.turn.edited,true)
  assert.equal((await desk({op:'archive_list',query:'青柠47'})).items.length,0)
  const retained=await send(await make(),[text('回查更正后的归档。')],tool('chat_kb_search',{turn_id:first.id}));assert.match(retained.at(-1).text,/周五，地点银杏书店/);assert.doesNotMatch(retained.at(-1).text,/青柠47|错误安排周三|旧目录验收词/)
  const lookup=await make();const meta=await send(lookup,[text('按文件名查生成B，只查条目。')],tool('chat_kb_search',{scope:'images',query:'生成B'}));assert.equal(meta.length,2);assert.deepEqual(meta.flatMap(x=>x.images),[]);assert.match(meta.at(-1).text,/生成B\.png/)
  const select={turn_id:first.id,image_id:fixture.生成B.attachmentId,read_image:true}
  const viewed=await send(await make(),[text('请看选中的图片。')],tool('chat_kb_search',select));assert.equal(viewed.length,2);assert.deepEqual(viewed[0].images,[]);assert.deepEqual(viewed[1].images,[fixture.生成B.attachmentId]);assert.doesNotMatch(viewed[1].text,/青柠47/)
  const noVision=await send(await make('grok-text'),[text('请找选中的图。')],tool('chat_kb_search',select));assert.deepEqual(noVision.flatMap(x=>x.images),[]);assert.match(noVision.at(-1).text,/未读取或发送原图/)
  const forget=await desk({op:'archive_delete',turnId:first.id,expectedVersion:edited.turn.contentVersion});assert.equal(forget.turn,null)
  const replay=plugin.extractCompletedTurn(original.session,1);assert.equal(kb.recordTurn({...replay,family:'grok',sessionId:original.id,turnNumber:1}),null)
  assert.equal((await desk({op:'image_list'})).items.length,0,'reading through the tool must not re-import a picture')
  const after=await send(await make(),[text('查旧归档轮次。')],tool('chat_kb_search',{turn_id:first.id}));assert.deepEqual(after.flatMap(x=>x.images),[]);assert.ok(after.every(x=>!x.text.includes('青柠47')&&!x.text.includes('银杏书店')))
  assert.ok(original.session.snapshotEvents().some(e=>JSON.stringify(e).includes('青柠47')),'the original DSH chat was not edited')
  const standard=await make('gpt-fixture','standard');const control=await send(standard,[text('标准模式对照')]);assert.ok(!control[0].tools.includes('chat_kb_search'));assert.equal(kb.listArchive('gpt').items.length,0)
  const official=await make('gpt-fixture','chat');const officialControl=await send(official,[text('官方标识 chat 对照')]);assert.ok(!officialControl[0].tools.includes('chat_kb_search'));assert.equal(kb.listArchive('gpt').items.length,0)
  t.diagnostic(JSON.stringify({electron:process.versions.electron,requests:seen.length,origins:images.map(v=>v.origin),sameSessionStaleDigestRemoved:true,retainedArchiveTextConfirmed:true,explicitVisualRefs:viewed[1].images.length,metadataVisualRefs:meta.flatMap(v=>v.images).length,afterForgetVisualRefs:after.flatMap(v=>v.images).length,transport:'installed AgentLoop → local recording LLM adapter; no network'}))
})
