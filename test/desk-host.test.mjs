import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { extractCompletedTurn } from '../src/index.js'

const ref = (c, name) => ({ attachmentId:`sha256:${c.repeat(64)}`, name, mediaType:'image/png', width:3, height:2, bytes:80 })
const image = a => ({type:'image', attachment:a})
const call = (id, name, args={}) => ({type:'tool-call', id, name, arguments:JSON.stringify(args)})
const assistant = (model, content) => ({type:'assistant/message',data:{message:{role:'assistant',source:{provider:'fixture',model},content}}})
const result = (id, content, isError=false) => ({type:'tool/result',data:{message:{role:'tool',toolCallId:id,isError,content}}})

test('integrated archive attributes structured upload/generation/edit results to the originating step only', () => {
  const a=ref('a','原图.png'),b=ref('b','生成.png'),c=ref('c','修图.png'),d=ref('d','不应入库.png')
  const events=[{type:'user/message',data:{role:'user',source:{kind:'user'},content:[{type:'text',text:'画一张图。'},image(a)]}},
    assistant('gpt-sol',[call('make','grok_imagine')]),
    assistant('grok-test',[call('edit','codex_image_generate',{referenceImages:[{attachmentId:a.attachmentId}]}), call('failure','grok_imagine'),call('lookup','chat_kb_search')]),
    result('make',[image(b)]), result('edit',[image(c)]), result('failure',[image(d)],true), result('lookup',[image(d)]),
    result('make',[{type:'text',text:'https://example.invalid/unrelated.png'}]),{type:'turn/end',data:{turn:1,reason:{kind:'completed'}}}]
  const out=extractCompletedTurn({events},1,events.at(-1).data)
  const sources=seg=>seg.attachments.map(x=>[x.origin,x.ref?.attachmentId])
  assert.deepEqual(sources(out.familySegments.find(f=>f.family==='gpt')),[['user',a.attachmentId],['generated',b.attachmentId]])
  assert.deepEqual(sources(out.familySegments.find(f=>f.family==='grok')),[['user',a.attachmentId],['edited',c.attachmentId]])
})

test('native open-folder uses only the effective store root or its existing family, not arbitrary client input',async()=>{
  const { handleDeskRequest }=await import('../src/memory-desk.js')
  const root=mkdtempSync(join(tmpdir(),'dsh-desk-目录 测试-'));mkdirSync(join(root,'gpt'))
  const kb={dataRoot:root,familyDir:f=>join(root,f)},calls=[]
  const controller={canOpen:()=>true,open:async(request,signal)=>{assert.equal(signal.aborted,false);calls.push(request);return{opened:true}}}
  const invoke=(body,host=controller)=>handleDeskRequest({kb,media:{},getController:()=>host},{op:'open_folder',...body})
  try {
    assert.equal((await invoke({})).path,root)
    assert.equal((await invoke({family:'gpt'})).opened,true)
    assert.deepEqual(calls,[{path:root},{path:join(root,'gpt')}])
    assert.equal((await invoke({family:'grok'})).opened,false)
    assert.equal((await invoke({},{})).opened,false)
    await assert.rejects(invoke({family:'../other'}),/家族/)
    await assert.rejects(invoke({path:tmpdir()}),/路径/)
    await assert.rejects(invoke({kind:'arbitrary'}),/目录种类/)
    assert.equal(calls.length,2)
  }finally{rmSync(root,{recursive:true,force:true})}
})

test('打开分盘根和家族目录只使用已生效的布局，且不会打开离线镜像', async t => {
  const { handleDeskRequest } = await import('../src/memory-desk.js')
  const root = mkdtempSync(join(tmpdir(), 'dsh-desk-分盘 目录-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const calls = [], checks = []
  const layout = {
    dataDir: join(root, '数据库'), mediaDir: join(root, '独立图片'), personaDir: null, wikiDir: join(root, '独立镜像'),
    assertAvailable(kind, family) {
      checks.push([kind, family])
      if (kind === 'wikiDir') throw new Error('镜像盘离线')
    },
  }
  const family = 'gpt'
  for (const kind of ['dataDir', 'mediaDir', 'wikiDir']) mkdirSync(join(layout[kind], family), { recursive: true })
  const controller = {
    canOpen: () => true,
    async open({ path }) { calls.push(path); return { opened: true } },
  }
  const kb = { dataRoot: layout.dataDir, layout }
  const invoke = body => handleDeskRequest({ kb, media: {}, getController: () => controller }, { op: 'open_folder', ...body })
  assert.equal((await invoke({ kind: 'mediaDir' })).path, layout.mediaDir)
  assert.equal((await invoke({ kind: 'mediaDir', family })).path, join(layout.mediaDir, family))
  assert.equal((await invoke({ kind: 'personaDir', family })).path, join(layout.dataDir, family))
  assert.equal((await invoke({ kind: 'personaDir' })).path, layout.dataDir)
  assert.deepEqual(calls, [layout.mediaDir, join(layout.mediaDir, family), join(layout.dataDir, family), layout.dataDir])
  const blocked = await invoke({ kind: 'wikiDir', family })
  assert.equal(blocked.opened, false)
  assert.equal(blocked.path, join(layout.wikiDir, family))
  assert.match(blocked.message, /镜像盘离线/)
  assert.deepEqual(checks.at(-1), ['wikiDir', family])
  assert.equal(calls.length, 4)
})
