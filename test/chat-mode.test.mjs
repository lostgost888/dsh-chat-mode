import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Readable } from 'node:stream'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { resolveAgentRoute, resolveModelFamily } from '../src/family.js'
import { SettingsStore } from '../src/config.js'
import {
  DEFAULT_PERSONA_TEXT,
  readFamilyPersona,
  renderPersonaTemplate,
  resetFamilyPersona,
  saveFamilyPersona,
} from '../src/persona.js'
import { ChatKnowledgeBaseManager } from '../src/kb-store.js'
import { CONSOLIDATOR_PURPOSE, KnowledgeConsolidator, MAX_TOTAL_PROMPT_CHARS } from '../src/consolidator.js'
import { buildAllowedToolSet, createChatKbTools } from '../src/tools.js'
import { API_ROUTE_PATH, applyWithDependencies as applyHost, extractCompletedTurn } from '../src/index.js'
import { openStorage } from '../src/storage.js'
import { visibleTools } from '../src/tool-compat.js'
import { hostDependencies, initializeDataDir, makeTemp, mockApi, PRIVATE_PRESET, TEST_API_PATH } from './host-fixture.mjs'

const PKG_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')

async function assemble(agent, listener, declarations = []) {
  const toolStep = { agent, declarations, declares: d => declarations.includes(d) }
  await listener({}, { agent, toolStep }, async () => ({ contexts: [] }))
  return toolStep
}

const ALLOWED_SCHEMA_KEYS = new Set([
  'type',
  'oneOf',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'description',
])

const REAL_SECTION_ORDERS = Object.freeze({
  HARNESS_IDENTITY: -1000,
  DEPLOYMENT_PERSONA_PREFIX: 0,
  TOOL_PWSH: 1010,
  TOOL_WEB_SEARCH: 2000,
  MCP_SERVERS: 3100,
  DEPLOYMENT_PERSONA_SUFFIX: 10200,
})

function assertDshSupportedJsonSchema(node, pathLabel = 'root') {
  assert.ok(node && typeof node === 'object' && !Array.isArray(node), `${pathLabel} must be an object`)
  for (const key of Object.keys(node)) {
    assert.ok(ALLOWED_SCHEMA_KEYS.has(key), `Unsupported JSON Schema keyword "${key}" at ${pathLabel}`)
  }
  if (node.type === 'object') {
    if (node.required !== undefined) {
      assert.ok(Array.isArray(node.required) && node.required.every(k => typeof k === 'string'), `${pathLabel}.required must be string[]`)
    }
    for (const [k, child] of Object.entries(node.properties ?? {})) {
      assertDshSupportedJsonSchema(child, `${pathLabel}.properties.${k}`)
    }
  }
  if (node.type === 'array' && node.items) {
    assertDshSupportedJsonSchema(node.items, `${pathLabel}.items`)
  }
}

/**
 * Emulates DSH's strict `renderPrompt` variable interpolation (`dsh-system-prompt/src/index.ts:347-384`).
 * Throws if `interpolate !== false` and any unknown/malformed `{{...}}` appears.
 */
function strictHostRender(text, interpolate = true, vars = { provider: 'openai-codex', model: 'gpt-5.4' }) {
  if (interpolate === false) return text
  return text.replace(/\{\{([^{}]*)\}\}/g, (_full, rawName) => {
    const name = String(rawName).trim()
    if (!/^[a-z][a-z0-9_]*$/.test(name) || !(name in vars) || vars[name] === undefined) {
      throw new Error(`unknown prompt variable "${rawName}"`)
    }
    return vars[name]
  })
}

