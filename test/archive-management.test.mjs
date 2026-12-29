import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatKnowledgeBaseManager } from '../src/kb-store.js'

const secret = '青柠-47'
const keep = '银杏书店'
const imageId = `sha256:${'a'.repeat(64)}`
const otherImageId = `sha256:${'b'.repeat(64)}`
const image = { type: 'image', ref: { attachmentId: imageId }, name: '旧图 A' }
const otherImage = { type: 'image', attachmentId: otherImageId, name: '保留图 B' }

function tempStore(t) {
  const root = mkdtempSync(join(tmpdir(), '对话 归档回归-'))
  const stores = []
  const open = () => {
    const kb = new ChatKnowledgeBaseManager(root)
    stores.push(kb)
    return kb
  }
  t.after(() => {
    for (const kb of stores) kb.closeAll()
    rmSync(root, { recursive: true, force: true })
  })
  return { kb: open(), root, open }
}

function record(kb, turnNumber, extra = {}) {
  return kb.recordTurn({ family: 'grok', sessionId: 'session-a', turnNumber,
    createdAt: '2026-11-10T12:00:00.000Z', userText: `例会在周三 第${turnNumber}轮`, assistantText: '旧答复', ...extra })
}

function operation(slug, content, ids, options) {
  return { cardInput: { slug, title: content, summary: content, content, sourceTurnIds: ids }, options }
}

test('归档：全量分页、精确筛选、两侧 CAS 编辑、重启重放与家族隔离', t => {
  const { kb, root, open } = tempStore(t)
  assert.deepEqual(kb.listArchive('gpt', {}), { items: [], nextBefore: null })
  assert.equal(kb.getArchiveTurn('gpt', 1), null)
  assert.equal(existsSync(join(root, 'gpt')), false)
  for (let n = 1; n <= 34; n++) record(kb, n)
  record(kb, 35, { sessionId: 'session-b' })
  record(kb, 36, { createdAt: '2026-11-20T12:00:00.000Z' })
  record(kb, 1, { family: 'gpt' })
  const opts = { query: '例会 周三', sessionId: 'session-a', dateFrom: '2026-11-10T00:00:00Z', dateTo: '2026-11-11T00:00:00Z', limit: 9 }
  const seen = []
  let before
  do {
    const page = kb.listArchive('grok', { ...opts, before })
    seen.push(...page.items.map(item => item.turnNumber))
    before = page.nextBefore
  } while (before !== null)
  assert.deepEqual(seen, Array.from({ length: 34 }, (_, i) => 34 - i))
  assert.throws(() => kb.listArchive('grok', { dateFrom: '2026-02-30' }), { code: 'EBADOP' })
  const prior = kb.getArchiveTurn('grok', 1)
  assert.equal(prior.contentVersion, 1)
  const saved = kb.changeArchiveTurn('grok', 1, { expectedVersion: 1, userText: '例会在周五', assistantText: '新答复' })
  assert.equal(saved.turn.edited, true)
  assert.equal(saved.turn.contentVersion, 2)
  assert.throws(() => open().changeArchiveTurn('grok', 1, { expectedVersion: 1, userText: '旧草稿' }), { code: 'ECONFLICT' })
  kb.closeAll()
  const reopened = open()
  assert.equal(record(reopened, 1).replayed, true)
  assert.equal(reopened.getArchiveTurn('grok', 1).userText, '例会在周五')
  assert.equal(reopened.getTurnWithContext('grok', 2).neighbors.find(x => x.id === 1).assistantText, '新答复')
  assert.equal(reopened.listArchive('grok', { query: '新答复' }).items[0].id, 1)
  assert.match(reopened.getArchiveTurn('gpt', 1).userText, /周三/)
})

