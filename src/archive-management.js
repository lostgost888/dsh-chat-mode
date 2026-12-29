import { isDeepStrictEqual } from 'node:util'

export function archiveError(code, message) {
  return Object.assign(new Error(message), { code })
}

function canonicalAttachmentId(value) {
  const id = String(value ?? '')
  const hash = /^(?:sha256:)?([0-9a-f]{64})$/i.exec(id)?.[1]
  return hash ? `sha256:${hash.toLowerCase()}` : id
}

function attachmentId(value) {
  return canonicalAttachmentId(value?.ref?.attachmentId || value?.attachmentId || value?.id)
}

function anonymousImageLabel(item) {
  const details = []
  if (item.name) details.push(`name=${item.name}`)
  if (item.mediaType) details.push(`mime=${item.mediaType}`)
  if (Number.isFinite(item.bytes)) details.push(`bytes=${item.bytes}`)
  if (Number.isFinite(item.width) && Number.isFinite(item.height)) details.push(`${item.width}x${item.height}`)
  return details.length ? `[图片附件: ${details.join(' ')}]` : '[图片附件]'
}

// Only accept a subset of the authoritative objects, and never an object supplied in their place.
export function partitionArchiveAttachments(current, requested) {
  if (!Array.isArray(requested)) throw archiveError('EBADOP', 'attachments 必须是保留的原关联数组')
  const selected = new Set()
  for (const entry of requested) {
    const index = current.findIndex((item, i) => !selected.has(i) && isDeepStrictEqual(item, entry))
    if (index === -1) throw archiveError('EBADOP', '只能保留或移除现有附件关联')
    selected.add(index)
  }
  const omitted = current.filter((_, i) => !selected.has(i))
  if (omitted.some(item => item?.type !== 'image')) throw archiveError('EBADOP', '只能移除图片关联')
  const omittedIds = new Set(omitted.map(attachmentId).filter(Boolean))
  const kept = []
  const removed = []
  current.forEach((item, i) => {
    const remove = !selected.has(i) || (item?.type === 'image' && omittedIds.has(attachmentId(item)))
    if (remove) removed.push(item)
    else kept.push(item)
  })
  return { kept, removed }
}

// The pre-media-vault extractor wrote display labels on their own lines alongside the JSON.
// Do not replace free text, filenames mentioned in prose, or labels of another attachment.
export function stripArchiveImageLabels(text, removed, kept) {
  if (!removed.some(item => item?.type === 'image')) return text
  const ids = new Set(removed.filter(item => item?.type === 'image').map(attachmentId).filter(Boolean))
  const anonymous = new Set(removed.filter(item => item?.type === 'image' && !attachmentId(item)).map(anonymousImageLabel))
  for (const item of kept) {
    if (item?.type === 'image' && !attachmentId(item)) anonymous.delete(anonymousImageLabel(item))
  }
  const lines = text.split(/(?<=\n)|(?<=\r)(?!\n)/u)
  const retained = lines.filter(line => {
    const trimmed = line.trim()
    const label = /^\[图片附件: id=(\S+?)(?:\s[^\r\n]*)?\]$/u.exec(trimmed)
    return label ? !ids.has(canonicalAttachmentId(label[1])) : !anonymous.has(trimmed)
  })
  const result = retained.join('')
  // A final removed label must not leave behind the line break that introduced it.
  return lines.length !== retained.length && !/[\r\n]$/u.test(text) ? result.replace(/(?:\r\n|\r|\n)$/u, '') : result
}

// Query provenance only. Never load old card bodies or do keyword-based, family-wide deletion.
// Continuations can inherit titles/slugs; a historical snapshot can also have a restored copy.
export function findArchiveImpact(db, turnId, parseJsonArray) {
  const affected = db.prepare(`
    WITH RECURSIVE snapshots (historical, rowid, slug, card_uid, source_turn_ids_json, from_uid, from_slug, restored_uid) AS (
      SELECT 0, rowid, slug, card_uid, source_turn_ids_json, continued_from_uid, continued_from_slug, 0 FROM cards
      UNION ALL
      SELECT 1, id, slug, card_uid, source_turn_ids_json, continued_from_uid, continued_from_slug, restored_card_uid FROM card_history
    ), impact (historical, rowid, slug, card_uid, restored_uid) AS (
      SELECT historical, rowid, slug, card_uid, restored_uid FROM snapshots r
      WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(r.source_turn_ids_json) THEN r.source_turn_ids_json ELSE '[]' END) s
        WHERE s.value = ? OR s.value = CAST(? AS TEXT))
      UNION
      SELECT r.historical, r.rowid, r.slug, r.card_uid, r.restored_uid FROM snapshots r JOIN impact previous ON
        (r.card_uid > 0 AND r.card_uid IN (previous.card_uid, previous.restored_uid))
        OR (r.from_uid > 0 AND r.from_uid IN (previous.card_uid, previous.restored_uid))
        OR (r.from_uid = 0 AND r.from_slug = previous.slug)
    )
    SELECT r.historical, r.rowid, r.slug, r.card_uid, r.source_turn_ids_json
    FROM snapshots r JOIN impact h USING (historical, rowid)
    ORDER BY r.historical, r.rowid
  `).all(turnId, turnId)
  const cards = []
  const history = []
  for (const row of affected) {
    if (row.historical) history.push(row)
    else {
      row.sourceIds = parseJsonArray(row.source_turn_ids_json).map(Number).filter(id => Number.isSafeInteger(id) && id > 0)
      cards.push(row)
    }
  }
  return { cards, history }
}
