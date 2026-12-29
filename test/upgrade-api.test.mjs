import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { applyWithDependencies } from '../src/index.js'
import { ChatKnowledgeBaseManager } from '../src/kb-store.js'
import { openStorage } from '../src/storage.js'
import { hostDependencies, initializeDataDir, makeTemp, mockApi, storageIdentity, TEST_API_PATH } from './host-fixture.mjs'

function fixture(t) {
  const root = makeTemp('dsh-030-api-')
  const home = join(root, 'home')
  const dependencies = hostDependencies(home)
  let endpoint, stop
  function close() { stop?.(); stop = endpoint = undefined }
  t.after(() => {
    try { close() } finally { rmSync(root, { recursive: true, force: true }) }
  })
  function boot(config = {}) {
    assert.equal(stop, undefined)
    stop = applyWithDependencies({
      get: () => undefined,
      on: () => () => {},
      effect: fn => fn(),
      inject(keys, cb) {
        if (keys.includes('webServer')) cb({ effect: fn => fn(), webServer: {
          register(route) {
            assert.equal(route.path, TEST_API_PATH)
            endpoint = route.handler
            return () => { endpoint = undefined }
          },
        } })
      },
    }, { autoConsolidate: false, ...config }, dependencies)
  }
  const { raw, current } = mockApi(() => endpoint)
  const request = async (op, payload = {}, origin) => {
    const { status, body } = await current({ op, family: 'grok', ...payload }, origin)
    return { status, ...body }
  }
  return { root, home, boot, close, request, raw }
}

const makeTarget = dataDir => ({ dataDir, mediaDir: null, personaDir: null, wikiDir: null })

// Synthetic legacy layout only. Never load a historical build or use its initializer.
function makeUnmarkedLibrary(root) {
  const family = join(root, 'grok')
  mkdirSync(family, { recursive: true })
  const dbPath = join(family, 'kb.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec("CREATE TABLE legacy_fixture (body TEXT NOT NULL); INSERT INTO legacy_fixture VALUES ('旧库哨兵')")
  } finally { db.close() }
  const settings = join(root, 'settings.json')
  writeFileSync(settings, JSON.stringify({ familyPersonas: { grok: '绝不导入的人设' } }))
  const bytes = [readFileSync(dbPath), readFileSync(settings)]
  const entries = readdirSync(root, { recursive: true }).sort()
  return () => {
    assert.deepEqual([readFileSync(dbPath), readFileSync(settings)], bytes)
    assert.deepEqual(readdirSync(root, { recursive: true }).sort(), entries)
  }
}

test('NEW-01：新装只初始化私有默认库，旧配置与路径不生效，无标识 SQLite 不可接入', async t => {
  const { root, home, boot, request, raw } = fixture(t)
  const fromConfig = join(root, '旧配置路径')
  const fromEnv = join(root, '旧环境路径')
  const oldDefault = join(home, '.mnemon', 'chat-kb')
  const checkUntouched = [fromConfig, fromEnv, oldDefault].map(makeUnmarkedLibrary)
  const oldEnv = process.env.DSH_CHAT_MODE_DATA_DIR
  process.env.DSH_CHAT_MODE_DATA_DIR = fromEnv
  try {
    boot({ dataDir: fromConfig, defaultPersona: '忽略根级旧人设', familyPersonas: { grok: '忽略旧家族人设' } })
    const snap = await request('state', { model: 'grok-test' })
    assert.equal(snap.status, 200)
    const profile = join(home, '.dsh-chat-mode', 'profiles', 'test')
    const expected = join(profile, 'data')
    const { dataDir, mediaDir, personaDir, wikiDir } = snap.storage.active
    assert.deepEqual({ dataDir, mediaDir, personaDir, wikiDir }, makeTarget(expected))
    assert.ok(storageIdentity(snap).libraryId)
    assert.equal(snap.storage.pending, null)
    assert.ok(existsSync(join(expected, 'library.json')))
    assert.ok(existsSync(join(profile, 'storage.json')))
    assert.equal(snap.activeFamily, 'grok')
    assert.equal(snap.settings.familyPersonas, undefined)
    assert.equal(snap.settings.defaultPersona, undefined)
    const rejectedUnguarded = await raw({ op: 'persona_save', family: 'grok', text: '旧窗口无库标识', expectedRevision: 'default' })
    assert.equal(rejectedUnguarded.status, 409)
    assert.equal((await request('persona_get')).persona.isDefault, true)
    assert.equal((await request('archive_list')).items.length, 0)
    assert.equal(existsSync(join(expected, 'grok', 'kb.sqlite')), false, 'fresh install does not create an empty family DB')
    for (const dataDir of [fromConfig, fromEnv, oldDefault]) {
      const check = await request('storage_check', { target: makeTarget(dataDir) })
      assert.equal(check.status, 400)
      assert.equal(check.ok, false)
    }
    assert.equal((await request('state')).storage.pending, null)
    checkUntouched.forEach(check => check())
    const target = makeTarget(join(root, '没有检查令牌的目标'))
    assert.equal((await request('storage_plan', { target, operation: 'move', confirmed: true })).status, 409)
    assert.equal(existsSync(target.dataDir), false)
  } finally {
    if (oldEnv === undefined) delete process.env.DSH_CHAT_MODE_DATA_DIR
    else process.env.DSH_CHAT_MODE_DATA_DIR = oldEnv
  }
})