test('归档：忘记片段和内联图片，清理历史镜像和索引，允许混合卡保留来源重整', t => {
  const { kb, root, open } = tempStore(t)
  const original = { userText: `地址在${keep}；临时备注：${secret}\n[图片附件: id=${imageId} name=旧图 A]`,
    assistantText: `[图片附件: id=${otherImageId} name=保留图 B]\n其他句子`, attachments: [image, otherImage] }
  record(kb, 1, original)
  record(kb, 2, { userText: '有效来源：日程为周五' })
  record(kb, 3, { userText: `独立来源中的 ${secret}` })
  record(kb, 1, { ...original, family: 'gpt' })
  const mixed = kb.upsertCard('grok', operation('混合-青柠-47', `${secret} 和周五`, [1, 2]).cardInput)
  kb.upsertCard('grok', { ...mixed, content: `${secret} 历史版本和周五` })
  kb.upsertCard('grok', operation('single', secret, [1]).cardInput)
  kb.deleteCard('grok', 'single')
  const history = kb.listCardHistory('grok', { eventType: 'delete' })[0]
  kb.upsertCard('grok', operation('independent', `独立 ${secret}`, [3]).cardInput)
  kb.markTurnsConsolidated('grok', [1, 2, 3])
  kb.setMeta('grok', 'overview', `${secret} 速览`)
  const peer = open()
  assert.match(peer.renderL0Digest('grok'), /青柠-47 速览/)
  const prior = kb.getArchiveTurn('grok', 1)
  assert.equal(prior.affectedCards, 1)
  assert.throws(() => kb.changeArchiveTurn('grok', 1, { expectedVersion: 1, attachments: [image, { ...otherImage, name: '伪造' }] }), { code: 'EBADOP' })
  const edited = kb.changeArchiveTurn('grok', 1, { expectedVersion: 1, userText: prior.userText.replace(`；临时备注：${secret}`, ''), attachments: [otherImage] })
  assert.deepEqual(edited.removedAttachments, [image])
  assert.deepEqual(edited.turn.attachments, [otherImage])
  assert.equal(edited.turn.userText, `地址在${keep}`)
  assert.equal(edited.turn.assistantText, original.assistantText)
  assert.equal(kb.getMeta('grok', 'overview'), undefined)
  assert.doesNotMatch(peer.renderL0Digest('grok'), /速览|混合|历史版本/)
  const placeholder = kb.listCards('grok').find(c => c.needsReview)
  assert.deepEqual(placeholder.sourceTurnIds, [1, 2])
  assert.doesNotMatch(JSON.stringify(placeholder), /青柠-47|历史版本/)
  assert.equal(kb.listCardSummaries('grok').some(c => c.slug === placeholder.slug), false)
  assert.equal(kb.search('grok', { slug: placeholder.slug }).exactCard, null)
  assert.equal(kb.listCardHistory('grok').length, 0)
  assert.throws(() => kb.restoreCardFromHistory('grok', history.historyId))
  assert.equal(existsSync(join(root, 'grok', 'wiki', `${mixed.slug}.md`)), false)
  assert.doesNotMatch(readFileSync(join(root, 'grok', 'wiki', 'INDEX.md'), 'utf8'), /速览|混合|历史版本/)
  assert.deepEqual(record(peer, 1, original).attachments, [otherImage])
  assert.deepEqual(peer.listUnconsolidatedTurns('grok').map(r => r.id), [1, 2])
  assert.deepEqual(peer.listArchive('grok', { query: secret }).items.map(r => r.id), [3])
  assert.match(peer.getArchiveTurn('gpt', 1).userText, /青柠-47/)
})

test('归档：整轮墓碑仅存来源标识，迟到批次即使未确认该轮也整体作废', t => {
  const { kb, open } = tempStore(t)
  record(kb, 1, { userText: secret, attachments: [image] })
  record(kb, 2, { userText: keep })
  kb.upsertCard('grok', operation('single', secret, [1]).cardInput)
  kb.upsertCard('grok', operation('mixed', `${secret} ${keep}`, [1, 2]).cardInput)
  const plan = {
    expectedArchiveMutationVersion: kb.getArchiveMutationVersion('grok'),
    overview: secret,
    cardOperations: [operation('late-new', secret, [2])],
    turnCompletions: [{ turnId: 2, expectedContentVersion: 1, fullyRead: true }],
  }
  const removed = open().changeArchiveTurn('grok', 1, { expectedVersion: 1, delete: true })
  assert.equal(removed.turn, null)
  assert.equal(removed.affectedCards, 2)
  assert.deepEqual(removed.removedAttachments, [image])
  const late = kb.applyConsolidationBatch('grok', plan)
  assert.equal(late.upsertedCount, 0)
  assert.equal(late.overviewPublished, false)
  assert.ok(late.staleTurnsSkipped > 0)
  assert.equal(kb.getCard('grok', 'late-new'), null)
  assert.deepEqual(kb.listCards('grok').find(c => c.needsReview).sourceTurnIds, [2])
  assert.deepEqual(kb.getTurnWithContext('grok', 2).neighbors.map(r => r.id), [2])
  assert.equal(kb.search('grok', { turnId: 1 }).exactTurn, null)
  const { db } = kb.openFamily('grok')
  assert.equal(db.prepare('SELECT COUNT(*) n FROM turn_terms WHERE turn_id = 1').get().n, 0)
  assert.deepEqual(db.prepare('SELECT * FROM forgotten_turns').all().map(x => ({ ...x })), [{ session_id: 'session-a', turn_number: 1 }])
  kb.closeAll()
  const restarted = open()
  assert.equal(record(restarted, 1, { userText: secret, attachments: [image] }), null)
  assert.deepEqual(restarted.listArchive('grok', { query: secret }).items, [])
  assert.equal(restarted.getArchiveTurn('grok', 1), null)
  assert.equal(restarted.getArchiveTurn('grok', 2).userText, keep)
})

