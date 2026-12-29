import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, parse } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

const src = process.env.DSH_DESK_TEST_PLUGIN ? pathToFileURL(join(process.env.DSH_DESK_TEST_PLUGIN, 'src') + '/') : new URL('../src/', import.meta.url)
const mod = name => import(new URL(name + '.js', src))
const { openStorage, familyPaths } = await mod('storage')
const { ChatKnowledgeBaseManager } = await mod('kb-store')
const { ChatMediaStore } = await mod('media-store')
const { saveFamilyPersona, readFamilyPersona, syncAgyAgentFile } = await mod('persona')
const { SettingsStore } = await mod('config')
const data = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/WZkAAAAASUVORK5CYII=', 'base64')
const hash = createHash('sha256').update(data).digest('hex')
const ref = { attachmentId: 'sha256:' + hash, bytes: data.length, mediaType: 'image/png', width: 1, height: 1 }
const picture = { type: 'image', ref, origin: 'user' }
const read = p => JSON.parse(readFileSync(p, 'utf8'))
const paths = dataDir => ({ dataDir, mediaDir: null, personaDir: null, wikiDir: null })
function token(s) { return { libraryId: s.active?.libraryId ?? null, storageRevision: s.snapshot().revision } }
function plan(s, target, operation = 'move') {
  const identity = token(s)
  const checked = s.check({ ...identity, target })
  assert.ok(checked.operations.includes(operation), JSON.stringify(checked))
  s.update({ op: 'storage_plan', ...identity, target, token: checked.token, operation, confirmed: true, confirmEmpty: true, confirmTools: true })
  return checked
}
function fixture(t) {
  const roots = [], resources = []
  function temp(parent = tmpdir()) {
    const path = mkdtempSync(join(realpathSync(parent), 'local-chat-kb-测试 '))
    roots.push(path)
    return path
  }
  const root = temp(), home = join(root, 'home'), profileKey = 'test'
  const settings = join(home, '.dsh-chat-mode', 'profiles', profileKey, 'storage.json')
  const start = (options = {}) => {
    const s = openStorage({ home, profileKey, driveCheck() {}, ...options })
    resources.push(() => s.close())
    return s
  }
  const manager = s => {
    const kb = new ChatKnowledgeBaseManager(s.layout)
    resources.push(() => kb.closeAll())
    return kb
  }
  t.after(() => {
    for (const close of resources.reverse()) close()
    for (const path of roots) {
      assert.equal(realpathSync(path), path)
      assert.match(basename(path), /^local-chat-kb-测试 /)
      rmSync(path, { recursive: true, force: true })
    }
  })
  return { root, home, start, settings, manager, temp }
}
function record(kb, n, family = 'gpt', attachments = []) {
  return kb.recordTurn({ family, sessionId: 'session-' + family, turnNumber: n, userText: `第 ${n} 轮内容`, assistantText: '完成', attachments })
}
async function seed(f, s) {
  const kb = f.manager(s)
  const first = record(kb, 1, 'gpt', [picture])
  record(kb, 2, 'gpt', [picture]); record(kb, 3); record(kb, 1, 'deepseek')
  kb.changeArchiveTurn('gpt', first.id, { expectedVersion: 1, userText: '手动改写' })
  kb.changeArchiveTurn('gpt', 3, { expectedVersion: 1, delete: true })
  const card = kb.upsertCard('gpt', { slug: 'trip', title: '旅行', content: '起点' }, { manual: true })
  kb.upsertCard('gpt', { slug: 'trip', title: '旅行', content: '终点' }, { manual: true, expectedCardUid: card.cardUid, expectedRevision: card.revision, throwOnConflict: true })
  kb.openFamily('gpt').db.exec('UPDATE turns SET consolidated_offset = 2 WHERE id=2')
  kb.setMeta('gpt', 'status-test', '整理进行中')
  saveFamilyPersona(s.layout, 'custom-only', '仅人设，不开数据库')
  saveFamilyPersona(s.layout, 'gpt', '专属人设')
  const media = new ChatMediaStore({ kb, getAttachments: () => ({ readImage: async () => ({ data, ref }) }) })
  await media.captureTurn('gpt', first.id)
  assert.deepEqual(readFileSync(join(familyPaths(s.layout, 'gpt').mediaDir, hash + '.png')), data)
  return kb
}

