import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { ChatKnowledgeBaseManager } from '../src/kb-store.js'
import { handleDeskRequest } from '../src/memory-desk.js'
import {
  agyAgentNameOf, buildAgyAgentMarkdown, familyPersonaPath, readFamilyPersona, resetFamilyPersona,
  resolveAgyAgentsRoot, resolveEffectivePersona, saveFamilyPersona, syncAgyAgentFile,
} from '../src/persona.js'
import { familyPaths, openStorage } from '../src/storage.js'

function temporary() {
  return mkdtempSync(join(tmpdir(), '对话记忆 分盘-'))
}

function fixture(t) {
  const root = temporary()
  const kinds = ['dataDir', 'personaDir', 'mediaDir', 'wikiDir']
  const offline = new Set(), issues = [], checks = []
  const layout = {
    ...Object.fromEntries(kinds.map(kind => [kind, join(root, kind)])),
    profileKey: 'profile-one',
    assertAvailable(kind, family) {
      checks.push([kind, family])
      if (offline.has(kind)) throw new Error(`${kind} 离线`)
    },
    reportIssue(...args) { issues.push(args) },
  }
  for (const kind of kinds) mkdirSync(layout[kind])
  const kb = new ChatKnowledgeBaseManager(layout)
  t.after(() => { kb.closeAll(); rmSync(root, { recursive: true, force: true }) })
  return { root, layout, kb, offline, issues, checks }
}

function archive(kb, family, turnNumber = 1) {
  return kb.recordTurn({ family, turnNumber, sessionId: 'temporary-split', userText: '合成原话', assistantText: '合成答复' })
}

function card(kb, family, turnId) {
  return kb.upsertCard(family, { slug: 'sample', title: '卡片标题', summary: '摘要', content: '卡片正文', sourceTurnIds: [turnId] })
}

const desk = (kb, body) => handleDeskRequest({ kb, media: {} }, body)

test('四个目录使用同一计算方式；仅有人设的家族可浏览，空家族不创建数据库', async t => {
  const { kb, layout, checks } = fixture(t)
  assert.equal(kb.layout, layout)
  assert.equal(kb.dataRoot, layout.dataDir)
  const family = 'custom-persona'
  const paths = familyPaths(layout, family)
  assert.deepEqual(paths, Object.fromEntries(Object.keys(paths).map(kind => [kind, join(layout[kind], family)])))
  assert.deepEqual(familyPaths(layout.dataDir, family), {
    dataDir: join(layout.dataDir, family), personaDir: join(layout.dataDir, family),
    mediaDir: join(layout.dataDir, family, 'media'), wikiDir: join(layout.dataDir, family, 'wiki'),
  })
  assert.equal(kb.recordTurn({ family, turnNumber: 1, sessionId: 'temporary-split' }), null)
  const empty = await desk(kb, { op: 'desk_family', family })
  assert.equal(empty.persona.isDefault, true)
  assert.deepEqual(empty.cards, [])
  assert.deepEqual(kb.listArchive(family).items, [])
  assert.deepEqual(kb.search(family).turns, [])
  assert.equal(existsSync(paths.dataDir), false)
  assert.equal(existsSync(paths.personaDir), false)
  const { persona } = await desk(kb, { op: 'persona_save', family, text: '来自独立盘的 {{model}}' })
  assert.equal(persona.path, join(paths.personaDir, 'persona.md'))
  assert.match(readFileSync(persona.path, 'utf8'), /来自独立盘/)
  assert.equal(resolveEffectivePersona(layout, { family, model: '测试模型' }), '来自独立盘的 测试模型')
  const summary = kb.listFamilySummaries().find(row => row.family === family)
  assert.equal(summary.hasCustomPersona, true)
  assert.equal(summary.initialized, false)
  assert.deepEqual((await desk(kb, { op: 'desk_family', family })).paths, paths)
  assert.equal(existsSync(paths.dataDir), false)
  assert.ok(checks.some(([kind, id]) => kind === 'dataDir' && id === family))
  assert.ok(checks.some(([kind, id]) => kind === 'personaDir' && id === family))
  assert.equal(resetFamilyPersona(layout, family, { expectedRevision: persona.revision }).isDefault, true)
  assert.equal(kb.listFamilySummaries().some(row => row.family === family), false)
})