test('衍生：人工修改卡片不能被整理覆盖，永久删除仅移除指定历史副本', t => {
  const { kb, open } = tempStore(t)
  record(kb, 1)
  const old = kb.upsertCard('grok', operation('meeting', '旧卡标题周三', [1]).cardInput)
  kb.setMeta('grok', 'overview', '旧速览周三')
  const edited = kb.upsertCard('grok', { slug: old.slug, title: '人改标题', summary: '人改摘要周五', content: '人改正文' }, {
    manual: true, expectedRevision: old.revision, expectedCardUid: old.cardUid,
  })
  assert.doesNotMatch(kb.renderL0Digest('grok'), /旧卡标题|旧速览/)
  const plan = { expectedArchiveMutationVersion: kb.getArchiveMutationVersion('grok'), overview: '旧速览周三',
    cardOperations: [operation(old.slug, '旧卡标题周三', [1], { expectedRevision: edited.revision, expectedCardUid: edited.cardUid })],
    turnCompletions: [{ turnId: 1, expectedContentVersion: 1, fullyRead: true }] }
  const result = kb.applyConsolidationBatch('grok', plan)
  assert.equal(result.upsertedCount, 0)
  assert.equal(result.markedCompletedCount, 1)
  assert.equal(result.overviewPublished, false)
  assert.equal(kb.getCard('grok', old.slug).content, '人改正文')
  kb.deleteCard('grok', old.slug)
  const deleted = kb.listCardHistory('grok', { eventType: 'delete' })[0]
  const restored = kb.restoreCardFromHistory('grok', deleted.historyId)
  assert.equal(restored.manual, true)
  assert.equal(kb.deleteHistory('grok', deleted.historyId), true)
  assert.equal(kb.deleteHistory('grok', deleted.historyId), false)
  assert.throws(() => open().restoreCardFromHistory('grok', deleted.historyId))
  assert.equal(kb.getCard('grok', restored.slug).title, '人改标题')
  assert.match(kb.getArchiveTurn('grok', 1).userText, /周三/)
})

test('速览：清空抑制跨实例与重启，过时整理不可盖回显式重建', t => {
  const { kb, root, open } = tempStore(t)
  record(kb, 1)
  kb.applyConsolidationBatch('grok', { overview: secret, cardOperations: [operation('valid', keep, [1])] })
  const oldVersion = kb.getArchiveMutationVersion('grok')
  assert.deepEqual(open().clearOverview('grok'), { overview: '', overviewSuppressed: true })
  assert.doesNotMatch(kb.renderL0Digest('grok'), /青柠-47/)
  assert.doesNotMatch(readFileSync(join(root, 'grok', 'wiki', 'INDEX.md'), 'utf8'), /青柠-47/)
  const restarted = open()
  const duringClearVersion = restarted.getArchiveMutationVersion('grok')
  assert.equal(restarted.applyConsolidationBatch('grok', { expectedArchiveMutationVersion: duringClearVersion, overview: secret }).overviewPublished, false)
  const rebuilt = restarted.rebuildOverview('grok')
  assert.equal(rebuilt.overviewSuppressed, false)
  assert.match(rebuilt.overview, /银杏书店/)
  assert.doesNotMatch(rebuilt.overview, /青柠-47/)
  for (const version of [oldVersion, duringClearVersion]) {
    assert.equal(kb.applyConsolidationBatch('grok', { expectedArchiveMutationVersion: version, overview: secret }).overviewPublished, false)
  }
  assert.match(kb.renderL0Digest('grok'), /核心速览：.*银杏书店/)
  assert.deepEqual(kb.rebuildOverview('gpt'), { overview: '', overviewSuppressed: true })
  assert.equal(kb.getMeta('gpt', 'overview'), undefined)
})