test('DIR-01：0.3.0 同库换址只在冷启动生效，保留档案、修订、人设与保存计划后的写入', async t => {
  const { root, home, boot, close, request, raw } = fixture(t)
  const target = makeTarget(join(root, '新位置 中文 空格'))
  let card, keep, keepCard, first
  const dataDir = initializeDataDir(openStorage, home, dir => {
    const kb = new ChatKnowledgeBaseManager(dir)
    try {
      first = kb.recordTurn({ family: 'grok', sessionId: 'move-a', turnNumber: 1, userText: '合成会议时间周三，留存银杏书店，忘记琥珀-37', assistantText: '测试答复' })
      keep = kb.recordTurn({ family: 'gpt', sessionId: 'move-b', turnNumber: 1, userText: '独立家族的保留内容', assistantText: '对照' })
      card = kb.upsertCard('grok', { slug: 'date', title: '例会', summary: '周三', content: '例会在周三', sourceTurnIds: [first.id], tags: ['会议'], category: 'event' })
      keepCard = kb.upsertCard('gpt', { slug: 'keep', title: '独立家族卡片', content: '应随库保留', sourceTurnIds: [keep.id] })
      return ['grok', 'gpt']
    } finally { kb.closeAll() }
  })

  boot()
  const snap = await request('state', { model: 'grok-test' })
  assert.equal(snap.activeFamily, 'grok')
  assert.equal(snap.settings.familyPersonas, undefined)
  assert.equal(snap.settings.defaultPersona, undefined)
  const detail = await request('desk_family')
  assert.equal(detail.rootPath, dataDir)
  assert.equal(detail.cards[0].cardUid, card.cardUid)
  assert.ok(!Object.hasOwn(detail.cards[0], 'content'))
  assert.equal(detail.persona.exists, false)
  assert.equal(detail.persona.isDefault, true)
  assert.equal(detail.persona.revision, 'default')
  const personaText = '你是 Grok（{{model}}），来自换址后的 grok/persona.md。'
  const savedPersona = await request('persona_save', { text: personaText, expectedRevision: 'default' })
  assert.equal(savedPersona.status, 200)
  assert.equal(savedPersona.persona.exists, true)
  assert.equal((await request('persona_save', { text: '旧版本冲突', expectedRevision: 'default' })).status, 409)
  const exact = await request('archive_get', { turnId: first.id })
  assert.equal(exact.turn.affectedCards, 1)
  assert.equal(exact.turn.edited, false)
  const updated = await request('upsert_card', { expectedCardUid: card.cardUid, expectedRevision: card.revision, card: { slug: 'date', title: '更正', summary: '周五', content: '例会改为周五' } })
  assert.equal(updated.status, 200)
  assert.deepEqual(updated.card.sourceTurnIds, [first.id])
  assert.deepEqual(updated.card.tags, ['会议'])
  assert.equal(updated.card.category, card.category)
  assert.equal((await request('clear_overview')).overviewCleared, true)
  assert.match((await request('rebuild_overview')).overview, /周五/)
  const policy = await request('save_policy', { policy: { digestMaxChars: 2600 } })
  assert.equal(policy.status, 200)
  assert.equal(policy.settings.digestMaxChars, 2600)
  const denied = await request('archive_delete', { turnId: first.id, expectedVersion: exact.turn.contentVersion }, 'https://example.invalid')
  assert.equal(denied.status, 403)

  const plan = async () => {
    const checked = await request('storage_check', { target })
    assert.equal(checked.status, 200)
    assert.equal(checked.ok, true)
    assert.ok(checked.check.token)
    assert.ok(checked.check.operations.includes('move'))
    assert.equal(existsSync(target.dataDir), false, 'checking does not create target')
    const planned = await request('storage_plan', { target, operation: 'move', token: checked.check.token, confirmed: true })
    assert.equal(planned.status, 200)
    assert.equal(planned.storage.active.dataDir, dataDir)
    assert.equal(planned.storage.pending.target.dataDir, target.dataDir)
    return planned
  }
  const checkedBeforeCancel = await plan()
  const conflict = await raw({ op: 'storage_cancel', ...storageIdentity(snap) })
  assert.equal(conflict.status, 409, 'a second window with the pre-plan revision cannot cancel it')
  const cancelled = await request('storage_cancel')
  assert.equal(cancelled.status, 200)
  assert.equal(cancelled.storage.pending, null)
  assert.equal(cancelled.storage.active.dataDir, dataDir)
  assert.equal(existsSync(target.dataDir), false)
  const planned = await plan()
  assert.ok(planned.storage.revision > checkedBeforeCancel.storage.revision)

  const longText = '合成会议时间周五，留存银杏书店。' + '长对话。'.repeat(16000)
  const edit = await request('archive_edit', { turnId: first.id, expectedVersion: exact.turn.contentVersion, userText: longText })
  assert.equal(edit.status, 200)
  assert.equal(edit.turn.edited, true)
  assert.equal(edit.turn.userText, longText)
  assert.equal((await request('archive_edit', { turnId: first.id, expectedVersion: exact.turn.contentVersion, userText: '过期编辑' })).status, 409)
  assert.equal((await request('archive_list', { query: '琥珀-37' })).items.length, 0)
  assert.equal((await request('archive_list', { query: '银杏书店' })).items.length, 1)
  assert.equal((await request('desk_family')).rootPath, dataDir)
  assert.equal(existsSync(target.dataDir), false, 'saving a plan does not move live writes')

  close()
  boot()
  const moved = await request('state')
  assert.equal(moved.storage.active.dataDir, target.dataDir)
  assert.equal(moved.storage.active.libraryId, snap.storage.active.libraryId)
  assert.equal(moved.storage.pending, null)
  assert.equal(moved.settings.digestMaxChars, 2600)
  assert.ok(moved.storage.revision > planned.storage.revision)
  const stale = await raw({ op: 'persona_save', family: 'grok', text: '过期窗口写入', expectedRevision: savedPersona.persona.revision, ...storageIdentity(planned) })
  assert.equal(stale.status, 409)
  assert.equal((await request('persona_get')).persona.text, personaText)
  assert.equal((await request('archive_get', { turnId: first.id })).turn.userText, longText, 'edits committed after planning migrate too')
  assert.ok(!(await request('desk_family')).cards.some(item => item.cardUid === card.cardUid), 'editing the only source withdraws its derived card')
  assert.equal((await request('desk_family', { family: 'gpt' })).cards[0].cardUid, keepCard.cardUid)
  assert.equal((await request('archive_get', { family: 'gpt', turnId: keep.id })).turn.userText, '独立家族的保留内容')
  assert.equal((await request('archive_delete', { turnId: first.id, expectedVersion: edit.turn.contentVersion })).status, 200)
  assert.equal((await request('persona_save', { text: '只写新目录的人设', expectedRevision: savedPersona.persona.revision })).status, 200)
  const freshCard = await request('upsert_card', { family: 'qwen', card: { title: '换址后创建的卡片', content: '只写到新库' } })
  assert.equal(freshCard.status, 200)
  assert.equal(existsSync(join(dataDir, 'qwen', 'kb.sqlite')), false)
  assert.ok(existsSync(join(target.dataDir, 'qwen', 'kb.sqlite')))
  assert.equal(readFileSync(join(dataDir, 'grok', 'persona.md'), 'utf8').trim(), personaText)
  assert.equal(readFileSync(join(target.dataDir, 'grok', 'persona.md'), 'utf8').trim(), '只写新目录的人设')
  assert.ok(existsSync(join(dataDir, 'grok', 'kb.sqlite')), 'source remains a retained copy')

  close()
  boot()
  assert.equal((await request('state')).storage.active.dataDir, target.dataDir)
  assert.equal((await request('persona_get')).persona.text, '只写新目录的人设')
  assert.equal((await request('archive_get', { turnId: first.id })).status, 404)
  assert.equal((await request('archive_list')).items.length, 0)
  assert.equal((await request('archive_get', { family: 'gpt', turnId: keep.id })).turn.userText, '独立家族的保留内容')
  await request('image_list', { family: 'never-used' })
  assert.equal(existsSync(join(target.dataDir, 'never-used')), false)
})