test('MOVE-01：两家族、未合并 WAL、改写、遗忘、整理进度、历史和同图多轮引用保持一致', async t => {
  const f = fixture(t), s = f.start(), kb = await seed(f, s)
  const source = s.active.dataDir
  const parent = process.env.DSH_TEST_SECOND_VOLUME ? f.temp(process.env.DSH_TEST_SECOND_VOLUME) : f.root
  if (process.env.DSH_TEST_SECOND_VOLUME) {
    const volume = path => process.platform === 'win32' ? parse(path).root.toLowerCase() : statSync(path).dev
    assert.notEqual(volume(parent), volume(f.root))
  }
  const target = paths(join(parent, '含中文 新库'))
  const fromDb = join(source, 'gpt', 'kb.sqlite')
  const preview = plan(s, target)
  assert.deepEqual(preview.families, ['custom-only', 'deepseek', 'gpt'])
  assert.ok(preview.bytes > data.length)
  assert.equal(existsSync(target.dataDir), false)
  record(kb, 4, 'gpt', [{ ...picture, ref: { ...ref, attachmentId: 'sha256:' + 'f'.repeat(64) } }])
  const history = kb.listCardHistory('gpt')
  assert.ok(history.length > 0)
  kb.closeAll(); s.close()
  // Leave committed WAL frames behind just as abrupt process exit would. Never copy a user's database.
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `import { DatabaseSync } from 'node:sqlite'; const db = new DatabaseSync(process.argv[1]); db.exec("PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;UPDATE meta SET value='最后一帧' WHERE key='status-test'"); process.exit(0)`, fromDb], { encoding: 'utf8', timeout: 15000 })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(statSync(fromDb + '-wal').size > 0)
  const next = f.start()
  assert.equal(next.active.dataDir, target.dataDir, JSON.stringify(next.snapshot()))
  assert.equal(next.active.libraryId, s.active.libraryId)
  assert.equal(next.snapshot().pending, null)
  assert.match(next.snapshot().lastResult.message, /缺失图片 1 张/)
  const restored = f.manager(next)
  assert.equal(restored.getArchiveTurn('gpt', 1).userText, '手动改写')
  assert.equal(restored.getArchiveTurn('gpt', 2).attachments[0].ref.attachmentId, ref.attachmentId)
  assert.equal(restored.getArchiveTurn('gpt', 3), null)
  assert.equal(restored.getArchiveTurn('gpt', 4).userText, '第 4 轮内容')
  assert.equal(restored.getMeta('gpt', 'status-test'), '最后一帧')
  assert.equal(restored.openFamily('gpt').db.prepare('SELECT consolidated_offset AS n FROM turns WHERE id=2').get().n, 2)
  assert.equal(restored.openFamily('gpt').db.prepare('SELECT COUNT(*) AS n FROM forgotten_turns').get().n, 1)
  assert.deepEqual(restored.listCardHistory('gpt'), history)
  assert.equal(restored.getArchiveTurn('deepseek', 1).userText, '第 1 轮内容')
  assert.equal(readFamilyPersona(next.layout, 'custom-only').text, '仅人设，不开数据库')
  assert.equal(existsSync(join(target.dataDir, 'custom-only', 'kb.sqlite')), false)
  assert.deepEqual(readFileSync(join(target.dataDir, 'gpt', 'media', hash + '.png')), data)
  assert.equal(existsSync(join(target.dataDir, 'settings.lock')), false)
  record(restored, 5); restored.closeAll(); next.close()
  const old = new DatabaseSync(fromDb, { readOnly: true })
  try { assert.equal(old.prepare('SELECT max(turn_number) AS n FROM turns').get().n, 4) } finally { old.close() }
  assert.equal(f.start().active.dataDir, target.dataDir)
})