test('本版重开：同轮同 ID 多关联一起移除，保留其他图片、附件和原换行', t => {
  const { kb, open } = tempStore(t)
  const legacyImage = { type: 'image', attachmentId: imageId.slice(7), name: '旧图 A' }
  const file = { type: 'file', id: 'attachment-file-id', name: '仍保留的文档' }
  const original = {
    userText: `第一句\r\n[图片附件: id=${imageId} name=旧图 A]\r\n第二句\r\n第三句`,
    assistantText: `其余回复\r\n[图片附件: id=${legacyImage.attachmentId} name=旧图 A]`,
    attachments: [image, legacyImage, otherImage, file],
  }
  record(kb, 1, original)
  kb.upsertCard('grok', operation('legacy', '前代卡', [1]).cardInput)
  kb.closeAll()
  const reopened = open()
  const before = reopened.getArchiveTurn('grok', 1)
  assert.equal(before.edited, false)
  assert.equal(before.affectedCards, 1)
  assert.equal(reopened.getCard('grok', 'legacy').content, '前代卡')
  assert.throws(() => reopened.changeArchiveTurn('grok', 1, { expectedVersion: 1, attachments: [image, legacyImage, otherImage] }), { code: 'EBADOP' })
  const edited = reopened.changeArchiveTurn('grok', 1, { expectedVersion: 1, attachments: [legacyImage, otherImage, file] })
  assert.deepEqual(edited.removedAttachments, [image, legacyImage])
  assert.deepEqual(edited.turn.attachments, [otherImage, file])
  assert.equal(edited.turn.userText, '第一句\r\n第二句\r\n第三句')
  assert.equal(edited.turn.assistantText, '其余回复')
  assert.deepEqual(record(reopened, 1, original).attachments, [otherImage, file])
})

test('历史恢复和续篇关联审查，不删除同 slug 重建的独立卡或留存的轮次', t => {
  const { kb, root } = tempStore(t)
  record(kb, 1, { userText: secret })
  record(kb, 2, { userText: keep })
  record(kb, 3, { userText: '独立日程' })
  const old = kb.upsertCard('grok', operation('shared', secret, [1]).cardInput)
  const continuation = kb.upsertCard('grok', operation('continuation', `${secret} 续篇`, [2]).cardInput, {
    preserveContinuedFromSlug: old.slug, preserveContinuedFromUid: old.cardUid,
  })
  kb.deleteCard('grok', old.slug)
  const history = kb.listCardHistory('grok', { eventType: 'delete' })[0]
  const unrelated = kb.upsertCard('grok', operation(old.slug, '独立日程', [3]).cardInput)
  const restored = kb.restoreCardFromHistory('grok', history.historyId)
  assert.notEqual(restored.slug, unrelated.slug)
  assert.equal(kb.getArchiveTurn('grok', 1).affectedCards, 2)
  kb.changeArchiveTurn('grok', 1, { expectedVersion: 1, delete: true })
  assert.equal(kb.getCard('grok', restored.slug), null)
  assert.equal(kb.getCard('grok', continuation.slug), null)
  assert.deepEqual(kb.listCards('grok').find(c => c.cardUid === continuation.cardUid).sourceTurnIds, [2])
  assert.equal(kb.getCard('grok', unrelated.slug).content, '独立日程')
  assert.match(readFileSync(join(root, 'grok', 'wiki', `${unrelated.slug}.md`), 'utf8'), /独立日程/)
  assert.equal(kb.getArchiveTurn('grok', 2).userText, keep)
  assert.equal(kb.getArchiveTurn('grok', 3).userText, '独立日程')
  assert.throws(() => kb.restoreCardFromHistory('grok', history.historyId))
})

test('重建速览遇到损坏资料时仍持久保留清空，不回退此前的正文', t => {
  const { kb, root, open } = tempStore(t)
  record(kb, 1)
  kb.applyConsolidationBatch('grok', { overview: secret, cardOperations: [operation('damaged', keep, [1])] })
  kb.openFamily('grok').db.prepare("UPDATE cards SET source_turn_ids_json = '{' WHERE slug = 'damaged'").run()
  assert.throws(() => kb.rebuildOverview('grok'), /malformed JSON/)
  const restarted = open()
  assert.equal(restarted.getMeta('grok', 'overview_suppressed'), '1')
  assert.equal(restarted.getMeta('grok', 'overview'), undefined)
  assert.equal(restarted.applyConsolidationBatch('grok', {
    expectedArchiveMutationVersion: restarted.getArchiveMutationVersion('grok'), overview: secret,
  }).overviewPublished, false)
  assert.doesNotMatch(readFileSync(join(root, 'grok', 'wiki', 'INDEX.md'), 'utf8'), /青柠-47/)
})