test('镜像写入、重建、删除及忘记走生效 wiki 目录，权限和 I/O 错误不回滚主库', t => {
  const { kb, layout, offline, issues } = fixture(t)
  const first = archive(kb, 'gpt')
  const second = archive(kb, 'deepseek')
  const a = card(kb, 'gpt', first.id)
  const paths = familyPaths(layout, 'gpt')
  const index = join(paths.wikiDir, 'INDEX.md')
  const mirror = join(paths.wikiDir, `${a.slug}.md`)
  assert.match(readFileSync(mirror, 'utf8'), /卡片正文/)
  kb.upsertCard('gpt', { ...a, content: '人工改写' })
  assert.match(readFileSync(mirror, 'utf8'), /人工改写/)
  assert.match(readFileSync(index, 'utf8'), /卡片标题/)
  assert.equal(existsSync(join(paths.dataDir, 'wiki')), false)
  assert.equal(kb.deleteCard('gpt', a.slug), true)
  assert.equal(existsSync(mirror), false)
  assert.doesNotMatch(readFileSync(index, 'utf8'), /卡片标题/)

  const blocked = familyPaths(layout, 'deepseek').wikiDir
  writeFileSync(blocked, '阻止建立目录的普通文件')
  const independent = card(kb, 'deepseek', second.id)
  assert.equal(kb.getCard('deepseek', independent.slug).content, '卡片正文')
  assert.ok(issues.some(([kind, message, family]) => kind === 'wikiDir' && /真实|实际/.test(message) && family === 'deepseek'))
  offline.add('wikiDir')
  card(kb, 'gpt', first.id)
  assert.equal(kb.clearOverview('gpt').overviewSuppressed, true)
  assert.equal(kb.changeArchiveTurn('gpt', first.id, { expectedVersion: 1, delete: true }).affectedCards, 1)
  assert.equal(kb.getArchiveTurn('gpt', first.id), null)
  assert.equal(archive(kb, 'gpt'), null, '忘记原话后的重放不会重新归档')
  assert.ok(issues.some(([kind, message, family]) => kind === 'wikiDir' && /离线/.test(message) && family === 'gpt'))
  assert.equal(existsSync(join(paths.dataDir, 'wiki')), false)
  assert.equal(readFileSync(blocked, 'utf8'), '阻止建立目录的普通文件')
})

