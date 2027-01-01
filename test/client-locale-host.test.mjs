// Offline Cordis check using an isolated npm host, as in dual-host.test.mjs.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

const npmRoot = process.env.DSH_CHAT_NPM_HOST

test('真实 Cordis：设置导航首次读取宿主语言，切换语言不重注册或影响既有项', {
  skip: !npmRoot && '未设置 DSH_CHAT_NPM_HOST',
}, async t => {
  const load = createRequire(join(npmRoot, 'package.json'))
  const { Context } = load('@deepseek-ai/cordis')
  const ctx = new Context()
  let stopNavigation
  t.after(async () => {
    try { stopNavigation?.() } finally { await ctx.fiber.dispose() }
  })

  const mount = async plugin => {
    const fiber = ctx.plugin(plugin)
    await fiber
    await ctx.flush?.()
    if (fiber.error) throw fiber.error
    assert.ok(fiber.state > 0, plugin.name)
  }
  const provide = (name, service) => mount({
    name: `test-${name}`,
    provide: [name],
    apply(scope) { scope.provide(name, service) },
  })

  const section = 'settings.section'
  const chatId = 'local-chat-kb-settings'
  const existing = Object.freeze({ name: section, id: 'fixture-existing', label: 'Existing setting', order: 10 })
  const entries = new Set([existing])
  let mountNavigation, registrations = 0, active = 'en'
  // Both services come from sibling plugins, not the client's parent scope.
  await provide('locale', { getSnapshot: () => ({ active }) })
  await provide('slots', {
    inject(name, register) { if (name === section) mountNavigation = register },
    entries: name => name === section ? [...entries] : [],
    register(options) {
      assert.equal(options.name, section)
      registrations++
      entries.add(options)
      return () => entries.delete(options)
    },
  })

  const client = join(resolve(process.env.DSH_DESK_TEST_PLUGIN || join(import.meta.dirname, '..')), 'client.js')
  let factory
  runInNewContext(readFileSync(client, 'utf8'), {
    window: { __ModuleLoader__: { load(spec) {
      assert.equal(spec.id, '@lostgost/dsh-chat-mode')
      factory = spec.factory
    } } },
    navigator: { language: 'zh-CN' },
    async fetch() { throw new Error('Offline test') },
  }, { filename: client })
  assert.equal(typeof factory, 'function')
  await mount(factory(name => {
    assert.equal(name, 'react')
    return { createElement() { assert.fail('This test must not render React') } }
  }))

  assert.equal(typeof mountNavigation, 'function')
  stopNavigation = mountNavigation()
  const item = [...entries].find(entry => entry.id === chatId)
  assert.equal(typeof item?.label, 'function')
  const label = item.label
  for (const [locale, expected] of [
    ['en', 'Chat (Local Memory)'],
    ['zh', '对话模式（本地记忆）'],
    ['en', 'Chat (Local Memory)'],
  ]) {
    active = locale
    assert.equal(label(), expected)
    assert.equal(item.label, label)
    assert.deepEqual([...entries].map(entry => entry.id), [existing.id, chatId])
    assert.equal([...entries][0], existing)
    assert.equal([...entries][1], item)
    assert.equal(existing.label, 'Existing setting')
    assert.equal(registrations, 1)
  }
})
