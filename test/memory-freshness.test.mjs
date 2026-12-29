import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ChatKnowledgeBaseManager } from '../src/kb-store.js'

test('Published overviews follow card corrections and deletion across connections and restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-overview-'))
  const writer = new ChatKnowledgeBaseManager(dir)
  const reader = new ChatKnowledgeBaseManager(dir)
  const f = 'grok'
  const card = day => ({ slug: 'meeting', title: '例会', summary: `例会在${day}。`, content: `例会在${day}。` })
  const overview = day => `例会固定在${day}。`
  try {
    const first = writer.applyConsolidationBatch(f, { overview: overview('周三'), cardOperations: [{ cardInput: card('周三') }] })
    assert.equal(first.overviewPublished, true)
    assert.ok(reader.renderL0Digest(f).includes(overview('周三')))
    const a = writer.getCard(f, 'meeting')
    assert.throws(() => writer.upsertCard(f, card('周五'), { expectedCardUid: a.cardUid, expectedRevision: a.revision + 1, throwOnConflict: true }), { code: 'ECONFLICT' })
    assert.ok(reader.renderL0Digest(f).includes(overview('周三')), 'a rejected edit must not hide a valid overview')
    const snapshot = { expectedOverview: overview('周三'), expectedCards: [a] }
    const b = writer.upsertCard(f, card('周五'), { expectedCardUid: a.cardUid, expectedRevision: a.revision })
    assert.doesNotMatch(reader.renderL0Digest(f), /周三|核心速览：/)
    assert.match(reader.renderL0Digest(f), /例会在周五/)
    assert.equal(writer.applyConsolidationBatch(f, { overview: overview('周三'), overviewSnapshot: snapshot }).overviewPublished, false)
    assert.equal(writer.applyConsolidationBatch(f, { overview: overview('周五'), overviewSnapshot: { expectedOverview: '', expectedCards: [b] } }).overviewPublished, true)
    assert.ok(reader.renderL0Digest(f).includes(overview('周五')))
    writer.deleteCard(f, a.slug, { expectedCardUid: b.cardUid, expectedRevision: b.revision })
    assert.doesNotMatch(reader.renderL0Digest(f), /核心速览：|例会/)
    assert.doesNotMatch(readFileSync(join(dir, f, 'wiki', 'INDEX.md'), 'utf8'), /例会/)
    const reopened = new ChatKnowledgeBaseManager(dir)
    try { assert.equal(reopened.getMeta(f, 'overview'), undefined) } finally { reopened.closeAll() }
  } finally { reader.closeAll(); writer.closeAll(); rmSync(dir, { recursive: true, force: true }) }
})

test('The first archived turn advertises raw-history lookup without injecting the original text', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-chat-raw-hint-'))
  const kb = new ChatKnowledgeBaseManager(dir)
  try {
    kb.openFamily('grok')
    assert.doesNotMatch(kb.renderL0Digest('grok'), /已有归档对话/)
    kb.recordTurn({ family: 'grok', sessionId: 'sample', turnNumber: 1, userText: '碰头地点在银杏书店。', assistantText: '好的。' })
    const hint = kb.renderL0Digest('grok')
    assert.match(hint, /已有归档对话.*chat_kb_search.*turns/)
    assert.doesNotMatch(hint, /银杏书店/)
    assert.equal(kb.search('grok', { scope: 'turns', query: '银杏书店' }).turns.length, 1)
    kb.recordTurn({ family: 'grok', sessionId: 'sample', turnNumber: 2, userText: '明白了。', assistantText: '好的。' })
    assert.equal(kb.renderL0Digest('grok'), hint, 'no per-turn counts in the prompt')
    assert.doesNotMatch(kb.renderL0Digest('gpt'), /已有归档对话/)
    kb.applyConsolidationBatch('grok', { overview: '仅从原话整理的速览。', cardOperations: [] })
    assert.match(kb.renderL0Digest('grok'), /已有归档对话.*chat_kb_search.*turns/)
    assert.match(kb.renderL0Digest('grok'), /核心速览：仅从原话整理的速览。/)
  } finally { kb.closeAll(); rmSync(dir, { recursive: true, force: true }) }
})