test('人设盘故障不阻止卡片浏览，却不会以默认人设覆盖 AGY；读错任何文件都会报错', async t => {
  const { kb, layout, root, offline } = fixture(t)
  const family = 'gemini'
  card(kb, family, archive(kb, family).id)
  saveFamilyPersona(layout, family, '私有人设：{{model}}')
  const target = resolveAgyAgentsRoot({ agyAgentsDir: join(root, '隔离 AGY') })
  assert.equal(target.isSystemDefault, false)
  assert.deepEqual(resolveAgyAgentsRoot(), { path: join(homedir(), '.gemini', 'config', 'agents'), isSystemDefault: true })
  const name = agyAgentNameOf(family, layout.profileKey)
  assert.equal(name, 'local-chat-kb-profile-one-gemini')
  assert.throws(() => agyAgentNameOf(family, '../other'), /Profile/)
  assert.match(buildAgyAgentMarkdown(family, '测试人设', layout.profileKey), /excludeDefaultComponents: true\ntools: \[\]\ninheritMcp: true\nmainAgent: true\nsubagent: false\nhidden: true/)
  const old = join(target.path, 'dsh-chat-gemini', 'agent.md')
  mkdirSync(join(target.path, 'dsh-chat-gemini'), { recursive: true })
  writeFileSync(old, '旧版哨兵')
  const sync = (profileKey = layout.profileKey) => syncAgyAgentFile({ dataRoot: layout, profileKey, agyAgentsRoot: target.path, family, route: { model: 'Gemini 测试' } })
  const first = sync()
  assert.deepEqual(first, { synced: true, changed: true, agentName: name, path: join(target.path, name, 'agent.md'), warnings: [] })
  const prompt = readFileSync(first.path, 'utf8')
  assert.match(prompt, /私有人设：Gemini 测试/)
  assert.equal(sync().changed, false)
  assert.notEqual(sync('profile-two').path, first.path)
  assert.equal(readFileSync(old, 'utf8'), '旧版哨兵')

  offline.add('personaDir')
  const unavailable = await desk(kb, { op: 'desk_family', family })
  assert.equal(unavailable.persona, null)
  assert.match(unavailable.personaError, /离线/)
  assert.equal(unavailable.cards.length, 1)
  await assert.rejects(desk(kb, { op: 'persona_get', family }), /离线/)
  assert.equal(sync().synced, false)
  assert.match(sync().warnings[0], /离线/)
  assert.equal(readFileSync(first.path, 'utf8'), prompt)
  offline.delete('personaDir')

  writeFileSync(familyPersonaPath(layout, family), Buffer.from([0xff]))
  assert.throws(() => readFamilyPersona(layout, family), /UTF-8/i)
  assert.equal(sync().synced, false)
  assert.equal(readFileSync(first.path, 'utf8'), prompt)
  writeFileSync(familyPersonaPath(layout, family), '恢复测试人设')
  writeFileSync(first.path, Buffer.from([0xff]))
  const invalidTarget = sync()
  assert.equal(invalidTarget.synced, false)
  assert.match(invalidTarget.warnings[0], /UTF-8/i)
  assert.deepEqual(readFileSync(first.path), Buffer.from([0xff]))
})

test('生产布局不会补写无格式标识的数据库；登记过的库丢失后不会被重建', t => {
  const { kb, layout } = fixture(t)
  const other = familyPaths(layout, 'grok').dataDir
  mkdirSync(other)
  const dbPath = join(other, 'kb.sqlite')
  const old = new DatabaseSync(dbPath)
  old.exec('CREATE TABLE turns (id INTEGER PRIMARY KEY)')
  old.close()
  assert.throws(() => kb.listArchive('grok'), /数据库格式不是本版/)
  const unmodified = new DatabaseSync(dbPath, { readOnly: true })
  try {
    assert.equal(unmodified.prepare('PRAGMA user_version').get().user_version, 0)
    assert.equal(unmodified.prepare('PRAGMA table_info(turns)').all().length, 1)
    assert.equal(unmodified.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type='table'").get().n, 1)
  } finally { unmodified.close() }

  const home = temporary()
  const store = openStorage({ home, profileKey: 'test-profile', driveCheck: () => {} })
  let active = new ChatKnowledgeBaseManager(store.layout)
  t.after(() => { active.closeAll(); store.close(); rmSync(home, { recursive: true, force: true }) })
  assert.equal(store.healthy, true, store.snapshot().issues.join('\n'))
  assert.equal(active.listFamilySummaries().every(row => !row.initialized), true)
  const path = join(familyPaths(store.layout, 'gpt').dataDir, 'kb.sqlite')
  assert.equal(existsSync(path), false)
  archive(active, 'gpt')
  assert.equal(active.openFamily('gpt').db.prepare('PRAGMA user_version').get().user_version, 1)
  assert.deepEqual(JSON.parse(readFileSync(join(store.layout.dataDir, 'library.json'), 'utf8')).databases, ['gpt'])
  active.closeAll()
  rmSync(path)
  active = new ChatKnowledgeBaseManager(store.layout)
  assert.throws(() => archive(active, 'gpt'), /家族数据库丢失/)
  assert.equal(existsSync(path), false)
})
