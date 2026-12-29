import { createHash, randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { sanitizeFamilyId } from './family.js'
import { parseLocalDateRangeToUtc } from './kb-store.js'
import { familyPaths } from './storage.js'

const IMAGE_ID = /^sha256:[a-f0-9]{64}$/
const EXTENSIONS = new Map([['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/gif', 'gif']])
const MEDIA_TYPES = new Set(EXTENSIONS.keys())
const ORIGINS = new Set(['user', 'generated', 'edited'])
// A reads maxBytes; B distinguishes a hard ceiling from its encoding target.
const THUMB_BYTES = 96 * 1024
const THUMBNAIL = { width: 320, height: 320, maxBytes: THUMB_BYTES, maxImageBytes: THUMB_BYTES, imageTargetBytes: THUMB_BYTES }
const TURN_COLUMNS = 'id, session_id, session_title, created_at, user_text, assistant_text, attachments_json'

const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const object = value => value && typeof value === 'object' && !Array.isArray(value)
const digest = data => `sha256:${createHash('sha256').update(data).digest('hex')}`

function leafName(value) {
  return typeof value === 'string' ? value.split(/[/\\]/).at(-1).slice(0, 255) : ''
}

function imageRef(value) {
  if (!object(value) || typeof value.attachmentId !== 'string' || !IMAGE_ID.test(value.attachmentId)
    || !MEDIA_TYPES.has(value.mediaType) || ![value.bytes, value.width, value.height].every(positiveInteger)) return null
  const { attachmentId, mediaType, bytes, width, height, originalDimensions } = value
  const name = leafName(value.name)
  return {
    attachmentId, mediaType, bytes, width, height,
    ...(name ? { name } : {}),
    ...(positiveInteger(originalDimensions?.width) && positiveInteger(originalDimensions?.height)
      ? { originalDimensions: { width: originalDimensions.width, height: originalDimensions.height } } : {}),
  }
}

function candidate(value) {
  if (!object(value) || value.type !== 'image') return null
  const source = value.ref ?? value.attachment ?? value
  if (!object(source) || [source, value].some(part => ['url', 'path', 'filePath', 'data'].some(key => Object.hasOwn(part, key)))) return null
  const id = source.attachmentId ?? (source === value ? source.id : undefined)
  if (typeof id !== 'string' || !IMAGE_ID.test(id)) return null
  const hints = Object.fromEntries(['mediaType', 'bytes', 'width', 'height']
    .filter(key => source[key] !== undefined).map(key => [key, source[key]]))
  if (Object.entries(hints).some(([key, field]) => key === 'mediaType' ? !MEDIA_TYPES.has(field) : !positiveInteger(field))) return null
  return {
    id, hints,
    ref: imageRef({ ...source, attachmentId: id }),
    name: leafName(value.name ?? source.name),
    origin: ORIGINS.has(value.origin) ? value.origin : 'unknown',
  }
}

function candidates(row) {
  let values
  try { values = JSON.parse(row?.attachments_json ?? '[]') } catch { return [] }
  if (!Array.isArray(values)) return []
  return values.map(candidate).filter(Boolean)
}

function consistent(item, ref) {
  return ref?.attachmentId === item.id && Object.entries(item.hints).every(([key, val]) => ref[key] === val)
}

function stat(path) {
  try { return lstatSync(path) } catch (err) { if (err.code !== 'ENOENT') throw err }
}

function mediaPaths(dir, id) {
  const file = join(dir, id.slice('sha256:'.length))
  return { original: type => `${file}.${EXTENSIONS.get(type)}`, metadata: `${file}.json`, thumbnail: `${file}.thumb` }
}

function localRef(paths) {
  try {
    const meta = stat(paths.metadata)
    if (!meta?.isFile() || meta.size > 4096) return null
    const ref = imageRef(JSON.parse(readFileSync(paths.metadata, 'utf8')))
    const original = ref && stat(paths.original(ref.mediaType))
    return original?.isFile() && original.size === ref.bytes ? ref : null
  } catch { return null }
}

function thumbnailType(data) {
  if (data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return 'image/png'
  if (data.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))) return 'image/jpeg'
  if (/^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) return 'image/gif'
  if (data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

function immediate(db, fn) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = fn()
    db.exec('COMMIT')
    return result
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
}

function turnRow(db, id) {
  return db.prepare(`SELECT ${TURN_COLUMNS} FROM turns WHERE id = ?`).get(id)
}

function findAssociation(db, turnId, id, ref) {
  const row = turnRow(db, turnId)
  const entries = candidates(row).filter(entry => entry.id === id && (!ref || consistent(entry, ref)))
  const item = entries.find(entry => entry.ref) ?? entries[0]
  return item ? { row, item, entries } : null
}

function* allCandidates(db) {
  for (const row of db.prepare("SELECT attachments_json FROM turns WHERE attachments_json <> '[]'").iterate()) {
    yield* candidates(row)
  }
}

function describe(row, item, ref, status) {
  return {
    turnId: Number(row.id), imageId: item.id, sessionId: row.session_id, sessionTitle: row.session_title,
    createdAt: row.created_at, origin: item.origin, name: item.name || ref?.name || '',
    mediaType: ref?.mediaType ?? item.hints.mediaType ?? '',
    width: ref?.width ?? item.hints.width ?? 0, height: ref?.height ?? item.hints.height ?? 0,
    bytes: ref?.bytes ?? item.hints.bytes ?? 0, status,
  }
}

/** The current turn JSON is the authority; files never grant access by themselves. */
export class ChatMediaStore {
  constructor({ kb, getAttachments }) {
    this.kb = kb
    this.getAttachments = getAttachments
  }

  #mediaDirectory(family, create = false) {
    const layout = this.kb.layout ?? this.kb.dataRoot
    try {
      layout.assertAvailable?.('mediaDir', family)
      const dir = familyPaths(layout, family).mediaDir
      const entry = stat(dir)
      if (entry && !entry.isDirectory()) throw new Error(`不是实际目录：${dir}`)
      if (!entry && create) mkdirSync(dir, { recursive: true })
      return dir
    } catch (err) {
      layout.reportIssue?.('mediaDir', err?.message ?? String(err), family)
      throw err
    }
  }

  isAssociated(family, turnId, imageId, ref) {
    if (!positiveInteger(turnId) || typeof imageId !== 'string' || !IMAGE_ID.test(imageId)) return false
    const handle = this.kb.openExistingFamily(family)
    return Boolean(handle && findAssociation(handle.db, turnId, imageId, ref))
  }

  async captureTurn(family, turnId) {
    if (!positiveInteger(turnId)) return []
    const handle = this.kb.openExistingFamily(family)
    if (!handle) return []
    const results = []
    for (const id of new Set(candidates(turnRow(handle.db, turnId)).map(item => item.id))) {
      const result = await this.read(family, turnId, id, { warmThumbnail: true })
      if (result) {
        const { data: _data, ref: _ref, ...details } = result
        results.push(details)
      }
    }
    return results
  }

  async list(family, opts = {}) {
    const { offset = 0, limit = 24, query, sessionId, turnId, dateFrom, dateTo } = opts
    const skip = Number.isSafeInteger(offset) && offset >= 0 ? offset : 0
    const size = positiveInteger(limit) ? Math.min(limit, 100) : 24
    const range = parseLocalDateRangeToUtc(dateFrom, dateTo)
    const handle = this.kb.openExistingFamily(family)
    if (!handle || (turnId !== undefined && !positiveInteger(turnId))) {
      return { family: sanitizeFamilyId(family), images: [], total: 0, offset: skip, limit: size }
    }
    let dir, warning
    try { dir = this.#mediaDirectory(handle.id) } catch (err) {
      warning = `图片留存暂停：${err?.message ?? String(err)}`
    }
    const where = ["attachments_json <> '[]'"]
    const params = []
    for (const [value, condition] of [
      [sessionId, 'session_id = ?'], [positiveInteger(turnId) ? turnId : undefined, 'id = ?'],
      [range.startUtc, 'created_at >= ?'], [range.endExclusiveUtc, 'created_at < ?'],
      [range.endInclusiveUtc, 'created_at <= ?'],
    ]) {
      if (value !== undefined && value !== '') { where.push(condition); params.push(value) }
    }
    const terms = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/u).filter(Boolean) : []
    const sql = `SELECT ${TURN_COLUMNS} FROM turns WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC`
    const images = []
    let total = 0
    for (const row of handle.db.prepare(sql).iterate(...params)) {
      // The legacy injected labels are not dialogue; one image's filename must not hit its siblings.
      const text = terms.length ? `${row.session_title}\n${row.user_text}\n${row.assistant_text}`
        .replace(/\[图片附件(?::[^\]\r\n]*)?\]/gu, '').toLowerCase() : ''
      const byId = new Map()
      for (const item of candidates(row)) {
        if (!terms.every(term => text.includes(term) || item.name.toLowerCase().includes(term))) continue
        if (!byId.has(item.id)) byId.set(item.id, [])
        byId.get(item.id).push(item)
      }
      for (const [id, entries] of byId) {
        if (total++ < skip || images.length >= size) continue
        const ref = dir ? localRef(mediaPaths(dir, id)) : null
        const matching = entries.find(item => consistent(item, ref) && item.ref) ?? entries.find(item => consistent(item, ref))
        const item = matching ?? entries.find(entry => entry.ref) ?? entries[0]
        const status = matching ? 'available' : ref || warning ? 'missing' : 'pending'
        images.push(describe(row, item, matching ? ref : item.ref, status))
      }
    }
    return { family: handle.id, images, total, offset: skip, limit: size, ...(warning ? { warning } : {}) }
  }

  async read(family, turnId, imageId, { thumbnail = false, signal, warmThumbnail = false } = {}) {
    if (!positiveInteger(turnId) || typeof imageId !== 'string' || !IMAGE_ID.test(imageId)) return null
    const handle = this.kb.openExistingFamily(family)
    if (!handle) return null
    const { db } = handle
    const association = ref => this.kb.openExistingFamily(handle.id) && findAssociation(db, turnId, imageId, ref)
    const current = association()
    if (!current) return null
    const paths = mediaPaths(this.#mediaDirectory(handle.id), imageId)
    const cached = localRef(paths)
    const result = (ref, data, mediaType = ref?.mediaType, preview = false) => {
      const live = association(ref)
      if (!live) return null
      return {
        ...describe(live.row, live.item, ref ?? live.item.ref, data ? 'available' : 'missing'),
        ...(data ? { ref, data, mediaType, ...(preview ? { thumbnail: true } : {}) } : {}),
      }
    }
    signal?.throwIfAborted()
    if (thumbnail && cached && current.entries.some(item => consistent(item, cached))) {
      try {
        const info = stat(paths.thumbnail)
        if (info?.isFile() && info.size <= THUMBNAIL.maxBytes) {
          const data = await readFile(paths.thumbnail, { signal })
          const mediaType = thumbnailType(data)
          if (mediaType) return result(cached, data, mediaType, true)
        }
      } catch { signal?.throwIfAborted() }
    }

    let ref, data, service
    if (cached && current.entries.some(item => consistent(item, cached))) {
      try {
        const local = await readFile(paths.original(cached.mediaType), { signal })
        if (local.length === cached.bytes && digest(local) === imageId) { ref = cached; data = local }
      } catch { signal?.throwIfAborted() }
    }
    if (!data) {
      const offered = current.entries.map(item => item.ref).filter(Boolean)
      if (!offered.length) {
        for (const other of allCandidates(db)) {
          if (other.ref && current.entries.some(item => consistent(item, other.ref))) offered.push(other.ref)
        }
      }
      const attempted = new Set()
      for (const option of offered) {
        const key = JSON.stringify(refFields(option))
        if (attempted.has(key)) continue
        attempted.add(key)
        if (!association(option)) return null
        try {
          service ??= this.getAttachments?.()
          const stored = await service?.readImage?.(option, signal)
          signal?.throwIfAborted()
          const verified = imageRef(stored?.ref)
          if (!consistent({ id: imageId, hints: refFields(option) }, verified)
            || !(stored?.data instanceof Uint8Array) || stored.data.byteLength !== verified.bytes
            || digest(stored.data) !== imageId) continue
          ref = verified
          data = Buffer.from(stored.data)
          break
        } catch { signal?.throwIfAborted() }
      }
      if (!data) return result(null)
      if (!await this.#publish(handle, association, ref, [[paths.original(ref.mediaType), data], [paths.metadata, JSON.stringify(ref)]])) return null
    }
    if (!thumbnail && !warmThumbnail) return result(ref, data)
    if (!association(ref)) return null
    if (ref.width <= THUMBNAIL.width && ref.height <= THUMBNAIL.height && data.length <= THUMBNAIL.maxBytes) {
      return thumbnail ? result(ref, data, ref.mediaType, true) : result(ref, data)
    }
    if (warmThumbnail) {
      this.#mediaDirectory(handle.id)
      if (stat(paths.thumbnail)?.isFile()) return result(ref, data)
    }
    let preview
    try {
      service ??= this.getAttachments?.()
      preview = await service?.readImageRequest?.(ref, THUMBNAIL, signal)
      signal?.throwIfAborted()
    } catch { signal?.throwIfAborted() }
    if (!(preview?.data instanceof Uint8Array) || !positiveInteger(preview.width) || preview.width > THUMBNAIL.width
      || !positiveInteger(preview.height) || preview.height > THUMBNAIL.height
      || preview.data.byteLength > THUMBNAIL.maxBytes || !MEDIA_TYPES.has(preview.mediaType)) {
      return thumbnail ? result(ref) : result(ref, data)
    }
    const bytes = Buffer.from(preview.data)
    if (thumbnailType(bytes) !== preview.mediaType) return thumbnail ? result(ref) : result(ref, data)
    if (!await this.#publish(handle, association, ref, [[paths.thumbnail, bytes]])) return null
    return thumbnail ? result(ref, bytes, preview.mediaType, true) : result(ref, data)
  }

  async #publish(handle, association, ref, files) {
    if (!association(ref)) return false
    this.#mediaDirectory(handle.id, true)
    const layout = this.kb.layout ?? this.kb.dataRoot
    const staged = files.map(([target, data]) => [target, `${target}.tmp-${randomUUID()}`, data])
    try {
      for (const [, temporary, data] of staged) {
        this.#mediaDirectory(handle.id)
        await writeFile(temporary, data, { flag: 'wx', mode: 0o600 })
      }
      // Serialize final publication with archive writers and GC, including other KB handles.
      // No await separates the fresh authorization check from the final renames.
      if (!association(ref)) return false
      return immediate(handle.db, () => {
        if (!association(ref)) return false
        this.#mediaDirectory(handle.id)
        for (const [target, temporary] of staged) renameSync(temporary, target)
        return true
      })
    } catch (err) {
      layout.reportIssue?.('mediaDir', err?.message ?? String(err), handle.id)
      throw err
    } finally {
      try {
        this.#mediaDirectory(handle.id)
        for (const [, temporary] of staged) rmSync(temporary, { force: true })
      } catch { /* Never clean up through a failed or replaced mount. */ }
    }
  }

  async collect(family, removedAttachments) {
    const ids = new Set((Array.isArray(removedAttachments) ? removedAttachments : []).map(candidate).filter(Boolean).map(item => item.id))
    if (!ids.size) return []
    const handle = this.kb.openExistingFamily(family)
    if (!handle) return []
    let dir
    try { dir = this.#mediaDirectory(handle.id) } catch { return [] }
    return immediate(handle.db, () => {
      const refs = new Map([...ids].map(id => [id, localRef(mediaPaths(dir, id))]))
      for (const item of allCandidates(handle.db)) {
        const ref = refs.get(item.id)
        if (ids.has(item.id) && (!ref || consistent(item, ref))) ids.delete(item.id)
        if (!ids.size) break
      }
      const removed = []
      for (const id of ids) {
        const paths = mediaPaths(dir, id)
        try {
          for (const path of [paths.metadata, paths.thumbnail, ...[...MEDIA_TYPES].map(paths.original)]) {
            rmSync(path, { force: true })
          }
          removed.push(id)
        } catch (err) {
          const layout = this.kb.layout ?? this.kb.dataRoot
          layout.reportIssue?.('mediaDir', err?.message ?? String(err), handle.id)
        }
      }
      return removed
    })
  }
}

function refFields({ mediaType, bytes, width, height }) {
  return { mediaType, bytes, width, height }
}
