import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { DEFAULT_SETTINGS, normalizeSettings, SettingsStore } from '../src/config.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-workspace-setting-'))
  const stores = []
  t.after(() => {
    for (const store of stores) store.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    file: join(dir, 'settings.json'),
    open(config) {
      const store = new SettingsStore(dir, config)
      stores.push(store)
      return store
    },
  }
}

test('旧策略默认开启，未保存的工作目录策略继续跟随 Cordis', t => {
  const { open, file } = fixture(t)
  writeFileSync(file, JSON.stringify({ _overrides: { digestMaxChars: 1000 } }))
  const store = open({})
  assert.equal(DEFAULT_SETTINGS.workspaceEnabled, true)
  assert.equal(store.get().workspaceEnabled, true)
  assert.equal(store.getMeta().fieldRevisions.workspaceEnabled, 1)

  store.updateFromCordis({ workspaceEnabled: { get: () => false } })
  assert.equal(store.get().workspaceEnabled, false)
  assert.equal(store.getMeta().fieldRevisions.workspaceEnabled, 2)

  store.savePolicyPatch({ workspaceEnabled: true, digestMaxChars: 1200 }, { dirtyFields: ['digestMaxChars'] })
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8'))._overrides, { digestMaxChars: 1200 })
  assert.equal(store.get().workspaceEnabled, false)
  store.updateFromCordis({ workspaceEnabled: true })
  assert.equal(store.get().workspaceEnabled, true)
  assert.equal(store.get().digestMaxChars, 1200)
})

test('显式关闭稀疏生效；另一宿主读到新值和修订，旧草稿不能覆盖', t => {
  const { open, file } = fixture(t)
  const writer = open({})
  const otherHost = open({})
  const oldBaseline = otherHost.getMeta().fieldRevisions
  const observed = []
  otherHost.subscribe(settings => observed.push(settings.workspaceEnabled))
  const saveWorkspace = (store, value, baseFieldRevisions) => store.savePolicyPatch(
    { workspaceEnabled: value }, { dirtyFields: ['workspaceEnabled'], baseFieldRevisions },
  )

  assert.equal(saveWorkspace(writer, false, oldBaseline).workspaceEnabled, false)
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8'))._overrides, { workspaceEnabled: false })
  assert.equal(otherHost.syncFromDiskIfChanged().workspaceEnabled, false)
  assert.deepEqual(observed, [false])
  assert.equal(otherHost.getMeta().fieldRevisions.workspaceEnabled, 2)
  assert.equal(otherHost.toolsRevision, oldBaseline.extraAllowedTools)
  assert.throws(() => saveWorkspace(otherHost, true, oldBaseline), { code: 'ECONFLICT' })
  assert.equal(open({ workspaceEnabled: true }).get().workspaceEnabled, false)

  const latest = otherHost.getMeta()
  saveWorkspace(otherHost, false, latest.fieldRevisions)
  assert.deepEqual(otherHost.getMeta(), latest)
  assert.equal(saveWorkspace(otherHost, true, latest.fieldRevisions).workspaceEnabled, true)
  assert.equal(writer.syncFromDiskIfChanged().workspaceEnabled, true)
  assert.equal(writer.getMeta().fieldRevisions.workspaceEnabled, 3)
})

test('策略 API 只接受布尔值，不把字符串 false 当成开启而落盘', t => {
  const { open, file } = fixture(t)
  const store = open({})
  for (const value of ['false', 0, null]) {
    assert.equal(normalizeSettings({workspaceEnabled:value}).workspaceEnabled,false)
    assert.throws(() => store.savePolicyPatch({ workspaceEnabled: value }), { code: 'EBADOP' })
    assert.throws(() => store.savePatch({ workspaceEnabled: value }), { code: 'EBADOP' })
  }
  assert.equal(existsSync(file), false)
  assert.equal(store.getMeta().fieldRevisions.workspaceEnabled, 1)
  assert.equal(store.get().workspaceEnabled, true)
})

test('留存工具名不能通过额外白名单启用，不影响其他已允许工具', t => {
  const { open, file } = fixture(t)
  const supplied = ['custom_lookup', ' chat_workspace_save ']
  assert.deepEqual(normalizeSettings({ extraAllowedTools: supplied }).extraAllowedTools, ['custom_lookup'])
  const store = open({ extraAllowedTools: supplied })
  assert.throws(() => store.savePolicyPatch({ extraAllowedTools: supplied }), { code: 'EBADOP' })
  assert.throws(() => store.savePatch({ extraAllowedTools: supplied }), { code: 'EBADOP' })
  assert.equal(existsSync(file), false)

  writeFileSync(file, JSON.stringify({ _overrides: { extraAllowedTools: supplied } }))
  assert.equal(store.savePolicyPatch({ workspaceEnabled: false }).workspaceEnabled, false)
  assert.deepEqual(store.get().extraAllowedTools, ['custom_lookup'])
})