test('DIR-02 / ERR-01：分盘、离线不回落、保留副本冲突、逐项恢复跟随', async t => {
  const f = fixture(t), s = f.start(), kb = await seed(f, s)
  const initial = paths(s.active.dataDir)
  const split = { ...initial, mediaDir: join(f.root, '图片'), wikiDir: join(f.root, '卡片'), personaDir: join(f.root, '人设') }
  const dbPath = join(initial.dataDir, 'gpt', 'kb.sqlite')
  kb.closeAll()
  const before = statSync(dbPath).ino
  assert.deepEqual(plan(s, split).operations, ['move']); s.close()
  let current = f.start()
  assert.equal(current.active.mediaDir, split.mediaDir, JSON.stringify(current.snapshot()))
  assert.equal(statSync(dbPath).ino, before)
  const manager = f.manager(current)
  assert.ok(manager.listFamilySummaries().some(item => item.family === 'custom-only'))
  assert.ok(existsSync(join(split.wikiDir, 'gpt', 'trip.md')))
  assert.deepEqual(readFileSync(join(split.mediaDir, 'gpt', hash + '.png')), data)
  const agy = { dataRoot: current.layout, agyAgentsRoot: join(f.root, 'agents'), family: 'gpt' }
  const mirror = syncAgyAgentFile(agy)
  assert.ok(mirror.synced)
  const originalAgent = readFileSync(mirror.path)
  for (const kind of ['mediaDir', 'personaDir', 'wikiDir']) {
    // Windows prevents renaming a root with a live SQLite lease. Removing its ownership
    // marker simulates a replaced/unmounted volume without forcing an unsafe handle close.
    const marker = join(split[kind], 'library.json')
    const off = marker + '-off'
    renameSync(marker, off)
    assert.throws(() => current.assertAvailable(kind, 'gpt'))
    assert.equal(current.healthy, true)
    if (kind === 'personaDir') {
      assert.throws(() => readFamilyPersona(current.layout, 'gpt'))
      assert.equal(syncAgyAgentFile(agy).synced, false)
      assert.deepEqual(readFileSync(mirror.path), originalAgent)
    }
    if (kind === 'wikiDir') {
      manager.upsertCard('gpt', { slug: 'offline', title: '暂存', content: '真源内容' }, { manual: true })
      assert.equal(manager.getCard('gpt', 'offline').content, '真源内容')
      assert.equal(existsSync(join(initial.dataDir, 'gpt', 'wiki', 'offline.md')), false)
    }
    if (kind === 'mediaDir') record(manager, 4)
    assert.equal(existsSync(marker), false)
    renameSync(off, marker); current.recheck()
  }
  manager.closeAll()
  for (const kind of ['mediaDir', 'personaDir', 'wikiDir']) {
    const desired = { ...current.active, [kind]: null }
    assert.throws(() => plan(current, desired), /目标已有文件/)
    for (const family of ['gpt', 'custom-only','deepseek']) {
      const path = familyPaths(initial, family)[kind]
      const old = kind === 'personaDir' ? join(path, 'persona.md') : path
      if (existsSync(old)) renameSync(old, join(f.root, family + '-保留-' + kind))
    }
    plan(current, desired); current.close(); current = f.start()
    assert.equal(current.active[kind], null, JSON.stringify(current.snapshot()))
  }
  assert.equal(readFamilyPersona(current.layout, 'gpt').text, '专属人设')
  assert.deepEqual(readFileSync(join(initial.dataDir, 'gpt', 'media', hash + '.png')), data)
})

test('MOVE-02：创建新库与接入须单独确认，拒绝误接、路径嵌套、联接和误用保留副本', t => {
  const f = fixture(t), s = f.start()
  const settings = new SettingsStore(s.active.dataDir)
  settings.savePatch({ extraAllowedTools: ['voice_tts'] }); settings.dispose()
  const path = join(f.root, '全新'), original = paths(s.active.dataDir)
  const alias = join(f.root, 'alias')
  symlinkSync(s.active.dataDir, alias, 'junction')
  for (const target of [paths(alias), paths('relative'), paths(parse(f.root).root), paths(f.root), paths(dirname(f.settings)), paths(join(s.active.dataDir, 'data')), { ...paths(path), mediaDir: join(path, 'same') }, paths('\\\\server\\share')]) {
    assert.throws(() => s.check({ ...token(s), target }), { code: 'EBADOP' })
  }
  const target = { ...paths(path), mediaDir: join(f.root, '外置') }
  const check = s.check({ ...token(s), target })
  assert.throws(() => s.update({ ...token(s), target, op: 'storage_plan', token: check.token, operation: 'create', confirmed: true }), /二次确认/)
  plan(s, target, 'create'); s.close()
  const next = f.start()
  assert.notEqual(next.active.libraryId, s.active.libraryId)
  assert.deepEqual(new SettingsStore(path).get().extraAllowedTools, [])
  const attach = next.check({ ...token(next), target: original })
  assert.deepEqual(attach.operations, ['attach'])
  assert.deepEqual(attach.settings.extraAllowedTools, ['voice_tts'])
  assert.throws(() => next.update({ ...token(next), target: original, op: 'storage_plan', token: attach.token, operation: 'attach', confirmed: true }), /工具白名单/)
  plan(next, original, 'attach'); next.close()
  const again = f.start()
  assert.equal(again.active.libraryId, s.active.libraryId, JSON.stringify(again.snapshot()))
  assert.throws(() => plan(again, paths(path), 'attach'), /不匹配/)
  const marker = join(target.mediaDir, 'library.json')
  writeFileSync(marker, JSON.stringify({ ...read(marker), libraryId: s.active.libraryId }))
  assert.throws(() => plan(again, target, 'attach'), /归属/)
  const relocated = paths(join(f.root, '另盘'))
  plan(again, relocated); again.close()
  const moved = f.start()
  assert.throws(() => plan(moved, original, 'attach'), /保留副本/)
})