test('1. Model family resolution & first-step switch timing contract (H6 / 2.1)', () => {
  assert.equal(resolveModelFamily({ provider: 'deepseek', model: 'deepseek-chat' }), 'deepseek')
  assert.equal(resolveModelFamily({ provider: 'deepseek', model: 'deepseek-reasoner' }), 'deepseek')
  assert.equal(resolveModelFamily({ provider: 'openai-codex', model: 'gpt-5.4' }), 'gpt')
  assert.equal(resolveModelFamily({ provider: 'openai-codex', model: 'gpt-5.4-mini' }), 'gpt')
  assert.equal(resolveModelFamily({ provider: 'openai-codex', model: 'gpt-5.3-codex' }), 'gpt')
  assert.equal(resolveModelFamily({ provider: 'xai-oauth', model: 'grok-4.6' }), 'grok')
  assert.equal(resolveModelFamily({ provider: 'antigravity', model: 'claude-opus-4-6-thinking' }), 'claude')
  assert.equal(resolveModelFamily({ provider: 'antigravity', model: 'gemini-3.1-pro-high' }), 'gemini')
  assert.equal(resolveModelFamily({ provider: 'antigravity', model: 'gemini-3-flash' }), 'gemini')
  assert.equal(resolveModelFamily({ provider: 'custom', model: 'qwen_max' }), 'qwen')

  // Simulate mid-session model switch BEFORE requestHeader is written:
  // `requestHeader()` still has previous turn's GPT, while `model.current()` / `modelSelection` has Grok.
  const fakeSwitchedAgent = {
    model: { current: () => ({ provider: 'xai-oauth', model: 'grok-4.6' }) },
    session: { requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.4' } }) },
  }
  const promptTimeRoute = resolveAgentRoute(fakeSwitchedAgent, undefined, {
    modelSelection: { provider: 'xai-oauth', model: 'grok-4.6' },
  })
  assert.equal(promptTimeRoute.family, 'grok')
  assert.equal(promptTimeRoute.model, 'grok-4.6')

  const liveModelRoute = resolveAgentRoute(fakeSwitchedAgent, undefined)
  assert.equal(liveModelRoute.family, 'grok')

  // During `turn/end` archiving, `preferRecordedHeader: true` uses the completed turn's recorded header
  const archiveRoute = resolveAgentRoute(fakeSwitchedAgent, undefined, { preferRecordedHeader: true })
  assert.equal(archiveRoute.family, 'gpt')
})

test('2. Full-history inverted index (>2100 turns), local TZ calendar range, hard L0 cap, and non-destructive note creation', () => {
  const tempRoot = makeTemp('dsh-chat-kb-audit-')
  const kb = new ChatKnowledgeBaseManager(tempRoot)
  try {
    // K5: Record unique phrase in Turn #1 (including rare CJK extension / Kana), followed by 2,100 filler turns
    const firstTurn = kb.recordTurn({
      family: 'grok',
      sessionId: 'sess-long',
      sessionTitle: '远古约定',
      turnNumber: 1,
      provider: 'xai-oauth',
      model: 'grok-4.6',
      userText: '记住我们的独角兽紫水晶约定，还有𠮷野家拉面！',
      assistantText: '没问题，独角兽紫水晶约定已牢牢记住。',
    })
    assert.equal(firstTurn.id, 1)

    for (let i = 2; i <= 2105; i += 1) {
      kb.recordTurn({
        family: 'grok',
        sessionId: 'sess-long',
        turnNumber: i,
        provider: 'xai-oauth',
        model: 'grok-4.6',
        userText: `日常闲聊填充记录编号 ${i}`,
        assistantText: `普通回复内容 ${i}`,
      })
    }

    const searchAncient = kb.search('grok', { query: '独角兽紫水晶约定', scope: 'turns' })
    assert.equal(searchAncient.turns.length, 1, 'Turn #1 must remain searchable past 2,000 turns via inverted index')
    assert.equal(searchAncient.turns[0].turnId, 1)

    const searchRareCjk = kb.search('grok', { query: '𠮷野家', scope: 'turns' })
    assert.equal(searchRareCjk.turns.length, 1)
    assert.equal(searchRareCjk.turns[0].turnId, 1)

    // Cross-family isolation check
    assert.equal(kb.search('claude', { query: '独角兽紫水晶约定' }).turns.length, 0)

    // 2.7 / TZ: Local calendar boundaries (`2026-12-04 00:30`, `2026-12-04 23:59:59.999`, `2026-12-05 00:00:00`)
    const localT1 = new Date(2026, 11, 4, 0, 30, 0, 0).toISOString()
    const localT2 = new Date(2026, 11, 4, 23, 59, 59, 999).toISOString()
    const localT3 = new Date(2026, 11, 5, 0, 0, 0, 0).toISOString()
    kb.recordTurn({ family: 'claude', sessionId: 'tz', turnNumber: 1, userText: '凌晨半点记录', assistantText: 'ok', createdAt: localT1 })
    kb.recordTurn({ family: 'claude', sessionId: 'tz', turnNumber: 2, userText: '深夜最后一秒', assistantText: 'ok', createdAt: localT2 })
    kb.recordTurn({ family: 'claude', sessionId: 'tz', turnNumber: 3, userText: '次日零点整', assistantText: 'ok', createdAt: localT3 })

    const tzHits = kb.search('claude', { scope: 'turns', dateFrom: '2026-12-04', dateTo: '2026-12-04' })
    const hitSnippets = tzHits.turns.map(t => t.userSnippet)
    assert.equal(hitSnippets.length, 2)
    assert.ok(hitSnippets.some(s => s.includes('凌晨半点记录')))
    assert.ok(hitSnippets.some(s => s.includes('深夜最后一秒')))
    assert.ok(!hitSnippets.some(s => s.includes('次日零点整')))

    // 2.5 / NOTE: Calling upsertCard twice without `slug` NEVER overwrites existing card or clobbers its category
    const cardA = kb.upsertCard('gpt', { category: 'preference', title: '出行备忘', content: '周三去杭州', summary: '周三杭州' })
    const cardB = kb.upsertCard('gpt', { category: 'note', title: '出行备忘', content: '周五去上海', summary: '周五上海' })
    assert.notEqual(cardA.slug, cardB.slug)
    assert.equal(cardB.collisionResolvedFrom, cardA.slug)
    assert.equal(kb.listCards('gpt').length, 2)
    assert.equal(kb.getCard('gpt', cardA.slug)?.content, '周三去杭州')
    assert.equal(kb.getCard('gpt', cardA.slug)?.category, 'preference')

    // Explicit `slug` update without `category` preserves existing category
    const updatedCardA = kb.upsertCard('gpt', { slug: cardA.slug, title: '出行备忘', content: '周三下午去杭州西湖' })
    assert.equal(updatedCardA.category, 'preference')
    assert.equal(updatedCardA.revision, 2)

    // K9: Strict L0 hard budget cap (`digestMaxChars = 400` with 6 long cards + 214-char overview)
    kb.setMeta('deepseek', 'overview', '概'.repeat(214))
    for (let i = 0; i < 6; i += 1) {
      kb.upsertCard('deepseek', {
        slug: `card-${i}`,
        category: 'topic',
        title: `这是一个相当长的卡片标题用于测试严格预算上限编号${i}`,
        summary: `摘要内容同样很长确保触发折叠逻辑编号${i}`.repeat(2),
        content: `正文内容 ${i}`.repeat(100),
      })
    }
    const strictDigest400 = kb.renderL0Digest('deepseek', 400)
    assert.ok(strictDigest400.length <= 400, `Expected L0 digest <= 400 chars, got ${strictDigest400.length}`)
    assert.ok(!strictDigest400.includes('已归档'), 'L0 digest must not contain volatile turn counts')

    const strictDigest900 = kb.renderL0Digest('deepseek', 900)
    assert.ok(strictDigest900.length <= 900, `Expected L0 digest <= 900 chars, got ${strictDigest900.length}`)

    // 2.6: `closeAll()` gate prevents late `setMeta` from reopening SQLite handles
    kb.closeAll()
    kb.setMeta('deepseek', 'last_consolidation_error', 'late write after dispose')
    assert.equal(kb.handles.size, 0)
  } finally {
    kb.closeAll()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('3. Consolidator hard guarantees: K1 empty/error rejection, block-end assembly, K2 long-card preservation, K3 OCC, K4 fixed route, K6 provenance', async () => {
  const tempRoot = makeTemp('dsh-chat-consolidator-audit-')
  try {
    // --- Subcase A: K1 (`{}` and `{"overview":"x"}`) & Stream Error must NEVER mark turns consolidated ---
    {
      const dir = join(tempRoot, 'k1')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      kb.recordTurn({ family: 'gpt', sessionId: 's1', turnNumber: 1, userText: '我喜欢喝龙井茶', assistantText: '记住了', provider: 'p', model: 'm' })
      kb.recordTurn({ family: 'gpt', sessionId: 's1', turnNumber: 2, userText: '明天看日出', assistantText: '好的', provider: 'p', model: 'm' })

      const responses = [
        // 1. Empty JSON `{}` -> must fail
        async function* () {
          yield { type: 'text-delta', text: '{}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        // 2. Only overview without processedTurnIds -> must fail
        async function* () {
          yield { type: 'text-delta', text: '{"overview":"x"}' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        // 3. Valid JSON text followed by stream finish.error -> must fail
        async function* () {
          yield { type: 'text-delta', text: '{"upserts":[],"processedTurnIds":[1,2]}' }
          yield { type: 'finish', reason: { kind: 'error', failure: { message: '上游 500 故障' } } }
        },
        // 4. Invalid out-of-batch sourceTurnIds=[999] must now be REJECTED (T2.2 strict provenance)
        async function* () {
          yield {
            type: 'block-end',
            block: {
              type: 'text',
              text: JSON.stringify({
                upserts: [{ slug: 'tea', category: 'preference', title: '饮茶', summary: '龙井', content: '喜欢龙井', sourceTurnIds: [999] }],
                processedTurnIds: [1, 2],
              }),
            },
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
        // 5. Authoritative `block-end` overriding partial delta + trailing straggler delta + valid sourceTurnIds -> succeeds!
        async function* (req) {
          assert.equal(req.purpose, CONSOLIDATOR_PURPOSE)
          assert.equal(req.messages[0].id, undefined, 'RequestUserInput must omit message id')
          assert.equal(req.messages[0].source, undefined, 'RequestUserInput must omit source')
          yield { type: 'text-delta', text: '{"upserts":[{"slug":"tea","category":"preference","title":"饮茶","summary":"龙井","content":"喜欢龙井","sourceTurnIds":[1]}],"processedTurnIds":[' }
          yield {
            type: 'block-end',
            block: {
              type: 'text',
              text: JSON.stringify({
                upserts: [{ slug: 'tea', category: 'preference', title: '饮茶', summary: '龙井', content: '喜欢龙井', sourceTurnIds: [1] }],
                processedTurnIds: [1, 2],
              }),
            },
          }
          yield { type: 'text-delta', text: 'CORRUPTED_TRAILING_STRAGGLER' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      ]

      let idx = 0
      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({ stream: req => responses[idx++](req) }),
      })

      try {
        await assert.rejects(() => consolidator.consolidateFamily('gpt', { manual: false }))
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 2)
        assert.ok(kb.getMeta('gpt', 'last_consolidation_error')?.includes('processedTurnIds'))
        assert.equal(consolidator.getBackoffStatus('gpt')?.failures, 1)

        await assert.rejects(() => consolidator.consolidateFamily('gpt', { manual: true }))
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 2)

        await assert.rejects(() => consolidator.consolidateFamily('gpt', { manual: true }), /上游 500/)
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 2)

        // 4th attempt: T2.2 out-of-batch sourceTurnIds=[999] must reject rather than downgrade to []!
        await assert.rejects(() => consolidator.consolidateFamily('gpt', { manual: true }), /sourceTurnIds/)
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 2)
        assert.equal(kb.getCard('gpt', 'tea'), null)

        // 5th attempt: valid authoritative block-end -> succeeds cleanly!
        const okRes = await consolidator.consolidateFamily('gpt', { manual: true })
        assert.equal(okRes.processedTurns, 2)
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 0)
        const teaCard = kb.getCard('gpt', 'tea')
        assert.deepEqual(teaCard?.sourceTurnIds, [1])
      } finally {
        consolidator.dispose()
        kb.closeAll()
      }
    }

    // --- Subcase B: K2 long card (>12,000 chars) & medium card (1,500 chars) preservation ---
    {
      const dir = join(tempRoot, 'k2')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      const giantOldContent = `【唯一旧事实】用户养了一只叫“雪团”的白猫。\n${'长文背景填充段落。'.repeat(1600)}`
      assert.ok(giantOldContent.length > 13_000)

      kb.upsertCard('gpt', { slug: 'pets', category: 'topic', title: '宠物档案', summary: '养猫', content: giantOldContent })
      kb.recordTurn({ family: 'gpt', sessionId: 's2', turnNumber: 1, userText: '我又领养了一只柯基犬叫豆包', assistantText: '太可爱了', provider: 'p', model: 'm' })

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                upserts: [{ slug: 'pets', category: 'topic', title: '宠物档案', summary: '白猫与柯基', content: '- 新领养了柯基犬“豆包”', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      await consolidator.consolidateFamily('gpt', { manual: true })
      const merged = kb.getCard('gpt', 'pets')
      assert.ok(merged.content.includes('雪团'), 'Old facts in clipped >12K card must be preserved via appendOnly guard')
      assert.ok(merged.content.includes('豆包'), 'New facts must also be appended')

      consolidator.dispose()
      kb.closeAll()
    }

    // --- Subcase C: K3 concurrent external edit during LLM wait must NOT be overwritten ---
    {
      const dir = join(tempRoot, 'k3')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      kb.upsertCard('gpt', { slug: 'plan', category: 'timeline', title: '出行计划', summary: '周三', content: '周三去杭州' })
      kb.recordTurn({ family: 'gpt', sessionId: 's3', turnNumber: 1, userText: '确认出行', assistantText: '好', provider: 'p', model: 'm' })

      let mutated = false
      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            if (!mutated) {
              mutated = true
              // Simulate live user correction via `chat_kb_note` while LLM request is in-flight
              kb.upsertCard('gpt', { slug: 'plan', title: '出行计划', summary: '周五', content: '周五去杭州（用户最新更正）' })
            }
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                upserts: [{ slug: 'plan', category: 'timeline', title: '出行计划', summary: '周三', content: '周三去杭州（旧快照结果）', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      const res = await consolidator.consolidateFamily('gpt', { manual: true })
      assert.equal(res.conflictsSkipped, 1)
      assert.equal(kb.getCard('gpt', 'plan')?.content, '周五去杭州（用户最新更正）')
      assert.equal(kb.countUnconsolidatedTurns('gpt'), 1, 'Conflicted turn stays unconsolidated for clean re-merge on next run')

      consolidator.dispose()
      kb.closeAll()
    }

    // --- Subcase D: K4 incomplete fixed route is rejected at both save and execution ---
    {
      const dir = join(tempRoot, 'k4')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {
        // Simulate hand-edited broken config on startup (`strict: false`)
        consolidatorRouteMode: 'fixed',
        consolidatorProvider: 'only-provider',
        consolidatorModel: '',
      })
      kb.recordTurn({ family: 'gpt', sessionId: 's4', turnNumber: 1, userText: 'hi', assistantText: 'yo', provider: 'last-p', model: 'last-m' })

      assert.throws(
        () => settings.savePolicyPatch({ consolidatorRouteMode: 'fixed', consolidatorProvider: 'only-provider', consolidatorModel: '' }),
        /必须同时填写/,
      )

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({ async *stream() {} }),
        resolveFallbackRoute: () => ({ provider: 'fallback-p', model: 'fallback-m' }),
      })
      assert.throws(() => consolidator.resolveRouteForFamily('gpt'), /固定整理模型配置不完整/)

      consolidator.dispose()
      kb.closeAll()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('0.1.1: Mnemon prefix is blocked and legacy allowlists do not obstruct other settings', () => {
  const legacyTools = ['mnemon_recall', 'mnemon_future_lookup', 'mnemon_remember', 'voice_tts']
  const allowed = buildAllowedToolSet(legacyTools)
  assert.ok(legacyTools.slice(0, -1).every(name => !allowed.has(name)))
  assert.ok(!buildAllowedToolSet(['  mnemon_future_trimmed  ']).has('mnemon_future_trimmed'))
  for (const name of ['voice_tts', 'web_search', 'chat_kb_search', 'chat_kb_note']) assert.ok(allowed.has(name))

  const dataDir = makeTemp('dsh-chat-mnemon-upgrade-')
  try {
    const settingsFile = join(dataDir, 'settings.json')
    const original = JSON.stringify({ _overrides: { extraAllowedTools: legacyTools } })
    const cordis = { extraAllowedTools: ['mnemon_future_cordis_tool', 'other_tts'] }
    const noDiskStore = new SettingsStore(dataDir, cordis)
    assert.deepEqual(noDiskStore.get().extraAllowedTools, ['other_tts'])
    assert.equal(existsSync(settingsFile), false, 'loading old Cordis settings must not write a disk override')
    noDiskStore.dispose()

    writeFileSync(settingsFile, original, 'utf8')
    const store = new SettingsStore(dataDir, cordis)
    assert.deepEqual(store.get().extraAllowedTools, ['voice_tts'])
    assert.equal(readFileSync(settingsFile, 'utf8'), original, 'migration is effective-only')
    const toolsRevision = store.toolsRevision
    assert.equal(store.savePolicyPatch({ digestMaxChars: 3000 }, { dirtyFields: ['digestMaxChars'] }).digestMaxChars, 3000)
    assert.equal(store.savePatch({ autoConsolidate: false }).autoConsolidate, false)
    const saved = store.savePolicyPatch({ extraAllowedTools: legacyTools, consolidateIdleMinutes: 9 }, {
      expectedToolsRevision: toolsRevision, extraToolsEdited: false,
    })
    assert.equal(saved.consolidateIdleMinutes, 9, 'an untouched legacy full-form payload must not block unrelated saves')
    assert.deepEqual(saved.extraAllowedTools, ['voice_tts'])
    assert.equal(store.toolsRevision, toolsRevision)
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8'))._overrides.extraAllowedTools, legacyTools)

    const beforeRejectedEdit = readFileSync(settingsFile, 'utf8')
    for (const name of legacyTools.slice(0, -1)) {
      assert.throws(() => store.savePolicyPatch({ extraAllowedTools: [name] }, {
        dirtyFields: ['extraAllowedTools'], expectedToolsRevision: toolsRevision, extraToolsEdited: true,
      }), err => err.code === 'EBADOP' && err.message.includes('mnemon_*') && err.message.includes(name))
    }
    assert.throws(() => store.savePolicyPatch({
      extraAllowedTools: [...Array.from({ length: 64 }, (_, i) => `safe_${i}`), 'mnemon_future_after_limit'],
    }), /mnemon_future_after_limit/, 'the allowlist cap must not hide an explicitly forbidden edit')
    assert.equal(readFileSync(settingsFile, 'utf8'), beforeRejectedEdit)
    const replacement = ['voice_tts', 'new_voice_tool']
    assert.deepEqual(store.savePolicyPatch({ extraAllowedTools: replacement }, {
      dirtyFields: ['extraAllowedTools'], expectedToolsRevision: toolsRevision, extraToolsEdited: true,
    }).extraAllowedTools, replacement)
    assert.deepEqual(JSON.parse(readFileSync(settingsFile, 'utf8'))._overrides.extraAllowedTools, replacement)
    assert.equal(store.toolsRevision, toolsRevision + 1)
    store.dispose()
  } finally {
    rmSync(dataDir, { recursive: true, force: true })
  }
})

test('4. Host integration contract: `{ agent }` payload, preset switch attach/detach, synchronous `tools/change` 0-reentry, literal `{{...}}` safety, and API concurrency (H1-H5, 1.6, U1)', async () => {
  const tempRoot = makeTemp('dsh-chat-host-contract-')

  const rootListeners = new Map()
  const liveAgents = new Map()
  const sessionPresetState = new Map()
  const globalToolDefs = new Map()

  const addGlobalTools = (...names) => {
    for (const n of names) {
      globalToolDefs.set(n, { name: n, description: n, parameters: { type: 'object' }, output: { schema: { type: 'object' }, render: () => [] } })
    }
  }

  addGlobalTools(
    'bash',
    'pwsh',
    'write',
    'mnemon_runtime_memory',
    'mnemon_document_create',
    'mnemon_remember',
    'mnemon_view_action',
    'mnemon_view_route',
    'mnemon_document_search',
    'mnemon_recall',
    'mnemon_related',
    'mnemon_memory_bodies',
    'mnemon_status',
    'mnemon_future_web_search',
    'web_search',
    'web_fetch',
    'grok_imagine',
    'grok_imagine_edit',
    'grok_video_generate',
    'grok_video_status',
    'grok_video_resume',
    'codex_image_generate',
    'agy_image',
    'windows_mcp_click',
  )

  let registeredApiHandler = null

  const rootToolsService = {
    getAll() {
      return [...globalToolDefs.values()]
    },
    get(name) {
      return globalToolDefs.get(name)
    },
  }

  const agentPresetsService = {
    presetForSession(session) {
      return sessionPresetState.get(session.id) ?? null
    },
  }

  const rootCtx = {
    tools: rootToolsService,
    agentPresets: agentPresetsService,
    on(event, fn) {
      const list = rootListeners.get(event) ?? []
      list.push(fn)
      rootListeners.set(event, list)
      return () => {
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    emit(event, ...args) {
      // Synchronous dispatch without catching listener errors (exact Cordis contract)
      for (const fn of [...(rootListeners.get(event) ?? [])]) {
        fn(...args)
      }
    },
    effect(fn) {
      return fn()
    },
    inject(deps, cb) {
      if (deps.includes('webServer')) {
        cb({
          effect: fn => fn(),
          webServer: {
            register(route) {
              assert.equal(route.path, TEST_API_PATH)
              registeredApiHandler = route.handler
              return () => { registeredApiHandler = null }
            },
          },
        })
      }
    },
    get(serviceName) {
      if (serviceName === 'llm') return { adapters: new Map([['xai-oauth', {adapter:{stream(){},prepareCall(){}}}]]) }
      if (serviceName === 'tools') return rootToolsService
      if (serviceName === 'agentPresets') return agentPresetsService
      if (serviceName === 'agents') {
        return {
          get: id => liveAgents.get(id),
          list: () => [...liveAgents.values()],
        }
      }
      return undefined
    },
  }

  function createRealisticAgent(id, initialPreset, initialRoute) {
    const ownTools = new Map()
    const activeRestrictions = new Set()
    const guards = []
    const sections = new Map()
    const contexts = new Map()
    const agentListeners = new Map()
    const sessionEvents = []
    let liveModelSelection = { ...initialRoute }
    let recordedHeaderRoute = { ...initialRoute }
    let restrictCallCount = 0

    const session = {
      id,
      header: { id, agentPreset: initialPreset, title: `会话-${id}` },
      requestHeader: () => ({ config: recordedHeaderRoute }),
      snapshotEvents: () => [...sessionEvents],
      events: sessionEvents,
    }
    sessionPresetState.set(id, initialPreset)

    const agent = {
      id,
      status: 'idle',
      options: { ...initialRoute },
      model: {
        current: () => liveModelSelection,
        set: (next) => { liveModelSelection = { ...next } },
      },
      setRecordedHeader: (next) => { recordedHeaderRoute = { ...next } },
      session,
      inspect: {
        ownTools,
        activeRestrictions,
        guards,
        sections,
        contexts,
        agentListeners,
        getRestrictCalls: () => restrictCallCount,
      },
      ctx: {
        effect(fn) {
          return fn()
        },
        on(event, fn) {
          const list = agentListeners.get(event) ?? []
          list.push(fn)
          agentListeners.set(event, list)
          return () => {
            const idx = list.indexOf(fn)
            if (idx >= 0) list.splice(idx, 1)
          }
        },
        tools: {
          // Intentionally NO private `.view()` method! Only public DSH ToolsService methods.
          getAll() {
            const out = []
            for (const [tName, def] of globalToolDefs.entries()) {
              const admitted = [...activeRestrictions].every(r => (!r.allow || r.allow.has(tName)) && (!r.deny || !r.deny.has(tName)))
              if (admitted) out.push(def)
            }
            for (const def of ownTools.values()) out.push(def)
            return out
          },
          get(name) {
            if (ownTools.has(name)) return ownTools.get(name)
            if (!globalToolDefs.has(name)) return undefined
            const admitted = [...activeRestrictions].every(r => (!r.allow || r.allow.has(name)) && (!r.deny || !r.deny.has(name)))
            return admitted ? globalToolDefs.get(name) : undefined
          },
          register(def) {
            ownTools.set(def.name, def)
            rootCtx.emit('tools/change')
            return () => {
              ownTools.delete(def.name)
              rootCtx.emit('tools/change')
            }
          },
          restrict(filter) {
            if (filter.allow === undefined && filter.deny === undefined) {
              throw new Error('tools.restrict({}) is a no-op')
            }
            const names = [...(filter.allow ?? []), ...(filter.deny ?? [])]
            if (names.includes('run_code')) {
              throw new Error('cannot name run_code')
            }
            const unknown = names.filter(n => !globalToolDefs.has(n))
            if (unknown.length > 0) {
              throw new Error(`tools.restrict() names unknown inherited tool "${unknown[0]}"; known inherited tools: ${[...globalToolDefs.keys()].join(', ') || '(none)'}`)
            }
            restrictCallCount += 1
            const compiled = {
              ...(filter.allow !== undefined ? { allow: new Set(filter.allow) } : {}),
              ...(filter.deny !== undefined ? { deny: new Set(filter.deny) } : {}),
            }
            activeRestrictions.add(compiled)
            // Synchronous broadcast BEFORE returning disposer (exact ScopedLayers.effect behavior!)
            rootCtx.emit('tools/change')
            let released = false
            return () => {
              if (released) return
              released = true
              activeRestrictions.delete(compiled)
              rootCtx.emit('tools/change')
            }
          },
          guard(fn) {
            guards.push(fn)
            return () => {
              const idx = guards.indexOf(fn)
              if (idx >= 0) guards.splice(idx, 1)
            }
          },
        },
        systemPrompt: {
          // Exact host SECTION_ORDERS lookup (`DEPLOYMENT_PERSONA` -> undefined!)
          getSectionOrder(orderName) {
            return REAL_SECTION_ORDERS[orderName]
          },
          section(sec) {
            if (!Number.isFinite(sec.order)) {
              throw new TypeError(`prompt section "${sec.name}" order must be a finite number`)
            }
            sections.set(sec.name, sec)
            return () => sections.delete(sec.name)
          },
          context(ctxEntry) {
            if (!Number.isFinite(ctxEntry.order)) {
              throw new TypeError(`prompt context "${ctxEntry.name}" order must be a finite number`)
            }
            contexts.set(ctxEntry.name, ctxEntry)
            return () => contexts.delete(ctxEntry.name)
          },
        },
      },
    }

    liveAgents.set(id, agent)
    return agent
  }

  const api = mockApi(() => registeredApiHandler, '127.0.0.1:43210')
  async function invokeApi(payload) {
    const { status, body } = await api.current(payload)
    return { status, data: body }
  }

  const disposeRoot = applyHost(rootCtx, {}, hostDependencies(tempRoot))

  try {
    assert.equal((await invokeApi({ op: 'model_catalog' })).status, 503, 'a host without a catalog still serves the settings panel')
    // --- H1 & H2: Blank session starts as `standard`, switches to `chat`, then switches back ---
    const switchableAgent = createRealisticAgent('blank-1', 'standard', { provider: 'deepseek', model: 'deepseek-chat' })
    // Emit realistic `{ agent, source }` payload!
    rootCtx.emit('agent/created', { agent: switchableAgent, source: 'new' })
    assert.equal(switchableAgent.inspect.ownTools.size, 0, 'Standard session must not be touched')
    assert.ok(switchableAgent.ctx.tools.get('mnemon_recall'))
    assert.equal(switchableAgent.inspect.guards.length, 0)

    // Switch blank session to `chat` via `agent-preset/selected`
    sessionPresetState.set('blank-1', PRIVATE_PRESET)
    switchableAgent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: PRIVATE_PRESET } })
    rootCtx.emit('agent-preset/selected', 'blank-1', PRIVATE_PRESET)
    rootCtx.emit('session/event', switchableAgent.session, switchableAgent.session.events.at(-1))
    assert.equal(switchableAgent.inspect.getRestrictCalls(), 1, 'two notifications for one selection must not remount')
    assert.equal(switchableAgent.inspect.ownTools.size, 2, 'Switching blank session to chat must attach KB tools')
    assert.equal(switchableAgent.inspect.activeRestrictions.size, 1)
    assert.equal(switchableAgent.ctx.tools.get('mnemon_recall'), undefined)

    // Switch back to `standard` before first turn -> must cleanly detach!
    sessionPresetState.set('blank-1', 'standard')
    switchableAgent.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: 'standard' } })
    rootCtx.emit('agent-preset/selected', 'blank-1', 'standard')
    assert.equal(switchableAgent.inspect.ownTools.size, 0, 'Switching away from chat must detach KB tools')
    assert.equal(switchableAgent.inspect.activeRestrictions.size, 0, 'Switching away must lift chat restrictions')
    assert.ok(switchableAgent.ctx.tools.get('mnemon_recall'), 'Switching away restores Mnemon in standard')
    assert.equal(switchableAgent.inspect.guards.length, 0)
    assert.equal(switchableAgent.inspect.sections.size, 0)
    assert.equal(switchableAgent.inspect.contexts.size, 0)

    // --- Create two concurrent `chat` sessions to verify H5 0-reentry & cross-plugin stability ---
    const chat1 = createRealisticAgent('chat-1', PRIVATE_PRESET, { provider: 'openai-codex', model: 'gpt-5.4' })
    rootCtx.emit('agent/created', { agent: chat1, source: 'new' })

    assert.equal(chat1.inspect.getRestrictCalls(), 1)
    assert.equal(chat1.inspect.activeRestrictions.size, 1)

    for (const def of chat1.inspect.ownTools.values()) {
      assertDshSupportedJsonSchema(def.parameters, `${def.name}.parameters`)
      assertDshSupportedJsonSchema(def.output.schema, `${def.name}.output.schema`)
    }

    // All inherited Mnemon operations (including read-only) are hidden and rejected.
    for (const name of [...globalToolDefs.keys()].filter(n => n.startsWith('mnemon_'))) {
      assert.equal(chat1.ctx.tools.get(name), undefined, name)
      assert.ok(!visibleTools(chat1.ctx.tools, chat1).some(def => def.name === name), name)
      assert.ok(chat1.inspect.guards.some(guard => typeof guard({ name }) === 'string'), name)
      assert.ok(switchableAgent.ctx.tools.get(name), 'standard keeps inherited Mnemon tools')
    }
    assert.ok(chat1.ctx.tools.get('web_search'))
    assert.ok(chat1.ctx.tools.get('grok_imagine'))
    assert.equal(chat1.ctx.tools.get('bash'), undefined)
    assert.equal(chat1.ctx.tools.get('pwsh'), undefined)

    // Direct scoped registrations bypass inherited restrict. The executable
    // guard must deny the call without unregistering another plugin's tool.
    const lateName = 'mnemon_future_image_lookup'
    const lateTool = { name: lateName }
    const stopLate = chat1.ctx.tools.register(lateTool)
    assert.equal(chat1.inspect.ownTools.get(lateName), lateTool)
    assert.ok(chat1.inspect.guards.some(guard => typeof guard({ name: lateName }) === 'string'))
    stopLate()
    const stopStandard = switchableAgent.ctx.tools.register(lateTool)
    assert.equal(switchableAgent.ctx.tools.get(lateName), lateTool)
    assert.equal(switchableAgent.inspect.guards.length, 0)
    stopStandard()

    // Creating a second chat agent registers its own tools and fires `tools/change`:
    // `chat1` MUST perform 0 restriction rebuilds!
    const chat2 = createRealisticAgent('chat-2', PRIVATE_PRESET, { provider: 'xai-oauth', model: 'grok-4.6' })
    rootCtx.emit('agent/created', { agent: chat2, source: 'new' })
    assert.equal(chat1.inspect.getRestrictCalls(), 1, 'chat1 must have 0 rebuilds when chat2 mounts')
    assert.equal(chat2.inspect.getRestrictCalls(), 1)

    // Simulate an unrelated MCP tool connecting (`mcp_github_pr`) + external plugin (`dsh-windows-mcp`) listener
    let externalPluginPingCount = 0
    const stopExternal = rootCtx.on('tools/change', () => {
      externalPluginPingCount += 1
    })
    addGlobalTools('mcp_github_pr')
    rootCtx.emit('tools/change')
    stopExternal()
    assert.equal(chat1.inspect.getRestrictCalls(), 1, 'Unrelated MCP tool change must cause 0 restrict() rebuilds')
    assert.equal(chat2.inspect.getRestrictCalls(), 1)
    assert.equal(externalPluginPingCount, 1)

    // Verify empty-global-tools edge case (Cross-review 2.1): even with 0 global tools, `restrict({ allow: [] })` is installed
    const savedGlobals = [...globalToolDefs.entries()]
    globalToolDefs.clear()
    rootCtx.emit('tools/change')
    const emptyGlobalAgent = createRealisticAgent('chat-empty-global', PRIVATE_PRESET, { provider: 'deepseek', model: 'deepseek-chat' })
    rootCtx.emit('agent/created', { agent: emptyGlobalAgent, source: 'new' })
    assert.equal(emptyGlobalAgent.inspect.getRestrictCalls(), 1, 'Must still install restrict({ allow: [] }) when global toolset is empty')
    assert.equal(emptyGlobalAgent.inspect.activeRestrictions.size, 1)
    for (const [k, v] of savedGlobals) globalToolDefs.set(k, v)
    rootCtx.emit('tools/change')

    // --- 1.6 & 2.2: Strict host prompt interpolation safety (`{{...}}` literal in persona & KB) + section/context split ---
    const callsBeforePersona = chat1.inspect.getRestrictCalls()
    assert.equal(callsBeforePersona, 3, '1 initial + 1 on global clear + 1 on global restore')
    const savedGptPersona = await invokeApi({
      op: 'persona_save',
      family: 'gpt',
      text: '你是 {{model}}（{{family}}）。用户常聊 Vue 语法 {{ user.name }} 与 {{ count + 1 }}。',
      expectedRevision: 'default',
    })
    assert.equal(savedGptPersona.status, 200)
    assert.equal(chat1.inspect.getRestrictCalls(), callsBeforePersona, 'Saving persona must NOT rebuild tool restrictions')

    // Call `chat_kb_note` during Turn 1 with `{{ template_var }}` in title/summary
    const noteTool = chat1.inspect.ownTools.get('chat_kb_note')
    chat1.session.events.push({ type: 'turn/start', data: { turn: 1 } })
    const noteOut = await noteTool.execute(
      {
        title: 'Vue 模板笔记 {{ item.title }}',
        summary: '讨论了双花括号插值 {{ raw_expr }} 的渲染',
        content: '在 Vue 中使用 `{{ msg }}` 绑定文本。',
      },
      { agent: chat1 },
    )
    assert.ok(noteOut.slug)

    const personaSec = chat1.inspect.sections.get('deployment:persona-prefix')
    const kbContext = chat1.inspect.contexts.get('chat-mode:kb-digest')
    assert.equal(personaSec?.complete, true, 'Chat must own the final static prompt, even after late plugin contributions')
    assert.equal(personaSec.interpolate, false)
    assert.equal(kbContext?.required, true)
    assert.equal(kbContext.interpolate, false)

    const renderedPersona = strictHostRender(
      personaSec.text({ agent: chat1, modelSelection: { provider: 'openai-codex', model: 'gpt-5.4' } }),
      personaSec.interpolate,
    )
    assert.ok(renderedPersona.includes('gpt-5.4'))
    assert.ok(renderedPersona.includes('{{ user.name }}'))

    const renderedL0 = strictHostRender(
      kbContext.text({ agent: chat1, modelSelection: { provider: 'openai-codex', model: 'gpt-5.4' } }),
      kbContext.interpolate,
    )
    assert.ok(renderedL0.includes('{{ item.title }}'))

    // Already-admitted snapshots must not replay the stale overview on the next request.
    const obsolete = { name: 'chat-mode:kb-digest', text: '核心速览：旧例会' }
    const sibling = { name: 'another:context', text: '保留 $& 字面值' }
    const snapshot = sections => ({ type: 'user/message', data: { role: 'user',
      source: { kind: 'runtime-context', form: 'snapshot', sections },
      content: [{ type: 'text', text: '<system-reminder>\n' + sections.map(s => s.text).join('\n\n') + '\n</system-reminder>' }],
    } })
    const previous = [snapshot([obsolete, sibling]), snapshot([obsolete]),
      { type: 'user/message', data: { source: { kind: 'user' }, content: [{type: 'text', text: obsolete.text}] }}]
    const replacements = []
    Object.assign(chat2.session, { surface: { nodes: [0, 1, 2] }, eventAt: n => previous[n],
      deriveEventMessage: e => e.data, append: batch => replacements.push(...batch) })
    const preStep = chat2.inspect.agentListeners.get('agent/pre-step')[0]
    const build = chat2.inspect.agentListeners.get('system-prompt/assemble')[0]
    const step = () => preStep({ turn: 2, step: 1, signal: new AbortController().signal }, async () => ({ kind: 'enter', messages: [previous[2].data] }))
    await assert.rejects(step(), /缺少本次组装/)
    await assemble(chat2, build)
    await assert.rejects(build({}, { agent:chat2, toolSet:{} }, async()=>({})), /工具步骤缺失/)
    await assert.rejects(step(), /缺少本次组装/)
    await assemble(chat2, build)
    await step()
    await assert.rejects(step(), /缺少本次组装/)
    assert.deepEqual(replacements.map(r => r[2].sourceEventSeqs), [[0], [1]])
    assert.deepEqual(replacements[0][1].source.sections, [sibling])
    assert.equal(replacements[0][1].content[0].text, '<system-reminder>\n保留 $& 字面值\n</system-reminder>')
    assert.equal(replacements[1][0], 'user/message')
    assert.equal(replacements[1][1].source.form, 'retired-context')
    assert.ok(replacements[1][1].content[0].text.length > 0)

    // The host enforces `complete` after its presentation waterfall; tool declarations are independent.
    assert.match(renderedPersona, /chat_kb_search.*chat_kb_note/)
    assert.doesNotMatch(renderedPersona, /全局记忆只读|mnemon_/)
    assert.ok(!renderedPersona.includes('服务端搜索'))
    const grokPrompt = () => personaSec.text({ agent: chat1, modelSelection: { provider: 'xai-oauth', model: 'grok-4.7' } })
    assert.ok(!grokPrompt().includes('服务端搜索'))
    addGlobalTools('x_keyword_search')
    rootCtx.emit('tools/change')
    assert.ok(grokPrompt().includes('服务端搜索'))
    assert.ok(!personaSec.text({ agent: chat1, modelSelection: { provider: 'openai-codex', model: 'gpt-5.4' } }).includes('服务端搜索'))
    for (const n of ['web_search', 'web_fetch', 'grok_imagine_edit', 'grok_video_generate', 'chat_kb_search', 'chat_kb_note']) {
      assert.ok(chat1.ctx.tools.get(n), `${n} remains available independently of prompt text`)
    }

    // --- K8 & K6: Realistic `user/message` (unwrapped UserMessage), code indentation, distinct image metadata, and note turnId backfill ---
    chat1.session.events.push(
      // Injected Mnemon snapshot must be ignored
      { type: 'user/message', data: { role: 'user', source: { kind: 'dsh-mnemon', form: 'snapshot' }, content: [{ type: 'text', text: 'IGNORE_SNAPSHOT' }] } },
      // Real user message using exact DSH `ImageBlock.attachment` & `FileBlock.attachment` shapes!
      {
        type: 'user/message',
        data: {
          role: 'user',
          source: { kind: 'user' },
          content: [
            { type: 'text', text: '    function hello() {\n      return 42\n    }' },
            { type: 'image', attachment: { attachmentId: 'att_alpha', name: 'sunset.png', mediaType: 'image/png', bytes: 1024, width: 800, height: 600 } },
            { type: 'image', attachment: { attachmentId: 'att_beta', name: 'diagram.webp', mediaType: 'image/webp', bytes: 2048, width: 1200, height: 900 } },
            { type: 'file', attachment: { attachmentId: 'att_pdf', name: 'contract.pdf', bytes: 4096 } },
          ],
        },
      },
      {
        type: 'assistant/message',
        data: {
          message: {
            role: 'assistant',
            source: { provider: 'openai-codex', model: 'gpt-5.4' },
            content: [{ type: 'text', text: '代码缩进与两张图片已收到！' }],
          },
        },
      },
      { type: 'turn/end', data: { turn: 1, reason: { kind: 'complete' } } },
    )
    for (const fn of chat1.inspect.agentListeners.get('session/event') ?? []) {
      fn(chat1.session, chat1.session.events.at(-1))
    }

    // Plugin-only wakeup turn (no real user message) in Turn 2 MUST NOT be archived
    chat1.session.events.push(
      { type: 'turn/start', data: { turn: 2 } },
      { type: 'user/message', data: { role: 'user', source: { kind: 'dsh-call-session', form: 'notice' }, content: [{ type: 'text', text: 'BACKGROUND_PING' }] } },
      { type: 'assistant/message', data: { message: { role: 'assistant', content: [{ type: 'text', text: 'Ack background ping' }] } } },
      { type: 'turn/end', data: { turn: 2, reason: { kind: 'complete' } } },
    )
    for (const fn of chat1.inspect.agentListeners.get('session/event') ?? []) {
      fn(chat1.session, chat1.session.events.at(-1))
    }

    const detailRes = await invokeApi({ op: 'family_detail', family: 'gpt' })
    assert.equal(detailRes.status, 200)
    assert.equal(detailRes.data.recentTurns.length, 1, 'Plugin-only wakeup turn must not be archived')
    const searchTurn1 = await chat1.inspect.ownTools.get('chat_kb_search').execute({ turn_id: 1 }, { agent: chat1 })
    assert.ok(searchTurn1.text.includes('    function hello()'), 'Leading 4-space code indentation must be preserved')
    assert.ok(searchTurn1.text.includes('att_alpha') && searchTurn1.text.includes('att_beta'), 'Distinct image attachments must retain distinct IDs')

    const noteCardAfterTurn = detailRes.data.cards.find(c => c.slug === noteOut.slug)
    assert.deepEqual(noteCardAfterTurn?.sourceTurnIds, [1], 'K6: chat_kb_note card must have its turnId backfilled on turn/end')

    // --- U1 & Forbidden Tool Lock: Concurrent UI panels must not restore revoked permissions or allow forbidden tools ---
    // Panel A & Panel B both load initial state (`toolsRevision = 1`)
    const initialSnap = (await invokeApi({ op: 'state' })).data
    const rev1 = initialSnap.settingsMeta.toolsRevision

    for (const name of ['bash', 'mnemon_remember', 'mnemon_recall', 'mnemon_future_image_lookup','session_read','session_wait','conversation_read','board_list']) {
      const badToolSave = await invokeApi({ op: 'save_policy', policy: { extraAllowedTools: [name] } })
      assert.equal(badToolSave.status, 400, name)
      assert.ok(Object.values(badToolSave.data).some(value => typeof value === 'string' && value.includes(name)), name)
    }
    const listedTools = [initialSnap.allowedTools, initialSnap.builtinAllowedTools, initialSnap.forbiddenTools,
      initialSnap.environment.activeAllowedTools.map(item => item.name),
      initialSnap.environment.blockedOtherTools.map(item => item.name)].flat()
    assert.ok(!listedTools.some(name => String(name).startsWith('mnemon_')), 'settings lists cannot recommend or advertise Mnemon tools')

    // Panel A grants custom safe tool `voice_tts`, then revokes it
    const grantRes = await invokeApi({
      op: 'save_policy',
      expectedToolsRevision: rev1,
      extraToolsEdited: true,
      policy: { extraAllowedTools: ['voice_tts'] },
    })
    assert.equal(grantRes.status, 200)
    const rev2 = grantRes.data.settingsMeta.toolsRevision

    const revokeRes = await invokeApi({
      op: 'save_policy',
      expectedToolsRevision: rev2,
      extraToolsEdited: true,
      policy: { extraAllowedTools: [] },
    })
    assert.equal(revokeRes.status, 200)
    assert.deepEqual(revokeRes.data.settings.extraAllowedTools, [])

    // Stale Panel B (still holding `rev2` and `['voice_tts']` in its untouched input!) changes only `consolidateIdleMinutes: 8`
    const stalePanelBSave = await invokeApi({
      op: 'save_policy',
      expectedToolsRevision: rev2,
      extraToolsEdited: false,
      policy: {
        consolidateIdleMinutes: 8,
        extraAllowedTools: ['voice_tts'],
      },
    })
    assert.equal(stalePanelBSave.status, 200)
    assert.equal(stalePanelBSave.data.settings.consolidateIdleMinutes, 8)
    assert.deepEqual(stalePanelBSave.data.settings.extraAllowedTools, [], 'U1: Stale panel must NOT restore revoked extraAllowedTools!')

    // If Stale Panel B explicitly tries to edit `extraAllowedTools` using outdated `rev2`, server returns 409 Conflict
    const staleConflict = await invokeApi({
      op: 'save_policy',
      expectedToolsRevision: rev2,
      extraToolsEdited: true,
      policy: { extraAllowedTools: ['other_safe_tool'] },
    })
    assert.equal(staleConflict.status, 409)

    // Legacy `save_persona` endpoint is completely removed (returns 400 EBADOP); per-family `persona_save` files preserve each family independently!
    assert.equal((await invokeApi({ op: 'save_persona', target: 'deepseek', text: '旧接口' })).status, 400)
    assert.equal((await invokeApi({ op: 'persona_save', family: 'deepseek', text: 'DeepSeek 专属人设', expectedRevision: 'default' })).status, 200)
    assert.equal((await invokeApi({ op: 'persona_save', family: 'claude', text: 'Claude 专属人设', expectedRevision: 'default' })).status, 200)
    const finalSnap = (await invokeApi({ op: 'state' })).data
    assert.equal(finalSnap.settings.familyPersonas, undefined)
    assert.equal(finalSnap.settings.defaultPersona, undefined)
    assert.equal((await invokeApi({ op: 'persona_get', family: 'deepseek' })).data.persona.text, 'DeepSeek 专属人设')
    assert.equal((await invokeApi({ op: 'persona_get', family: 'claude' })).data.persona.text, 'Claude 专属人设')
    assert.ok((await invokeApi({ op: 'persona_get', family: 'gpt' })).data.persona.text.includes('Vue'))
    assert.equal(finalSnap.runtimeStatus.healthy, true)

    // Cold restoration uses the committed event, not the initial preset in the header.
    for (const [label, headerPreset, committedPreset, depth, attaches] of [
      ['entered', 'standard', PRIVATE_PRESET, 0, true],
      ['left', PRIVATE_PRESET, 'chat', 0, false],
      ['official', 'chat', null, 0, false],
      ['unknown', 'local-chat-kb-unknown', null, 0, false],
      ['child', PRIVATE_PRESET, null, 1, false],
    ]) {
      const restored = createRealisticAgent(`restored-${label}`, headerPreset, { provider: 'openai-codex', model: 'gpt-5.4' })
      sessionPresetState.delete(restored.id)
      restored.session.header.delegationDepth = depth
      if (depth) restored.session.header.origin = 'subagent'
      if (committedPreset) restored.session.events.push({ type: 'agent-preset/selected', data: { agentPreset: committedPreset } })
      const durable = structuredClone(restored.session.events)
      rootCtx.emit('agent/created', { agent: restored, source: 'restore' })
      assert.equal(restored.inspect.ownTools.size, attaches ? 2 : 0, label)
      assert.equal(restored.inspect.activeRestrictions.size, attaches ? 1 : 0, label)
      assert.equal(restored.inspect.guards.length > 0, attaches, label)
      assert.equal(restored.inspect.sections.size > 0, attaches, label)
      assert.equal(restored.inspect.contexts.size > 0, attaches, label)
      assert.equal(Boolean(restored.inspect.agentListeners.get('session/event')?.length), attaches, label)
      assert.equal(Boolean(restored.ctx.tools.get('mnemon_recall')), !attaches, label)
      assert.deepEqual(restored.session.events, durable, `opening ${label} must not rewrite its history`)
    }
  } finally {
    if (typeof disposeRoot === 'function') disposeRoot()
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('5. Client module, dynamic settings.section slot, and static metadata integrity', async t => {
  const pkg = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
  const zh = JSON.parse(readFileSync(join(PKG_ROOT, 'locale', 'zh.json'), 'utf8'))
  const en = JSON.parse(readFileSync(join(PKG_ROOT, 'locale', 'en.json'), 'utf8'))
  assert.equal(pkg.name, '@lostgost/dsh-chat-mode')
  assert.equal(pkg.version, '0.4.3')
  assert.ok(pkg.files.includes('src/timezone.js'))
  assert.equal(Object.hasOwn(pkg, 'private'), false)
  assert.equal(pkg.license, 'MIT')
  assert.deepEqual(pkg.publishConfig, { registry: 'https://registry.npmjs.org/', access: 'public', tag: 'latest' })
  assert.equal(pkg.engines.dsh, '>=0.3.0-rc.2 <0.4.0-0 || >=0.4.0-rc.1 <0.4.1-0')
  assert.equal(API_ROUTE_PATH, TEST_API_PATH)
  assert.ok(existsSync(join(PKG_ROOT, pkg.icon)))
  for (const locale of [zh, en]) {
    assert.ok(locale.meta.title)
    assert.ok(locale.meta.description.includes('保存策略与白名单'))
    assert.equal(Object.hasOwn(locale.meta, 'detail'), false, 'the README fallback must not load a private preview')
  }
  const read = path => readFileSync(join(PKG_ROOT, path), 'utf8')
  const patch = read(pkg.dsh.bundle.patch)
  assert.ok(patch.includes(`name: '${pkg.name}'`))
  assert.ok(patch.includes(`name: '${pkg.name}/native'`))
  assert.ok(patch.includes('id: local-chat-kb-host'))
  assert.ok(patch.includes('id: preset-local-chat-kb'))
  assert.match(read('LICENSE'), /Copyright \(c\) 2026 lostgost/)
  for (const [path, other, toEnglish, toChinese] of [
    ['README.md', 'docs/README.en.md', 'docs/README.en.md', '../README.md'],
    ['CHANGELOG.md', 'docs/CHANGELOG.en.md', 'docs/CHANGELOG.en.md', '../CHANGELOG.md'],
    ['docs/DETAIL.md', 'docs/DETAIL.en.md', 'DETAIL.en.md', 'DETAIL.md'],
  ]) {
    assert.ok(pkg.files.includes(path) && pkg.files.includes(other))
    assert.ok(read(path).includes(`](${toEnglish})`))
    assert.ok(read(other).includes(`](${toChinese})`))
  }
  assert.equal(pkg.files.some(path => /^(?:docs|test)(?:\/\*|$)|preview|DETAIL\.zh/.test(path)), false)

  let loadedPayload = null
  const previousWindow = globalThis.window
  t.after(() => {
    if (previousWindow === undefined) delete globalThis.window
    else globalThis.window = previousWindow
  })
  globalThis.window = {
    __ModuleLoader__: {
      load(payload) {
        loadedPayload = payload
      },
    },
  }
  const state = Promise.withResolvers()
  t.mock.method(globalThis, 'fetch', () => state.promise)

  await import(`../client.js?v=${Date.now()}`)
  assert.ok(loadedPayload)
  assert.equal(loadedPayload.id, pkg.name)

  const fakeReact = {
    createElement: (...args) => args,
    Fragment: Symbol('Fragment'),
    useState: init => [init, () => {}],
    useEffect: () => {},
    useRef: init => ({ current: init }),
  }
  const clientMod = loadedPayload.factory((modName) => {
    assert.equal(modName, 'react')
    return fakeReact
  })

  const activeRegistrations = new Set()
  let active = 'zh'
  const locale = { getSnapshot: () => ({ active }) }
  clientMod.apply({
    get locale() {
      assert.ok(clientMod.inject.includes('locale'), 'cannot get property "locale" without inject')
      return locale
    },
    slots: {
      entries: () => [],
      inject(_name, cb) {
        return cb()
      },
      register(opts, comp) {
        const entry = { opts, comp }
        activeRegistrations.add(entry)
        return () => activeRegistrations.delete(entry)
      },
    },
  })

  // The settings shell can resolve the label before the initial state request completes.
  assert.ok(clientMod.inject.includes('slots'))
  const nav = [...activeRegistrations].find(r => r.opts.id === 'local-chat-kb-settings')
  assert.equal(nav.opts.name, 'settings.section')
  assert.equal(nav.opts.label(), '对话模式（本地记忆）')
  active = 'en'
  assert.equal(nav.opts.label(), 'Chat (Local Memory)')
  active = 'zh-CN'
  assert.equal(nav.opts.label(), '对话模式（本地记忆）')
  assert.ok(clientMod.inject.includes('locale'))

  state.resolve({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, settings: { showSettingsNav: false } }) })
  await new Promise(resolve => setImmediate(resolve))
  const activeSlotNames = [...activeRegistrations].map(r => r.opts.name)
  assert.ok(activeSlotNames.includes('plugins.bundle.config'))
  assert.ok(!activeSlotNames.includes('settings.section'), '`showSettingsNav: false` must dynamically unmount settings.section!')
})


test('6. Round-2 audit data & atomicity regressions: R1/N1/N4 slug idempotency, R4 batch atomicity, R5 full-card overflow & >8K turn chunking, R6/N2 cardUid & delete history restore', async () => {
  const { normalizeCardSlug } = await import('../src/kb-store.js')
  const { extractCompletedTurn } = await import('../src/index.js')
  const tempRoot = makeTemp('dsh-chat-r2-data-')

  try {
    // --- R1 + N1 + N4: Slug idempotency across 63-char trailing `-`, CJK Extension B surrogate pairs, and Windows `index`/`CON` ---
    {
      const kb = new ChatKnowledgeBaseManager(join(tempRoot, 'r1'))
      const t63 = 'a'.repeat(63)
      const cardA = kb.upsertCard('gpt', { title: t63, content: 'A正文' })
      const cardB = kb.upsertCard('gpt', { title: `${t63} more`, content: 'B正文' })
      assert.equal(normalizeCardSlug(cardA.slug), cardA.slug)
      assert.equal(normalizeCardSlug(cardB.slug), cardB.slug)
      assert.notEqual(cardA.slug, cardB.slug)
      assert.equal(kb.getCard('gpt', cardB.slug)?.content, 'B正文')
      kb.deleteCard('gpt', cardB.slug)
      assert.deepEqual(kb.listCards('gpt').map(c => c.content), ['A正文'], 'R1: Deleting B must NEVER delete A!')

      // N1: CJK Extension B character `𠀀` (U+20000, 2 UTF-16 code units) at position 64
      const extTitle = 'x'.repeat(63) + '𠀀' + '尾'
      const extSlug = normalizeCardSlug('', extTitle)
      assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(extSlug), false, 'N1: Must NEVER split UTF-16 surrogate pair')
      assert.equal(normalizeCardSlug(extSlug), extSlug)
      const extCard = kb.upsertCard('gpt', { title: extTitle, content: '生僻字正文' })
      assert.equal(kb.getCard('gpt', extCard.slug)?.content, '生僻字正文')

      // N4: Windows reserved device names & case-insensitive `INDEX.md` collision
      for (const specialTitle of ['CON', 'nul', 'aux', 'com1', 'index']) {
        const c = kb.upsertCard('gpt', { title: specialTitle, content: `正文-${specialTitle}` })
        assert.equal(normalizeCardSlug(c.slug), c.slug)
        assert.equal(kb.getCard('gpt', c.slug)?.content, `正文-${specialTitle}`)
        const mirrorText = readFileSync(join(tempRoot, 'r1', 'gpt', 'wiki', `${c.slug}.md`), 'utf8')
        assert.ok(mirrorText.includes(`正文-${specialTitle}`), `Mirror for "${specialTitle}" must not be overwritten by INDEX.md`)
      }
      const indexMd = readFileSync(join(tempRoot, 'r1', 'gpt', 'wiki', 'INDEX.md'), 'utf8')
      assert.ok(indexMd.includes('对话专属知识库索引'))

      // Single-char CJK query in long sentence + strict invalid calendar date rejection
      kb.recordTurn({ family: 'gpt', sessionId: 'cjk', turnNumber: 1, userText: '傍晚西湖边有一只仙鹤飞过水面', assistantText: '画面很美' })
      assert.equal(kb.search('gpt', { query: '鹤', scope: 'turns' }).turns.length, 1, 'Single-character CJK search must match long sentences')
      assert.throws(() => kb.search('gpt', { dateFrom: '2026-02-30' }), /非法日历日期/)
      assert.throws(() => kb.search('gpt', { dateTo: 'not-a-date' }), /无法解析/)

      kb.closeAll()
    }

    // --- R3: Exact `TurnEndReasonMap` preservation (`max-tokens`, `blocked`, `forked`, `interrupted`, `aborted`, `error`, `completed`) ---
    {
      const mapping = {}
      for (const kind of ['completed', 'aborted', 'error', 'max-tokens', 'blocked', 'interrupted', 'forked']) {
        const events = [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'user/message', data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '问' }] } },
          { type: 'assistant/message', data: { turn: 1, step: 1, message: { role: 'assistant', source: { kind: 'model', provider: 'p', model: 'm' }, content: [{ type: 'text', text: '答' }] } } },
          { type: 'turn/end', data: { turn: 1, reason: { kind } } },
        ]
        mapping[kind] = extractCompletedTurn({ header: {}, snapshotEvents: () => events }, 1).endReason
      }
      assert.equal(mapping.completed, 'complete')
      assert.equal(mapping.aborted, 'cancelled')
      assert.equal(mapping.error, 'error')
      assert.equal(mapping['max-tokens'], 'max-tokens')
      assert.equal(mapping.blocked, 'blocked')
      assert.equal(mapping.interrupted, 'interrupted')
      assert.equal(mapping.forked, 'forked')
    }

    // --- R4: Corrupt `upserts`, `[true]` turn ID, duplicate batch slug, and partial-batch failure rollback ---
    {
      const badPayloads = [
        { upserts: { slug: 'x', title: 't', content: 'c' }, processedTurnIds: [1] },
        { upserts: [{ slug: 'x', title: 't' }], processedTurnIds: [1] },
        { upserts: [], processedTurnIds: [true] },
        {
          overview: '不应落盘的脏总览',
          upserts: [
            { slug: 'ok-card', title: '好卡', content: '合法正文', sourceTurnIds: [1] },
            { slug: 'bad-card', title: '坏卡', content: '   ', sourceTurnIds: [1] },
          ],
          processedTurnIds: [1],
        },
        {
          upserts: [
            { slug: 'dup', title: '卡1', content: '内容1', sourceTurnIds: [1] },
            { slug: 'dup', title: '卡2', content: '内容2', sourceTurnIds: [1] },
          ],
          processedTurnIds: [1],
        },
      ]

      for (let i = 0; i < badPayloads.length; i += 1) {
        const dir = join(tempRoot, `r4-${i}`)
        const kb = new ChatKnowledgeBaseManager(dir)
        const settings = new SettingsStore(dir, {})
        kb.recordTurn({ family: 'gpt', sessionId: 's', turnNumber: 1, userText: '重要事实', assistantText: '收到', provider: 'p', model: 'm' })
        const c = new KnowledgeConsolidator({
          kb,
          settings,
          resolveLlm: () => ({
            async *stream() {
              yield { type: 'text-delta', text: JSON.stringify(badPayloads[i]) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })
        await assert.rejects(() => c.consolidateFamily('gpt', { manual: true }), `Bad payload #${i} must reject`)
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 1)
        assert.equal(kb.listCards('gpt').length, 0, `R4: Partial batch #${i} must roll back 100% cleanly`)
        assert.equal(kb.getMeta('gpt', 'overview') ?? '', '', 'Overview must not be dirtied on batch failure')
        c.dispose()
        kb.closeAll()
      }
    }

    // --- R5: 32,000-char full card spills into continuation card + >8,000-char turn sliding window cursor ---
    {
      const dir = join(tempRoot, 'r5')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      let c
      try {
        kb.upsertCard('gpt', { slug: 'big', title: '满容量大卡', content: '旧'.repeat(32_000) })

        // >14,500-char user message with unique fact in the MIDDLE (around char ~9,100, beyond first 8,000-char window!)
        const longUserMsg = `${'前段铺垫文字。'.repeat(1300)}【中段核心事实：用户新养了一只绿孔雀】${'尾段收束文字。'.repeat(800)}`
        assert.ok(longUserMsg.length > 14_000)
        kb.recordTurn({ family: 'gpt', sessionId: 's5', turnNumber: 1, userText: longUserMsg, assistantText: '记下了', provider: 'p', model: 'm' })

        const seenPrompts = []
        let step = 0
        c = new KnowledgeConsolidator({
          kb,
          settings,
          resolveLlm: () => ({
            async *stream(req) {
              const p = req.messages[0].content[0].text
              seenPrompts.push(p)
              step += 1
              const body = step === 1
                ? { upserts: [], processedTurnIds: [1] }
                : {
                    upserts: [{ slug: 'big', title: '满容量大卡', content: '新事实：养了一只绿孔雀', sourceTurnIds: [1] }],
                    processedTurnIds: [1],
                  }
              yield { type: 'text-delta', text: JSON.stringify(body) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })

        // Single manual run iterates across both windows of Turn #1!
        const res = await c.consolidateFamily('gpt', { manual: true })
        assert.equal(seenPrompts.length, 2, '14K-char turn must be read across 2 contiguous slices before completion')
        assert.ok(seenPrompts.some(p => p.includes('绿孔雀')), 'Middle fact at char ~9,100 must be presented to the consolidator')
        assert.equal(res.remainingTurns, 0)

        const allCards = kb.listCards('gpt')
        assert.equal(allCards.length, 2, 'R5: Appending to full 32K card must create an overflow continuation card')
        assert.ok(allCards.some(card => card.content.includes('绿孔雀')), 'New fact must be durably stored in overflow card')
        assert.equal(kb.getCard('gpt', 'big').content.length, 32_000, 'Original 32K card remains intact')
      } finally {
        c?.dispose()
        kb.closeAll()
      }
    }

    // --- R6 + N2: Delete + same-slug recreate (`cardUid` mismatch) & final-version delete archiving + restore ---
    {
      const dir = join(tempRoot, 'r6')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      const v1 = kb.upsertCard('gpt', { slug: 'diary', title: '日记', content: '旧日记 v1' })
      const v2 = kb.upsertCard('gpt', { slug: 'diary', title: '日记', content: '旧日记 v2 最终版' })
      assert.equal(v1.cardUid, v2.cardUid)
      assert.equal(v2.revision, 2)

      kb.recordTurn({ family: 'gpt', sessionId: 's6', turnNumber: 1, userText: '补充旧日记', assistantText: '好', provider: 'p', model: 'm' })

      let recreated = false
      const c = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            if (!recreated) {
              recreated = true
              // Delete `diary` (v2) and recreate a brand-new `diary` (v1, new cardUid!) while LLM is running
              kb.deleteCard('gpt', 'diary', { expectedCardUid: v2.cardUid, expectedRevision: v2.revision })
              kb.upsertCard('gpt', { slug: 'diary', title: '全新日记', content: '全新独立卡片 v1' })
            }
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                upserts: [{ slug: 'diary', title: '日记', content: '来自旧快照的覆盖尝试', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      try {
        const r = await c.consolidateFamily('gpt', { manual: true })
        assert.equal(r.conflictsSkipped, 1)
        assert.equal(kb.getCard('gpt', 'diary')?.content, '全新独立卡片 v1', 'R6: Recreated v1 card with new cardUid must NOT be overwritten!')
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 1, 'R6: Conflicted turn must remain unconsolidated!')

        // N2: Deleted `v2 最终版` is preserved in `card_history` under its own `cardUid` and can be restored cleanly!
        const deletedHist = kb.listCardHistory('gpt', { eventType: 'delete' })
        assert.equal(deletedHist.length, 1)
        assert.ok(deletedHist[0].content.includes('旧日记 v2 最终版'))
        const restored = kb.restoreCardFromHistory('gpt', deletedHist[0].historyId)
        assert.notEqual(restored.slug, 'diary', 'Restoring when original slug is occupied by a new card allocates a unique slug')
        assert.ok(restored.content.includes('旧日记 v2 最终版'))
      } finally {
        c.dispose()
        kb.closeAll()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('7. Round-2 host, multi-store config, R2a tool route, R8 fail-closed mount, and durable backoff regressions', async () => {
  const tempRoot = makeTemp('dsh-chat-r2-host-')

  try {
    // --- R7 + N4 + Legacy half-config + Multi-store disk sync ---
    {
      const cfgDir = join(tempRoot, 'cfg')
      const storeA = new SettingsStore(cfgDir, { consolidateIdleMinutes: 5, digestMaxChars: 2200 })
      const storeB = new SettingsStore(cfgDir, { consolidateIdleMinutes: 5, digestMaxChars: 2200 })

      // N4: Saving one policy field does NOT freeze untouched Cordis fields!
      storeA.savePolicyPatch({ showSettingsNav: false }, { dirtyFields: ['showSettingsNav'] })
      storeA.updateFromCordis({ consolidateIdleMinutes: 30, digestMaxChars: 4000 })
      assert.equal(storeA.get().consolidateIdleMinutes, 30, 'N4: Untouched fields must still follow Cordis updates')
      assert.equal(storeA.get().digestMaxChars, 4000)

      // G-R7: Window A disables `autoConsolidate`; stale Window B submits full old object changing only `consolidateIdleMinutes: 8`
      const stalePolicy = { ...storeB.get() }
      storeA.savePolicyPatch({ autoConsolidate: false }, { dirtyFields: ['autoConsolidate'] })
      assert.equal(storeA.get().autoConsolidate, false)

      storeB.savePolicyPatch({ ...stalePolicy, consolidateIdleMinutes: 8 }, { expectedToolsRevision: 1, extraToolsEdited: false })
      assert.equal(storeB.get().consolidateIdleMinutes, 8)
      assert.equal(storeB.get().autoConsolidate, false, 'R7: Stale full-form submit from B must NOT flip autoConsolidate back to true!')

      // Multi-store permission sync: Store A grants then revokes tool; Store B saves unrelated policy -> revoked tool stays revoked!
      storeA.savePolicyPatch({ extraAllowedTools: ['safe_tts'] }, { dirtyFields: ['extraAllowedTools'] })
      storeA.savePolicyPatch({ extraAllowedTools: [] }, { dirtyFields: ['extraAllowedTools'] })
      storeB.savePolicyPatch({ digestMaxChars: 2600 }, { dirtyFields: ['digestMaxChars'] })
      assert.deepEqual(storeB.get().extraAllowedTools, [], 'Multi-store unrelated policy save must re-read disk and never restore revoked tools')
    }

    // --- Durable SQLite failure backoff across restarts ---
    {
      const bDir = join(tempRoot, 'backoff')
      const kb1 = new ChatKnowledgeBaseManager(bDir)
      const s1 = new SettingsStore(bDir, {})
      kb1.recordTurn({ family: 'claude', sessionId: 'b1', turnNumber: 1, userText: '测试退避', assistantText: '好', provider: 'p', model: 'm' })
      const c1 = new KnowledgeConsolidator({
        kb: kb1,
        settings: s1,
        resolveLlm: () => ({
          async *stream() {
            yield { type: 'finish', reason: { kind: 'error', failure: { message: '模拟持续故障' } } }
          },
        }),
      })
      for (let i = 0; i < 4; i += 1) {
        await assert.rejects(() => c1.consolidateFamily('claude', { manual: false }))
      }
      assert.equal(c1.getBackoffStatus('claude')?.paused, true)
      c1.dispose()
      kb1.closeAll()

      // Reopen in a brand-new process/instance -> `paused: true` must persist!
      const kb2 = new ChatKnowledgeBaseManager(bDir)
      const s2 = new SettingsStore(bDir, {})
      const c2 = new KnowledgeConsolidator({ kb: kb2, settings: s2, resolveLlm: () => null })
      assert.equal(c2.getBackoffStatus('claude')?.paused, true, 'Circuit-breaker pause must survive across restarts')
      assert.equal(c2.getBackoffStatus('claude')?.failures, 4)
      c2.dispose()
      kb2.closeAll()
    }

    // --- R2a (mid-step model switch tool routing) & R8 (fail-closed mount rejection) ---
    {
      const hDir = join(tempRoot, 'host-r2a-r8')
      const listeners = new Map()
      const rootCtx = {
        on(ev, fn) {
          const arr = listeners.get(ev) ?? []
          arr.push(fn)
          listeners.set(ev, arr)
          return () => {}
        },
        emit(ev, ...args) {
          for (const fn of listeners.get(ev) ?? []) fn(...args)
        },
        effect: fn => fn(),
        inject() {},
        get: () => undefined,
      }
      const stopHost = applyHost(rootCtx, {}, hostDependencies(hDir))

      // R8: Creating a `chat` agent without `tools.restrict` / `tools.guard` MUST throw on `agent/created`!
      const brokenChatAgent = {
        id: 'broken-chat',
        session: { id: 'broken-chat', header: { id: 'broken-chat', agentPreset: PRIVATE_PRESET } },
        ctx: {
          effect: fn => fn(),
          tools: { register: () => () => {} }, // Missing `guard` and `restrict`!
        },
      }
      assert.throws(
        () => rootCtx.emit('agent/created', { agent: brokenChatAgent, source: 'new' }),
        /安全隔离接口/,
        'R8: Critical isolation failure must throw on agent/created so DSH rolls back the session',
      )

      // R2a: GPT step recorded in `requestHeader()`, user selects pending `grok` in `model.current()` BEFORE `chat_kb_note` runs
      const registeredTools = new Map()
      const validChatAgent = {
        id: 'r2a-session',
        // Next-step pending model is already `grok-4.6`, while current executing step's recorded header is `gpt-5.4`!
        model: { current: () => ({ provider: 'xai-oauth', model: 'grok-4.6' }) },
        session: {
          id: 'r2a-session',
          header: { id: 'r2a-session', agentPreset: PRIVATE_PRESET },
          requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.4' } }),
          events: [{ type: 'turn/start', data: { turn: 1 } }],
        },
        ctx: {
          effect: fn => fn(),
          on: () => () => {},
          tools: {
            getAll: () => [],
            get: () => undefined,
            register(def) { registeredTools.set(def.name, def); return () => {} },
            restrict: () => () => {},
            guard: () => () => {},
          },
          systemPrompt: {
            getSectionOrder: () => 0,
            section: () => () => {},
            context: () => () => {},
          },
        },
      }
      rootCtx.emit('agent/created', { agent: validChatAgent, source: 'new' })
      const noteRes = await registeredTools.get('chat_kb_note').execute(
        { title: '当前步归属测试', content: '由 GPT 步发起的笔记' },
        { agent: validChatAgent },
      )
      assert.equal(noteRes.family, 'gpt', 'R2a: Tool call must write to current step recorded family (gpt), NOT pending next-step family (grok)!')

      stopHost()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})


test('8. Round-3 audit data, consolidator & search regressions (T2.1/A4, T2.2, T3.1-T3.4, T6.2, T6.3/A5/A6, A1, A3)', async () => {
  const tempRoot = makeTemp('dsh-chat-r3-data-')

  try {
    // --- T2.1 + A4: Mixed conflict/success batch must NOT publish stale overview or duplicate overflow cards on retry ---
    {
      const dir = join(tempRoot, 't2-mixed')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      try {
        kb.upsertCard('gpt', { slug: 'diet', category: 'preference', title: '饮食偏好', summary: '素食', content: '之前吃素' })
        kb.upsertCard('gpt', { slug: 'big', category: 'topic', title: '满卡', summary: '满', content: 'A'.repeat(32_000) })
        kb.recordTurn({ family: 'gpt', sessionId: 's1', turnNumber: 1, userText: '我改吃荤了，并且买了新相机', assistantText: '记下', provider: 'p', model: 'm' })

        let runNum = 0
        const c = new KnowledgeConsolidator({
          kb,
          settings,
          resolveLlm: () => ({
            async *stream() {
              runNum += 1
              if (runNum === 1) {
                // Concurrent user edit to `diet` during LLM call
                kb.upsertCard('gpt', { slug: 'diet', category: 'preference', title: '饮食偏好', summary: '改吃荤', content: '用户明确更正：改吃荤，不吃素' })
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    overview: '旧总览：用户偏好素食',
                    upserts: [
                      { slug: 'diet', category: 'preference', title: '饮食偏好', summary: '素食', content: '仍偏好素食', sourceTurnIds: [1] },
                      { slug: 'big', category: 'topic', title: '满卡', summary: '新相机', content: '新购入胶片相机 M6', sourceTurnIds: [1] },
                    ],
                    processedTurnIds: [1],
                  }),
                }
              } else {
                // Second run sees v2 `diet` cleanly
                yield {
                  type: 'text-delta',
                  text: JSON.stringify({
                    overview: '新总览：用户改吃荤，且购入胶片相机 M6',
                    upserts: [
                      { slug: 'diet', category: 'preference', title: '饮食偏好', summary: '改吃荤', content: '用户明确更正：改吃荤，不吃素（已确认）', sourceTurnIds: [1] },
                      { slug: 'big', category: 'topic', title: '满卡', summary: '新相机', content: '新购入胶片相机 M6', sourceTurnIds: [1] },
                    ],
                    processedTurnIds: [1],
                  }),
                }
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })

        // Run 1: conflict on `diet` -> must withhold stale overview AND defer coupled `big` card!
        const r1 = await c.consolidateFamily('gpt', { manual: true })
        assert.equal(r1.conflictsSkipped, 1)
        assert.equal(r1.upsertedCards, 0, 'T2.1: Coupled card from blocked turn must be deferred, not half-committed')
        assert.equal(r1.processedTurns, 0)
        assert.equal(r1.remainingTurns, 1)
        assert.equal(kb.getMeta('gpt', 'overview'), undefined, 'T2.1/A4: Stale overview MUST NOT be published on conflict')
        assert.equal(kb.listCards('gpt').length, 2, 'No premature continuation card before retry')

        // Run 2: retries cleanly -> publishes accurate overview + EXACTLY ONE continuation card!
        const r2 = await c.consolidateFamily('gpt', { manual: true })
        assert.equal(r2.conflictsSkipped, 0)
        assert.equal(r2.processedTurns, 1)
        assert.equal(r2.remainingTurns, 0)
        assert.equal(kb.getMeta('gpt', 'overview'), '新总览：用户改吃荤，且购入胶片相机 M6')
        const contCards = kb.listCards('gpt').filter(card => card.slug.startsWith('big-part'))
        assert.equal(contCards.length, 1, 'T2.1: Retry must create EXACTLY ONE continuation card, never a duplicate')
        c.dispose()
      } finally {
        kb.closeAll()
      }
    }

    // --- T2.2: Strict protocol rejections (missing `upserts`, out-of-batch `processedTurnIds`, out-of-batch `sourceTurnIds`) ---
    {
      const dir = join(tempRoot, 't2-strict')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      try {
        kb.recordTurn({ family: 'gpt', sessionId: 's1', turnNumber: 1, userText: '测试', assistantText: '好', provider: 'p', model: 'm' })
        const badResponses = [
          { processedTurnIds: [1] }, // missing `upserts`
          { upserts: [], processedTurnIds: [1, 999] }, // out-of-batch processedTurnIds
          { upserts: [{ slug: 'x', title: 'T', content: 'C', sourceTurnIds: [999] }], processedTurnIds: [1] }, // out-of-batch sourceTurnIds
          { upserts: [{ slug: 'x', title: 'T', content: 'C' }], processedTurnIds: [1] }, // missing sourceTurnIds
        ]
        let idx = 0
        const c = new KnowledgeConsolidator({
          kb,
          settings,
          resolveLlm: () => ({
            async *stream() {
              yield { type: 'text-delta', text: JSON.stringify(badResponses[idx++]) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })
        for (let i = 0; i < badResponses.length; i += 1) {
          await assert.rejects(() => c.consolidateFamily('gpt', { manual: true }))
          assert.equal(kb.countUnconsolidatedTurns('gpt'), 1)
          assert.equal(kb.listCards('gpt').length, 0)
        }
        c.dispose()
      } finally {
        kb.closeAll()
      }
    }

    // --- T3.1: Full 32,000-char append onto 32,000-char full card preserves ALL 32,000 chars (0 tail loss!) ---
    {
      const dir = join(tempRoot, 't3-full')
      const kb = new ChatKnowledgeBaseManager(dir)
      try {
        kb.upsertCard('gpt', { slug: 'big', category: 'topic', title: '满卡', content: 'A'.repeat(32_000) })
        const tailMarker = 'TAIL_MARKER_1234567'
        const maxAppend = 'B'.repeat(32_000 - tailMarker.length) + tailMarker
        assert.equal(maxAppend.length, 32_000)

        const cont = kb.upsertCard(
          'gpt',
          { slug: 'big', title: '满卡', content: maxAppend, sourceTurnIds: [1] },
          { appendOnly: true },
        )
        assert.notEqual(cont.slug, 'big')
        assert.equal(cont.continuedFromSlug, 'big')
        assert.equal(cont.content.length, 32_000, 'T3.1: Must preserve all 32,000 chars without prefix stealing')
        assert.ok(cont.content.endsWith(tailMarker), 'T3.1: Tail marker must remain intact')
      } finally {
        kb.closeAll()
      }
    }

    // --- T3.2: Negation/affirmative substring coexistence ("不喜欢喝咖啡。" vs "喜欢喝咖啡。") ---
    {
      const dir = join(tempRoot, 't3-negation')
      const kb = new ChatKnowledgeBaseManager(dir)
      try {
        const oldBody = `记录：用户之前不喜欢喝咖啡。\n${'背景详情。'.repeat(2500)}`
        assert.ok(oldBody.length > 12_000)
        const v1 = kb.upsertCard('gpt', { slug: 'coffee', category: 'preference', title: '饮品', content: oldBody })

        const v2 = kb.upsertCard(
          'gpt',
          { slug: 'coffee', title: '饮品', content: '喜欢喝咖啡。', sourceTurnIds: [2] },
          { appendOnly: true, expectedCardUid: v1.cardUid, expectedRevision: v1.revision },
        )
        assert.equal(v2.revision, 2)
        assert.ok(v2.content.length > oldBody.length, 'T3.2: Affirmative fact must NOT be swallowed by negation substring')
        assert.ok(v2.content.includes('不喜欢喝咖啡。'))
        assert.ok(v2.content.includes('### 增量补充\n喜欢喝咖啡。'))

        // Exact block duplicate with same sourceTurnIds is a true no-op (no fake revision bump)
        const noop = kb.upsertCard(
          'gpt',
          { slug: 'coffee', title: '饮品', content: '喜欢喝咖啡。', sourceTurnIds: [2] },
          { appendOnly: true, expectedCardUid: v2.cardUid, expectedRevision: v2.revision },
        )
        assert.equal(noop.revision, 2)
      } finally {
        kb.closeAll()
      }
    }

    // --- T3.3: Long 24,004-char turn finishes below threshold AND resumes across restart ---
    {
      const dir = join(tempRoot, 't3-long-resume')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {}) // default threshold = 10
      try {
        for (let i = 1; i <= 9; i += 1) {
          kb.recordTurn({ family: 'gpt', sessionId: 's', turnNumber: i, userText: `短轮 ${i}`, assistantText: '好', provider: 'p', model: 'm' })
        }
        const longBody = '长文段。'.repeat(5996) + '尾部关键标记_PHOENIX_999'
        assert.ok(longBody.length > 24_000)
        kb.recordTurn({ family: 'gpt', sessionId: 's', turnNumber: 10, userText: longBody, assistantText: '收到', provider: 'p', model: 'm' })

        let sawTail = false
        const makeLlm = () => ({
          async *stream(req) {
            const promptText = req.messages[0].content[0].text
            if (promptText.includes('尾部关键标记_PHOENIX_999')) sawTail = true
            const idMatch = /有效正整数 turnId: ([^）\)]+)/.exec(promptText)
            const ids = idMatch[1].split(',').map(s => Number(s.trim())).filter(Boolean)
            yield {
              type: 'text-delta',
              text: JSON.stringify({ upserts: [], processedTurnIds: ids }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        })

        const c1 = new KnowledgeConsolidator({ kb, settings, resolveLlm: makeLlm })
        const r1 = await c1.consolidateFamily('gpt', { manual: false })
        assert.equal(r1.processedTurns, 9)
        assert.equal(r1.remainingTurns, 1)
        assert.equal(kb.countInProgressTurns('gpt'), 1)
        assert.equal(c1.hasAutoEligibleWork('gpt'), true, 'T3.3: In-progress long turn must stay eligible below threshold 10')
        assert.equal(c1.timers.has('gpt'), true, 'T3.3: Continuation timer must be scheduled')
        c1.dispose()

        // Simulate same-version restart: brand-new consolidator must re-arm timer for the in-progress long turn!
        const c2 = new KnowledgeConsolidator({ kb, settings, resolveLlm: makeLlm })
        c2.bootstrapBacklogTimers()
        assert.equal(c2.timers.has('gpt'), true, 'T3.3: Restart must schedule continuation for in-progress long turn even when remaining=1 < threshold=10')

        // Run continuation (manual: false) -> reads remaining slices & sees tail!
        const r2 = await c2.consolidateFamily('gpt', { manual: false })
        assert.equal(r2.remainingTurns, 0)
        assert.equal(kb.countInProgressTurns('gpt'), 0)
        assert.equal(sawTail, true, 'T3.3: Tail marker at char ~24,000 must be read and consolidated')
        c2.dispose()
      } finally {
        kb.closeAll()
      }
    }

    // --- T3.4: Hard input budget <= 56,000 chars even with 14 x 12,000-char cards ---
    {
      const dir = join(tempRoot, 't3-budget')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      try {
        for (let i = 1; i <= 14; i += 1) {
          kb.upsertCard('gpt', {
            slug: `card-${i}`,
            category: 'topic',
            title: `主题卡 ${i}`,
            summary: `摘要 ${i}`,
            content: `旧事实_${i}_` + '字'.repeat(11_980),
          })
        }
        kb.recordTurn({ family: 'gpt', sessionId: 's', turnNumber: 1, userText: '新增事实：喜欢极简摄影', assistantText: '好的', provider: 'p', model: 'm' })

        let observedPrompt = ''
        const c = new KnowledgeConsolidator({
          kb,
          settings,
          resolveLlm: () => ({
            async *stream(req) {
              observedPrompt = req.messages[0].content[0].text
              yield {
                type: 'text-delta',
                text: JSON.stringify({
                  upserts: [{ slug: 'card-1', title: '主题卡 1', content: '补充：喜欢极简摄影', sourceTurnIds: [1] }],
                  processedTurnIds: [1],
                }),
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })

        await c.consolidateFamily('gpt', { manual: true })
        assert.ok(observedPrompt.length <= MAX_TOTAL_PROMPT_CHARS, `T3.4: Prompt (${observedPrompt.length}) must stay <= ${MAX_TOTAL_PROMPT_CHARS}`)
        assert.ok(!observedPrompt.includes('旧事实_1_'), 'T3.4: card-1 full body must be omitted by 56K budget')
        // Card 1 was omitted by budget, so `appendOnly` must preserve `旧事实_1_`!
        const c1 = kb.getCard('gpt', 'card-1')
        assert.ok(c1.content.includes('旧事实_1_'), 'T3.4: Budget-omitted card must retain old content via appendOnly')
        assert.ok(c1.content.includes('喜欢极简摄影'))
        c.dispose()
      } finally {
        kb.closeAll()
      }
    }

    // --- T6.2: Cross-instance SQLite lease, CAS turn guard, and PRAGMA data_version L0 cache ---
    {
      const dir = join(tempRoot, 't6-multi-kb')
      const kbA = new ChatKnowledgeBaseManager(dir)
      const kbB = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      try {
        kbA.recordTurn({ family: 'gpt', sessionId: 's', turnNumber: 1, userText: '测试双实例', assistantText: '好', provider: 'p', model: 'm' })

        let releaseA
        const gateA = new Promise(resolve => { releaseA = resolve })
        let aEntered
        const aStarted = new Promise(resolve => { aEntered = resolve })

        const cA = new KnowledgeConsolidator({
          kb: kbA,
          settings,
          resolveLlm: () => ({
            async *stream() {
              aEntered()
              await gateA
              yield { type: 'text-delta', text: JSON.stringify({ upserts: [{ slug: 'm1', title: '双实例', content: '只写一次', sourceTurnIds: [1] }], processedTurnIds: [1] }) }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }),
        })
        const cB = new KnowledgeConsolidator({
          kb: kbB,
          settings,
          resolveLlm: () => ({
            async *stream() {
              throw new Error('Consolidator B should never call LLM while Consolidator A holds DB lease!')
            },
          }),
        })

        const pA = cA.consolidateFamily('gpt', { manual: true })
        await aStarted
        const rB = await cB.consolidateFamily('gpt', { manual: true })
        assert.equal(rB.skipped, true)
        assert.equal(rB.reason, 'already-running', 'T6.2: Second consolidator must respect cross-instance SQLite lease')

        releaseA()
        const rA = await pA
        assert.equal(rA.processedTurns, 1)

        // Direct CAS test: stale batch against already-consolidated Turn #1 writes 0 cards and 0 turns!
        const staleBatch = kbB.applyConsolidationBatch('gpt', {
          overview: '不应覆盖',
          cardOperations: [{ cardInput: { slug: 'dup', title: '重复', content: '不应写入', sourceTurnIds: [1] }, options: { expectedRevision: 0 } }],
          turnCompletions: [{ turnId: 1, expectedOffset: 0, fullyRead: true, nextOffset: 0 }],
        })
        assert.equal(staleBatch.upsertedCount, 0)
        assert.equal(staleBatch.markedCompletedCount, 0)
        assert.equal(staleBatch.staleTurnsSkipped, 1)

        // PRAGMA data_version L0 cache invalidation across two connections!
        const l0Before = kbA.renderL0Digest('gpt', 2200)
        assert.ok(l0Before.includes('双实例'))
        kbB.upsertCard('gpt', { slug: 'from-b', title: '连接B新卡', summary: '跨连接立即可见', content: '内容' })
        const l0After = kbA.renderL0Digest('gpt', 2200)
        assert.ok(l0After.includes('连接B新卡'), 'T6.2: PRAGMA data_version must invalidate Connection A L0 cache after Connection B write')

        cA.dispose()
        cB.dispose()
      } finally {
        kbA.closeAll()
        kbB.closeAll()
      }
    }

    // --- T6.3 + A5 + A6: Mandatory `chat_kb_note` conditions on existing card + `pinned`/`createdAt` restore ---
    {
      const dir = join(tempRoot, 't6-note-restore')
      const kb = new ChatKnowledgeBaseManager(dir)
      try {
        const fakeAgent = {
          id: 's-note',
          session: {
            id: 's-note',
            requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.4' } }),
            events: [{ type: 'turn/start', data: { turn: 1 } }],
          },
        }
        const [, noteTool] = createChatKbTools({ kb, rootCtx: {}, fallbackAgent: fakeAgent })

        const created = await noteTool.execute({ slug: 'plan', title: '计划', content: 'v1 内容' }, { agent: fakeAgent })
        assert.equal(created.slug, 'plan')
        const c1 = kb.getCard('gpt', 'plan')

        // Blind update without expected_card_uid/expected_revision -> MUST reject (T6.3 / A6)!
        await assert.rejects(
          () => noteTool.execute({ slug: 'plan', title: '计划', content: '盲写覆盖' }, { agent: fakeAgent }),
          /expected_card_uid/,
        )
        // Partial condition (only expected_revision, missing expected_card_uid) -> MUST reject!
        await assert.rejects(
          () => noteTool.execute({ slug: 'plan', title: '计划', content: '仅传版本', expected_revision: c1.revision }, { agent: fakeAgent }),
          /expected_card_uid/,
        )
        // Complete condition -> SUCCEEDS!
        await noteTool.execute(
          { slug: 'plan', title: '计划', content: 'v2 合法更新', expected_card_uid: c1.cardUid, expected_revision: c1.revision },
          { agent: fakeAgent },
        )
        assert.equal(kb.getCard('gpt', 'plan').content, 'v2 合法更新')

        // A5: Manually pinned non-profile card preserves `pinned=true` AND original `createdAt` across delete -> restore!
        const pinnedCard = kb.upsertCard('gpt', {
          slug: 'pinned-note',
          category: 'note',
          title: '置顶备忘',
          content: '重要置顶内容',
          pinned: true,
        })
        assert.equal(pinnedCard.pinned, true)
        const originalCreatedAt = pinnedCard.createdAt
        await new Promise(r => setTimeout(r, 15))
        kb.deleteCard('gpt', 'pinned-note', { expectedCardUid: pinnedCard.cardUid, expectedRevision: pinnedCard.revision })
        const hist = kb.listCardHistory('gpt', { eventType: 'delete', slug: 'pinned-note' })
        assert.equal(hist[0].pinned, true)
        assert.equal(hist[0].createdAt, originalCreatedAt)
        const restored = kb.restoreCardFromHistory('gpt', hist[0].historyId)
        assert.equal(restored.pinned, true, 'A5: Restored card must preserve pinned=true')
        assert.equal(restored.createdAt, originalCreatedAt, 'A5: Restored card must preserve original createdAt')
      } finally {
        kb.closeAll()
      }
    }

    // --- A1 + A3: Long 55-char Chinese query hits tail keyword; re-archived turn with updated content resets consolidated ---
    {
      const dir = join(tempRoot, 'a1-a3')
      const kb = new ChatKnowledgeBaseManager(dir)
      try {
        const t1 = kb.recordTurn({
          family: 'gpt',
          sessionId: 'sa',
          turnNumber: 1,
          userText: '去年夏天我们在蓝顶白墙的圣托里尼看日落',
          assistantText: '很浪漫的回忆',
          provider: 'p',
          model: 'm',
        })
        const longChineseQuery = '请你帮我仔细回忆一下之前咱们在某个普通周末的傍晚聊到过关于旅游摄影风景计划以及最后提到的那个地方圣托里尼'
        assert.ok(longChineseQuery.length > 50)
        const found = kb.search('gpt', { scope: 'turns', query: longChineseQuery })
        assert.equal(found.turns.length, 1, 'A1: Long Chinese query (>64 tokens) must still match tail keyword 圣托里尼')
        assert.equal(found.turns[0].turnId, t1.id)

        // A3: Mark consolidated -> idempotent re-archive keeps consolidated=1 -> modified text resets consolidated=0!
        kb.markTurnsConsolidated('gpt', [t1.id])
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 0)

        kb.recordTurn({
          family: 'gpt',
          sessionId: 'sa',
          turnNumber: 1,
          userText: '去年夏天我们在蓝顶白墙的圣托里尼看日落',
          assistantText: '很浪漫的回忆',
          provider: 'p',
          model: 'm',
        })
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 0, 'Idempotent identical re-archive must keep consolidated=1')

        kb.recordTurn({
          family: 'gpt',
          sessionId: 'sa',
          turnNumber: 1,
          userText: '去年夏天我们在蓝顶白墙的圣托里尼看日落',
          assistantText: '很浪漫的回忆（补充完整答复：还拍了胶片照片）',
          provider: 'p',
          model: 'm',
        })
        assert.equal(kb.countUnconsolidatedTurns('gpt'), 1, 'A3: Modified re-archive must reset consolidated=0')
      } finally {
        kb.closeAll()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('9. Round-3 config single-version, client two-panel & out-of-order safety, multi-process lock, T4 multi-model turn, T5 guard-fail pre-step & component health, A2 external event (T1, T4, T5, T6.1, A2)', async () => {
  const tempRoot = makeTemp('dsh-chat-r3-host-')

  try {
    // --- T1.2 + T1.3: Single authoritative version for `extraAllowedTools`, no-op save & fresh family initial baseline ---
    {
      const cfgDir = join(tempRoot, 't1-cfg')
      const store = new SettingsStore(cfgDir, {})
      assert.equal(store.toolsRevision, 1)
      assert.equal(store.getMeta().fieldRevisions.extraAllowedTools, 1)
      assert.equal(store.getFieldRevision('digestMaxChars'), 1)

      // T1.2: "Add then erase" no-op save of empty `extraAllowedTools: []` must NOT desync or lock out future edits!
      store.savePolicyPatch(
        { extraAllowedTools: [] },
        { dirtyFields: ['extraAllowedTools'], baseFieldRevisions: { extraAllowedTools: 1 }, expectedToolsRevision: 1, extraToolsEdited: true },
      )
      assert.equal(store.toolsRevision, 1)
      assert.equal(store.getMeta().fieldRevisions.extraAllowedTools, 1)

      // Next real edit succeeds immediately (no permanent 409!)
      store.savePolicyPatch(
        { extraAllowedTools: ['my_safe_tool'] },
        { dirtyFields: ['extraAllowedTools'], baseFieldRevisions: { extraAllowedTools: 1 }, expectedToolsRevision: 1, extraToolsEdited: true },
      )
      assert.equal(store.toolsRevision, 2)
      assert.equal(store.getMeta().fieldRevisions.extraAllowedTools, 2)
      assert.deepEqual(store.get().extraAllowedTools, ['my_safe_tool'])

      // T1.3: Two panels on fresh family `persona.md` editing `gpt` (and custom `qwen`) for the first time -> second gets ECONFLICT!
      assert.equal(readFamilyPersona(cfgDir, 'gpt').revision, 'default')
      saveFamilyPersona(cfgDir, 'gpt', 'GPT 人设 A', { expectedRevision: 'default' })
      assert.throws(() => saveFamilyPersona(cfgDir, 'gpt', 'GPT 人设 B', { expectedRevision: 'default' }), err => err?.code === 'ECONFLICT')
      saveFamilyPersona(cfgDir, 'qwen', 'Qwen 人设 A', { expectedRevision: 'default' })
      assert.throws(() => saveFamilyPersona(cfgDir, 'qwen', 'Qwen 人设 B', { expectedRevision: 'default' }), err => err?.code === 'ECONFLICT')
    }

    // --- T6.1: Two real child OS processes concurrently writing `settings.json` serialize via `settings.lock` ---
    {
      const mpDir = join(tempRoot, 't6-mp')
      const initStore = new SettingsStore(mpDir, {})
      initStore.savePolicyPatch(
        { extraAllowedTools: ['inert_test_tool'] },
        { dirtyFields: ['extraAllowedTools'], baseFieldRevisions: { extraAllowedTools: 1 }, expectedToolsRevision: 1, extraToolsEdited: true },
      )
      assert.deepEqual(initStore.get().extraAllowedTools, ['inert_test_tool'])

      const configModuleUrl = pathToFileURL(join(PKG_ROOT, 'src', 'config.js')).href
      const workerCode = `
        import { SettingsStore } from ${JSON.stringify(configModuleUrl)};
        const mode = process.argv[1];
        const dir = process.argv[2];
        const s = new SettingsStore(dir, {});
        for (let i = 0; i < 6; i++) {
          if (mode === 'revoke') {
            if (i === 0) {
              s.savePolicyPatch({ extraAllowedTools: [] }, { dirtyFields: ['extraAllowedTools'], baseFieldRevisions: { extraAllowedTools: 2 }, expectedToolsRevision: 2, extraToolsEdited: true });
            } else {
              s.savePolicyPatch({ consolidateIdleMinutes: 10 + i }, { dirtyFields: ['consolidateIdleMinutes'], baseFieldRevisions: { consolidateIdleMinutes: s.getFieldRevision('consolidateIdleMinutes') } });
            }
          } else {
            s.savePolicyPatch({ digestMaxChars: 2400 + i * 100 }, { dirtyFields: ['digestMaxChars'], baseFieldRevisions: { digestMaxChars: s.getFieldRevision('digestMaxChars') } });
          }
        }
      `
      const runChild = mode => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, mode, mpDir], { stdio: 'pipe' })
        let stderr = ''
        child.stderr.on('data', d => { stderr += d.toString() })
        child.on('exit', code => (code === 0 ? resolve() : reject(new Error(`child ${mode} exited ${code}: ${stderr}`))))
      })

      await Promise.all([runChild('revoke'), runChild('digest')])

      const verifyStore = new SettingsStore(mpDir, {})
      assert.deepEqual(verifyStore.get().extraAllowedTools, [], 'T6.1: Process A revocation must NEVER be overwritten by Process B policy saves!')
      assert.equal(verifyStore.get().digestMaxChars, 2900)
    }

    // --- T1.1 + T1.3: Execute REAL `client.js` with two live panel instances + out-of-order slow `state` response ---
    {
      const apiDir = join(tempRoot, 't1-client')
      let apiHandler = null
      const miniRootCtx = {
        on: () => () => {},
        effect: fn => fn(),
        inject: (_deps, fn) => fn({
          webServer: { register: r => { apiHandler = r.handler; return () => {} } },
          effect: fn2 => fn2(),
        }),
      }
      const stopHost = applyHost(miniRootCtx, {}, hostDependencies(apiDir))

      const { raw: invokeApi, current: seedApi } = mockApi(() => apiHandler, '127.0.0.1:1234')

      // Seed initial allowlist `['test_tool']`
      const initSave = await seedApi({
        op: 'save_policy',
        dirtyFields: ['extraAllowedTools'],
        baseFieldRevisions: { extraAllowedTools: 1 },
        expectedToolsRevision: 1,
        extraToolsEdited: true,
        policy: { extraAllowedTools: ['test_tool'] },
      })
      assert.equal(initSave.status, 200)

      // Lightweight React runtime capable of mounting multiple independent `ChatModeSettingsPanel` instances!
      const mountPanelInstance = (customFetch) => {
        const clientSrc = readFileSync(join(PKG_ROOT, 'client.js'), 'utf8')
        const states = []
        const refs = []
        const effects = []
        let hookIdx = 0
        let refIdx = 0
        let mountedComp = null
        let lastTree = null
        let didMount = false

        const fakeReact = {
          Fragment: Symbol.for('react.fragment'),
          createElement(type, props, ...children) {
            return { type, props: props || {}, children: children.flat(Infinity).filter(x => x !== null && x !== undefined && x !== false) }
          },
          useState(init) {
            const i = hookIdx++
            if (!(i in states)) states[i] = typeof init === 'function' ? init() : init
            const setVal = (next) => {
              states[i] = typeof next === 'function' ? next(states[i]) : next
              render()
            }
            return [states[i], setVal]
          },
          useRef(init) {
            const i = refIdx++
            if (!(i in refs)) refs[i] = { current: init }
            return refs[i]
          },
          useEffect(fn) {
            if (!didMount) effects.push(fn)
          },
        }

        const render = () => {
          hookIdx = 0
          refIdx = 0
          lastTree = mountedComp({})
        }

        let factoryFn
        const fakeWindow = { __ModuleLoader__: { load(spec) { factoryFn = spec.factory } } }
        new Function('window', 'fetch', 'document', 'navigator', clientSrc)(
          fakeWindow,
          customFetch,
          undefined,
          { language: 'zh-CN' },
        )
        const clientMod = factoryFn(id => (id === 'react' ? fakeReact : null))
        clientMod.apply({
          slots: {
            inject(name, cb) { if (name === 'plugins.bundle.config') cb() },
            register(_opts, comp) { mountedComp = comp; return () => {} },
          },
        })

        render()
        didMount = true
        for (const eff of effects) eff()

        const walk = (node, pred, out = []) => {
          if (!node || typeof node !== 'object') return out
          if (pred(node)) out.push(node)
          if (Array.isArray(node.children)) {
            for (const ch of node.children) walk(ch, pred, out)
          }
          return out
        }
        const textOf = (node) => {
          if (typeof node === 'string' || typeof node === 'number') return String(node)
          if (!node || typeof node !== 'object') return ''
          return (node.children || []).map(textOf).join('')
        }

        return {
          render,
          findButton: label => walk(lastTree, n => n.type === 'button' && textOf(n).includes(label))[0],
          findInputByPlaceholder: ph => walk(lastTree, n => n.type === 'input' && String(n.props.placeholder || '').includes(ph))[0],
          findNumberInputs: () => walk(lastTree, n => n.type === 'input' && n.props.type === 'number'),
          findTextarea: () => walk(lastTree, n => n.type === 'textarea')[0],
          getNotice: () => walk(lastTree, n => n.type === 'div' && (n.props.className === 'dcm-msg-ok' || n.props.className === 'dcm-msg-err')).map(textOf)[0] || '',
        }
      }

      const defaultFetch = async (_url, init) => {
        const res = await invokeApi(JSON.parse(init.body))
        return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => JSON.stringify(res.body) }
      }
      const flush = () => new Promise(r => setTimeout(r, 25))

      try {
        // Two panels A and B both open seeing `['test_tool']`
        const panelA = mountPanelInstance(defaultFetch)
        const panelB = mountPanelInstance(defaultFetch)
        await flush()

        // Panel A revokes `test_tool`
        panelA.findInputByPlaceholder('默认为空').props.onChange({ target: { value: '' } })
        panelA.findButton('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, [])

        // Panel B saves an UNRELATED policy field (`digestMaxChars`) while B's tools field is clean -> B MUST sync tools input to ''!
        panelB.findNumberInputs()[2].props.onChange({ target: { value: '2600' } })
        panelB.findButton('保存策略与白名单').props.onClick()
        await flush()
        assert.equal(panelB.findInputByPlaceholder('默认为空').props.value, '', 'T1.1: Unrelated policy save must sync clean tools input along with revision!')

        // Panel B now adds `tool_b` on top of its synced input -> ONLY `tool_b` persists, revoked `test_tool` stays gone!
        panelB.findInputByPlaceholder('默认为空').props.onChange({ target: { value: 'tool_b' } })
        panelB.findButton('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, ['tool_b'], 'T1.1: Revoked test_tool must NOT be resurrected!')

        // T1.1 Case 2: B has DIRTY draft threshold=15; A saves threshold=24; B refreshes -> B MUST STILL get 409!
        panelB.findNumberInputs()[0].props.onChange({ target: { value: '15' } })
        panelA.findNumberInputs()[0].props.onChange({ target: { value: '24' } })
        panelA.findButton('保存策略与白名单').props.onClick()
        await flush()
        panelB.findButton('刷新状态').props.onClick()
        await flush()
        panelB.findButton('保存策略与白名单').props.onClick()
        await flush()
        assert.ok(panelB.getNotice().includes('已在其他窗口更新'), 'T1.1: Refresh must NOT promote revision baseline of dirty threshold field!')
        assert.equal((await invokeApi({ op: 'state' })).body.settings.consolidateTurnThreshold, 24)

        // T1.3 Out-of-order response: slow `state` started BEFORE saving threshold=44 arrives AFTER -> UI stays 44!
        let holdSlowState = false
        let releaseSlowState
        const delayedFetch = async (_url, init) => {
          const parsed = JSON.parse(init.body)
          const res = await invokeApi(parsed)
          if (parsed.op === 'state' && holdSlowState) {
            holdSlowState = false
            await new Promise(resolve => { releaseSlowState = resolve })
          }
          return { ok: res.status >= 200 && res.status < 300, status: res.status, text: async () => JSON.stringify(res.body) }
        }
        const panelC = mountPanelInstance(delayedFetch)
        await flush()
        holdSlowState = true
        panelC.findButton('刷新状态').props.onClick() // starts slow `state` with threshold=24
        await flush()
        panelC.findNumberInputs()[0].props.onChange({ target: { value: '44' } })
        panelC.findButton('保存策略与白名单').props.onClick() // finishes FIRST with threshold=44!
        await flush()
        assert.equal(panelC.findNumberInputs()[0].props.value, 44)
        releaseSlowState() // slow stale `state` (threshold=24) arrives LAST!
        await flush()
        assert.equal(panelC.findNumberInputs()[0].props.value, 44, 'T1.3: Out-of-order older `state` snapshot must be discarded, keeping 44!')

        // Prefix-based feedback must work client-side even for names absent from the host's fixed list.
        let policyRequestCount = 0
        const panelD = mountPanelInstance((url, init) => {
          if (JSON.parse(init.body).op === 'save_policy') policyRequestCount += 1
          return defaultFetch(url, init)
        })
        await flush()
        panelD.findInputByPlaceholder('默认为空').props.onChange({ target: { value: 'tool_b，mnemon_future_client_lookup' } })
        panelD.findButton('保存策略与白名单').props.onClick()
        assert.equal(policyRequestCount, 0)
        assert.match(panelD.getNotice(), /mnemon_future_client_lookup/)
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, ['tool_b'])
      } finally {
        stopHost()
      }
    }

    // --- T4 + T5.1 + T5.2 + A2 + Zero-Noise Parent Layer Probe ---
    {
      const hostDir = join(tempRoot, 't4-t5-a2')
      const hostDataDir = initializeDataDir(openStorage, hostDir)
      const rootListeners = new Map()
      const globalTools = new Map([['web_search', { name: 'web_search' }]])
      const parentTools = new Map()
      let restrictCalls = 0
      let totalToolChangeEmits = 0

      const rootCtx = {
        on(ev, fn) {
          const arr = rootListeners.get(ev) ?? []
          arr.push(fn)
          rootListeners.set(ev, arr)
          return () => {
            const list = rootListeners.get(ev)
            if (list) rootListeners.set(ev, list.filter(x => x !== fn))
          }
        },
        emit(ev, ...args) {
          if (ev === 'tools/change') totalToolChangeEmits += 1
          for (const fn of [...(rootListeners.get(ev) ?? [])]) fn(...args)
        },
        effect: fn => fn(),
        inject: (_deps, fn) => fn({ webServer: { register: r => { hostApiHandler = r.handler; return () => {} } }, effect: f => f() }),
        tools: {
          getAll: () => [...globalTools.values()],
          get: name => globalTools.get(name),
        },
        agents: {
          list: () => [...liveAgents],
          get: id => liveAgents.find(a => a.id === id),
        },
        agentPresets: {
          presetForSession: s => sessionPresets.get(s.id) ?? s.header?.agentPreset ?? null,
        },
      }

      let hostApiHandler = null
      const liveAgents = []
      const sessionPresets = new Map()
      const stopHost = applyHost(rootCtx, {}, hostDependencies(hostDir))

      try {
        // 1. T5.1: Live standard session switches to `chat` where `tools.guard()` ALWAYS throws -> `agent/pre-step` STILL blocks!
        const preStepHandlers = []
        const brokenLiveAgent = {
          id: 'live-guard-broken',
          session: { id: 'live-guard-broken', header: { id: 'live-guard-broken', agentPreset: 'standard' }, events: [] },
          ctx: {
            effect(fn) {
              // Simulate Cordis rolling back inner registrations when effect throws!
              const beforeLen = preStepHandlers.length
              try {
                return fn()
              } catch (err) {
                preStepHandlers.length = beforeLen
                throw err
              }
            },
            on(ev, fn) {
              if (ev === 'agent/pre-step') preStepHandlers.push(fn)
              return () => {}
            },
            tools: {
              get() {}, getAll: () => [], register: () => () => {},
              guard() { throw new Error('simulated persistent guard failure') },
              restrict() { return () => {} },
            },
          },
        }
        liveAgents.push(brokenLiveAgent)
        sessionPresets.set('live-guard-broken', PRIVATE_PRESET)
        rootCtx.emit('agent-preset/selected', 'live-guard-broken', PRIVATE_PRESET)

        assert.equal(preStepHandlers.length, 1, 'T5.1: Standalone quarantine `agent/pre-step` blocker must still be installed when `tools.guard()` fails continuously!')
        await assert.rejects(() => preStepHandlers[0]({}, async () => ({ kind: 'enter' })), /安全隔离挂载失败/)
        rootCtx.emit('agent/disposed', { agent: brokenLiveAgent })

        // 2. T5.2: Non-critical L0 registration fails while isolation-lock succeeds -> healthy `tools/change` MUST NOT clear L0 alert!
        const l0BrokenAgent = {
          id: 'l0-broken',
          session: { id: 'l0-broken', header: { id: 'l0-broken', agentPreset: PRIVATE_PRESET }, events: [] },
          ctx: {
            effect: fn => fn(),
            on: () => () => {},
            tools: {
              getAll: () => [...globalTools.values()],
              get: n => globalTools.get(n),
              register: () => () => {},
              guard: () => () => {},
              restrict: () => () => {},
            },
            systemPrompt: {
              getSectionOrder: () => 0,
              section: () => () => {},
              context() { throw new Error('simulated L0 registration failure') },
            },
          },
        }
        rootCtx.emit('agent/created', { agent: l0BrokenAgent, source: 'new' })
        // Trigger a healthy tools/change event
        globalTools.set('web_fetch', { name: 'web_fetch' })
        rootCtx.emit('tools/change')

        // Query API snapshot -> L0 alert MUST still be active (`healthy: false`)!
        let snapRaw = ''
        await hostApiHandler(
          Object.assign(Readable.from([Buffer.from(JSON.stringify({ op: 'state' }))]), {
            method: 'POST',
            socket: { remoteAddress: '127.0.0.1' },
            headers: { host: '127.0.0.1:9999', origin: 'http://127.0.0.1:9999' },
          }),
          { writeHead() {}, end(c) { snapRaw = String(c) } },
        )
        const snap = JSON.parse(snapRaw)
        assert.equal(snap.runtimeStatus.healthy, false, 'T5.2: Healthy isolation-lock must NOT clear active persona-l0 alert!')
        assert.ok(snap.runtimeStatus.mountErrors.some(e => e.component === 'persona-l0'))
        rootCtx.emit('agent/disposed', { agent: l0BrokenAgent })

        // 3. Zero-noise parent preset tool probe + A2 nested external `tools/change` during `register()`!
        let activeRestrictAllow = null
        let nestedExternalInjected = false
        // External listener that registers an allowlisted global tool synchronously during our own `register()`!
        const stopExtListener = rootCtx.on('tools/change', () => {
          if (!nestedExternalInjected && globalTools.has('web_search')) {
            nestedExternalInjected = true
            globalTools.set('grok_imagine', { name: 'grok_imagine' })
            rootCtx.emit('tools/change')
          }
        })

        const agentEvents = new Map()
        const registeredAgentTools = new Map()
        const multiModelAgent = {
          id: 't4-multi-model',
          session: {
            id: 't4-multi-model',
            header: { id: 't4-multi-model', agentPreset: PRIVATE_PRESET },
            requestHeader: () => ({ config: { provider: 'openai-codex', model: 'gpt-5.4' } }),
            events: [
              { type: 'turn/start', data: { turn: 1 } },
              { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '记住我喜欢银杏树，再换 Grok 总结' }] } } },
            ],
          },
          ctx: {
            effect: fn => fn(),
            on(ev, fn) {
              const arr = agentEvents.get(ev) ?? []
              arr.push(fn)
              agentEvents.set(ev, arr)
              return () => {}
            },
            tools: {
              getAll: () => [...globalTools.values(), ...parentTools.values()],
              get: n => globalTools.get(n) ?? parentTools.get(n),
              register(def) {
                registeredAgentTools.set(def.name, def)
                rootCtx.emit('tools/change')
                return () => { registeredAgentTools.delete(def.name); rootCtx.emit('tools/change') }
              },
              guard: () => () => {},
              restrict(filter) {
                const restrictable = new Set([...globalTools.keys(), ...parentTools.keys()])
                const unknown = (filter.allow ?? []).filter(n => !restrictable.has(n))
                if (unknown.length > 0) {
                  throw new Error(`tools.restrict() names unknown inherited tool${unknown.length>1?'s':''} ${unknown.map(n => `"${n}"`).join(', ')}; known inherited tools: ${[...restrictable].sort().join(', ') || '(none)'}`)
                }
                restrictCalls += 1
                activeRestrictAllow = [...filter.allow]
                rootCtx.emit('tools/change')
                return () => { rootCtx.emit('tools/change') }
              },
            },
            systemPrompt: {
              getSectionOrder: () => 0,
              section: () => () => {},
              context: () => () => {},
            },
          },
        }
        rootCtx.emit('agent/created', { agent: multiModelAgent, source: 'new' })
        stopExtListener()

        // A2 check: `grok_imagine` registered synchronously inside our `register()` MUST have been picked up!
        assert.ok(activeRestrictAllow.includes('grok_imagine'), 'A2: External tool registered during internal mutation window must be caught by post-mutation recheck!')

        // Zero-noise parent preset unrelated tool add/remove: MUST cause 0 extra `restrict()` calls and ONLY 1 `tools/change`!
        const restrictBefore = restrictCalls
        const emitsBefore = totalToolChangeEmits
        parentTools.set('unrelated_parent_tool', { name: 'unrelated_parent_tool' })
        rootCtx.emit('tools/change')
        assert.equal(restrictCalls, restrictBefore, 'Unrelated parent-preset tool add must cause 0 lock replacements')
        assert.equal(totalToolChangeEmits - emitsBefore, 1, 'Unrelated parent-preset tool add must produce ONLY 1 total tools/change event')

        parentTools.delete('unrelated_parent_tool')
        rootCtx.emit('tools/change')
        assert.equal(restrictCalls, restrictBefore, 'Unrelated parent-preset tool remove must cause 0 lock replacements')

        // 4. T4: Single turn spanning Step 1 GPT (`chat_kb_note`) + Step 2 Grok final reply!
        multiModelAgent.session.events.push({
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              source: { provider: 'openai-codex', model: 'gpt-5.4' },
              content: [
                { type: 'text', text: 'GPT步测试原话：已记录银杏树偏好' },
                { type: 'tool-call', name: 'chat_kb_note' },
              ],
            },
          },
        })
        await registeredAgentTools.get('chat_kb_note').execute(
          { title: '银杏树偏好', content: '用户非常喜欢秋天的银杏树' },
          { agent: multiModelAgent },
        )
        // Step 2 switches to Grok in the SAME turn!
        multiModelAgent.session.requestHeader = () => ({ config: { provider: 'xai-oauth', model: 'grok-4' } })
        multiModelAgent.session.events.push({
          type: 'assistant/message',
          data: {
            message: {
              role: 'assistant',
              source: { provider: 'xai-oauth', model: 'grok-4' },
              content: [{ type: 'text', text: 'Grok步最终总结：银杏树很美' }],
            },
          },
        })
        multiModelAgent.session.events.push({ type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        for (const fn of agentEvents.get('session/event') ?? []) {
          fn(multiModelAgent.session, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
        }

        // Verify via fresh KB manager:
        //   - GPT DB has Turn #1 with GPT's text AND GPT card has non-empty `sourceTurnIds: [1]`!
        //   - Grok DB has Turn #1 with ONLY Grok's text (NO GPT step text leaked)!
        const verifyKb = new ChatKnowledgeBaseManager(hostDataDir)
        try {
          const gptCards = verifyKb.listCards('gpt')
          assert.equal(gptCards.length, 1)
          assert.deepEqual(gptCards[0].sourceTurnIds, [1], 'T4: GPT card written in Step 1 must backfill real GPT turnId [1]!')
          const gptTurn = verifyKb.getTurnWithContext('gpt', 1)
          assert.ok(gptTurn.assistantText.includes('GPT步测试原话'))
          assert.ok(!gptTurn.assistantText.includes('Grok步最终总结'))

          const grokTurn = verifyKb.getTurnWithContext('grok', 1)
          assert.ok(grokTurn.assistantText.includes('Grok步最终总结'))
          assert.ok(!grokTurn.assistantText.includes('GPT步测试原话'), 'T4: Grok archive must NOT contain GPT step reply!')
        } finally {
          verifyKb.closeAll()
        }
      } finally {
        stopHost()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('10. Round-4 KB, consolidator, lease fencing, continuation dedup/collision & recovery regressions (F2, F4, F5, N2)', async () => {
  const tempRoot = makeTemp('dsh-chat-r4-kb-')
  try {
    // --- F2.1: Turn edited & re-archived while consolidator is in-flight (offset stays 0, contentVersion bumps 1->2) ---
    {
      const dir = join(tempRoot, 'f2-turn-ver')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      kb.recordTurn({
        family: 'gpt',
        sessionId: 's-f2',
        turnNumber: 1,
        userText: '会议定在星期一',
        assistantText: '好的，星期一开会',
        provider: 'openai-codex',
        model: 'gpt-5.4',
      })

      let releaseLlm
      const llmGate = new Promise(resolve => { releaseLlm = resolve })
      let llmStartedResolve
      const llmStarted = new Promise(resolve => { llmStartedResolve = resolve })

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            llmStartedResolve()
            await llmGate
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                overview: '会议安排在星期一',
                upserts: [{ slug: 'meeting', title: '会议安排', content: '星期一开会', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      const runPromise = consolidator.consolidateFamily('gpt', { manual: true })
      await llmStarted

      // Concurrent re-archive of the exact same turn while offset is STILL 0!
      const rearchived = kb.recordTurn({
        family: 'gpt',
        sessionId: 's-f2',
        turnNumber: 1,
        userText: '会议改到星期五',
        assistantText: '好的，改到星期五开会',
        provider: 'openai-codex',
        model: 'gpt-5.4',
      })
      assert.equal(rearchived.contentVersion, 2, 'F2.1: Re-archiving changed turn must bump contentVersion to 2')

      releaseLlm()
      const res = await runPromise
      assert.equal(res.processedTurns, 0, 'F2.1: Stale consolidation result MUST NOT confirm modified turn!')
      assert.equal(res.upsertedCards, 0, 'F2.1: Cards coupled to stale turn MUST be deferred!')
      assert.equal(res.remainingTurns, 1, 'F2.1: Modified turn must stay unconsolidated for fresh review!')
      assert.equal(kb.getCard('gpt', 'meeting'), null)
      assert.equal(kb.getMeta('gpt', 'overview') ?? '', '')

      consolidator.dispose()
      kb.closeAll()
    }

    // --- F2.2: Read-only reference card edited concurrently while model only upserts an unrelated card ---
    {
      const dir = join(tempRoot, 'f2-ref-overview')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      const refCard = kb.upsertCard('claude', {
        slug: 'meeting',
        title: '会议日程',
        content: '会议定在星期一',
        summary: '会议周一',
      })
      kb.recordTurn({
        family: 'claude',
        sessionId: 's-ref',
        turnNumber: 1,
        userText: '今天买了一本《三体》',
        assistantText: '很棒的科幻小说',
        provider: 'anthropic',
        model: 'claude-sonnet',
      })

      let releaseLlm
      const llmGate = new Promise(resolve => { releaseLlm = resolve })
      let llmStartedResolve
      const llmStarted = new Promise(resolve => { llmStartedResolve = resolve })

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            llmStartedResolve()
            await llmGate
            // Model only upserts UNRELATED `books`, while overview repeats stale `会议周一`!
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                overview: '会议周一，且刚买了《三体》',
                upserts: [{ slug: 'books', title: '购书记录', content: '买了《三体》', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      const runPromise = consolidator.consolidateFamily('claude', { manual: true })
      await llmStarted

      // User concurrently edits the read-only reference card `meeting` from 周一 -> 周五!
      kb.upsertCard(
        'claude',
        { slug: 'meeting', title: '会议日程', content: '会议改到星期五', summary: '会议周五' },
        { expectedCardUid: refCard.cardUid, expectedRevision: refCard.revision, throwOnConflict: true },
      )

      releaseLlm()
      const res = await runPromise
      assert.equal(res.processedTurns, 1)
      assert.equal(res.upsertedCards, 1, 'F2.2: Independent non-conflicting card `books` should still commit')
      assert.equal(res.overviewSkippedCount, 1, 'F2.2: Stale overview referencing outdated `meeting` v1 MUST be skipped!')
      assert.equal(kb.getCard('claude', 'meeting').content, '会议改到星期五')
      assert.ok(kb.getCard('claude', 'books').content.includes('三体'))
      assert.equal(kb.getMeta('claude', 'overview') ?? '', '', 'F2.2: Stale overview MUST NOT be published!')

      consolidator.dispose()
      kb.closeAll()
    }

    // --- F4.1: Full card overlapping long-turn slice dedup (NO duplicate continuation cards) ---
    {
      const dir = join(tempRoot, 'f4-overlap-dedup')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, { consolidateTurnThreshold: 1 })
      const fullMain = kb.upsertCard('deepseek', {
        slug: 'big',
        title: '满容量大卡',
        content: 'A'.repeat(32_000),
      })

      // 8,361-char long turn with a fact inside the 7800..8000 overlap zone
      const longTurnText = `${'甲'.repeat(7850)}重叠区事实：周三去杭州出差${'乙'.repeat(499)}`
      kb.recordTurn({
        family: 'deepseek',
        sessionId: 's-ov',
        turnNumber: 1,
        userText: longTurnText,
        assistantText: '好的收到',
        provider: 'deepseek',
        model: 'deepseek-chat',
      })

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            // Both slice 1 (0..8000) and slice 2 (7800..8361) emit the exact same incremental fact!
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                upserts: [{ slug: 'big', title: '满容量大卡', content: '重叠区事实：周三去杭州出差', sourceTurnIds: [1] }],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      const res = await consolidator.consolidateFamily('deepseek', { manual: true })
      assert.equal(res.remainingTurns, 0)
      const allCards = kb.listCards('deepseek')
      assert.equal(allCards.length, 2, 'F4.1: Overlapping slice must reuse existing continuation, NEVER creating big-part-3!')
      const cont = allCards.find(c => c.slug !== 'big')
      assert.equal(cont.continuedFromSlug, 'big')
      assert.equal(cont.continuedFromUid, fullMain.cardUid)
      assert.equal(cont.content, '重叠区事实：周三去杭州出差')

      consolidator.dispose()
      kb.closeAll()
    }

    // --- F4.2 + N2 + Strict positive safe ints + Mirror monotonic consistency ---
    {
      const dir = join(tempRoot, 'f4-collision-n2')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, {})
      const atlas = kb.upsertCard('gemini', {
        slug: 'atlas',
        title: '地图集',
        content: 'M'.repeat(32_000),
      })
      kb.recordTurn({
        family: 'gemini',
        sessionId: 's-col',
        turnNumber: 1,
        userText: '整理地图集和新建 atlas-part-2 卡片',
        assistantText: '好的',
        provider: 'google',
        model: 'gemini-2.5',
      })

      const consolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream() {
            yield {
              type: 'text-delta',
              text: JSON.stringify({
                upserts: [
                  { slug: 'atlas', title: '地图集', content: '地图集溢出增量内容', sourceTurnIds: [1] },
                  { slug: 'atlas-part-2', title: '独立第二章', content: '独立的 atlas-part-2 新卡内容', sourceTurnIds: [1] },
                ],
                processedTurnIds: [1],
              }),
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })

      const res = await consolidator.consolidateFamily('gemini', { manual: true })
      assert.equal(res.conflictsSkipped, 0, 'F4.2: Batch slug reservation must prevent runtime overflow collision!')
      assert.equal(res.processedTurns, 1)
      assert.equal(res.remainingTurns, 0)
      const independentPart2 = kb.getCard('gemini', 'atlas-part-2')
      const overflowCont = kb.listCards('gemini').find(c => c.continuedFromUid === atlas.cardUid)
      assert.equal(independentPart2.content, '独立的 atlas-part-2 新卡内容')
      assert.ok(overflowCont && overflowCont.slug !== 'atlas-part-2', 'F4.2: Overflow continuation must allocate non-colliding slug (atlas-part-3)')
      assert.equal(overflowCont.content, '地图集溢出增量内容')

      // N2: Delete main card `atlas` and create a NEW card with same slug `atlas` -> old continuation stays bound to OLD UID!
      kb.deleteCard('gemini', 'atlas', { expectedCardUid: atlas.cardUid, expectedRevision: atlas.revision, throwOnConflict: true })
      const newAtlas = kb.upsertCard('gemini', { slug: 'atlas', title: '全新同名卡', content: '新身份正文' })
      assert.notEqual(newAtlas.cardUid, atlas.cardUid)
      const listedAfterRecreate = kb.listCards('gemini')
      const contAfter = listedAfterRecreate.find(c => c.slug === overflowCont.slug)
      assert.equal(contAfter.continuedFromUid, atlas.cardUid, 'N2: Old continuation must remain bound to immutable original UID')
      assert.equal(contAfter.continuedFromArchived, true, 'N2: Archived original main card must be flagged')

      // N2 + Idempotent restore: Delete & restore continuation TWICE -> preserves `continuedFromSlug` + `continuedFromUid` and creates NO duplicate!
      kb.deleteCard('gemini', overflowCont.slug, { expectedCardUid: overflowCont.cardUid, expectedRevision: overflowCont.revision, throwOnConflict: true })
      const delHist = kb.listCardHistory('gemini', { eventType: 'delete', slug: overflowCont.slug })
      assert.equal(delHist.length, 1)
      const restored1 = kb.restoreCardFromHistory('gemini', delHist[0].historyId)
      assert.equal(restored1.continuedFromSlug, 'atlas', 'N2: Restore must preserve continuedFromSlug')
      assert.equal(restored1.continuedFromUid, atlas.cardUid, 'N2: Restore must preserve continuedFromUid')
      const restored2 = kb.restoreCardFromHistory('gemini', delHist[0].historyId)
      assert.equal(restored2.alreadyRestored, true, 'Repeated restore of same historyId must be idempotent')
      assert.equal(restored2.cardUid, restored1.cardUid)

      // Strict positive safe integer check on `chat_kb_note` & `deleteCard` (GPT "修订条件输入")
      const [, noteTool] = createChatKbTools({ kb, rootCtx: {} })
      const mockAgent = {
        id: 'strict-occ',
        session: { id: 'strict-occ', requestHeader: () => ({ config: { provider: 'google', model: 'gemini-2.5' } }) },
      }
      await assert.rejects(
        () => noteTool.execute(
          { slug: 'atlas', title: '非法负数版本', content: '试图绕过', expected_card_uid: newAtlas.cardUid, expected_revision: -1 },
          { agent: mockAgent },
        ),
        err => err?.code === 'EBADOP',
        'Negative expected_revision MUST be rejected with EBADOP!',
      )
      await assert.rejects(
        () => noteTool.execute(
          { slug: 'atlas', title: '零版本绕过', content: '试图绕过', expected_card_uid: newAtlas.cardUid, expected_revision: 0 },
          { agent: mockAgent },
        ),
        err => err?.code === 'EBADOP',
        'Zero expected_revision on chat_kb_note MUST be rejected with EBADOP!',
      )
      assert.throws(
        () => kb.deleteCard('gemini', 'atlas', { expectedCardUid: newAtlas.cardUid, expectedRevision: -1, throwOnConflict: true }),
        err => err?.code === 'EBADOP',
      )

      // Monotonic wiki mirror consistency (v1 -> v2 -> v3 -> mirror matches v3)
      const v2 = kb.upsertCard('gemini', { slug: 'atlas', title: 'v2', content: '正文V2' }, { expectedCardUid: newAtlas.cardUid, expectedRevision: 1, throwOnConflict: true })
      const v3 = kb.upsertCard('gemini', { slug: 'atlas', title: 'v3', content: '正文V3' }, { expectedCardUid: v2.cardUid, expectedRevision: 2, throwOnConflict: true })
      const mirrorText = readFileSync(join(dir, 'gemini', 'wiki', 'atlas.md'), 'utf8')
      assert.ok(mirrorText.includes('revision: 3') && mirrorText.includes('正文V3'), 'Wiki mirror must reflect latest committed v3')
      assert.equal(v3.revision, 3)

      consolidator.dispose()
      kb.closeAll()
    }

    // --- Combined `system + user` prompt budget <= 56,000 + Lease fencing + F5 recovery invariants ---
    {
      const dir = join(tempRoot, 'f5-budget-lease')
      const kb = new ChatKnowledgeBaseManager(dir)
      const settings = new SettingsStore(dir, { autoConsolidate: true, consolidateTurnThreshold: 1 })
      for (let i = 1; i <= 14; i += 1) {
        kb.upsertCard('grok', { slug: `big-card-${i}`, title: `大卡${i}`, content: `卡${i}`.repeat(4000) })
      }
      kb.recordTurn({
        family: 'grok',
        sessionId: 's-budget',
        turnNumber: 1,
        userText: '短问题',
        assistantText: '短回答',
        provider: 'xai',
        model: 'grok-4',
      })

      let observedCombinedLen = 0
      const budgetConsolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({
          async *stream(req) {
            observedCombinedLen = String(req.system ?? '').length + String(req.messages?.[0]?.content?.[0]?.text ?? '').length
            yield { type: 'text-delta', text: JSON.stringify({ upserts: [], processedTurnIds: [1] }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })
      await budgetConsolidator.consolidateFamily('grok', { manual: true })
      assert.ok(
        observedCombinedLen > 0 && observedCombinedLen <= 56_000,
        `Combined system + user prompt length (${observedCombinedLen}) MUST be <= 56,000 code units!`,
      )
      budgetConsolidator.dispose()

      // Lease fencing inside commit transaction (lost/superseded lease MUST throw ELEASELOST!)
      kb.recordTurn({
        family: 'grok',
        sessionId: 's-lease',
        turnNumber: 2,
        userText: '租约围栏测试',
        assistantText: '好',
        provider: 'xai',
        model: 'grok-4',
      })
      assert.equal(kb.tryAcquireConsolidationLease('grok', 'owner-B', 60_000), true)
      assert.throws(
        () => kb.applyConsolidationBatch('grok', {
          leaseOwnerId: 'owner-A-stale',
          cardOperations: [{ cardInput: { slug: 'ghost', title: '幽灵卡', content: '不应写入', sourceTurnIds: [2] }, options: { expectedRevision: 0, allowCreateSentinel: true } }],
          turnCompletions: [{ turnId: 2, expectedOffset: 0, expectedContentVersion: 1, fullyRead: true, nextOffset: 0 }],
        }),
        err => err?.code === 'ELEASELOST',
        'Stale owner losing SQLite lease MUST be rejected inside commit transaction!',
      )
      assert.equal(kb.getCard('grok', 'ghost'), null)
      assert.equal(kb.countUnconsolidatedTurns('grok'), 1)

      // F5: Orphaned lease -> consolidator schedules follow-up wakeup probe timer instead of stalling forever!
      const orphanConsolidator = new KnowledgeConsolidator({
        kb,
        settings,
        resolveLlm: () => ({ async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } } }),
      })
      const skipRes = await orphanConsolidator.consolidateFamily('grok', { manual: false })
      assert.equal(skipRes.reason, 'already-running')
      assert.equal(orphanConsolidator.timers.has('grok'), true, 'F5: Blocked by active/orphaned lease must schedule follow-up probe timer!')
      orphanConsolidator.dispose()
      kb.releaseConsolidationLease('grok', 'owner-B')

      // F5: Manual 6-batch cap on 52,011-char turn MUST schedule continuation timer when autoConsolidate=true!
      const kbLong = new ChatKnowledgeBaseManager(join(tempRoot, 'f5-long-manual'))
      const setLong = new SettingsStore(join(tempRoot, 'f5-long-manual'), { autoConsolidate: true, consolidateTurnThreshold: 10 })
      kbLong.recordTurn({
        family: 'gpt',
        sessionId: 's-52k',
        turnNumber: 1,
        userText: '长'.repeat(52_011),
        assistantText: '收到',
        provider: 'openai-codex',
        model: 'gpt-5.4',
      })
      const cLong = new KnowledgeConsolidator({
        kb: kbLong,
        settings: setLong,
        resolveLlm: () => ({
          async *stream() {
            yield { type: 'text-delta', text: JSON.stringify({ upserts: [], processedTurnIds: [1] }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })
      const manualRes = await cLong.consolidateFamily('gpt', { manual: true })
      assert.equal(manualRes.remainingTurns, 1)
      assert.equal(kbLong.countInProgressTurns('gpt'), 1)
      assert.equal(cLong.timers.has('gpt'), true, 'F5: Manual run reaching 6-batch cap with tail slice remaining must schedule auto continuation!')
      cLong.dispose()
      kbLong.closeAll()

      // F5 + P2: Cross-instance backoff sync, manual failure consistency while paused, AND single-turn EMAXTOKENS slice stepdown!
      const syncDir = join(tempRoot, 'f5-cross-backoff')
      const kbA = new ChatKnowledgeBaseManager(syncDir)
      const kbB = new ChatKnowledgeBaseManager(syncDir)
      const sSync = new SettingsStore(syncDir, { autoConsolidate: true, consolidateTurnThreshold: 1 })
      kbA.recordTurn({
        family: 'claude',
        sessionId: 's-sync',
        turnNumber: 1,
        userText: '甲'.repeat(7000),
        assistantText: '乙'.repeat(7000),
        provider: 'anthropic',
        model: 'claude-sonnet',
      })

      let failMode = true
      const cA = new KnowledgeConsolidator({
        kb: kbA,
        settings: sSync,
        resolveLlm: () => ({
          async *stream() {
            if (failMode) {
              yield { type: 'finish', reason: { kind: 'error', failure: { message: '服务暂不可用' } } }
              return
            }
            yield { type: 'text-delta', text: JSON.stringify({ upserts: [], processedTurnIds: [1] }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })
      for (let i = 0; i < 4; i += 1) {
        await assert.rejects(() => cA.consolidateFamily('claude', { manual: false }))
      }
      assert.equal(cA.getBackoffStatus('claude')?.paused, true)

      // Manual attempt fails while paused -> MUST preserve `paused: true` (never wipe to limbo `null`!)
      await assert.rejects(() => cA.consolidateFamily('claude', { manual: true }))
      assert.equal(cA.getBackoffStatus('claude')?.paused, true, 'F5: Failed manual retry while paused must keep consistent paused status!')

      // Instance B succeeds using single-turn EMAXTOKENS slice stepdown (fails when prompt > 10k chars, succeeds after halving slice!)
      let sliceShrinkCalls = 0
      const cB = new KnowledgeConsolidator({
        kb: kbB,
        settings: sSync,
        resolveLlm: () => ({
          async *stream(req) {
            sliceShrinkCalls += 1
            const userLen = req.messages[0].content[0].text.length
            if (userLen > 10_000) {
              yield { type: 'finish', reason: { kind: 'max-tokens' } }
              return
            }
            yield { type: 'text-delta', text: JSON.stringify({ upserts: [], processedTurnIds: [1] }) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }),
      })
      const recovered = await cB.consolidateFamily('claude', { manual: true })
      assert.equal(recovered.remainingTurns, 0, 'Single-turn EMAXTOKENS must adaptively shrink slice size and finish!')
      assert.ok(sliceShrinkCalls >= 2)

      // Instance A immediately sees cleared backoff from SQLite (no stale backoffCache!)
      assert.equal(cA.getBackoffStatus('claude'), null, 'F5: Instance A must observe Instance B clearing backoff immediately!')

      cA.dispose()
      cB.dispose()
      kbA.closeAll()
      kbB.closeAll()
      kb.closeAll()
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('11. Round-4 two-host runtime revocation, Cordis/full-map revision gaps, F3 per-step steer/failure archiving, client conflict/out-of-order/restore-dedup, & API strictness (F1, F3, N1)', async () => {
  const tempRoot = makeTemp('dsh-chat-r4-host-')
  try {
    // --- F1 narrow config version gaps: Cordis hot update & full-map familyPersonas clear ---
    {
      const cfgDir = join(tempRoot, 'cfg-gaps')
      const store = new SettingsStore(cfgDir, { extraAllowedTools: ['tool_hot'] })
      assert.equal(store.getMeta().revision, 1)
      assert.equal(store.getMeta().toolsRevision, 1)

      // Cordis hot-updates un-overridden `extraAllowedTools` from ['tool_hot'] -> []
      store.updateFromCordis({ extraAllowedTools: [] })
      assert.deepEqual(store.get().extraAllowedTools, [])
      assert.equal(store.getMeta().revision, 2, 'F1: Cordis hot update changing effective value must bump revision!')
      assert.equal(store.getMeta().toolsRevision, 2, 'F1: Cordis hot update changing extraAllowedTools must bump toolsRevision!')
      assert.throws(
        () => store.savePolicyPatch(
          { extraAllowedTools: ['tool_hot', 'tool_new'] },
          { dirtyFields: ['extraAllowedTools'], baseFieldRevisions: { extraAllowedTools: 1 } },
        ),
        err => err?.code === 'ECONFLICT',
        'Stale panel holding rev 1 must get 409 ECONFLICT after Cordis hot update!',
      )

      // Legacy persona keys passed to `savePatch` are strictly ignored without polluting `store.get()`
      const metaBeforeLegacy = store.getMeta()
      store.savePatch({ digestMaxChars: 3200, defaultPersona: '旧字段应丢弃', familyPersonas: { gpt: '旧字段应丢弃' } }, { expectedRevision: metaBeforeLegacy.revision })
      const metaAfterLegacy = store.getMeta()
      assert.equal(store.get().digestMaxChars, 3200)
      assert.equal(store.get().defaultPersona, undefined)
      assert.equal(store.get().familyPersonas, undefined)
      assert.equal(metaAfterLegacy.revision, metaBeforeLegacy.revision + 1)
    }

    // --- F1: Two same-version hosts sharing `dataRoot` — Host B revokes tool, Host A enforces WITHOUT opening UI! ---
    {
      const sharedDir = join(tempRoot, 'two-hosts')
      const makeHost = async () => {
        const listeners = new Map()
        const globalTools = new Map([
          ['web_search', { name: 'web_search' }],
          ['test_extra_tool', { name: 'test_extra_tool' }],
        ])
        let apiHandler = null
        let activeAllow = null
        const guards = []
        const spVariables = new Map()

        const rootCtx = {
          tools: {
            getAll: () => [...globalTools.values()],
            get: n => globalTools.get(n),
          },
          on(ev, fn) {
            const arr = listeners.get(ev) ?? []
            arr.push(fn)
            listeners.set(ev, arr)
            return () => {
              const cur = listeners.get(ev)
              if (cur) listeners.set(ev, cur.filter(f => f !== fn))
            }
          },
          emit(ev, ...args) {
            for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args)
          },
          effect: fn => fn(),
          inject(deps, cb) {
            if (deps.includes('webServer')) {
              cb({
                webServer: { register(route) { apiHandler = route.handler; return () => {} } },
                effect: fn => fn(),
              })
            }
          },
          get(k) {
            if (k === 'tools') return rootCtx.tools
            return undefined
          },
        }

        const stop = applyHost(rootCtx, { extraAllowedTools: ['test_extra_tool'] }, hostDependencies(sharedDir))

        let build
        const agent = {
          id: 'shared-agent',
          session: { id: 'shared-agent', header: { id: 'shared-agent', agentPreset: PRIVATE_PRESET }, events: [] },
          ctx: {
            effect: fn => fn(),
            on: (name, fn) => { if (name === 'system-prompt/assemble') build = fn; return () => {} },
            tools: {
              getAll: () => [...globalTools.values()],
              get: n => globalTools.get(n),
              register: () => () => {},
              guard(fn) { guards.push(fn); return () => {} },
              restrict(filter) { activeAllow = [...(filter.allow ?? [])]; return () => {} },
            },
            systemPrompt: {
              getSectionOrder: () => 0,
              variable(name, fn) { spVariables.set(name, fn); return () => {} },
              section: () => () => {},
              context: () => () => {},
            },
          },
        }
        rootCtx.emit('agent/created', { agent, source: 'new' })

        const { current: postApi } = mockApi(() => apiHandler, '127.0.0.1:9999')
        const toolStep = await assemble(agent, build, [...globalTools.values()])

        return {
          stop,
          postApi,
          getActiveAllow: () => activeAllow,
          checkGuard: (toolName) => {
            for (const g of guards) {
              const res = g({ name: toolName, toolStep, agent, definition: globalTools.get(toolName) })
              if (res !== undefined) return res
            }
            return undefined
          },
          runAssembleSyncVariable: () => {
            for (const fn of spVariables.values()) fn({})
          },
        }
      }

      const hostA = await makeHost()
      const hostB = await makeHost()
      try {
        assert.ok(hostA.getActiveAllow().includes('test_extra_tool'))
        assert.equal(hostA.checkGuard('test_extra_tool'), undefined)

        // Host B revokes `test_extra_tool` via API
        const revRes = await hostB.postApi({
          op: 'save_policy',
          dirtyFields: ['extraAllowedTools'],
          baseFieldRevisions: { extraAllowedTools: 1 },
          policy: { extraAllowedTools: [] },
        })
        assert.equal(revRes.status, 200)
        assert.equal(hostB.getActiveAllow().includes('test_extra_tool'), false)

        // Host A has NOT opened settings UI and received NO `tools/change`:
        // 1) Guard check MUST deny immediately AND rebuild Host A's `restrict` lock!
        assert.ok(hostA.checkGuard('test_extra_tool'), 'F1: Sibling host guard must deny revoked tool immediately without opening UI!')
        assert.equal(hostA.getActiveAllow().includes('test_extra_tool'), false, 'F1: Sibling host declarations must drop revoked tool immediately!')

        // 2) Re-grant on Host B, then revoke again, and test pre-schema `sp.variable` sync hook on Host A!
        const regrant = await hostB.postApi({
          op: 'save_policy',
          dirtyFields: ['extraAllowedTools'],
          baseFieldRevisions: { extraAllowedTools: 2 },
          policy: { extraAllowedTools: ['test_extra_tool'] },
        })
        assert.equal(regrant.status, 200)
        hostA.runAssembleSyncVariable()
        assert.equal(hostA.getActiveAllow().includes('test_extra_tool'), true)

        const revoke2 = await hostB.postApi({
          op: 'save_policy',
          dirtyFields: ['extraAllowedTools'],
          baseFieldRevisions: { extraAllowedTools: 3 },
          policy: { extraAllowedTools: [] },
        })
        assert.equal(revoke2.status, 200)
        hostA.runAssembleSyncVariable()
        assert.equal(hostA.getActiveAllow().includes('test_extra_tool'), false, 'F1: Pre-schema assemble sync must remove revoked tool before schemas are emitted!')
      } finally {
        hostA.stop()
        hostB.stop()
      }
    }

    // --- F3: Single turn with mid-turn steer + file attachment + model switch (success AND failed `assistant/attempt`) ---
    {
      // Case A: Step 1 GPT -> steer P2 + File F2 -> Step 2 Grok completes
      const sessionSuccess = {
        id: 'f3-steer-ok',
        header: { id: 'f3-steer-ok', title: '跨模追问测试' },
        events: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start', data: { turn: 1, step: 1 } },
          { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '初始问题：周四去上海' }] } } },
          { type: 'request/header', data: { header: { config: { provider: 'openai-codex', model: 'gpt-5.4' } } } },
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: {
                role: 'assistant',
                source: { provider: 'openai-codex', model: 'gpt-5.4' },
                content: [{ type: 'text', text: 'GPT步回复：收到周四计划' }, { type: 'tool-call', name: 'chat_kb_note' }],
              },
            },
          },
          { type: 'step/end', data: { turn: 1, step: 1 } },
          { type: 'step/start', data: { turn: 1, step: 2 } },
          {
            type: 'user/message',
            data: {
              message: {
                role: 'user',
                content: [
                  { type: 'text', text: '补充：星期五改坐火车' },
                  { type: 'file', attachment: { attachmentId: 'att-train', name: 'train.pdf', mediaType: 'application/pdf', bytes: 2048 } },
                ],
              },
            },
          },
          { type: 'request/header', data: { header: { config: { provider: 'xai-oauth', model: 'grok-4' } } } },
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 2,
              message: {
                role: 'assistant',
                source: { provider: 'xai-oauth', model: 'grok-4' },
                content: [{ type: 'text', text: 'Grok步回复：已按火车票更新周五安排' }],
              },
            },
          },
          { type: 'step/end', data: { turn: 1, step: 2 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      }
      const extOk = extractCompletedTurn(sessionSuccess, 1, { turn: 1, reason: { kind: 'completed' } })
      assert.equal(extOk.familySegments.length, 2)
      const gptSeg = extOk.familySegments.find(s => s.family === 'gpt')
      const grokSeg = extOk.familySegments.find(s => s.family === 'grok')
      assert.ok(gptSeg.userText.includes('初始问题：周四去上海'))
      assert.ok(!gptSeg.userText.includes('星期五改坐火车'), 'F3: Later steered input MUST NOT leak back into GPT segment!')
      assert.equal(gptSeg.attachments.length, 0, 'F3: Later steered attachment MUST NOT leak back into GPT segment!')
      assert.ok(grokSeg.userText.includes('星期五改坐火车'))
      assert.equal(grokSeg.attachments.length, 1)
      assert.equal(grokSeg.attachments[0].name, 'train.pdf')

      // Case B: Step 1 GPT succeeds -> steer P2 + File F2 -> Step 2 Grok fails with `assistant/attempt` ONLY!
      const sessionFail = {
        id: 'f3-steer-err',
        header: { id: 'f3-steer-err', title: '跨模追问失败测试' },
        events: [
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'step/start', data: { turn: 1, step: 1 } },
          { type: 'user/message', data: { message: { role: 'user', content: [{ type: 'text', text: '初始问题：周四去上海' }] } } },
          { type: 'request/header', data: { header: { config: { provider: 'openai-codex', model: 'gpt-5.4' } } } },
          {
            type: 'assistant/message',
            data: {
              turn: 1,
              step: 1,
              message: {
                role: 'assistant',
                source: { provider: 'openai-codex', model: 'gpt-5.4' },
                content: [{ type: 'text', text: 'GPT步回复：收到' }, { type: 'tool-call', name: 'chat_kb_note' }],
              },
            },
          },
          { type: 'step/end', data: { turn: 1, step: 1 } },
          { type: 'step/start', data: { turn: 1, step: 2 } },
          {
            type: 'user/message',
            data: {
              message: {
                role: 'user',
                content: [
                  { type: 'text', text: '补充：星期五改坐火车' },
                  { type: 'file', attachment: { attachmentId: 'att-train-2', name: 'ticket.pdf', mediaType: 'application/pdf', bytes: 1024 } },
                ],
              },
            },
          },
          { type: 'request/header', data: { header: { config: { provider: 'xai-oauth', model: 'grok-4' } } } },
          { type: 'request/context', data: { provider: 'xai-oauth', model: 'grok-4' } },
          { type: 'assistant/attempt', data: { turn: 1, step: 2, stream: { finish: { kind: 'error', failure: { message: 'upstream 503' } } } } },
          { type: 'step/end', data: { turn: 1, step: 2 } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', error: { message: 'upstream 503' } } } },
        ],
      }
      const extFail = extractCompletedTurn(sessionFail, 1, { turn: 1, reason: { kind: 'error' } })
      assert.equal(extFail.familySegments.length, 2, 'F3: Failed Grok `assistant/attempt` must produce its own Grok segment!')
      const gptFailSeg = extFail.familySegments.find(s => s.family === 'gpt')
      const grokFailSeg = extFail.familySegments.find(s => s.family === 'grok')
      assert.ok(!gptFailSeg.userText.includes('星期五改坐火车'), 'F3: GPT must NOT receive steered text sent to failed Grok step!')
      assert.equal(gptFailSeg.attachments.length, 0)
      assert.equal(gptFailSeg.endReason, 'complete', 'F3: Completed GPT step must keep endReason=complete, not Grok error!')
      assert.ok(grokFailSeg.userText.includes('星期五改坐火车'))
      assert.equal(grokFailSeg.attachments[0].name, 'ticket.pdf')
      assert.equal(grokFailSeg.endReason, 'error', 'F3: Failed Grok attempt must be archived with endReason=error!')
    }

    // --- F1 + N1 + GPT panel races + API strictness (real `client.js` harness!) ---
    {
      const apiDir = join(tempRoot, 'client-r4')
      initializeDataDir(openStorage, apiDir, dataDir => {
        const kbSeed = new ChatKnowledgeBaseManager(dataDir)
        try {
          kbSeed.recordTurn({ family: 'gpt', sessionId: 's-ui', turnNumber: 1, userText: '测试', assistantText: '好', provider: 'openai', model: 'gpt-5' })
          return ['gpt']
        } finally {
          kbSeed.closeAll()
        }
      })
      let registeredApiHandler = null
      let failConsolidateApi = false
      let catalogCalls = 0
      let groups = [
        { id: 'custom-a', name: '团队 A', models: [{ id: 'a/one', name: '模型甲' }, { id: 'shared', name: '通用' }] },
        { id: 'custom-b', name: '团队 B', models: [{ id: 'shared', name: '通用' }, { id: 'b/two', name: '模型乙' }] },
      ]
      const catalogService = { async catalog() {
        catalogCalls++
        if (groups === null) throw new Error('catalog offline')
        return { groups, failures: [{ id: 'offline', name: '离线通道', message: 'private adapter details' }] }
      } }
      const stopHost = applyHost(
        {
          on: () => () => {},
          effect: fn => fn(),
          get: key => key === 'modelController' ? catalogService : undefined,
          inject(deps, cb) {
            if (deps.includes('webServer')) {
              cb({
                webServer: { register(route) { registeredApiHandler = route.handler; return () => {} } },
                effect: fn => fn(),
              })
            }
          },
        },
        {}, hostDependencies(apiDir),
      )

      const { raw, current: seedApi } = mockApi(() => registeredApiHandler)
      const invokeApi = async (body) => {
        if (body.op === 'consolidate_now' && failConsolidateApi) {
          return { status: 500, body: { ok: false, code: 'EINTERNAL', message: '整理服务暂不可用' } }
        }
        return raw(body)
      }

      // Seed an existing card + test strict management API conditions
      const c1Res = await seedApi({ op: 'upsert_card', family: 'gpt', card: { slug: 'card-a', title: '卡A', content: '正文A' } })
      assert.equal(c1Res.status, 200)
      const blindUpsert = await seedApi({ op: 'upsert_card', family: 'gpt', card: { slug: 'card-a', title: '卡A', content: '盲写覆盖' } })
      assert.equal(blindUpsert.status, 409, 'Management API upsert_card on existing card without OCC or force:true must return 409!')
      const forceUpsert = await seedApi({ op: 'upsert_card', family: 'gpt', card: { slug: 'card-a', title: '卡A', content: '管理员强改' }, force: true })
      assert.equal(forceUpsert.status, 200)
      const blindDelete = await seedApi({ op: 'delete_card', family: 'gpt', slug: 'card-a' })
      assert.equal(blindDelete.status, 409, 'Management API delete_card without OCC or force:true must return 409!')
      const negDelete = await seedApi({ op: 'delete_card', family: 'gpt', slug: 'card-a', expectedCardUid: c1Res.body.card.cardUid, expectedRevision: -1 })
      assert.equal(negDelete.status, 400, 'Management API negative expectedRevision must return 400 EBADOP!')

      // Seed initial extraAllowedTools = ['tool_x'] (rev 2)
      const initGrant = await seedApi({
        op: 'save_policy',
        dirtyFields: ['extraAllowedTools'],
        baseFieldRevisions: { extraAllowedTools: 1 },
        policy: { extraAllowedTools: ['tool_x'] },
      })
      assert.equal(initGrant.status, 200)

      // Mount TWO real `client.js` panels with deferred fetch controls
      const clientCode = readFileSync(join(PKG_ROOT, 'client.js'), 'utf8')
      const deferredQueue = []
      let holdNextOps = new Set()

      const mountRealPanel = () => {
        let stateSlots = []
        let refSlots = []
        let effectIndex = 0
        const effectDeps = [], cleanups = [], pendingEffects = []
        let latestTree = null
        let PanelComponent = null

        const createElement = (type, props, ...children) => ({
          type,
          props: props || {},
          children: children.flat(Infinity).filter(c => c !== null && c !== undefined && c !== false),
        })
        const ReactMock = {
          Fragment: Symbol('Fragment'),
          createElement,
          useState(init) {
            const idx = stateSlots.cursor++
            if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init
            const set = (next) => {
              stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next
              render()
            }
            return [stateSlots[idx], set]
          },
          useRef(init) {
            const idx = refSlots.cursor++
            if (!(idx in refSlots)) refSlots[idx] = { current: init }
            return refSlots[idx]
          },
          useEffect(fn, deps) {
            const i = effectIndex++
            const last = effectDeps[i]
            if (last && deps && deps.length === last.length && deps.every((v, k) => Object.is(v, last[k]))) return
            effectDeps[i] = deps
            pendingEffects.push(() => { cleanups[i]?.(); cleanups[i] = fn() })
          },
        }

        const render = () => {
          stateSlots.cursor = 0
          refSlots.cursor = 0
          effectIndex = 0
          latestTree = PanelComponent()
          for (const eff of pendingEffects.splice(0)) eff()
        }

        const modLoader = {
          load({ factory }) {
            const exported = factory(id => (id === 'react' ? ReactMock : {}))
            const slots = {
              inject(name, cb) {
                if (name === 'plugins.bundle.config') cb()
              },
              register(_entry, comp) {
                PanelComponent = comp
                return () => {}
              },
              entries: () => [],
            }
            exported.apply({ slots })
          },
        }

        const fetchMock = (_url, opts) => {
          const payload = JSON.parse(opts.body)
          const runNow = () => invokeApi(payload).then(({ status, body }) => ({
            ok: status >= 200 && status < 300,
            status,
            text: async () => JSON.stringify(body),
          }))
          if (holdNextOps.has(payload.op)) {
            holdNextOps.delete(payload.op)
            return new Promise(resolve => {
              deferredQueue.push({ op: payload.op, release: () => runNow().then(resolve) })
            })
          }
          return runNow()
        }

        const fn = new Function('window', 'document', 'fetch', 'TextEncoder', clientCode)
        fn({ __ModuleLoader__: modLoader }, { getElementById: () => null, createElement: () => ({}), head: { appendChild() {} } }, fetchMock, TextEncoder)
        render()

        const walk = (node, pred, out = []) => {
          if (!node || typeof node !== 'object') return out
          if (pred(node)) out.push(node)
          if (Array.isArray(node.children)) {
            for (const c of node.children) walk(c, pred, out)
          }
          return out
        }
        const textOf = (node) => {
          if (typeof node === 'string' || typeof node === 'number') return String(node)
          if (!node || typeof node !== 'object') return ''
          return (node.children || []).map(textOf).join('')
        }
        const findBtn = (label) => walk(latestTree, n => n.type === 'button' && textOf(n).includes(label))[0]
        const findInput = (pred) => walk(latestTree, n => n.type === 'input' && pred(n))[0]

        return {
          render,
          getTree: () => latestTree,
          textOf,
          findBtn,
          findInput,
          selects: () => walk(latestTree, n => n.type === 'select'),
          getAllText: () => textOf(latestTree),
        }
      }

      const flush = async () => {
        for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r))
      }

      try {
        const panelA = mountRealPanel()
        const panelB = mountRealPanel()
        await flush()

        const radio = value => panelA.findInput(n => n.props.type === 'radio' && n.props.value === value).props
        assert.equal(radio('self').checked, true)
        assert.equal(catalogCalls, 0, 'follow-family mode does not enumerate models')
        radio('fixed').onChange({ target: { value: 'fixed' } })
        assert.equal(radio('fixed').checked, true)
        assert.equal(radio('self').checked, false)
        assert.equal(panelA.selects().length, 2)
        assert.equal((await invokeApi({ op: 'state' })).body.settings.consolidatorRouteMode, 'self', 'changing radio only edits the draft')
        radio('self').onChange({ target: { value: 'self' } })
        assert.equal(panelA.selects().length, 0)

        const findExtraToolsInput = panel => panel.findInput(n => String(n.props.placeholder || '').includes('默认为空'))

        // 1. F1 + N1: Panel A revokes `tool_x` -> [] (rev 2 -> 3)
        findExtraToolsInput(panelA).props.onChange({ target: { value: '' } })
        panelA.findBtn('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, [])

        // Panel B (still at baseline v2) edits dirty allowlist to `tool_x, tool_y`
        findExtraToolsInput(panelB).props.onChange({ target: { value: 'tool_x, tool_y' } })

        // Panel B clicks "立即整理 (1)" on GPT while consolidator fails (500) -> silent background reload MUST NOT upgrade dirty baseline!
        failConsolidateApi = true
        panelB.findBtn('立即整理 (1)').props.onClick()
        await flush()
        failConsolidateApi = false

        // Panel B submits policy -> MUST be rejected with 409 ECONFLICT (disk stays empty!)
        panelB.findBtn('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, [], 'F1: Background error refresh must NOT restore revoked tool_x!')
        assert.ok(panelB.getAllText().includes('远端配置冲突'), 'Conflict resolution bar must appear!')

        // N1: Even explicit "刷新状态" MUST keep dirty baseline old so blind Save STILL gets 409!
        panelB.findBtn('刷新状态').props.onClick()
        await flush()
        panelB.findBtn('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, [], 'N1: Explicit refresh must NOT silently overwrite revoked allowlist without explicit confirmation!')

        // ONLY after user explicitly clicks "确认保留本地草稿并允许覆盖远端" does override succeed!
        panelB.findBtn('确认保留本地草稿并允许覆盖远端').props.onClick()
        await flush()
        panelB.findBtn('保存策略与白名单').props.onClick()
        await flush()
        assert.deepEqual((await invokeApi({ op: 'state' })).body.settings.extraAllowedTools, ['tool_x', 'tool_y'])

        // 2. GPT panel race: Out-of-order `reload(true)` ("放弃未存草稿") CANNOT roll back newer saved `37`!
        panelA.findBtn('放弃未存草稿')?.props?.onClick?.()
        await flush()
        const numInputA = () => panelA.findInput(n => n.props.type === 'number' && n.props.max === 200)
        numInputA().props.onChange({ target: { value: '15' } }) // make dirty so "放弃未存草稿" renders
        holdNextOps.add('state')
        panelA.findBtn('放弃未存草稿').props.onClick() // launches slow `state` with forceAll: true
        // Before slow `state` returns, user edits to 37 and saves immediately!
        numInputA().props.onChange({ target: { value: '37' } })
        panelA.findBtn('保存策略与白名单').props.onClick()
        await flush()
        assert.equal(Number(numInputA().props.value), 37)
        // Now release the stale slow `reload(true)` response!
        assert.equal(deferredQueue.length, 1)
        deferredQueue.shift().release()
        await flush()
        assert.equal(Number(numInputA().props.value), 37, 'Stale in-flight `reload(true)` MUST NOT roll UI back from 37 to 10!')

        // 3. GPT panel race: Late `family_detail` response CANNOT resurrect a card deleted via `removeCard`!
        // Open GPT family row (index 1 in BUILTIN_FAMILIES: deepseek=0, gpt=1)
        const viewDetailBtns = []
        const walkAll = (node) => {
          if (!node || typeof node !== 'object') return
          if (node.type === 'button' && panelA.textOf(node).includes('查看知识库')) viewDetailBtns.push(node)
          if (Array.isArray(node.children)) node.children.forEach(walkAll)
        }
        walkAll(panelA.getTree())
        viewDetailBtns[1].props.onClick() // GPT row
        await flush()
        assert.ok(panelA.getAllText().includes('[card-a]'))

        // Start a slow refresh of `family_detail` while card-a still exists, then delete card-a before it resolves!
        holdNextOps.add('family_detail')
        panelA.findBtn('刷新状态').props.onClick()
        await flush()
        assert.equal(deferredQueue.length, 1)
        const staleDetailReq = deferredQueue.shift()

        // Delete card-a (confirm two-step)
        panelA.findBtn('删除卡片').props.onClick()
        panelA.findBtn('确认删除').props.onClick()
        await flush()
        assert.ok(panelA.getAllText().includes('知识卡片 (L1，共 0 张)'), 'Deleted card must disappear from active cards list immediately')
        assert.equal(panelA.findBtn('删除卡片'), undefined)

        // Now resolve the earlier stale `family_detail` -> MUST be discarded!
        staleDetailReq.release()
        await flush()
        assert.ok(panelA.getAllText().includes('知识卡片 (L1，共 0 张)'), 'Late `family_detail` MUST NOT resurrect deleted card on screen!')
        assert.equal(panelA.findBtn('删除卡片'), undefined)

        // Exercise the real component handlers, existing API and isolated on-disk policy together.
        radio('fixed').onChange({ target: { value: 'fixed' } })
        await flush()
        const pick = (index, value) => panelA.selects()[index].props.onChange({ target: { value } })
        const choices = index => panelA.selects()[index].children.map(o => o.props.value)
        assert.deepEqual(choices(0), ['', 'custom-a', 'custom-b'])
        assert.equal(panelA.selects()[1].props.disabled, true)
        assert.match(panelA.getAllText(), /团队 A/)
        assert.match(panelA.getAllText(), /离线通道/)
        assert.doesNotMatch(panelA.getAllText(), /private adapter details/)
        pick(0, 'custom-a'); pick(1, 'shared'); pick(0, 'custom-b')
        assert.equal(panelA.selects()[1].props.value, '', 'no old model survives a provider switch, even for a shared id')
        assert.deepEqual(choices(1), ['', 'shared', 'b/two'])
        pick(1, 'b/two')
        assert.equal((await invokeApi({ op:'state' })).body.settings.consolidatorRouteMode, 'self')
        panelA.findBtn('保存策略与白名单').props.onClick(); await flush()
        const saved = (await invokeApi({ op: 'state' })).body.settings
        assert.deepEqual([saved.consolidatorRouteMode, saved.consolidatorProvider, saved.consolidatorModel], ['fixed','custom-b','b/two'])
        pick(0, 'custom-a'); pick(1, 'a/one')
        groups = []
        panelA.findBtn('刷新模型列表').props.onClick(); await flush()
        panelA.findBtn('保存策略与白名单').props.onClick(); await flush()
        assert.match(panelA.getAllText(), /请重新选择/)
        assert.equal((await invokeApi({ op: 'state' })).body.settings.consolidatorModel, 'b/two', 'a newly selected but delisted model is not committed')
        const reopened = mountRealPanel(); await flush()
        assert.deepEqual(reopened.selects().map(s => s.props.value), ['custom-b','b/two'])
        assert.match(reopened.getAllText(), /未在当前目录/)
        reopened.findInput(n => n.props.type === 'number' && n.props.max === 200).props.onChange({target:{value:'31'}})
        reopened.findBtn('保存策略与白名单').props.onClick(); await flush()
        const otherSave = (await invokeApi({op:'state'})).body.settings
        assert.deepEqual([otherSave.consolidateTurnThreshold, otherSave.consolidatorProvider, otherSave.consolidatorModel], [31,'custom-b','b/two'])
        groups = null
        reopened.findBtn('刷新模型列表').props.onClick(); await flush()
        assert.match(reopened.getAllText(), /无法读取模型目录/)
        assert.deepEqual(reopened.selects().map(s => s.props.value), ['custom-b','b/two'])
        groups = [{ id: 'custom-b', name: '团队 B', models: [{ id: 'b/two', name: '模型乙' }] }]
        reopened.findBtn('刷新模型列表').props.onClick(); await flush()
        assert.match(reopened.getAllText(), /模型乙/)
        assert.doesNotMatch(reopened.getAllText(), /未在当前目录/)
      } finally {
        stopHost()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('12. Strict Cordis `without inject` guard & bare ("白板") DSH graceful degradation and tool discovery', async () => {
  const tempRoot = makeTemp('dsh-chat-bare-cordis-')
  try {
    // --- Part A: Real Cordis strict inject Proxy (reading ANY uninjected service throws!) ---
    {
      const strictDir = join(tempRoot, 'strict-cordis')
      const protectedServices = new Set([
        'agents',
        'tools',
        'llm',
        'systemPrompt',
        'agentPresets',
        'agentDefaultModel',
        'webServer',
      ])
      const liveServices = new Map()
      const pendingInjects = []
      const listeners = new Map()
      let registeredApiHandler = null

      const makeStrictContext = (injectedSet = new Set()) => {
        const base = {
          get(name) {
            return liveServices.get(name)
          },
          on(ev, fn) {
            const arr = listeners.get(ev) ?? []
            arr.push(fn)
            listeners.set(ev, arr)
            return () => {
              const cur = listeners.get(ev)
              if (cur) listeners.set(ev, cur.filter(f => f !== fn))
            }
          },
          emit(ev, ...args) {
            for (const fn of [...(listeners.get(ev) ?? [])]) fn(...args)
          },
          effect(fn) {
            return fn()
          },
          inject(deps, cb) {
            const entry = { deps: [...deps], cb, fired: false }
            pendingInjects.push(entry)
            const tryFire = () => {
              if (!entry.fired && entry.deps.every(d => liveServices.has(d))) {
                entry.fired = true
                entry.cb(makeStrictContext(new Set(entry.deps)))
              }
            }
            tryFire()
            return { dispose() {} }
          },
          logger: { warn() {} },
        }

        return new Proxy(base, {
          get(target, prop, receiver) {
            if (typeof prop === 'string' && protectedServices.has(prop)) {
              if (!injectedSet.has(prop)) {
                throw new Error(`cannot get property "${prop}" without inject`)
              }
              return liveServices.get(prop)
            }
            return Reflect.get(target, prop, receiver)
          },
        })
      }

      const mountService = (serviceName, impl) => {
        liveServices.set(serviceName, impl)
        for (const entry of pendingInjects) {
          if (!entry.fired && entry.deps.every(d => liveServices.has(d))) {
            entry.fired = true
            entry.cb(makeStrictContext(new Set(entry.deps)))
          }
        }
      }

      // Start plugin BEFORE ANY service (`agents`, `tools`, `llm`, `webServer`, `agentPresets`) exists!
      const strictRoot = makeStrictContext(new Set())
      const stopHost = applyHost(strictRoot, {}, hostDependencies(strictDir))

      try {
        // Now mount `webServer` AFTER plugin started -> API route MUST mount cleanly (HTTP 200, never 405!)
        mountService('webServer', {
          register(route) {
            registeredApiHandler = route.handler
            return () => {}
          },
        })
        assert.ok(typeof registeredApiHandler === 'function', 'webServer route must register once webServer mounts!')

        const { current: callApi } = mockApi(() => registeredApiHandler, '127.0.0.1:7777')

        // Ultra-bare host with 0 services (`tools`, `llm`, `agents` all missing!) -> `state` still returns HTTP 200!
        const bareState = await callApi({ op: 'state' })
        assert.equal(bareState.status, 200)
        assert.equal(bareState.body.environment.capabilities.hasChatKb, true)
        assert.equal(bareState.body.environment.capabilities.hasLlmConsolidation, false)
        assert.ok(!Object.hasOwn(bareState.body.environment.capabilities, 'hasGlobalMemoryRead'))
        assert.equal(bareState.body.environment.capabilities.hasMediaGen, false)

        // Now simulate bare DSH with core engineering tools + 2 custom third-party bridge tools NOT in built-in allowlist!
        const bareGlobalTools = new Map([
          ['bash', { name: 'bash', description: 'Run shell command' }],
          ['pwsh', { name: 'pwsh', description: 'Run PowerShell' }],
          ['write', { name: 'write', description: 'Write workspace file' }],
          ['custom_flux_image', { name: 'custom_flux_image', description: 'Generate images using Flux model' }],
          ['tavily_web_search', { name: 'tavily_web_search', description: 'Search the web via Tavily API' }],
        ])
        mountService('tools', {
          getAll: () => [...bareGlobalTools.values()],
          get: n => bareGlobalTools.get(n),
        })

        let activeRestrictAllow = null, build
        const registeredOwn = new Map()
        const guards = []
        const preExistingChatAgent = {
          id: 'bare-chat-1',
          session: { id: 'bare-chat-1', header: { id: 'bare-chat-1', agentPreset: PRIVATE_PRESET }, events: [] },
          ctx: {
            effect: fn => fn(),
            on: (name, fn) => { if (name === 'system-prompt/assemble') build = fn; return () => {} },
            tools: {
              getAll: () => [...bareGlobalTools.values(), ...registeredOwn.values()],
              get: n => registeredOwn.get(n) ?? bareGlobalTools.get(n),
              register(def) { registeredOwn.set(def.name, def); return () => registeredOwn.delete(def.name) },
              guard(fn) { guards.push(fn); return () => {} },
              restrict(filter) {
                const unknown = (filter.allow ?? []).filter(n => !bareGlobalTools.has(n))
                if (unknown.length > 0) throw new Error(`tools.restrict() names unknown inherited tool${unknown.length > 1 ? 's' : ''} ${unknown.map(n => `"${n}"`).join(', ')}; known inherited tools: ${[...bareGlobalTools.keys()].sort().join(', ') || '(none)'}`)
                activeRestrictAllow = [...(filter.allow ?? [])]
                return () => {}
              },
            },
          },
        }

        // Mount `agents` LATE (after `applyHost`) with a pre-existing chat agent -> reactive `ctx.inject(['agents'])` MUST attach it!
        mountService('agents', {
          list: () => [preExistingChatAgent],
          get: id => (id === 'bare-chat-1' ? preExistingChatAgent : undefined),
        })

        assert.deepEqual(activeRestrictAllow, [], 'Bare DSH with 0 matching built-in globals must cleanly install allow: []!')
        assert.ok(registeredOwn.has('chat_kb_search') && registeredOwn.has('chat_kb_note'), 'Own chat KB tools stay registered on bare DSH!')
        assert.ok(guards.some(g => g({ name: 'bash' })), 'Guard blocks bash on bare DSH')
        assert.ok(guards.some(g => g({ name: 'custom_flux_image' })), 'Default-deny blocks unknown third-party tool until user opts in')

        // Inspect `state.environment`: discovers third-party tools + reports missing optional bridges gracefully!
        const envState = await callApi({ op: 'state' })
        assert.equal(envState.status, 200)
        const env = envState.body.environment
        assert.equal(env.blockedForbiddenCount, 3, 'bash/pwsh/write counted as forbidden')
        const fluxInfo = env.blockedOtherTools.find(t => t.name === 'custom_flux_image')
        const tavilyInfo = env.blockedOtherTools.find(t => t.name === 'tavily_web_search')
        assert.ok(fluxInfo && fluxInfo.category === 'media' && fluxInfo.suggested === true, 'Must surface custom media plugin for one-click opt-in!')
        assert.ok(tavilyInfo && tavilyInfo.category === 'web' && tavilyInfo.suggested === true, 'Must surface custom search plugin for one-click opt-in!')
        assert.ok(env.missingBuiltinTools.some(m => m.name === 'grok_imagine'), 'Missing optional bridges listed cleanly without errors')

        // User explicitly opts in `custom_flux_image` via `save_policy` -> allowed immediately and flips `hasMediaGen: true`!
        const optInRes = await callApi({
          op: 'save_policy',
          dirtyFields: ['extraAllowedTools'],
          baseFieldRevisions: { extraAllowedTools: 1 },
          policy: { extraAllowedTools: ['custom_flux_image'] },
        })
        assert.equal(optInRes.status, 200)
        assert.deepEqual(activeRestrictAllow, ['custom_flux_image'])
        const definition = bareGlobalTools.get('custom_flux_image')
        const toolStep = await assemble(preExistingChatAgent, build, [definition])
        assert.ok(guards.some(g => g({ name: 'custom_flux_image' })), 'missing step is never authorization')
        assert.equal(guards.some(g => g({ name: definition.name, definition, agent:preExistingChatAgent, toolStep })), false)
        assert.equal(optInRes.body.environment.capabilities.hasMediaGen, true)
      } finally {
        stopHost()
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('13. Family persona.md storage, external hot-edit, isolated AGY agent.md mirror, private-mode-only agyAgent, & Qm-safe L0 delivery', async () => {
  const tempRoot = makeTemp('dsh-chat-v030-')
  try {
    // 1) Pure `<family>/persona.md` storage + single-pass literal-safe placeholder rendering
    const kbDir = initializeDataDir(openStorage, tempRoot)
    const agyAgentsDir = join(tempRoot, 'agy-agents')
    const initialGrok = readFamilyPersona(kbDir, 'grok')
    assert.equal(initialGrok.exists, false)
    assert.equal(initialGrok.isDefault, true)
    assert.equal(initialGrok.text, DEFAULT_PERSONA_TEXT)
    assert.equal(initialGrok.revision, 'default')

    // Single-pass placeholder rendering: `{{model}}` expanding to text containing `{{family}}` must NOT double-expand!
    assert.equal(
      renderPersonaTemplate('模型={{model}}，家族={{family}}，字面={{ user.expr }}', {
        family: 'gpt',
        familyLabel: 'GPT',
        model: 'custom-{{family}}-v1',
      }),
      '模型=custom-{{family}}-v1，家族=GPT，字面={{ user.expr }}',
    )

    const savedGrok = saveFamilyPersona(kbDir, 'grok', '你是 {{model}}（{{family}}），轻松闲聊。', { expectedRevision: 'default' })
    assert.equal(savedGrok.exists, true)
    assert.equal(savedGrok.isDefault, false)
    assert.match(savedGrok.revision, /^sha256:[0-9a-f]{16}$/)
    assert.throws(
      () => saveFamilyPersona(kbDir, 'grok', '旧基线写入', { expectedRevision: 'default' }),
      err => err?.code === 'ECONFLICT',
    )
    const resetGrok = resetFamilyPersona(kbDir, 'grok', { expectedRevision: savedGrok.revision })
    assert.equal(resetGrok.exists, false)
    assert.equal(resetGrok.isDefault, true)
    assert.equal(existsSync(join(kbDir, 'grok', 'persona.md')), false)

    // 2) Host integration: reactive `antigravity` adapter wrapping, `agent.md` mirror, `dsh-chat-kb` L0 delivery & `Qm` filter survival
    const rootListeners = new Map()
    let apiHandler = null
    const dispatchedAgyReqs = []
    const agyAdapter = {
      async prepareCall(provider, model) { return {model:{provider,id:model},stream:req=>this.stream(req)} },
      async *stream(req) {
        dispatchedAgyReqs.push(req)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }
    const originalPrepare = agyAdapter.prepareCall
    const llmAdapters = new Map()
    const llmService = {
      adapters: llmAdapters,
      listProviders: () => [...llmAdapters.keys()].map(id => ({ id, name: id })),
      async *stream(req) {
        const reg = llmAdapters.get(req.provider)
        if (!reg) throw new Error(`no adapter for ${req.provider}`)
        const call = await reg.adapter.prepareCall(req.provider,req.model,req.signal)
        yield* call.stream(req)
      },
    }
    const liveAgents = new Map()
    const rootCtx = {
      on(ev, fn) {
        const arr = rootListeners.get(ev) ?? []
        arr.push(fn)
        rootListeners.set(ev, arr)
        return () => {
          const cur = rootListeners.get(ev)
          if (cur) rootListeners.set(ev, cur.filter(f => f !== fn))
        }
      },
      emit(ev, ...args) {
        for (const fn of [...(rootListeners.get(ev) ?? [])]) fn(...args)
      },
      effect: fn => fn(),
      get(key) {
        if (key === 'llm') return llmService
        if (key === 'agents') return { get: id => liveAgents.get(id), list: () => [...liveAgents.values()] }
        return undefined
      },
      inject(deps, cb) {
        if (deps.includes('webServer')) {
          cb({
            webServer: { register(route) { apiHandler = route.handler; return () => {} } },
            effect: fn => fn(),
          })
        }
        if (deps.includes('llm')) {
          cb({ get: k => (k === 'llm' ? llmService : undefined), effect: fn => fn() })
        }
      },
    }

    const stopHost = applyHost(rootCtx, { autoConsolidate: false }, hostDependencies(tempRoot, agyAgentsDir))
    const { current: postApi } = mockApi(() => apiHandler, '127.0.0.1:7777')

    try {
      // Bare DSH before `antigravity` registers: works with zero errors
      const saveGemini = await postApi({
        op: 'persona_save',
        family: 'gemini',
        text: '你是 {{model}}（{{family}}），友好交谈并保留 {{ raw }}。',
        expectedRevision: 'default',
      })
      assert.equal(saveGemini.status, 200)
      assert.equal(existsSync(join(agyAgentsDir, 'local-chat-kb-test-gemini', 'agent.md')), true, 'Custom sandbox agyAgentsDir mirrors on persona_save')

      // External editor modifies `gemini/persona.md` directly on disk -> next read/turn picks it up without restart!
      writeFileSync(join(kbDir, 'gemini', 'persona.md'), '外部编辑器直改：你是 {{model}}（{{family}}）。', 'utf8')
      const deskFam = await postApi({ op: 'desk_family', family: 'gemini' })
      assert.equal(deskFam.body.persona.text, '外部编辑器直改：你是 {{model}}（{{family}}）。')

      // Late registration of `antigravity` adapter via `llm/adapters-updated`
      llmAdapters.set('antigravity', { adapter: agyAdapter, provider: { id: 'antigravity', name: 'Antigravity' } })
      rootCtx.emit('llm/adapters-updated')
      assert.notEqual(agyAdapter.prepareCall, originalPrepare, 'Must wrap antigravity adapter.prepareCall on llm/adapters-updated')

      // Build a chat agent with surface support + a standard agent control
      const makeTestAgent = (id, preset, provider, model) => {
        const events = []
        const surfaceNodes = []
        let admitFn = null, build
        let spSection = null
        let spContext = null
        const session = {
          id,
          header: { id, agentPreset: preset },
          events,
          surface: { nodes: surfaceNodes },
          eventAt: seq => events[seq],
          deriveEventMessage: ev => (ev?.type === 'user/message' ? (ev.data?.message ?? ev.data) : ev?.data?.message),
          append(batchOrType, data, intent) {
            const entries = Array.isArray(batchOrType) ? batchOrType : [[batchOrType, data, intent]]
            for (const [type, payload, meta] of entries) {
              const seq = events.length
              events.push({ seq, type, data: payload, surfaceOp: meta?.surfaceOp ?? 'append' })
              if (meta?.surfaceOp && typeof meta.surfaceOp === 'object' && meta.surfaceOp.op === 'replace') {
                const idx = surfaceNodes.indexOf(meta.surfaceOp.startSeq)
                if (idx >= 0) surfaceNodes.splice(idx, 1, seq)
              } else {
                surfaceNodes.push(seq)
              }
            }
          },
        }
        const agent = {
          id,
          model: { current: () => ({ provider, model }) },
          session,
          ctx: {
            effect: fn => fn(),
            on(ev, fn) {
              if (ev === 'agent/pre-step') admitFn = fn
              if (ev === 'system-prompt/assemble') build = fn
              return () => {}
            },
            tools: {
              getAll: () => [],
              get: () => undefined,
              register: () => () => {},
              guard: () => () => {},
              restrict: () => () => {},
            },
            systemPrompt: {
              getSectionOrder: () => 0,
              variable: () => () => {},
              section(def) { spSection = def; return () => {} },
              context(def) { spContext = def; return () => {} },
            },
          },
          getAdmit: () => admitFn && (async (payload, next) => {
            await assemble(agent, build)
            agent.signal = new AbortController().signal
            return admitFn({ ...payload, signal:agent.signal }, next)
          }),
          getSection: () => spSection,
          getContext: () => spContext,
        }
        liveAgents.set(id, agent)
        rootCtx.emit('agent/created', { agent })
        return agent
      }

      const chatAgy = makeTestAgent('chat-agy-1', PRIVATE_PRESET, 'antigravity', 'gemini-2.5-pro')
      const stdAgy = makeTestAgent('std-agy-1', 'standard', 'antigravity', 'gemini-2.5-pro')
      const officialAgy = makeTestAgent('official-agy-1', 'chat', 'antigravity', 'gemini-2.5-pro')

      // `sp.context('chat-mode:kb-digest')` returns '' on antigravity so no redundant runtime-context snapshot is created
      assert.equal(chatAgy.getContext().text({ agent: chatAgy, modelSelection: { provider: 'antigravity', model: 'gemini-2.5-pro' } }), '')

      // Emulate `dsh-agy-link`'s `Qm(msg)` filter verbatim on our injected `dsh-chat-kb` message!
      const isDroppedByAgyQm = (msg) => {
        const t = msg.source
        const n = t?.kind
        if (n !== undefined && n !== '' && n !== 'user') {
          if (n.endsWith('-working-context') || n.endsWith('-tool-catalog') || n.startsWith('plugin:')) return true
          if (t.form === 'snapshot' || t.form === 'catalog') return true
        }
        const r = String(msg.content?.[0]?.text ?? '').trim()
        return (
          r.startsWith('Time sampled while preparing')
          || r.startsWith('<system-reminder>')
          || r.startsWith('Current runtime context')
          || r.startsWith('[model changed:')
          || r.startsWith('[conversation so far]')
          || r.startsWith(`<goal_complete>`)
          || r.startsWith(`<goal_blocked>`)
          || r.startsWith('A skill is a reusable set of task-specific instructions')
          || (n !== 'user' && r.startsWith('[Working Context:'))
        )
      }

      // Step 1 with human message -> injects `dsh-chat-kb` before human message
      const userMsg1 = { id: 'u-1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '你好 Gemini' }] }
      const dec1 = await chatAgy.getAdmit()(
        { agent: chatAgy, step: 1, modelSelection: { provider: 'antigravity', model: 'gemini-2.5-pro' } },
        async () => ({ kind: 'enter', messages: [userMsg1] }),
      )
      assert.equal(dec1.messages.length, 2)
      assert.equal(dec1.messages[0].source.kind, 'dsh-chat-kb')
      assert.equal(isDroppedByAgyQm(dec1.messages[0]), false, 'dsh-chat-kb message MUST survive dsh-agy-link Qm() filter!')
      assert.equal(dec1.messages[1], userMsg1)
      for (const m of dec1.messages) chatAgy.session.append('user/message', m)

      // Mid-turn tool continuation (Step 2 with `messages: []` after `chat_kb_note` modifies KB):
      // MUST NOT inject a user message into `decision.messages` while live agy run awaits tool output!
      await postApi({ op: 'upsert_card', family: 'gemini', card: { slug: 'tea', title: '茶饮偏好', summary: '喜欢乌龙茶', content: '乌龙茶' } })
      const decToolCont = await chatAgy.getAdmit()(
        { agent: chatAgy, step: 2, modelSelection: { provider: 'antigravity', model: 'gemini-2.5-pro' } },
        async () => ({ kind: 'enter', messages: [] }),
      )
      assert.equal(decToolCont.messages.length, 0, 'Tool continuation step with empty messages must NOT inject user message!')

      // Next human turn (slash command `/status ...`) -> retires old `dsh-chat-kb` and places new `dsh-chat-kb` AFTER slash command!
      const slashUserMsg = { id: 'u-2', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '/status 继续聊茶' }] }
      const dec2 = await chatAgy.getAdmit()(
        { agent: chatAgy, step: 1, modelSelection: { provider: 'antigravity', model: 'gemini-2.5-pro' } },
        async () => ({ kind: 'enter', messages: [slashUserMsg] }),
      )
      assert.equal(dec2.messages.length, 2)
      assert.equal(dec2.messages[0], slashUserMsg, 'Leading slash command must remain at index 0 for agy-link slash parser!')
      assert.equal(dec2.messages[1].source.kind, 'dsh-chat-kb')
      assert.match(dec2.messages[1].content[0].text, /乌龙茶/)
      // Verify Turn 1's stale `dsh-chat-kb` node on surface was retired to `retired-context`
      const activeSurfaceMsgs = chatAgy.session.surface.nodes.map(seq => chatAgy.session.deriveEventMessage(chatAgy.session.eventAt(seq)))
      assert.equal(activeSurfaceMsgs.filter(m => m.source?.kind === 'dsh-chat-kb').length, 0)
      assert.equal(activeSurfaceMsgs.filter(m => m.source?.form === 'retired-context').length, 1)

      // Dispatch requests through `llmService.stream`:
      // 1) Chat session main call -> gets `agyAgent: 'local-chat-kb-test-gemini'` and updates `agent.md` with exact `gemini-2.5-pro`
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: chatAgy.id, signal:chatAgy.signal, messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, 'local-chat-kb-test-gemini')
      const mirroredMd = readFileSync(join(agyAgentsDir, 'local-chat-kb-test-gemini', 'agent.md'), 'utf8')
      assert.match(mirroredMd, /外部编辑器直改：你是 gemini-2\.5-pro（Gemini）。/)

      // 2) Background consolidation / compaction on chat session -> NO `agyAgent`
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: chatAgy.id, purpose: CONSOLIDATOR_PURPOSE, messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, undefined)
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: chatAgy.id, purpose: 'compaction', messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, undefined)

      // 3) Standard session -> NO `agyAgent`
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: stdAgy.id, messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, undefined)

      // Literal official `chat` is not a private-mode alias.
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: officialAgy.id, messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, undefined)
      assert.equal(officialAgy.getAdmit(), null)

      // 4) Switching chat session back to `standard` detaches it -> NO `agyAgent`
      chatAgy.session.append('agent-preset/selected', { agentPreset: 'standard' })
      rootCtx.emit('agent-preset/selected', chatAgy.id, 'standard')
      for await (const _ of llmService.stream({ provider: 'antigravity', model: 'gemini-2.5-pro', sessionId: chatAgy.id, messages: [] })) { /* drain */ }
      assert.equal(dispatchedAgyReqs.at(-1).agyAgent, undefined)
    } finally {
      stopHost()
      assert.equal(agyAdapter.prepareCall, originalPrepare, 'Disposing plugin must restore original antigravity adapter.prepareCall')
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})