for (const stage of ['space', 'copy', 'verify', 'beforeCommit', 'afterCommit']) {
  test(`MOVE-03：${stage} 故障时只承认完整提交，不反复执行`, t => {
    const f = fixture(t), s = f.start(), kb = f.manager(s)
    record(kb, 1); kb.closeAll()
    const target = paths(join(f.root, '目标'))
    plan(s, target); s.close()
    const interrupted = f.start({ fault(at) { if (at === stage) throw new Error('模拟中断') }, ...(stage === 'space' ? { space: () => ({ bavail: 0, bsize: 1 }) } : {}) })
    interrupted.close()
    const reboot = f.start(), snapshot = reboot.snapshot()
    assert.ok(snapshot.healthy, JSON.stringify(snapshot))
    assert.equal(snapshot.active.dataDir, stage === 'afterCommit' ? target.dataDir : s.active.dataDir)
    if (stage === 'afterCommit') assert.equal(snapshot.pending, null)
    else {
      assert.match(snapshot.pending.error, /模拟中断|可用空间不足/)
      if (stage === 'beforeCommit') {
        assert.throws(() => reboot.update({ op: 'storage_retry', ...token(reboot) }), /取消计划/)
        assert.ok(reboot.snapshot().pending.error)
      }
      reboot.update({ op: 'storage_cancel', ...token(reboot) })
      assert.equal(reboot.snapshot().pending, null)
      if (stage === 'beforeCommit') assert.throws(() => plan(reboot, target, 'attach'), /不是完整/)
    }
    assert.equal(f.manager(reboot).listArchive('gpt', {}).items.length, 1)
  })
}

test('LOCK-01：过期修订与在用库均被阻止，明确重试后生效', t => {
  const f = fixture(t), a = f.start(), b = f.start(), stale = token(b)
  const target = paths(join(f.root, '单一目标'))
  plan(a, target)
  assert.throws(() => b.update({ op: 'storage_cancel', ...stale }), { code: 'ECONFLICT' })
  b.close()
  const other = f.start()
  assert.match(other.snapshot().pending.error, /其他实例/)
  assert.equal(existsSync(target.dataDir), false)
  other.close(); a.close()
  const retry = f.start()
  assert.equal(retry.active.dataDir, a.active.dataDir)
  retry.update({ op: 'storage_retry', ...token(retry) }); retry.close()
  assert.equal(f.start().active.dataDir, target.dataDir)
})

test('ERR-01：故障入口不新建、默认已有库须接入、空目录与数据库丢失不回填', t => {
  const f = fixture(t), s = f.start(), kb = f.manager(s)
  record(kb, 1); kb.closeAll(); s.close()
  writeFileSync(f.settings, '{bad json')
  const broken = f.start()
  assert.equal(broken.healthy, false)
  assert.equal(readFileSync(f.settings, 'utf8'), '{bad json')
  plan(broken, paths(s.active.dataDir), 'attach'); broken.close()
  const recovered = f.start()
  assert.equal(recovered.healthy, true, JSON.stringify(recovered.snapshot())); recovered.close()
  const db = join(s.active.dataDir, 'gpt', 'kb.sqlite')
  renameSync(db, db + '-offline')
  const unavailable = f.start()
  assert.equal(unavailable.healthy, false)
  assert.throws(() => record(f.manager(unavailable), 2))
  assert.equal(existsSync(db), false)
  unavailable.close(); renameSync(db + '-offline', db)
  renameSync(s.active.dataDir, s.active.dataDir + '-offline')
  mkdirSync(s.active.dataDir)
  const empty = f.start()
  assert.equal(empty.healthy, false)
  assert.deepEqual(readdirSync(s.active.dataDir), [])
  empty.close()
  rmSync(f.settings)
  assert.equal(f.start().healthy, false)
  assert.deepEqual(readdirSync(s.active.dataDir), [])
})

test('LOCK-01：独立进程与不同 HOME 不可绕过整库租约', t => {
  const f = fixture(t), owner = f.start()
  const external = paths(join(f.root, '共用物理盘'))
  plan(owner, external); owner.close()
  const active = f.start()
  assert.equal(active.active.dataDir, external.dataDir)
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import { openStorage } from ${JSON.stringify(new URL('storage.js', src).href)}
    const opts = { home: process.argv[1], profileKey:'other', driveCheck() {} }
    const s = openStorage(opts)
    const target = JSON.parse(process.argv[2])
    const id = { libraryId:s.active.libraryId, storageRevision:s.snapshot().revision }
    const {token} = s.check({...id, target})
    s.update({...id, target, token, op:'storage_plan', operation:'attach', confirmed:true, confirmTools:true})
    s.close()
    const again = openStorage(opts)
    console.log(again.snapshot().pending?.error)
    again.close()
  `, join(f.root, '另一个 HOME'), JSON.stringify(external)], { encoding: 'utf8', timeout: 10000 })
  assert.equal(child.status, 0, child.stderr)
  assert.match(child.stdout, /其他实例/)
  record(f.manager(active), 1)
})

test('ERR-01：主盘在启动前断开，恢复后可重新检测；外置盘离线不阻止主库重启', t => {
  const f = fixture(t), s = f.start()
  const target = { ...s.active, mediaDir: join(f.root, '可拔除') }
  plan(s, target); s.close()
  const split = f.start(); assert.ok(split.healthy); split.close()
  renameSync(target.mediaDir, target.mediaDir + '-off')
  let offline = true
  const affected = f.start({ driveCheck() { if (offline) throw new Error('主盘不在线') } })
  assert.equal(affected.healthy, false)
  offline = false
  affected.recheck()
  assert.ok(affected.healthy)
  assert.match(affected.snapshot().issues.join(','), /图片留存暂停/)
  record(f.manager(affected), 1)
  assert.equal(existsSync(target.mediaDir), false)
})

test('MOVE-02：可创建空库但空间不够迁移时，不能误报整个目标不可用', t => {
  const f = fixture(t), s = f.start({ space: () => ({ bavail: 70, bsize: 1024 }) })
  record(f.manager(s), 1)
  const check = s.check({ ...token(s), target: paths(join(f.root, '小盘')) })
  assert.deepEqual(check.operations, ['create'])
  assert.match(check.warnings.join(','), /空间不足/)
})

test('AGY-01：主目录与人设外置后，默认镜像及已有账号只使用 Profile 私有名称', t => {
  const f = fixture(t), s = f.start()
  saveFamilyPersona(s.layout, 'gemini', '合成人设 {{model}}')
  plan(s, { ...paths(join(f.root, '外置主库')), personaDir: join(f.root, '外置人设') }); s.close()
  const next = f.start()
  const agyAgentsRoot = join(f.root, 'gemini-config', 'agents'), poolAccountsDir = join(f.root, 'agy-accounts')
  for (const account of ['a', 'b']) mkdirSync(join(poolAccountsDir, account, '.gemini', 'config'), { recursive: true })
  const result = syncAgyAgentFile({ dataRoot: next.layout, family: 'gemini', route: { model: '新模型' }, isSystemDefault: true, agyAgentsRoot, poolAccountsDir })
  assert.deepEqual(result.warnings, [])
  assert.equal(result.agentName, 'local-chat-kb-test-gemini')
  const agent = readFileSync(result.path, 'utf8')
  assert.match(agent, /合成人设 新模型/)
  assert.match(agent, /excludeDefaultComponents: true\ntools: \[\]\ninheritMcp: true/)
  for (const account of ['a', 'b']) assert.equal(readFileSync(join(poolAccountsDir, account, '.gemini', 'config', 'agents', result.agentName, 'agent.md'), 'utf8'), agent)
  assert.equal(existsSync(join(next.active.dataDir, '.agy-agents')), false)
})

test('MOVE-03：发布后有人替换目标人设，失败回滚绝不按旧路径删除换入文件', t => {
  const f = fixture(t), s = f.start()
  saveFamilyPersona(s.layout, 'gpt', '合成原人设')
  const target = paths(join(f.root, '迁入'))
  plan(s, target); s.close()
  const path = join(target.dataDir, 'gpt', 'persona.md')
  const reboot = f.start({ fault(stage) {
    if (stage === 'verify') {
      renameSync(dirname(path), dirname(path) + '-detached')
      mkdirSync(dirname(path)); writeFileSync(path, '外来保留文件')
    }
  } })
  assert.equal(reboot.active.dataDir, s.active.dataDir)
  assert.match(reboot.snapshot().pending.error, /摘要不符/)
  assert.equal(readFileSync(path, 'utf8'), '外来保留文件')
})
