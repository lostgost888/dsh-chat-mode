/**
 * Model-family-isolated 3-tier Knowledge Base Store for Chat (Local Memory).
 *
 * Key guarantees:
 *   1. Code-point-safe, strictly idempotent `normalizeCardSlug` + Windows reserved name
 *      remapping (`index`, `con`, `nul`, `aux`, `com1-9`, `lpt1-9` -> `doc-<name>`).
 *   2. Monotonic non-reusable `card_uid` + strict positive-safe-integer `revision`
 *      optimistic concurrency inside single `BEGIN IMMEDIATE` transactions.
 *   3. Full pre-deletion snapshot archiving into `card_history` (including `pinned`,
 *      original `created_at`, `continued_from_slug`, and `continued_from_uid`) +
 *      single-transaction idempotent `restoreCardFromHistory`.
 *   4. Lossless overflow continuation cards bound by immutable `continued_from_uid`,
 *      exact whole-block deduplication across BOTH main cards AND existing continuations,
 *      plus batch slug reservation and `SAVEPOINT` rollback against late runtime collisions.
 *   5. Turn `content_version` CAS, overview reference-snapshot gate, lease ownership
 *      verification inside commit transactions, serialized atomic wiki mirror updates,
 *      and `PRAGMA data_version` L0 cache invalidation across connections.
 *   6. Chunked inverted-index search (up to 512 unique query tokens, multi-char prioritized)
 *      + re-archive content change detection bumping `content_version` and resetting cursors.
 */

import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { linkSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { BUILTIN_FAMILIES, familyLabelOf, sanitizeFamilyId } from './family.js'
import { archiveError, findArchiveImpact, partitionArchiveAttachments, stripArchiveImageLabels } from './archive-management.js'
import { readFamilyPersona } from './persona.js'
import { familyPaths, fileIdentity } from './storage.js'
import { parseStrictYmd, resolveSystemTimeZone, zonedCalendarDayIntervals } from './timezone.js'

export const MAX_CARD_CONTENT_CHARS = 32_000
const DATABASE_FORMAT = 1

function isPositiveSafeInt(val) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val > 0
}

function readArchiveMutationVersion(db) {
  return Number(db.prepare("SELECT value FROM meta WHERE key = 'archive_mutation_version'").get()?.value ?? 0)
}

function bumpArchiveMutationVersion(db) {
  db.exec(`INSERT INTO meta (key, value) VALUES ('archive_mutation_version', '1')
    ON CONFLICT(key) DO UPDATE SET value = CAST(value AS INTEGER) + 1`)
}

function invalidateOverview(db) {
  db.exec("DELETE FROM meta WHERE key IN ('overview', 'overview_history_id')")
}

function isOverviewSuppressed(db) {
  return db.prepare("SELECT value FROM meta WHERE key = 'overview_suppressed'").get()?.value === '1'
}

// Updates and deletes archive the previous card in the same transaction. The last history id
// therefore identifies the state an overview describes, without timestamps or a second counter.
function readCurrentOverview(db) {
  return db.prepare(`
    SELECT value FROM meta WHERE key = 'overview' AND
      NOT EXISTS (SELECT 1 FROM meta WHERE key = 'overview_suppressed' AND value = '1') AND
      COALESCE((SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'overview_history_id'), 0)
      = COALESCE((SELECT MAX(id) FROM card_history), 0)
  `).get()?.value
}

function publishOverview(db, text) {
  db.prepare(`
    INSERT INTO meta (key, value) VALUES ('overview', ?),
      ('overview_history_id', (SELECT COALESCE(MAX(id), 0) FROM card_history))
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(text)
}

function atomicWriteMirrorFile(filePath, content) {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  try {
    writeFileSync(tmpPath, content, 'utf8')
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        renameSync(tmpPath, filePath)
        return
      } catch (err) {
        if (attempt === 2 || (err?.code !== 'EPERM' && err?.code !== 'EBUSY')) {
          throw err
        }
      }
    }
  } catch (err) {
    try { rmSync(tmpPath, { force: true }) } catch { /* keep the original failure */ }
    throw err
  }
}

const VALID_CATEGORIES = new Set(['profile', 'preference', 'topic', 'timeline', 'note'])
const VALID_END_REASONS = new Set([
  'complete',
  'completed',
  'interrupted',
  'cancelled',
  'aborted',
  'error',
  'max-tokens',
  'blocked',
  'forked',
])

const RESERVED_CARD_SLUGS = new Set([
  'index',
  'con',
  'prn',
  'aux',
  'nul',
  'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
  'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
])

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'have', 'what', 'when',
  'where', 'which', 'who', 'how', 'are', 'was', 'were', 'been', 'will', 'would',
  'could', 'should', 'about', 'into', 'than', 'then', 'them', 'they', 'their',
  '的', '了', '和', '是', '在', '我', '你', '他', '她', '它', '们', '这', '那',
  '有', '就', '不', '也', '都', '一个', '一下', '什么', '怎么', '可以', '如果',
  '因为', '所以', '但是', '或者', '我们', '你们', '请问', '帮我', '谢谢',
])

const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const APPEND_BLOCK_SEPARATOR = '\n\n---\n### 增量补充\n'
const APPEND_BLOCK_SPLIT_RE = /\n\n---\n### 增量补充\n/

const TERM_QUERY_CHUNK_SIZE = 200
const MAX_UNIQUE_QUERY_TOKENS = 512

/**
 * Normalize a card slug into a safe, code-point-accurate, strictly idempotent key:
 *   `normalizeCardSlug(normalizeCardSlug(x)) === normalizeCardSlug(x)` ALWAYS holds.
 *
 * @param {string} raw
 * @param {string} [fallbackTitle]
 */
export function normalizeCardSlug(raw, fallbackTitle = '') {
  const source = String(raw || fallbackTitle || '')
    .replace(LONE_SURROGATE_RE, '-')
    .trim()
    .toLowerCase()

  const cleaned = source
    .replace(/[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')

  // Slice by full Unicode code points FIRST, then strip any trailing/leading `-`!
  const codePoints = Array.from(cleaned)
  let bounded = codePoints.slice(0, 64).join('').replace(/^-+|-+$/g, '')

  if (!bounded) {
    return `card-${Date.now().toString(36)}`
  }
  if (RESERVED_CARD_SLUGS.has(bounded)) {
    bounded = `doc-${bounded}`
  }
  return bounded
}

/**
 * Multilingual tokenizer for BM25: lowercase alphanumeric words + Unicode CJK
 * unigrams AND bigrams (so single-character queries like "鹤" match long Chinese sentences).
 * @param {string} text
 * @returns {string[]}
 */
export function tokenizeSearchText(text) {
  const input = String(text ?? '').replace(LONE_SURROGATE_RE, ' ').toLowerCase()
  if (!input) return []
  const tokens = []

  for (const match of input.matchAll(/[a-z0-9][a-z0-9._+-]{0,63}/g)) {
    const word = match[0]
    if (word.length >= 2 && !STOP_WORDS.has(word)) {
      tokens.push(word)
    } else if (/^\d+$/.test(word)) {
      tokens.push(word)
    }
  }

  for (const match of input.matchAll(CJK_SCRIPT_RE)) {
    const chunk = Array.from(match[0])
    for (const ch of chunk) {
      if (!STOP_WORDS.has(ch)) tokens.push(ch)
    }
    for (let i = 0; i < chunk.length - 1; i += 1) {
      const bi = chunk[i] + chunk[i + 1]
      if (!STOP_WORDS.has(bi)) tokens.push(bi)
    }
  }

  return tokens
}

/**
 * Deduplicate query tokens without truncating tail keywords of realistic queries (fixes A1).
 * Only if a gigantic essay exceeds `MAX_UNIQUE_QUERY_TOKENS` (512 unique terms),
 * prioritize multi-character terms (bigrams & words) across the full span rather than prefix slicing.
 */
function selectQueryTokens(query) {
  const unique = [...new Set(tokenizeSearchText(query))]
  if (unique.length <= MAX_UNIQUE_QUERY_TOKENS) return unique

  const multiChar = unique.filter(t => Array.from(t).length >= 2)
  const singleChar = unique.filter(t => Array.from(t).length < 2)
  if (multiChar.length <= MAX_UNIQUE_QUERY_TOKENS) {
    const remaining = MAX_UNIQUE_QUERY_TOKENS - multiChar.length
    return [...multiChar, ...singleChar.slice(-remaining)]
  }
  // Keep head + tail halves so both opening context and closing specific keywords are retained
  const half = Math.floor(MAX_UNIQUE_QUERY_TOKENS / 2)
  return [...multiChar.slice(0, half), ...multiChar.slice(-(MAX_UNIQUE_QUERY_TOKENS - half))]
}

/**
 * Convert user-facing local calendar boundaries (`YYYY-MM-DD` or ISO strings)
 * into a half-open UTC ISO range `[startUtc, endExclusiveUtc)` in the target IANA time zone.
 * Strictly rejects invalid calendar dates (e.g. `2026-02-30` or garbage strings).
 */
export function parseLocalDateRangeToUtc(dateFrom, dateTo, options = {}) {
  const result = {}
  const fromRaw = typeof dateFrom === 'string' ? dateFrom.trim() : ''
  const toRaw = typeof dateTo === 'string' ? dateTo.trim() : ''
  if (!fromRaw && !toRaw) return result

  const timeZone = options?.timeZone ?? resolveSystemTimeZone()
  const fromIsYmd = Boolean(fromRaw && /^\d{4}-\d{2}-\d{2}$/.test(fromRaw))
  const toIsYmd = Boolean(toRaw && /^\d{4}-\d{2}-\d{2}$/.test(toRaw))

  if (fromIsYmd || toIsYmd) {
    const fromParsed = fromIsYmd ? parseStrictYmd(fromRaw, fromRaw) : null
    const toParsed = toIsYmd ? parseStrictYmd(toRaw, toRaw) : null
    const intervals = zonedCalendarDayIntervals(fromParsed, toParsed, timeZone)
    if (intervals.length === 1) {
      if (fromIsYmd && intervals[0].startUtc) result.startUtc = intervals[0].startUtc
      if (toIsYmd && intervals[0].endExclusiveUtc) result.endExclusiveUtc = intervals[0].endExclusiveUtc
    } else if (intervals.length > 1) {
      result.utcIntervals = intervals
      if (fromIsYmd && intervals[0].startUtc) result.startUtc = intervals[0].startUtc
      if (toIsYmd && intervals[intervals.length - 1].endExclusiveUtc) {
        result.endExclusiveUtc = intervals[intervals.length - 1].endExclusiveUtc
      }
    }
  }

  if (fromRaw && !fromIsYmd) {
    const dt = new Date(fromRaw)
    if (Number.isNaN(dt.getTime())) {
      throw Object.assign(new Error(`无法解析起始日期参数: "${fromRaw}"`), { code: 'EBADOP' })
    }
    const iso = dt.toISOString()
    if (result.utcIntervals) result.explicitStartUtc = iso
    result.startUtc = iso
  }

  if (toRaw && !toIsYmd) {
    const dt = new Date(toRaw)
    if (Number.isNaN(dt.getTime())) {
      throw Object.assign(new Error(`无法解析截止日期参数: "${toRaw}"`), { code: 'EBADOP' })
    }
    result.endInclusiveUtc = dt.toISOString()
  }

  return result
}

function matchesUtcRange(isoTimestamp, range) {
  if (!isoTimestamp) return false
  if (Array.isArray(range.utcIntervals) && range.utcIntervals.length > 0) {
    const hit = range.utcIntervals.some(seg => (
      (!seg.startUtc || isoTimestamp >= seg.startUtc)
      && (!seg.endExclusiveUtc || isoTimestamp < seg.endExclusiveUtc)
    ))
    if (!hit) return false
    if (range.explicitStartUtc && isoTimestamp < range.explicitStartUtc) return false
    if (range.endInclusiveUtc && isoTimestamp > range.endInclusiveUtc) return false
    return true
  }
  if (range.startUtc && isoTimestamp < range.startUtc) return false
  if (range.endExclusiveUtc && !(isoTimestamp < range.endExclusiveUtc)) return false
  if (range.endInclusiveUtc && isoTimestamp > range.endInclusiveUtc) return false
  return true
}

export function appendUtcRangeSql(range, column, clauses, params) {
  if (!range) return
  if (Array.isArray(range.utcIntervals) && range.utcIntervals.length > 0) {
    const orParts = []
    for (const seg of range.utcIntervals) {
      const sub = []
      if (seg.startUtc) { sub.push(`${column} >= ?`); params.push(seg.startUtc) }
      if (seg.endExclusiveUtc) { sub.push(`${column} < ?`); params.push(seg.endExclusiveUtc) }
      if (sub.length > 0) orParts.push(`(${sub.join(' AND ')})`)
    }
    if (orParts.length > 0) clauses.push(`(${orParts.join(' OR ')})`)
    if (range.explicitStartUtc) { clauses.push(`${column} >= ?`); params.push(range.explicitStartUtc) }
    if (range.endInclusiveUtc) { clauses.push(`${column} <= ?`); params.push(range.endInclusiveUtc) }
    return
  }
  if (range.startUtc) { clauses.push(`${column} >= ?`); params.push(range.startUtc) }
  if (range.endExclusiveUtc) { clauses.push(`${column} < ?`); params.push(range.endExclusiveUtc) }
  if (range.endInclusiveUtc) { clauses.push(`${column} <= ?`); params.push(range.endInclusiveUtc) }
}

/**
 * Score documents in-memory with standard BM25 (k1 = 1.5, b = 0.75).
 */
export function rankByBm25(query, docs, getText, getBoost = () => 1) {
  const qTokens = selectQueryTokens(query)
  if (qTokens.length === 0 || docs.length === 0) return []
  const qTokenSet = new Set(qTokens)

  const k1 = 1.5
  const b = 0.75
  const docStats = []
  const df = new Map()
  let totalLen = 0

  for (const doc of docs) {
    const tokens = tokenizeSearchText(getText(doc))
    totalLen += tokens.length
    const tf = new Map()
    for (const token of tokens) {
      tf.set(token, (tf.get(token) ?? 0) + 1)
    }
    for (const token of tf.keys()) {
      if (qTokenSet.has(token)) {
        df.set(token, (df.get(token) ?? 0) + 1)
      }
    }
    docStats.push({ doc, len: tokens.length, tf })
  }

  const avgLen = Math.max(1, totalLen / docs.length)
  const N = docs.length
  const scored = []

  for (const { doc, len, tf } of docStats) {
    let score = 0
    for (const term of qTokens) {
      const freq = tf.get(term) ?? 0
      if (freq === 0) continue
      const n = df.get(term) ?? 0
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
      const denom = freq + k1 * (1 - b + b * (len / avgLen))
      score += idf * ((freq * (k1 + 1)) / denom)
    }
    if (score > 0) {
      scored.push({ doc, score: score * getBoost(doc) })
    }
  }

  scored.sort((a, b) => b.score - a.score)
  return scored
}

function buildSnippet(text, query, maxLen = 280) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (clean.length <= maxLen) return clean
  // Prefer longer meaningful tokens (words / CJK bigrams) when anchoring snippet window
  const qTokens = selectQueryTokens(query).sort((a, b) => b.length - a.length)
  let bestPos = -1
  const lower = clean.toLowerCase()
  for (const term of qTokens) {
    const idx = lower.indexOf(term)
    if (idx >= 0) {
      bestPos = idx
      break
    }
  }
  if (bestPos < 0) return clean.slice(0, maxLen - 1) + '…'
  const start = Math.max(0, bestPos - Math.floor(maxLen / 3))
  const slice = clean.slice(start, start + maxLen)
  return (start > 0 ? '…' : '') + slice + (start + maxLen < clean.length ? '…' : '')
}

function parseJsonArray(raw) {
  if (typeof raw !== 'string' || !raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function mapArchiveTurn(row) {
  return {
    id: Number(row.id),
    sessionId: String(row.session_id),
    sessionTitle: String(row.session_title),
    turnNumber: Number(row.turn_number),
    provider: String(row.provider),
    model: String(row.model),
    userText: String(row.user_text),
    assistantText: String(row.assistant_text),
    endReason: String(row.end_reason),
    createdAt: String(row.created_at),
    attachments: parseJsonArray(row.attachments_json),
    consolidated: Number(row.consolidated) === 1,
    contentVersion: Number(row.content_version),
    edited: Number(row.manually_edited) === 1,
  }
}

function mapCardRow(row) {
  const continuedFromSlug = String(row.continued_from_slug ?? '').trim()
  const continuedFromUid = Number(row.continued_from_uid ?? 0)
  return {
    cardUid: Number(row.card_uid ?? 0),
    slug: String(row.slug),
    category: String(row.category),
    title: String(row.title),
    summary: String(row.summary),
    content: String(row.content),
    tags: parseJsonArray(row.tags_json),
    sourceTurnIds: parseJsonArray(row.source_turn_ids_json),
    pinned: Number(row.pinned) === 1,
    revision: Number(row.revision ?? 1),
    ...(Number(row.manual) === 1 ? { manual: true } : {}),
    ...(Number(row.needs_review) === 1 ? { needsReview: true } : {}),
    ...(continuedFromSlug ? { continuedFromSlug } : {}),
    ...(continuedFromUid > 0 ? { continuedFromUid } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  }
}

// Fail before any writable PRAGMA or schema change, even for a partial database with a copied marker.
export function assertDatabaseFormat(db, path) {
  if (db.prepare('PRAGMA user_version').get().user_version !== DATABASE_FORMAT) {
    throw new Error(`数据库格式不是本版对话记忆库：${path}`)
  }
  for (const fields of [
    'id, content_version, attachments_json, manually_edited, consolidated_offset FROM turns',
    'card_uid, revision, manual, needs_review FROM cards', 'card_uid, manual, event_type FROM card_history',
    'turn_number FROM forgotten_turns', 'turn_id FROM turn_terms', 'card_uid FROM pending_turn_links', 'key,value FROM meta',
  ]) db.prepare('SELECT ' + fields + ' LIMIT 0')
}

export class ChatKnowledgeBaseManager {
  constructor(layout) {
    this.layout = layout
    this.dataRoot = resolve(typeof layout === 'string' ? layout : layout.dataDir)
    /** @type {Map<string, { id: string, db: DatabaseSync, dir: string, wikiDir: string, stateSeq: number }>} */
    this.handles = new Map()
    /** @type {Map<string, { key: string, text: string }>} */
    this.l0Cache = new Map()
    this.closed = false
  }

  familyDir(family) {
    return familyPaths(this.layout, family).dataDir
  }

  bumpStateSeq(handle) {
    handle.stateSeq = (handle.stateSeq || 0) + 1
    this.l0Cache.delete(handle.id)
  }

  allocateNextCardUid(db) {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'next_card_uid'").get()
    const current = Math.max(1, Number(row?.value) || 1)
    db.prepare(`
      INSERT INTO meta (key, value) VALUES ('next_card_uid', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(String(current + 1))
    return current
  }

  allocateUniqueSlug(db, baseSlug, reservedSlugs = null) {
    const root = Array.from(baseSlug).slice(0, 54).join('').replace(/-+$/g, '') || 'card'
    let suffix = 2
    while (suffix < 50_000) {
      const candidate = normalizeCardSlug(`${root}-${suffix}`)
      if (reservedSlugs?.has(candidate)) {
        suffix += 1
        continue
      }
      const exists = db.prepare('SELECT 1 FROM cards WHERE slug = ?').get(candidate)
      if (!exists) return candidate
      suffix += 1
    }
    return normalizeCardSlug(`${root}-${Date.now().toString(36)}`)
  }

  openExistingFamily(family) {
    return this.closed ? null : this.openFamily(family, { existingOnly: true })
  }

  openFamily(family, { existingOnly = false } = {}) {
    if (this.closed) {
      throw Object.assign(new Error('知识库存储已关闭 (KB_CLOSED)'), { code: 'EKBCLOSED' })
    }
    const id = sanitizeFamilyId(family)
    const { dataDir: dir, wikiDir } = familyPaths(this.layout, id)
    this.layout.assertAvailable?.('dataDir', id)
    const dbPath = join(dir, 'kb.sqlite')
    const file = lstatSync(dbPath, { throwIfNoEntry: false })
    const existing = this.handles.get(id)
    if ((file && !file.isFile()) || (!file && existing)) {
      const message = `当前家族数据库丢失或不是普通文件：${dbPath}`
      this.layout.reportIssue?.('dataDir', message, id)
      throw new Error(message)
    }
    if (existing) {
      if (existing.identity === fileIdentity(dbPath)) return existing
      const message = '家族数据库已被替换，请重新检测：' + dbPath
      this.layout.reportIssue?.('dataDir', message)
      throw new Error(message)
    }
    if (!file && existingOnly) return null

    let db
    try {
      if (!file) {
        mkdirSync(dir, { recursive: true })
        // Publish a complete family atomically. Another writer may have won the race.
        const temporary = join(dir, '.kb-' + randomUUID() + '.tmp')
        const fresh = new DatabaseSync(temporary)
        try {
          fresh.exec('BEGIN IMMEDIATE')
          this.initializeFamilyDatabase(fresh)
          fresh.exec(`PRAGMA user_version = ${DATABASE_FORMAT}; INSERT INTO meta (key, value) VALUES ('turn_terms_v2', '1'); COMMIT;`)
          fresh.close()
          try { linkSync(temporary, dbPath) } catch (err) { if (err.code !== 'EEXIST') throw err }
        } finally {
          try { fresh.close() } catch { /* already closed */ }
          unlinkSync(temporary)
        }
      }
      db = new DatabaseSync(dbPath)
      db.exec('PRAGMA busy_timeout = 5000;')
      assertDatabaseFormat(db, dbPath)
      if (db.prepare('PRAGMA journal_mode = WAL').get()?.journal_mode !== 'wal') {
        throw new Error(`当前磁盘不支持 SQLite WAL：${dbPath}`)
      }
      this.layout.registerDatabase?.(id)
      const handle = { id, db, dir, wikiDir, stateSeq: 1, identity: fileIdentity(dbPath) }
      this.handles.set(id, handle)
      return handle
    } catch (err) {
      this.handles.delete(id)
      try { db?.exec('ROLLBACK;') } catch { /* no active transaction */ }
      try { db?.close() } catch { /* keep the original failure */ }
      this.layout.reportIssue?.('dataDir', err?.message ?? String(err), id)
      throw err
    }
  }

  initializeFamilyDatabase(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS turns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        session_title TEXT NOT NULL DEFAULT '',
        turn_number INTEGER NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        end_reason TEXT NOT NULL DEFAULT 'complete',
        attachments_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        consolidated INTEGER NOT NULL DEFAULT 0,
        consolidated_offset INTEGER NOT NULL DEFAULT 0,
        content_version INTEGER NOT NULL DEFAULT 1,
        manually_edited INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session_id, turn_number)
      );

      CREATE INDEX IF NOT EXISTS idx_turns_consolidated ON turns(consolidated, id);
      CREATE INDEX IF NOT EXISTS idx_turns_created_at ON turns(created_at);

      CREATE TABLE IF NOT EXISTS forgotten_turns (
        session_id TEXT NOT NULL,
        turn_number INTEGER NOT NULL,
        PRIMARY KEY (session_id, turn_number)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS turn_terms (
        term TEXT NOT NULL,
        turn_id INTEGER NOT NULL,
        tf INTEGER NOT NULL,
        doc_len INTEGER NOT NULL,
        PRIMARY KEY (term, turn_id)
      ) WITHOUT ROWID;

      CREATE INDEX IF NOT EXISTS idx_turn_terms_turn_id ON turn_terms(turn_id);

      CREATE TABLE IF NOT EXISTS cards (
        slug TEXT PRIMARY KEY,
        card_uid INTEGER NOT NULL DEFAULT 0,
        category TEXT NOT NULL DEFAULT 'topic',
        title TEXT NOT NULL,
        summary TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_turn_ids_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        revision INTEGER NOT NULL DEFAULT 1,
        continued_from_slug TEXT NOT NULL DEFAULT '',
        continued_from_uid INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        manual INTEGER NOT NULL DEFAULT 0,
        needs_review INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS card_history (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        card_uid INTEGER NOT NULL DEFAULT 0,
        slug TEXT NOT NULL,
        revision INTEGER NOT NULL,
        event_type TEXT NOT NULL DEFAULT 'update',
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        summary TEXT NOT NULL,
        content TEXT NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        source_turn_ids_json TEXT NOT NULL DEFAULT '[]',
        pinned INTEGER NOT NULL DEFAULT 0,
        continued_from_slug TEXT NOT NULL DEFAULT '',
        continued_from_uid INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT '',
        archived_at TEXT NOT NULL,
        restored_at TEXT NOT NULL DEFAULT '',
        restored_card_uid INTEGER NOT NULL DEFAULT 0,
        manual INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_card_history_slug ON card_history(slug, id DESC);
      CREATE INDEX IF NOT EXISTS idx_card_history_uid ON card_history(card_uid, id DESC);

      CREATE TABLE IF NOT EXISTS pending_turn_links (
        session_id TEXT NOT NULL,
        turn_number INTEGER NOT NULL,
        card_uid INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (session_id, turn_number, card_uid)
      );

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  }

  indexSingleTurnTerms(db, turnId, fullText) {
    db.prepare('DELETE FROM turn_terms WHERE turn_id = ?').run(turnId)
    const tokens = tokenizeSearchText(fullText)
    if (tokens.length === 0) return
    const tfMap = new Map()
    for (const tok of tokens) {
      tfMap.set(tok, (tfMap.get(tok) ?? 0) + 1)
    }
    const docLen = tokens.length
    const stmt = db.prepare('INSERT INTO turn_terms (term, turn_id, tf, doc_len) VALUES (?, ?, ?, ?)')
    for (const [term, tf] of tfMap.entries()) {
      stmt.run(term, turnId, tf, docLen)
    }
  }

  getMeta(family, key) {
    const handle = this.openExistingFamily(family)
    if (!handle) return undefined
    const { db } = handle
    if (key === 'overview') return readCurrentOverview(db)
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key)
    return row ? String(row.value) : undefined
  }

  setMeta(family, key, value) {
    if (this.closed) return
    const handle = this.openFamily(family)
    if (key === 'overview') {
      const { db } = handle
      db.exec('BEGIN IMMEDIATE;')
      try {
        if (!isOverviewSuppressed(db)) publishOverview(db, String(value ?? ''))
        db.exec('COMMIT;')
      } catch (err) {
        try { db.exec('ROLLBACK;') } catch { /* ignore */ }
        throw err
      }
      this.bumpStateSeq(handle)
      return
    }
    handle.db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, String(value ?? ''))
  }

  /**
   * Read the current cross-instance consolidation lease (if any).
   */
  getConsolidationLease(family) {
    const raw = this.getMeta(family, 'consolidation_lease_json')
    if (!raw) return null
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && parsed.ownerId && Number.isFinite(Number(parsed.expiresAt))) {
        return {
          ownerId: String(parsed.ownerId),
          acquiredAt: Number(parsed.acquiredAt || 0),
          expiresAt: Number(parsed.expiresAt),
        }
      }
    } catch {
      // Ignore malformed JSON.
    }
    return null
  }

  /**
   * Cross-instance / cross-process SQLite consolidation lease (fixes T6.2).
   */
  tryAcquireConsolidationLease(family, ownerId, ttlMs = 300_000) {
    if (this.closed) return false
    const handle = this.openFamily(family)
    const { db } = handle
    const now = Date.now()

    db.exec('BEGIN IMMEDIATE;')
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'consolidation_lease_json'").get()
      if (row?.value) {
        try {
          const parsed = JSON.parse(String(row.value))
          if (parsed?.ownerId && parsed.ownerId !== ownerId && Number(parsed.expiresAt) > now) {
            db.exec('COMMIT;')
            return false
          }
        } catch {
          // Malformed lease record -> safe to overwrite
        }
      }
      db.prepare(`
        INSERT INTO meta (key, value) VALUES ('consolidation_lease_json', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(JSON.stringify({ ownerId, acquiredAt: now, expiresAt: now + ttlMs }))
      db.exec('COMMIT;')
      return true
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  renewConsolidationLease(family, ownerId, ttlMs = 300_000) {
    if (this.closed) return false
    const handle = this.openFamily(family)
    const { db } = handle
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE;')
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'consolidation_lease_json'").get()
      if (!row?.value) {
        db.exec('COMMIT;')
        return false
      }
      let parsed
      try {
        parsed = JSON.parse(String(row.value))
      } catch {
        db.exec('COMMIT;')
        return false
      }
      if (!parsed?.ownerId || parsed.ownerId !== ownerId || Number(parsed.expiresAt) <= now) {
        db.exec('COMMIT;')
        return false
      }
      db.prepare(`
        INSERT INTO meta (key, value) VALUES ('consolidation_lease_json', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
      `).run(JSON.stringify({ ownerId, acquiredAt: Number(parsed.acquiredAt || now), expiresAt: now + ttlMs }))
      db.exec('COMMIT;')
      return true
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      return false
    }
  }

  releaseConsolidationLease(family, ownerId) {
    const handle = this.openExistingFamily(family)
    if (!handle) return
    const { db } = handle
    db.exec('BEGIN IMMEDIATE;')
    try {
      const row = db.prepare("SELECT value FROM meta WHERE key = 'consolidation_lease_json'").get()
      if (row?.value) {
        try {
          const parsed = JSON.parse(String(row.value))
          if (parsed?.ownerId === ownerId) {
            db.prepare("DELETE FROM meta WHERE key = 'consolidation_lease_json'").run()
          }
        } catch {
          db.prepare("DELETE FROM meta WHERE key = 'consolidation_lease_json'").run()
        }
      }
      db.exec('COMMIT;')
    } catch {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
    }
  }

  /**
   * Prune stale pending turn-card links across open families when a session
   * finishes a turn. `excludeFamilies` may be a family string or Set/Iterable of family IDs
   * participating in the turn (fixes T4 multi-family turn archiving).
   */
  cleanupSessionTurnLinks(sessionId, turnNumber, excludeFamilies) {
    if (this.closed || !sessionId || !Number.isInteger(turnNumber)) return
    const excludeSet = new Set()
    if (typeof excludeFamilies === 'string' && excludeFamilies) {
      excludeSet.add(sanitizeFamilyId(excludeFamilies))
    } else if (excludeFamilies && typeof excludeFamilies[Symbol.iterator] === 'function') {
      for (const f of excludeFamilies) {
        if (f) excludeSet.add(sanitizeFamilyId(f))
      }
    }
    const cutoff = new Date(Date.now() - 86_400_000).toISOString()
    for (const [famId] of this.handles) {
      try {
        const handle = this.openExistingFamily(famId)
        if (!handle) continue
        if (!excludeSet.has(famId)) {
          handle.db.prepare('DELETE FROM pending_turn_links WHERE session_id = ? AND turn_number = ?').run(sessionId, turnNumber)
        }
        handle.db.prepare('DELETE FROM pending_turn_links WHERE created_at < ?').run(cutoff)
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  /**
   * Record one completed conversation turn (or one family's segment of a multi-model turn)
   * into L2 full archive:
   *   - Updates inverted index `turn_terms`.
   *   - Atomically backfills `sourceTurnIds` by immutable `card_uid` from `pending_turn_links`.
   *   - Resets `consolidated` & `consolidated_offset` if an existing turn is re-archived with
   *     changed user/assistant text or attachments (fixes A3).
   */
  recordTurn(input, options = {}) {
    if (this.closed) return null
    const family = sanitizeFamilyId(input.family)
    const sessionId = String(input.sessionId ?? '').trim()
    const turnNumber = Number(input.turnNumber)
    const userText = String(input.userText ?? '').replace(/^\n+|\n+$/g, '')
    const assistantText = String(input.assistantText ?? '').replace(/^\n+|\n+$/g, '')
    if (!sessionId || !isPositiveSafeInt(turnNumber)) return null
    const attachments = Array.isArray(input.attachments) ? input.attachments : []
    const hasText = Boolean(userText.trim() || assistantText.trim())
    if (!hasText && attachments.length === 0) return null

    const handle = this.openFamily(family)
    const { db } = handle
    const now = typeof input.createdAt === 'string' && input.createdAt ? input.createdAt : new Date().toISOString()
    const provider = String(input.provider ?? '').trim()
    const model = String(input.model ?? '').trim()
    const sessionTitle = String(input.sessionTitle ?? '').trim()
    const rawReason = String(input.endReason ?? 'complete').trim().toLowerCase()
    const normalizedReason = rawReason === 'completed'
      ? 'complete'
      : rawReason === 'aborted'
        ? 'cancelled'
        : VALID_END_REASONS.has(rawReason)
          ? rawReason
          : 'complete'
    const attachmentsJson = JSON.stringify(attachments)

    const skipConsolidation = (!hasText || (normalizedReason === 'cancelled' && !assistantText.trim())) ? 1 : 0

    let savedRow = null
    const mirrorRowsToSync = []

    db.exec('BEGIN IMMEDIATE;')
    try {
      if (db.prepare('SELECT 1 FROM forgotten_turns WHERE session_id = ? AND turn_number = ?').get(sessionId, turnNumber)) {
        db.exec('COMMIT;')
        return null
      }
      const edited = db.prepare(`SELECT id, consolidated, content_version, attachments_json FROM turns
        WHERE session_id = ? AND turn_number = ? AND manually_edited = 1`).get(sessionId, turnNumber)
      if (edited) {
        db.exec('COMMIT;')
        return { id: Number(edited.id), consolidated: Number(edited.consolidated) === 1,
          contentVersion: Number(edited.content_version), attachments: parseJsonArray(edited.attachments_json), replayed: true }
      }
      db.prepare(`
        INSERT INTO turns (
          session_id, session_title, turn_number, provider, model,
          user_text, assistant_text, end_reason, attachments_json, created_at,
          consolidated, consolidated_offset, content_version
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1)
        ON CONFLICT(session_id, turn_number) DO UPDATE SET
          session_title = CASE WHEN excluded.session_title != '' THEN excluded.session_title ELSE turns.session_title END,
          provider = CASE WHEN excluded.provider != '' THEN excluded.provider ELSE turns.provider END,
          model = CASE WHEN excluded.model != '' THEN excluded.model ELSE turns.model END,
          consolidated = CASE
            WHEN turns.user_text != excluded.user_text
              OR turns.assistant_text != excluded.assistant_text
              OR turns.attachments_json != excluded.attachments_json
            THEN excluded.consolidated
            ELSE turns.consolidated
          END,
          consolidated_offset = CASE
            WHEN turns.user_text != excluded.user_text
              OR turns.assistant_text != excluded.assistant_text
              OR turns.attachments_json != excluded.attachments_json
            THEN 0
            ELSE turns.consolidated_offset
          END,
          content_version = CASE
            WHEN turns.user_text != excluded.user_text
              OR turns.assistant_text != excluded.assistant_text
              OR turns.attachments_json != excluded.attachments_json
            THEN turns.content_version + 1
            ELSE turns.content_version
          END,
          user_text = excluded.user_text,
          assistant_text = excluded.assistant_text,
          end_reason = excluded.end_reason,
          attachments_json = excluded.attachments_json
      `).run(
        sessionId,
        sessionTitle,
        turnNumber,
        provider,
        model,
        userText,
        assistantText,
        normalizedReason,
        attachmentsJson,
        now,
        skipConsolidation,
      )

      const row = db.prepare('SELECT id, consolidated, content_version FROM turns WHERE session_id = ? AND turn_number = ?').get(sessionId, turnNumber)
      if (row) {
        const turnId = Number(row.id)
        this.indexSingleTurnTerms(db, turnId, `${sessionTitle} ${userText} ${assistantText}`)
        savedRow = {
          id: turnId,
          consolidated: Number(row.consolidated) === 1,
          contentVersion: Number(row.content_version ?? 1),
          attachments,
        }

        // Backfill `sourceTurnIds` strictly by immutable `card_uid`
        const pendingLinks = db.prepare(`
          SELECT card_uid FROM pending_turn_links
          WHERE session_id = ? AND turn_number = ?
        `).all(sessionId, turnNumber)

        if (pendingLinks.length > 0) {
          db.prepare('DELETE FROM pending_turn_links WHERE session_id = ? AND turn_number = ?').run(sessionId, turnNumber)
          for (const link of pendingLinks) {
            const targetUid = Number(link.card_uid)
            const cardRow = db.prepare('SELECT * FROM cards WHERE card_uid = ?').get(targetUid)
            if (!cardRow) continue
            const prevIds = parseJsonArray(cardRow.source_turn_ids_json).map(Number).filter(n => Number.isInteger(n) && n > 0)
            if (!prevIds.includes(turnId)) {
              const nextIds = [...prevIds, turnId]
              db.prepare('UPDATE cards SET source_turn_ids_json = ? WHERE card_uid = ?').run(
                JSON.stringify(nextIds),
                targetUid,
              )
              const refreshed = db.prepare('SELECT * FROM cards WHERE card_uid = ?').get(targetUid)
              if (refreshed) mirrorRowsToSync.push(mapCardRow(refreshed))
            }
          }
        }
      }

      if (provider && model) {
        db.prepare(`
          INSERT INTO meta (key, value) VALUES ('last_route_json', ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value
        `).run(JSON.stringify({ provider, model, updatedAt: now }))
      }

      for (const card of mirrorRowsToSync) {
        this.writeWikiMirror(handle, card)
      }

      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }

    if (options.skipCrossFamilyCleanup !== true) {
      this.cleanupSessionTurnLinks(sessionId, turnNumber, family)
    }

    return savedRow
  }

  listArchive(family, options = {}) {
    const { query, sessionId, dateFrom, dateTo, before, limit, timeZone } = options
    if (before != null && !isPositiveSafeInt(before)) throw archiveError('EBADOP', 'before 必须是正整数游标')
    const range = parseLocalDateRangeToUtc(dateFrom, dateTo, { timeZone })
    const terms = String(query ?? '').trim().split(/\s+/u).filter(Boolean)
    if (terms.length > 32 || terms.some(term => term.length > 1024)) throw archiveError('EBADOP', '检索词过长或过多')
    const handle = this.openExistingFamily(family)
    if (!handle) return { items: [], nextBefore: null }
    const { db } = handle
    const clauses = []
    const params = []
    const add = (clause, value) => { clauses.push(clause); params.push(value) }
    if (before != null) add('id < ?', before)
    if (typeof sessionId === 'string' && sessionId.trim()) add('session_id = ?', sessionId.trim())
    appendUtcRangeSql(range, 'created_at', clauses, params)
    for (const term of terms) {
      add("instr(lower(user_text || char(10) || assistant_text || char(10) || session_title || char(10) || attachments_json), lower(?)) > 0", term)
    }
    const cap = Math.min(100, Math.max(1, Math.round(Number(limit) || 25)))
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = db.prepare(`SELECT * FROM turns ${where} ORDER BY id DESC LIMIT ?`).all(...params, cap + 1)
    const items = rows.slice(0, cap).map(mapArchiveTurn)
    return { items, nextBefore: rows.length > cap ? items[items.length - 1].id : null }
  }

  readArchiveTurnDetail(db, turnId) {
    const row = db.prepare('SELECT * FROM turns WHERE id = ?').get(turnId)
    if (!row) return null
    return { ...mapArchiveTurn(row), affectedCards: findArchiveImpact(db, turnId, parseJsonArray).cards.length }
  }

  getArchiveTurn(family, turnId) {
    if (!isPositiveSafeInt(turnId)) throw archiveError('EBADOP', 'turnId 必须是正整数')
    const handle = this.openExistingFamily(family)
    if (!handle) return null
    const { db } = handle
    db.exec('BEGIN;')
    try {
      const detail = this.readArchiveTurnDetail(db, turnId)
      db.exec('COMMIT;')
      return detail
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  getArchiveMutationVersion(family) {
    return Number(this.getMeta(family, 'archive_mutation_version') ?? 0)
  }

  changeArchiveTurn(family, turnId, options = {}) {
    if (!isPositiveSafeInt(turnId) || !isPositiveSafeInt(options.expectedVersion)) {
      throw archiveError('EBADOP', 'turnId 和 expectedVersion 必须是正整数')
    }
    const deleting = options.delete === true
    const edits = ['userText', 'assistantText', 'attachments'].some(key => options[key] !== undefined)
    if ((options.delete !== undefined && typeof options.delete !== 'boolean') || deleting === edits
      || ['userText', 'assistantText'].some(key => options[key] !== undefined && typeof options[key] !== 'string')) {
      throw archiveError('EBADOP', '请选择删除整轮或编辑原话／图片关联')
    }
    const handle = this.openExistingFamily(family)
    if (!handle) throw archiveError('ENOTFOUND', '归档轮次不存在')
    const { db } = handle
    db.exec('BEGIN IMMEDIATE;')
    try {
      const row = db.prepare('SELECT * FROM turns WHERE id = ?').get(turnId)
      if (!row) throw archiveError('ENOTFOUND', '归档轮次不存在')
      if (Number(row.content_version) !== options.expectedVersion) {
        throw archiveError('ECONFLICT', '归档已变更，请刷新并核对后再保存')
      }
      const original = parseJsonArray(row.attachments_json)
      const { kept, removed } = deleting ? { kept: [], removed: original }
        : options.attachments === undefined ? { kept: original, removed: [] }
          : partitionArchiveAttachments(original, options.attachments)
      const userText = stripArchiveImageLabels(options.userText ?? row.user_text, removed, kept)
      const assistantText = stripArchiveImageLabels(options.assistantText ?? row.assistant_text, removed, kept)
      if (!deleting && userText === row.user_text && assistantText === row.assistant_text && removed.length === 0) {
        const turn = this.readArchiveTurnDetail(db, turnId)
        db.exec('COMMIT;')
        return { turn, affectedCards: 0, removedAttachments: [] }
      }

      db.prepare('DELETE FROM pending_turn_links WHERE session_id = ? AND turn_number = ?').run(row.session_id, row.turn_number)
      if (deleting) {
        db.prepare('INSERT INTO forgotten_turns (session_id, turn_number) VALUES (?, ?)').run(row.session_id, row.turn_number)
        db.prepare('DELETE FROM turns WHERE id = ?').run(turnId)
        db.prepare('DELETE FROM turn_terms WHERE turn_id = ?').run(turnId)
      } else {
        db.prepare(`UPDATE turns SET user_text = ?, assistant_text = ?, attachments_json = ?, manually_edited = 1,
          content_version = content_version + 1, consolidated = ?, consolidated_offset = 0 WHERE id = ?`).run(
          userText, assistantText, JSON.stringify(kept), userText.trim() || assistantText.trim() ? 0 : 1, turnId,
        )
        this.indexSingleTurnTerms(db, turnId, `${row.session_title} ${userText} ${assistantText}`)
      }
      const affectedCards = this.withdrawArchiveDerivatives(handle, turnId)
      invalidateOverview(db)
      bumpArchiveMutationVersion(db)
      this.writeWikiIndex(handle)
      const turn = deleting ? null : this.readArchiveTurnDetail(db, turnId)
      db.exec('COMMIT;')
      this.bumpStateSeq(handle)
      return { turn, affectedCards, removedAttachments: removed }
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  withdrawArchiveDerivatives(handle, turnId) {
    const { db } = handle
    const impact = findArchiveImpact(db, turnId, parseJsonArray)
    const deleteHistory = db.prepare('DELETE FROM card_history WHERE id = ?')
    const deletePending = db.prepare('DELETE FROM pending_turn_links WHERE card_uid = ?')
    const deleteCard = db.prepare('DELETE FROM cards WHERE rowid = ?')
    const liveTurn = db.prepare('SELECT 1 FROM turns WHERE id = ?')
    const requeue = db.prepare(`UPDATE turns SET consolidated = 0, consolidated_offset = 0,
      content_version = content_version + 1 WHERE id = ? AND (trim(user_text) != '' OR trim(assistant_text) != '')`)
    const quarantine = db.prepare(`UPDATE cards SET slug = ?, title = '待复核的知识卡片', category = 'topic',
      summary = '来源已变更，等待按保留来源重新整理。', content = '', tags_json = '[]', source_turn_ids_json = ?,
      pinned = 0, continued_from_uid = 0, continued_from_slug = '', needs_review = 1,
      revision = revision + 1, updated_at = ? WHERE rowid = ?`)
    const mirrorSlugs = new Set(impact.history.map(row => row.slug))
    const activeSlugs = new Set(impact.cards.map(row => row.slug))
    const liveSlug = db.prepare('SELECT 1 FROM cards WHERE slug = ?')
    for (const slug of new Set([...mirrorSlugs, ...activeSlugs])) {
      // A different card may now occupy an archived slug. Never remove its mirror.
      if (!activeSlugs.has(slug) && liveSlug.get(slug)) continue
      if (normalizeCardSlug(slug) === slug) this.removeWikiFile(handle, `${slug}.md`)
    }
    // Remove the old mirror before best-effort regeneration, even if that write fails.
    this.removeWikiFile(handle, 'INDEX.md')
    for (const row of impact.history) deleteHistory.run(row.rowid)
    const pendingAgain = new Set()
    const now = new Date().toISOString()
    for (const row of impact.cards) {
      const sourceIds = row.sourceIds.filter(id => liveTurn.get(id))
      for (const id of sourceIds) if (id !== turnId) pendingAgain.add(id)
      deletePending.run(row.card_uid)
      if (sourceIds.some(id => id !== turnId)) {
        const placeholderSlug = this.allocateUniqueSlug(db, `review-card-${row.card_uid}`)
        quarantine.run(placeholderSlug, JSON.stringify(sourceIds), now, row.rowid)
      } else {
        deleteCard.run(row.rowid)
      }
    }
    for (const id of pendingAgain) requeue.run(id)
    return impact.cards.length
  }

  suppressOverviewInTransaction(handle) {
    const { db } = handle
    this.removeWikiFile(handle, 'INDEX.md')
    invalidateOverview(db)
    db.exec("INSERT INTO meta (key, value) VALUES ('overview_suppressed', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
    bumpArchiveMutationVersion(db)
  }

  clearOverview(family) {
    const handle = this.openFamily(family)
    const { db } = handle
    db.exec('BEGIN IMMEDIATE;')
    try {
      this.suppressOverviewInTransaction(handle)
      this.writeWikiIndex(handle)
      db.exec('COMMIT;')
      this.bumpStateSeq(handle)
      return { overview: '', overviewSuppressed: true }
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  rebuildOverview(family) {
    const handle = this.openFamily(family)
    const { db } = handle
    let overview = ''
    let failure
    db.exec('BEGIN IMMEDIATE;')
    try {
      this.suppressOverviewInTransaction(handle)
      // A generator failure must commit the clear, not roll back to the old text.
      db.exec('SAVEPOINT rebuild_overview;')
      try {
        const cards = db.prepare(`SELECT title, summary FROM cards c WHERE needs_review = 0
          AND NOT EXISTS (SELECT 1 FROM json_each(c.source_turn_ids_json) s
            WHERE NOT EXISTS (SELECT 1 FROM turns t WHERE t.id = CAST(s.value AS INTEGER)))
          ORDER BY pinned DESC, updated_at DESC, slug LIMIT 8`).all()
        const snippet = (value, cap) => String(value).replace(/\s+/gu, ' ').trim().slice(0, cap)
        const lines = cards.map(card => `- ${snippet(card.title, 64)}：${snippet(card.summary, 100)}`)
        if (lines.length === 0) {
          const turns = db.prepare(`SELECT user_text, assistant_text FROM turns
            WHERE trim(user_text) != '' OR trim(assistant_text) != '' ORDER BY id DESC LIMIT 6`).all()
          lines.push(...turns.map(turn => `- ${snippet(turn.user_text || turn.assistant_text, 90)}`))
        }
        overview = lines.join('\n').slice(0, 600)
        if (overview) {
          db.exec("DELETE FROM meta WHERE key = 'overview_suppressed'")
          publishOverview(db, overview)
        }
      } catch (err) {
        db.exec('ROLLBACK TO SAVEPOINT rebuild_overview;')
        failure = err
        overview = ''
      }
      db.exec('RELEASE SAVEPOINT rebuild_overview;')
      this.writeWikiIndex(handle)
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
    this.bumpStateSeq(handle)
    if (failure) throw failure
    return { overview, overviewSuppressed: !overview }
  }

  getLastRoute(family) {
    const raw = this.getMeta(family, 'last_route_json')
    if (!raw) return undefined
    try {
      const parsed = JSON.parse(raw)
      if (parsed?.provider && parsed?.model) {
        return { provider: String(parsed.provider), model: String(parsed.model) }
      }
    } catch {
      // Ignore malformed JSON.
    }
    return undefined
  }

  countUnconsolidatedTurns(family) {
    const handle = this.openExistingFamily(family)
    if (!handle) return 0
    const { db } = handle
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM turns WHERE consolidated = 0').get()
    return Number(row?.cnt ?? 0)
  }

  /**
   * Count unconsolidated turns that are already mid-progress (`consolidated_offset > 0`).
   * Used by consolidator to finish already-started long turns regardless of batch start threshold (fixes T3.3).
   */
  countInProgressTurns(family) {
    const handle = this.openExistingFamily(family)
    if (!handle) return 0
    const { db } = handle
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM turns WHERE consolidated = 0 AND consolidated_offset > 0').get()
    return Number(row?.cnt ?? 0)
  }

  listUnconsolidatedTurns(family, limit = 15) {
    const handle = this.openExistingFamily(family)
    if (!handle) return []
    const { db } = handle
    const safeLimit = Math.min(100, Math.max(1, Math.round(limit)))
    const rows = db.prepare(`
      SELECT id, session_id, session_title, turn_number, provider, model,
             user_text, assistant_text, end_reason, attachments_json, created_at,
             consolidated_offset, content_version
      FROM turns
      WHERE consolidated = 0
      ORDER BY id ASC
      LIMIT ?
    `).all(safeLimit)
    return rows.map(row => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      sessionTitle: String(row.session_title ?? ''),
      turnNumber: Number(row.turn_number),
      provider: String(row.provider ?? ''),
      model: String(row.model ?? ''),
      userText: String(row.user_text ?? ''),
      assistantText: String(row.assistant_text ?? ''),
      endReason: String(row.end_reason ?? 'complete'),
      attachments: parseJsonArray(row.attachments_json),
      consolidatedOffset: Math.max(0, Number(row.consolidated_offset ?? 0)),
      contentVersion: Math.max(1, Number(row.content_version ?? 1)),
      createdAt: String(row.created_at ?? ''),
    }))
  }

  markTurnsConsolidated(family, turnIds) {
    if (this.closed || !Array.isArray(turnIds) || turnIds.length === 0) return 0
    const { db } = this.openFamily(family)
    const validIds = [...new Set(turnIds.map(Number).filter(n => Number.isInteger(n) && n > 0))]
    if (validIds.length === 0) return 0
    const placeholders = validIds.map(() => '?').join(', ')
    const info = db.prepare(`UPDATE turns SET consolidated = 1, consolidated_offset = 0 WHERE id IN (${placeholders})`).run(...validIds)
    return Number(info?.changes ?? 0)
  }

  archiveCardHistoryRow(db, row, eventType, archivedAt) {
    if (Number(row.needs_review) === 1) return // A contentless review marker is not a recoverable card.
    const uid = Number(row.card_uid ?? 0)
    db.prepare(`
      INSERT INTO card_history (
        card_uid, slug, revision, event_type, category, title, summary, content,
        tags_json, source_turn_ids_json, pinned, continued_from_slug, continued_from_uid,
        created_at, archived_at, manual
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      uid,
      String(row.slug),
      Number(row.revision ?? 1),
      eventType,
      String(row.category),
      String(row.title),
      String(row.summary),
      String(row.content),
      String(row.tags_json ?? '[]'),
      String(row.source_turn_ids_json ?? '[]'),
      Number(row.pinned ?? 0),
      String(row.continued_from_slug ?? ''),
      Number(row.continued_from_uid ?? 0),
      String(row.created_at ?? ''),
      archivedAt,
      Number(row.manual ?? 0),
    )
    if (uid > 0) {
      db.prepare(`
        DELETE FROM card_history
        WHERE card_uid = ? AND id NOT IN (
          SELECT id FROM card_history WHERE card_uid = ? ORDER BY id DESC LIMIT 8
        )
      `).run(uid, uid)
    }
  }

  /**
   * Strictly validate optimistic concurrency inputs:
   *   - `expectedCardUid`: must be a positive safe integer when provided.
   *   - `expectedRevision`: must be a positive safe integer when provided, EXCEPT `0` is allowed
   *     ONLY when `options.allowCreateSentinel === true` (internal consolidator create-if-absent).
   *   Negative numbers, NaN, floats, strings, or `0` on normal updates are ALWAYS rejected!
   */
  parseStrictConcurrencyOptions(options = {}) {
    let expectedCardUid
    if (options.expectedCardUid !== undefined && options.expectedCardUid !== null) {
      if (!isPositiveSafeInt(options.expectedCardUid)) {
        return { invalid: true, message: `非法 expectedCardUid (${JSON.stringify(options.expectedCardUid)})，必须是正安全整数` }
      }
      expectedCardUid = options.expectedCardUid
    }

    let expectedRevision
    if (options.expectedRevision !== undefined && options.expectedRevision !== null) {
      const isCreateSentinel = options.expectedRevision === 0 && options.allowCreateSentinel === true
      if (!isCreateSentinel && !isPositiveSafeInt(options.expectedRevision)) {
        return {
          invalid: true,
          message: `非法 expectedRevision (${JSON.stringify(options.expectedRevision)})，必须是正安全整数（现有卡片不得使用 0 或负数）`,
        }
      }
      expectedRevision = options.expectedRevision
    }

    return { invalid: false, expectedCardUid, expectedRevision }
  }

  /**
   * Read-only concurrency check for a planned card operation inside an open transaction.
   */
  checkCardConflictInTransaction(db, cardInput, options = {}) {
    const title = String(cardInput.title ?? '').trim().slice(0, 160)
    const explicitSlugRaw = typeof cardInput.slug === 'string' ? cardInput.slug.trim() : ''
    const hasExplicitSlug = explicitSlugRaw.length > 0 && options.mode !== 'create-unique'
    const baseSlug = normalizeCardSlug(explicitSlugRaw, title)
    const existing = hasExplicitSlug ? db.prepare('SELECT * FROM cards WHERE slug = ?').get(baseSlug) : undefined

    const parsedOcc = this.parseStrictConcurrencyOptions(options)
    if (parsedOcc.invalid) {
      return { conflict: true, reason: 'invalid-concurrency-input', slug: baseSlug, current: existing ? mapCardRow(existing) : null }
    }
    const { expectedCardUid, expectedRevision } = parsedOcc

    if (options.ifExistsOnly === true && !existing) {
      return { conflict: true, reason: 'deleted', slug: baseSlug, current: null }
    }
    if (expectedCardUid !== undefined) {
      if (!existing) return { conflict: true, reason: 'deleted', slug: baseSlug, current: null }
      if (Number(existing.card_uid) !== expectedCardUid) {
        return { conflict: true, reason: 'recreated', slug: baseSlug, current: mapCardRow(existing) }
      }
    }
    if (expectedRevision !== undefined) {
      if (expectedRevision === 0 && existing) {
        return { conflict: true, reason: 'created-concurrently', slug: baseSlug, current: mapCardRow(existing) }
      }
      if (expectedRevision > 0 && (!existing || Number(existing.revision ?? 1) !== expectedRevision)) {
        return {
          conflict: true,
          reason: existing ? 'revision-mismatch' : 'deleted',
          slug: baseSlug,
          current: existing ? mapCardRow(existing) : null,
        }
      }
    }
    return { conflict: false, slug: baseSlug, existing }
  }

  /**
   * Internal single-card write logic executed INSIDE an already-open `BEGIN IMMEDIATE` transaction.
   */
  writeCardInTransaction(handle, cardInput, options = {}, nowIso) {
    const { db } = handle
    const title = String(cardInput.title ?? '').trim().slice(0, 160)
    const rawContent = String(cardInput.content ?? '').trim()
    if (!title || !rawContent) {
      throw Object.assign(new Error('知识卡片必须包含非空的标题与内容'), { code: 'EBADOP' })
    }
    if (rawContent.length > MAX_CARD_CONTENT_CHARS) {
      throw Object.assign(
        new Error(`知识卡片内容长度 (${rawContent.length}) 超出单卡上限 (${MAX_CARD_CONTENT_CHARS} 字符)`),
        { code: 'ETOOLARGE' },
      )
    }

    const explicitSlugRaw = typeof cardInput.slug === 'string' ? cardInput.slug.trim() : ''
    const hasExplicitSlug = explicitSlugRaw.length > 0 && options.mode !== 'create-unique'
    const baseSlug = normalizeCardSlug(explicitSlugRaw, title)

    let slug = baseSlug
    let collisionResolvedFrom
    let existing = db.prepare('SELECT * FROM cards WHERE slug = ?').get(slug)

    if (!hasExplicitSlug && existing) {
      collisionResolvedFrom = baseSlug
      slug = this.allocateUniqueSlug(db, baseSlug, options.reservedSlugs)
      existing = undefined
    }

    const parsedOcc = this.parseStrictConcurrencyOptions(options)
    if (parsedOcc.invalid) {
      if (options.throwOnConflict) {
        throw Object.assign(new Error(parsedOcc.message), { code: 'EBADOP' })
      }
      return { conflict: true, reason: 'invalid-concurrency-input', slug, current: existing ? mapCardRow(existing) : null }
    }
    const { expectedCardUid, expectedRevision } = parsedOcc

    // Mandatory optimistic concurrency guard for explicit-slug updates to existing cards (fixes T6.3 / A6)
    const requireExistingMatch = options.requireConcurrencyMatchOnExisting === true
      || (options.manual === true && options.requireConcurrencyMatchOnExisting !== false)
    if (requireExistingMatch && hasExplicitSlug && existing) {
      if (expectedCardUid === undefined || expectedRevision === undefined || expectedRevision <= 0) {
        const current = mapCardRow(existing)
        const msg = `更新已有卡片 "${existing.slug}" 时必须同时提供正整数 expected_card_uid (#${current.cardUid}) 与 expected_revision (v${current.revision})；请先调用 chat_kb_search(slug="${existing.slug}") 核对最新内容，或省略 slug 安全新建独立卡片`
        if (options.throwOnConflict) {
          throw Object.assign(new Error(msg), { code: 'ECONFLICT', current })
        }
        return { conflict: true, reason: 'missing-concurrency-condition', slug, current }
      }
    }

    // Optimistic concurrency & delete/recreate checks
    if (options.ifExistsOnly === true && !existing) {
      if (options.throwOnConflict) {
        throw Object.assign(new Error(`卡片 "${slug}" 已被删除，取消覆盖`), { code: 'ECONFLICT' })
      }
      return { conflict: true, reason: 'deleted', slug, current: null }
    }

    if (expectedCardUid !== undefined) {
      if (!existing) {
        if (options.throwOnConflict) {
          throw Object.assign(new Error(`卡片 "${slug}" 已被删除，取消更新`), { code: 'ECONFLICT' })
        }
        return { conflict: true, reason: 'deleted', slug, current: null }
      }
      if (Number(existing.card_uid) !== expectedCardUid) {
        const current = mapCardRow(existing)
        if (options.throwOnConflict) {
          throw Object.assign(new Error(`卡片 "${slug}" 已被删除并重建，取消旧版本覆盖`), { code: 'ECONFLICT', current })
        }
        return { conflict: true, reason: 'recreated', slug, current }
      }
    }

    if (expectedRevision !== undefined) {
      if (expectedRevision === 0 && existing) {
        const current = mapCardRow(existing)
        if (options.throwOnConflict) {
          throw Object.assign(new Error(`卡片 "${slug}" 已在并发操作中创建（当前 v${current.revision}）`), { code: 'ECONFLICT', current })
        }
        return { conflict: true, reason: 'created-concurrently', slug, current }
      }
      if (expectedRevision > 0 && (!existing || Number(existing.revision ?? 1) !== expectedRevision)) {
        const current = existing ? mapCardRow(existing) : null
        const reason = existing ? 'revision-mismatch' : 'deleted'
        if (options.throwOnConflict) {
          throw Object.assign(
            new Error(`卡片 "${slug}" 版本冲突 (${reason}${current ? `，当前为 v${current.revision}` : ''})`),
            { code: 'ECONFLICT', current },
          )
        }
        return { conflict: true, reason, slug, current }
      }
    }

    const explicitCategory = typeof cardInput.category === 'string' && cardInput.category.trim()
      ? cardInput.category.trim().toLowerCase()
      : ''
    const fallbackCategory = typeof cardInput.defaultCategory === 'string' && VALID_CATEGORIES.has(cardInput.defaultCategory)
      ? cardInput.defaultCategory
      : 'topic'
    const category = VALID_CATEGORIES.has(explicitCategory)
      ? explicitCategory
      : (existing ? String(existing.category) : fallbackCategory)

    let content = rawContent
    let overflowedFromSlug = ''
    let overflowedFromUid = 0
    let exactDuplicateAppend = false

    if (existing && options.appendOnly === true) {
      const prevContent = String(existing.content ?? '').trim()
      const prevBlocks = prevContent
        ? prevContent.split(APPEND_BLOCK_SPLIT_RE).map(s => s.trim()).filter(Boolean)
        : []
      // Exact whole-card or whole-incremental-block equality ONLY — NEVER substring `.includes()` (fixes T3.2)!
      const isExactBlockMatch = Boolean(prevContent) && (
        prevContent === rawContent || prevBlocks.includes(rawContent)
      )

      if (isExactBlockMatch) {
        content = prevContent
        exactDuplicateAppend = true
      } else if (prevContent) {
        const candidateJoined = `${prevContent}${APPEND_BLOCK_SEPARATOR}${rawContent}`
        if (candidateJoined.length <= MAX_CARD_CONTENT_CHARS) {
          content = candidateJoined
        } else {
          // Check existing continuation cards belonging to THIS EXACT main card UID before creating a new one
          // so overlapping long-turn slices never create duplicate continuation cards (fixes F4.1)!
          const mainUid = Number(existing.card_uid ?? 0)
          const existingContinuations = mainUid > 0
            ? db.prepare(`
                SELECT * FROM cards
                WHERE continued_from_uid = ?
                   OR (continued_from_uid = 0 AND continued_from_slug = ?)
                ORDER BY card_uid ASC
              `).all(mainUid, slug)
            : db.prepare(`
                SELECT * FROM cards
                WHERE continued_from_uid = 0 AND continued_from_slug = ?
                ORDER BY card_uid ASC
              `).all(slug)

          let matchedCont = null
          for (const contRow of existingContinuations) {
            const contContent = String(contRow.content ?? '').trim()
            const contBlocks = contContent
              ? contContent.split(APPEND_BLOCK_SPLIT_RE).map(s => s.trim()).filter(Boolean)
              : []
            if (contContent === rawContent || contBlocks.includes(rawContent)) {
              matchedCont = contRow
              break
            }
          }

          if (matchedCont) {
            if (options.automatic === true && Number(matchedCont.manual) === 1) {
              return { conflict: false, unchanged: true, manualProtected: true, saved: mapCardRow(matchedCont) }
            }
            existing = matchedCont
            slug = String(matchedCont.slug)
            content = String(matchedCont.content ?? '').trim()
            exactDuplicateAppend = true
          } else {
            // Existing card is at capacity! Spill over into a linked continuation card (`<slug>-part-2`, ...).
            // Keep `content = rawContent` 100% verbatim with ZERO prefix stealing or truncation (fixes T3.1)!
            // Respect `options.reservedSlugs` so runtime allocation never collides with another op in the same batch (fixes F4.2)!
            overflowedFromSlug = slug
            overflowedFromUid = mainUid
            slug = this.allocateUniqueSlug(db, `${baseSlug}-part`, options.reservedSlugs)
            options.reservedSlugs?.add(slug)
            existing = undefined
            content = rawContent
          }
        }
      }
    }

    const prevTags = existing ? parseJsonArray(existing.tags_json) : []
    const prevTurnIds = existing ? parseJsonArray(existing.source_turn_ids_json) : []

    const finalTitle = overflowedFromSlug
      ? `${title.slice(0, 140)}（续篇）`
      : (exactDuplicateAppend && existing ? String(existing.title) : title)
    const summaryInput = String(cardInput.summary ?? '').replace(/\s+/g, ' ').trim()
    const rawSummary = overflowedFromSlug
      ? `承接 [${overflowedFromSlug}]：${summaryInput || content.replace(/\s+/g, ' ').trim()}`
      : (
          exactDuplicateAppend && existing?.summary
            ? String(existing.summary)
            : (
                summaryInput
                || (existing?.summary && options.appendOnly ? String(existing.summary) : content.replace(/\s+/g, ' ').trim())
              )
        )
    const summary = (options.manual === true && typeof cardInput.summary === 'string' ? summaryInput : rawSummary).slice(0, 200)

    let directTurnId = null
    let registerPendingTurnLink = false
    if (options.pendingTurnHint?.sessionId && Number.isInteger(options.pendingTurnHint?.turnNumber)) {
      const turnRow = db.prepare('SELECT id FROM turns WHERE session_id = ? AND turn_number = ?').get(
        options.pendingTurnHint.sessionId,
        options.pendingTurnHint.turnNumber,
      )
      if (turnRow) {
        directTurnId = Number(turnRow.id)
      } else {
        const { sessionId, turnNumber } = options.pendingTurnHint
        if (db.prepare('SELECT 1 FROM forgotten_turns WHERE session_id = ? AND turn_number = ?').get(sessionId, turnNumber)) {
          throw archiveError('ECONFLICT', '此卡片的来源轮次已从记忆库删除')
        }
        registerPendingTurnLink = true
      }
    }

    const nextTags = [...new Set([
      ...prevTags.map(String),
      ...(Array.isArray(cardInput.tags) ? cardInput.tags.map(t => String(t).trim()).filter(Boolean) : []),
    ])].slice(0, 24)

    const incomingTurnIds = Array.isArray(cardInput.sourceTurnIds)
      ? cardInput.sourceTurnIds.map(Number).filter(n => Number.isInteger(n) && n > 0)
      : []
    if (directTurnId) incomingTurnIds.push(directTurnId)

    const baseTurnIds = overflowedFromSlug
      ? []
      : prevTurnIds.map(Number).filter(n => Number.isInteger(n) && n > 0)

    // Preserve complete provenance; forgetting an older source must not miss a long-lived card.
    const nextTurnIds = [...new Set([
      ...baseTurnIds,
      ...incomingTurnIds,
    ])]

    // If exact duplicate block append adds neither new turns nor new tags, return existing card untouched!
    if (
      exactDuplicateAppend
      && existing
      && JSON.stringify(nextTurnIds) === JSON.stringify(baseTurnIds)
      && JSON.stringify(nextTags) === JSON.stringify(prevTags.map(String))
    ) {
      return {
        conflict: false,
        unchanged: true,
        saved: mapCardRow(existing),
      }
    }

    const pinned = typeof cardInput.pinned === 'boolean'
      ? (cardInput.pinned ? 1 : 0)
      : (existing ? Number(existing.pinned) : (category === 'profile' && !overflowedFromSlug ? 1 : 0))

    const cardUid = existing ? Number(existing.card_uid) : this.allocateNextCardUid(db)
    const preservedCreated = typeof options.preserveCreatedAt === 'string' && options.preserveCreatedAt.trim()
      ? options.preserveCreatedAt.trim()
      : ''
    const createdAt = existing
      ? String(existing.created_at)
      : (preservedCreated || nowIso)
    const nextRevision = existing ? Number(existing.revision ?? 1) + 1 : 1
    const preservedContinuedSlug = typeof options.preserveContinuedFromSlug === 'string'
      ? options.preserveContinuedFromSlug.trim()
      : ''
    const preservedContinuedUid = isPositiveSafeInt(options.preserveContinuedFromUid)
      ? options.preserveContinuedFromUid
      : 0
    const continuedFromCol = overflowedFromSlug
      || (existing ? String(existing.continued_from_slug ?? '') : preservedContinuedSlug)
    const continuedFromUidCol = overflowedFromUid
      || (existing ? Number(existing.continued_from_uid ?? 0) : preservedContinuedUid)

    const manual = options.manual === true || options.preserveManual === true || Number(existing?.manual) === 1
    if (existing) {
      this.archiveCardHistoryRow(db, existing, 'update', nowIso)
    }

    db.prepare(`
      INSERT INTO cards (
        slug, card_uid, category, title, summary, content, tags_json, source_turn_ids_json,
        pinned, revision, continued_from_slug, continued_from_uid, created_at, updated_at, manual
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET
        card_uid = excluded.card_uid,
        category = excluded.category,
        title = excluded.title,
        summary = excluded.summary,
        content = excluded.content,
        tags_json = excluded.tags_json,
        source_turn_ids_json = excluded.source_turn_ids_json,
        pinned = excluded.pinned,
        revision = excluded.revision,
        continued_from_slug = excluded.continued_from_slug,
        continued_from_uid = excluded.continued_from_uid,
        updated_at = excluded.updated_at,
        manual = excluded.manual,
        needs_review = 0
    `).run(
      slug,
      cardUid,
      category,
      finalTitle,
      summary,
      content,
      JSON.stringify(nextTags),
      JSON.stringify(nextTurnIds),
      pinned,
      nextRevision,
      continuedFromCol,
      continuedFromUidCol,
      createdAt,
      nowIso,
      manual ? 1 : 0,
    )

    if (registerPendingTurnLink) {
      db.prepare(`
        INSERT INTO pending_turn_links (session_id, turn_number, card_uid, created_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id, turn_number, card_uid) DO NOTHING
      `).run(
        options.pendingTurnHint.sessionId,
        options.pendingTurnHint.turnNumber,
        cardUid,
        nowIso,
      )
    }

    return {
      conflict: false,
      saved: {
        cardUid,
        slug,
        category,
        title: finalTitle,
        summary,
        content,
        tags: nextTags,
        sourceTurnIds: nextTurnIds,
        pinned: pinned === 1,
        revision: nextRevision,
        ...(manual ? { manual: true } : {}),
        ...(continuedFromCol ? { continuedFromSlug: continuedFromCol } : {}),
        ...(continuedFromUidCol > 0 ? { continuedFromUid: continuedFromUidCol } : {}),
        createdAt,
        updatedAt: nowIso,
        ...(collisionResolvedFrom ? { collisionResolvedFrom } : {}),
        ...(overflowedFromSlug ? { overflowedFromSlug } : {}),
        ...(overflowedFromUid > 0 ? { overflowedFromUid } : {}),
      },
    }
  }

  /**
   * Upsert or create one L1 knowledge card inside an atomic `BEGIN IMMEDIATE` transaction.
   * Synchronizes Markdown mirror inside the same write lock so multi-connection mirrors stay monotonic.
   */
  upsertCard(family, cardInput, options = {}) {
    const handle = this.openFamily(family)
    const { db } = handle
    const nowIso = new Date().toISOString()

    let outcome
    db.exec('BEGIN IMMEDIATE;')
    try {
      outcome = this.writeCardInTransaction(handle, cardInput, options, nowIso)
      if (!outcome.conflict && !outcome.unchanged) {
        if (options.manual === true) {
          invalidateOverview(db)
          bumpArchiveMutationVersion(db)
        }
        this.writeWikiMirror(handle, outcome.saved)
        this.writeWikiIndex(handle)
      }
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }

    if (outcome.conflict) {
      return outcome
    }

    if (!outcome.unchanged) {
      this.bumpStateSeq(handle)
    }
    return outcome.saved
  }

  /**
   * Execute an entire consolidation batch atomically in ONE `BEGIN IMMEDIATE` transaction:
   *   1. Verifies active lease ownership (`leaseOwnerId`) INSIDE the commit transaction so
   *      timed-out/superseded consolidators NEVER commit late writes (fixes GPT lease fencing).
   *   2. Verifies every turn still matches `consolidated = 0`, `consolidated_offset`, AND
   *      `content_version` so re-archived/edited turns are NEVER confirmed by stale runs (fixes F2.1).
   *   3. Verifies `overviewSnapshot` (`expectedOverview` + all family cards' `(slug, cardUid, revision)`)
   *      BEFORE modifying cards so stale overviews contradicting concurrent edits to read-only
   *      reference cards are NEVER published (fixes F2.2).
   *   4. Pre-checks card concurrency, computes blocked-turn transitive closure, reserves all
   *      batch target slugs against runtime continuation collisions, and wraps Phase 4 in a
   *      `SAVEPOINT phase4_exec` rollback loop so late conflicts leave ZERO partial side effects (fixes F4.2).
   *   5. Writes wiki mirrors atomically inside the `BEGIN IMMEDIATE` write lock before `COMMIT`.
   */
  applyConsolidationBatch(family, batchPlan) {
    const handle = this.openFamily(family)
    const { db } = handle
    const nowIso = new Date().toISOString()
    const {
      overview,
      overviewSnapshot,
      expectedArchiveMutationVersion,
      leaseOwnerId,
      cardOperations = [],
      turnCompletions = [],
    } = batchPlan

    const writtenCards = []
    const blockedTurnIds = new Set()
    const staleTurnIds = new Set()
    const conflictedOpIndices = new Set()
    const deferredOpIndices = new Set()
    const manualProtectedIndices = new Set()
    let conflictsSkipped = 0

    const allBatchTurnIds = turnCompletions.map(tc => Number(tc.turnId))

    const expandBlockedClosure = () => {
      if (blockedTurnIds.size === 0 && conflictsSkipped === 0 && staleTurnIds.size === 0) return
      let changed = true
      while (changed) {
        changed = false
        for (let i = 0; i < cardOperations.length; i += 1) {
          if (conflictedOpIndices.has(i) || deferredOpIndices.has(i) || manualProtectedIndices.has(i)) continue
          const op = cardOperations[i]
          const srcIds = Array.isArray(op.cardInput.sourceTurnIds) ? op.cardInput.sourceTurnIds.map(Number) : []
          const coupled = srcIds.length === 0 || srcIds.some(tid => blockedTurnIds.has(tid))
          if (coupled) {
            deferredOpIndices.add(i)
            for (const tid of srcIds) {
              if (!blockedTurnIds.has(tid)) {
                blockedTurnIds.add(tid)
                changed = true
              }
            }
          }
        }
      }
    }

    db.exec('BEGIN IMMEDIATE;')
    try {
      // Phase 0: Fence commit on active SQLite lease ownership when `leaseOwnerId` is supplied
      if (typeof leaseOwnerId === 'string' && leaseOwnerId) {
        const leaseRow = db.prepare("SELECT value FROM meta WHERE key = 'consolidation_lease_json'").get()
        let leaseValid = false
        if (leaseRow?.value) {
          try {
            const parsedLease = JSON.parse(String(leaseRow.value))
            if (parsedLease?.ownerId === leaseOwnerId && Number(parsedLease.expiresAt) > Date.now()) {
              leaseValid = true
            }
          } catch {
            leaseValid = false
          }
        }
        if (!leaseValid) {
          throw Object.assign(
            new Error('知识库整理租约已过期或已被其他实例接管，拒绝提交过期批次'),
            { code: 'ELEASELOST' },
          )
        }
      }

      // The model saw all supplied turns and card references, not just the IDs it confirmed.
      // Fence the whole batch when any intervening management action invalidates that prompt.
      const archiveMutationVersion = readArchiveMutationVersion(db)
      if ((expectedArchiveMutationVersion ?? 0) !== archiveMutationVersion) {
        // Still report concrete optimistic conflicts, without applying any part of the stale plan.
        const cardConflicts = cardOperations.filter(op => this.checkCardConflictInTransaction(db, op.cardInput, {
          allowCreateSentinel: true, ...op.options,
        }).conflict).length
        db.exec('COMMIT;')
        return {
          writtenCards, upsertedCount: 0, conflictsSkipped: cardConflicts,
          staleTurnsSkipped: Math.max(1, turnCompletions.length), deferredOpsCount: cardOperations.length,
          markedCompletedCount: 0, advancedPartialCount: 0, overviewPublished: false,
          overviewSkipped: typeof overview === 'string' && overview.trim().length > 0,
        }
      }

      // Phase 0b: Verify overview reference snapshot BEFORE writing any cards (fixes F2.2)
      let overviewReferenceFresh = true
      if (overviewSnapshot && typeof overviewSnapshot === 'object') {
        const curOverview = readCurrentOverview(db) ?? ''
        if (curOverview !== String(overviewSnapshot.expectedOverview ?? '')) {
          overviewReferenceFresh = false
        } else if (Array.isArray(overviewSnapshot.expectedCards)) {
          const curRows = db.prepare('SELECT slug, card_uid, revision FROM cards WHERE needs_review = 0').all()
          if (curRows.length !== overviewSnapshot.expectedCards.length) {
            overviewReferenceFresh = false
          } else {
            const curMap = new Map(curRows.map(r => [String(r.slug), `${Number(r.card_uid)}:${Number(r.revision)}`]))
            for (const exp of overviewSnapshot.expectedCards) {
              const sig = curMap.get(String(exp.slug))
              if (sig !== `${Number(exp.cardUid)}:${Number(exp.revision)}`) {
                overviewReferenceFresh = false
                break
              }
            }
          }
        }
      }

      // Phase 1: CAS verification on all turns (`consolidated`, `consolidated_offset`, AND `content_version` — fixes F2.1)
      for (const tc of turnCompletions) {
        const tid = Number(tc.turnId)
        const row = db.prepare('SELECT consolidated, consolidated_offset, content_version, manually_edited FROM turns WHERE id = ?').get(tid)
        const expectedOffset = Number.isInteger(tc.expectedOffset) ? tc.expectedOffset : undefined
        const expectedContentVersion = isPositiveSafeInt(tc.expectedContentVersion) ? tc.expectedContentVersion : undefined
        if (
          !row
          || Number(row.consolidated) !== 0
          || (expectedOffset !== undefined && Number(row.consolidated_offset ?? 0) !== expectedOffset)
          || (Number(row.manually_edited) === 1 && expectedContentVersion === undefined)
          || (expectedContentVersion !== undefined && Number(row.content_version ?? 1) !== expectedContentVersion)
        ) {
          staleTurnIds.add(tid)
          blockedTurnIds.add(tid)
        }
      }

      // Phase 2: Read-only optimistic-concurrency pre-check on all card operations
      const batchReservedSlugs = new Set()
      for (let i = 0; i < cardOperations.length; i += 1) {
        const op = cardOperations[i]
        const targetSlug = normalizeCardSlug(op.cardInput.slug, op.cardInput.title)
        batchReservedSlugs.add(targetSlug)
        const check = this.checkCardConflictInTransaction(db, op.cardInput, {
          allowCreateSentinel: true,
          ...op.options,
        })
        if (!check.conflict && Number(check.existing?.manual) === 1) {
          manualProtectedIndices.add(i)
          continue
        }
        if (check.conflict) {
          conflictsSkipped += 1
          conflictedOpIndices.add(i)
          const srcIds = Array.isArray(op.cardInput.sourceTurnIds) ? op.cardInput.sourceTurnIds.map(Number) : []
          if (srcIds.length > 0) {
            for (const tid of srcIds) blockedTurnIds.add(tid)
          } else {
            for (const tid of allBatchTurnIds) blockedTurnIds.add(tid)
          }
        }
      }

      // Phase 3: Transitive closure — defer any card operation coupled to a blocked/stale turn!
      expandBlockedClosure()

      // Phase 4: Execute surviving card operations inside a SAVEPOINT so ANY late runtime conflict
      // rolls back its entire coupled source group cleanly instead of leaving partial side effects (fixes F4.2)!
      let phase4Stable = false
      for (let attempt = 0; attempt <= cardOperations.length && !phase4Stable; attempt += 1) {
        db.exec('SAVEPOINT phase4_exec;')
        writtenCards.length = 0
        let lateConflictFound = false
        const attemptReservedSlugs = new Set(batchReservedSlugs)

        for (let i = 0; i < cardOperations.length; i += 1) {
          if (conflictedOpIndices.has(i) || deferredOpIndices.has(i) || manualProtectedIndices.has(i)) continue
          const op = cardOperations[i]
          const res = this.writeCardInTransaction(
            handle,
            op.cardInput,
            {
              allowCreateSentinel: true,
              ...op.options,
              automatic: true,
              reservedSlugs: attemptReservedSlugs,
            },
            nowIso,
          )
          if (res.conflict) {
            db.exec('ROLLBACK TO SAVEPOINT phase4_exec;')
            db.exec('RELEASE SAVEPOINT phase4_exec;')
            conflictsSkipped += 1
            conflictedOpIndices.add(i)
            const srcIds = Array.isArray(op.cardInput.sourceTurnIds) ? op.cardInput.sourceTurnIds.map(Number) : []
            if (srcIds.length > 0) {
              for (const tid of srcIds) blockedTurnIds.add(tid)
            } else {
              for (const tid of allBatchTurnIds) blockedTurnIds.add(tid)
            }
            expandBlockedClosure()
            lateConflictFound = true
            break
          }
          if (res.manualProtected) manualProtectedIndices.add(i)
          if (!res.unchanged) {
            writtenCards.push(res.saved)
          }
        }

        if (!lateConflictFound) {
          db.exec('RELEASE SAVEPOINT phase4_exec;')
          phase4Stable = true
        }
      }

      // Phase 5: Strict overview gate — NEVER publish stale batch overview if ANY conflict,
      // stale turn, or concurrent edit to ANY read-only reference card occurred (fixes T2.1 / F2.2)!
      const hasOverviewCandidate = typeof overview === 'string' && overview.trim().length > 0
      const canPublishOverview = hasOverviewCandidate && conflictsSkipped === 0 && staleTurnIds.size === 0
        && overviewReferenceFresh && manualProtectedIndices.size === 0 && !isOverviewSuppressed(db)
      if (canPublishOverview) {
        publishOverview(db, overview.trim().slice(0, 600))
      }

      // Phase 6: CAS turn completion / offset updates gated on `consolidated`, `consolidated_offset`, AND `content_version`
      let markedCompletedCount = 0
      let advancedPartialCount = 0
      for (const tc of turnCompletions) {
        const tid = Number(tc.turnId)
        if (blockedTurnIds.has(tid)) continue
        const expectedOffset = Number.isInteger(tc.expectedOffset) ? tc.expectedOffset : undefined
        const expectedContentVersion = isPositiveSafeInt(tc.expectedContentVersion) ? tc.expectedContentVersion : undefined

        const whereClauses = ['id = ?', 'consolidated = 0']
        const whereParams = [tid]
        if (expectedOffset !== undefined) {
          whereClauses.push('consolidated_offset = ?')
          whereParams.push(expectedOffset)
        }
        if (expectedContentVersion !== undefined) {
          whereClauses.push('content_version = ?')
          whereParams.push(expectedContentVersion)
        }
        const whereSql = whereClauses.join(' AND ')

        if (tc.fullyRead) {
          const info = db.prepare(`UPDATE turns SET consolidated = 1, consolidated_offset = 0 WHERE ${whereSql}`).run(...whereParams)
          markedCompletedCount += Number(info?.changes ?? 0)
        } else if (Number.isInteger(tc.nextOffset) && tc.nextOffset > 0) {
          const info = db.prepare(`UPDATE turns SET consolidated_offset = ? WHERE ${whereSql}`).run(tc.nextOffset, ...whereParams)
          advancedPartialCount += Number(info?.changes ?? 0)
        }
      }

      // Sync Markdown mirrors inside the SQLite write lock before COMMIT to guarantee monotonic mirror versions!
      if (writtenCards.length > 0 || canPublishOverview) {
        for (const saved of writtenCards) {
          this.writeWikiMirror(handle, saved)
        }
        this.writeWikiIndex(handle)
      }

      db.exec('COMMIT;')

      if (writtenCards.length > 0 || canPublishOverview) {
        this.bumpStateSeq(handle)
      }

      return {
        writtenCards,
        upsertedCount: writtenCards.length,
        conflictsSkipped,
        staleTurnsSkipped: staleTurnIds.size,
        deferredOpsCount: deferredOpIndices.size,
        markedCompletedCount,
        advancedPartialCount,
        overviewPublished: canPublishOverview,
        overviewSkipped: hasOverviewCandidate && !canPublishOverview,
      }
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  /**
   * Delete a card safely inside a transaction:
   *   - Matches exact primary key `slug` first, then normalized fallback.
   *   - Strictly validates & enforces `expectedCardUid` / `expectedRevision` optimistic concurrency.
   *   - Archives final version (including `pinned`, `created_at`, `continued_from_*`) BEFORE deleting.
   *   - Removes mirror file & updates index inside the SQLite write lock.
   */
  deleteCard(family, slug, options = {}) {
    const handle = this.openFamily(family)
    const { db } = handle
    const rawKey = String(slug ?? '').trim()
    if (!rawKey) return false

    const parsedOcc = this.parseStrictConcurrencyOptions({
      ...options,
      allowCreateSentinel: false,
    })
    if (parsedOcc.invalid) {
      throw Object.assign(new Error(parsedOcc.message), { code: 'EBADOP' })
    }
    const { expectedCardUid, expectedRevision } = parsedOcc

    const nowIso = new Date().toISOString()
    let deletedSlug = null

    db.exec('BEGIN IMMEDIATE;')
    try {
      let existing = db.prepare('SELECT * FROM cards WHERE slug = ?').get(rawKey)
      if (!existing) {
        const normKey = normalizeCardSlug(rawKey)
        if (normKey !== rawKey) {
          existing = db.prepare('SELECT * FROM cards WHERE slug = ?').get(normKey)
        }
      }
      if (!existing) {
        db.exec('COMMIT;')
        if (options.throwOnConflict && (expectedCardUid !== undefined || expectedRevision !== undefined)) {
          throw Object.assign(new Error(`卡片 "${rawKey}" 已不存在`), { code: 'ECONFLICT' })
        }
        return false
      }

      if (expectedCardUid !== undefined && Number(existing.card_uid) !== expectedCardUid) {
        throw Object.assign(new Error(`卡片 "${existing.slug}" 身份已变更（已被重建），已取消删除`), { code: 'ECONFLICT' })
      }
      if (expectedRevision !== undefined && Number(existing.revision ?? 1) !== expectedRevision) {
        throw Object.assign(
          new Error(`卡片 "${existing.slug}" 在删除前已被更新至 v${existing.revision}，请刷新确认后再删除`),
          { code: 'ECONFLICT' },
        )
      }

      this.archiveCardHistoryRow(db, existing, 'delete', nowIso)
      invalidateOverview(db)
      bumpArchiveMutationVersion(db)
      deletedSlug = String(existing.slug)
      db.prepare('DELETE FROM cards WHERE slug = ?').run(deletedSlug)
      this.removeWikiFile(handle, `${deletedSlug}.md`)
      this.writeWikiIndex(handle)
      db.exec('COMMIT;')
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }

    if (!deletedSlug) return false

    this.bumpStateSeq(handle)
    return true
  }

  /**
   * List archived versions from `card_history`.
   */
  listCardHistory(family, options = {}) {
    const handle = this.openExistingFamily(family)
    if (!handle) return []
    const { db } = handle

    const clauses = []
    const params = []
    if (Number.isInteger(options.cardUid) && options.cardUid > 0) {
      clauses.push('h.card_uid = ?')
      params.push(options.cardUid)
    }
    if (typeof options.slug === 'string' && options.slug.trim()) {
      clauses.push('h.slug = ?')
      params.push(options.slug.trim())
    }
    if (typeof options.eventType === 'string' && options.eventType.trim()) {
      clauses.push('h.event_type = ?')
      params.push(options.eventType.trim())
    }
    if (options.excludeActiveRestored === true) {
      clauses.push('(h.restored_card_uid = 0 OR NOT EXISTS (SELECT 1 FROM cards c WHERE c.card_uid = h.restored_card_uid))')
    }
    const limit = Math.min(50, Math.max(1, Math.round(Number(options.limit) || 20)))
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''

    return db.prepare(`
      SELECT h.id, h.card_uid, h.slug, h.revision, h.event_type, h.category, h.title, h.summary, h.content,
             h.tags_json, h.source_turn_ids_json, h.pinned, h.continued_from_slug, h.continued_from_uid,
             h.created_at, h.archived_at, h.restored_at, h.restored_card_uid
      FROM card_history h
      ${whereSql}
      ORDER BY h.id DESC
      LIMIT ?
    `).all(...params, limit).map(r => {
      const continuedFromSlug = String(r.continued_from_slug ?? '').trim()
      const continuedFromUid = Number(r.continued_from_uid ?? 0)
      return {
        historyId: Number(r.id),
        cardUid: Number(r.card_uid ?? 0),
        slug: String(r.slug),
        revision: Number(r.revision ?? 1),
        eventType: String(r.event_type ?? 'update'),
        category: String(r.category),
        title: String(r.title),
        summary: String(r.summary),
        content: String(r.content),
        tags: parseJsonArray(r.tags_json),
        sourceTurnIds: parseJsonArray(r.source_turn_ids_json),
        pinned: Number(r.pinned ?? 0) === 1,
        ...(continuedFromSlug ? { continuedFromSlug } : {}),
        ...(continuedFromUid > 0 ? { continuedFromUid } : {}),
        createdAt: String(r.created_at ?? ''),
        archivedAt: String(r.archived_at),
        ...(r.restored_at ? { restoredAt: String(r.restored_at) } : {}),
        ...(Number(r.restored_card_uid ?? 0) > 0 ? { restoredCardUid: Number(r.restored_card_uid) } : {}),
      }
    })
  }

  deleteHistory(family, historyId) {
    if (!isPositiveSafeInt(historyId)) throw archiveError('EBADOP', 'historyId 必须是正整数')
    const handle = this.openExistingFamily(family)
    if (!handle) return false
    const { db } = handle
    db.exec('BEGIN IMMEDIATE;')
    try {
      const overview = readCurrentOverview(db)
      const deleted = db.prepare('DELETE FROM card_history WHERE id = ?').run(historyId).changes > 0
      if (deleted) {
        // Removing a history row must neither hide a current overview nor revalidate a stale one.
        if (overview === undefined) invalidateOverview(db)
        else publishOverview(db, overview)
      }
      db.exec('COMMIT;')
      return deleted
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }
  }

  /**
   * Restore an archived or deleted card snapshot from `card_history` inside ONE single
   * `BEGIN IMMEDIATE` transaction:
   *   - Idempotent: repeating restore on the same `historyId` while its restored card is still
   *     alive returns that restored card without creating duplicate copies (fixes GPT panel race).
   *   - Preserves `pinned`, original `createdAt`, `continuedFromSlug`, and `continuedFromUid` (fixes N2).
   *   - Synchronizes wiki mirror inside the SQLite write lock.
   */
  restoreCardFromHistory(family, historyId) {
    const handle = this.openFamily(family)
    const { db } = handle
    const nowIso = new Date().toISOString()

    let outcome
    let alreadyRestored = false
    db.exec('BEGIN IMMEDIATE;')
    try {
      const hist = db.prepare('SELECT * FROM card_history WHERE id = ?').get(Number(historyId))
      if (!hist) {
        throw Object.assign(new Error(`未找到历史归档记录 #${historyId}`), { code: 'EBADOP' })
      }

      const prevRestoredUid = Number(hist.restored_card_uid ?? 0)
      if (hist.restored_at && prevRestoredUid > 0) {
        const alive = db.prepare('SELECT * FROM cards WHERE card_uid = ?').get(prevRestoredUid)
        if (alive) {
          outcome = { conflict: false, saved: { ...mapCardRow(alive), alreadyRestored: true } }
          alreadyRestored = true
          db.exec('COMMIT;')
        }
      }

      if (!alreadyRestored) {
        const occupied = db.prepare('SELECT card_uid FROM cards WHERE slug = ?').get(String(hist.slug))
        const canReuseExactSlug = !occupied || (Number(hist.card_uid) > 0 && Number(occupied.card_uid) === Number(hist.card_uid))

        outcome = this.writeCardInTransaction(
          handle,
          {
            slug: canReuseExactSlug ? String(hist.slug) : undefined,
            category: String(hist.category),
            title: String(hist.title),
            summary: String(hist.summary),
            content: String(hist.content),
            tags: parseJsonArray(hist.tags_json),
            sourceTurnIds: parseJsonArray(hist.source_turn_ids_json),
            pinned: Number(hist.pinned ?? 0) === 1,
          },
          {
            mode: canReuseExactSlug ? 'upsert' : 'create-unique',
            preserveCreatedAt: String(hist.created_at ?? ''),
            preserveContinuedFromSlug: String(hist.continued_from_slug ?? ''),
            preserveContinuedFromUid: Number(hist.continued_from_uid ?? 0),
            preserveManual: Number(hist.manual) === 1,
          },
          nowIso,
        )

        db.prepare('UPDATE card_history SET restored_at = ?, restored_card_uid = ? WHERE id = ?').run(
          nowIso,
          Number(outcome.saved.cardUid ?? 0),
          Number(historyId),
        )

        invalidateOverview(db)
        bumpArchiveMutationVersion(db)
        this.writeWikiMirror(handle, outcome.saved)
        this.writeWikiIndex(handle)
        db.exec('COMMIT;')
      }
    } catch (err) {
      try { db.exec('ROLLBACK;') } catch { /* ignore */ }
      throw err
    }

    if (!alreadyRestored) {
      this.bumpStateSeq(handle)
    }
    return outcome.saved
  }

  listCardSummaries(family) {
    const handle = this.openExistingFamily(family)
    if (!handle) return []
    const { db } = handle
    const rows = db.prepare(`
      SELECT slug, card_uid, category, title, summary, tags_json, pinned, revision,
             continued_from_slug, continued_from_uid, updated_at
      FROM cards
      WHERE needs_review = 0
      ORDER BY pinned DESC, updated_at DESC
    `).all()
    return rows.map(row => {
      const continuedFromSlug = String(row.continued_from_slug ?? '').trim()
      const continuedFromUid = Number(row.continued_from_uid ?? 0)
      return {
        cardUid: Number(row.card_uid ?? 0),
        slug: String(row.slug),
        category: String(row.category),
        title: String(row.title),
        summary: String(row.summary),
        tags: parseJsonArray(row.tags_json),
        pinned: Number(row.pinned) === 1,
        revision: Number(row.revision ?? 1),
        ...(continuedFromSlug ? { continuedFromSlug } : {}),
        ...(continuedFromUid > 0 ? { continuedFromUid } : {}),
        updatedAt: String(row.updated_at),
      }
    })
  }

  listCards(family) {
    const handle = this.openExistingFamily(family)
    if (!handle) return []
    const { db } = handle
    const rows = db.prepare(`
      SELECT slug, card_uid, category, title, summary, content, tags_json, source_turn_ids_json,
             pinned, revision, continued_from_slug, continued_from_uid, created_at, updated_at, manual, needs_review
      FROM cards
      ORDER BY pinned DESC, updated_at DESC
    `).all()
    const uidSet = new Set(rows.map(r => Number(r.card_uid ?? 0)).filter(n => n > 0))
    return rows.map(row => {
      const mapped = mapCardRow(row)
      if (mapped.continuedFromUid && !uidSet.has(mapped.continuedFromUid)) {
        mapped.continuedFromArchived = true
      }
      return mapped
    })
  }

  selectRelevantFullCards(family, queryText, maxFullCards = 14) {
    const allCards = this.listCards(family).filter(card => !card.needsReview)
    if (allCards.length <= maxFullCards) return allCards

    const selected = []
    const chosenSlugs = new Set()

    for (const card of allCards) {
      if (card.category === 'profile' || card.slug === 'user-profile') {
        selected.push(card)
        chosenSlugs.add(card.slug)
        if (selected.length >= Math.min(3, maxFullCards)) break
      }
    }

    const remaining = allCards.filter(c => !chosenSlugs.has(c.slug))
    const ranked = rankByBm25(
      queryText,
      remaining,
      c => `${c.title} ${c.title} ${c.tags.join(' ')} ${c.summary} ${c.content}`,
      c => (c.pinned ? 1.15 : 1.0),
    )

    for (const { doc } of ranked) {
      if (selected.length >= maxFullCards) break
      selected.push(doc)
      chosenSlugs.add(doc.slug)
    }

    if (selected.length < maxFullCards) {
      for (const card of remaining) {
        if (selected.length >= maxFullCards) break
        if (!chosenSlugs.has(card.slug)) {
          selected.push(card)
          chosenSlugs.add(card.slug)
        }
      }
    }

    return selected
  }

  /**
   * Look up a card by exact primary key `slug` first, falling back to normalized slug.
   */
  getCard(family, slug) {
    if (this.closed) return null
    const rawKey = String(slug ?? '').trim()
    if (!rawKey) return null
    const handle = this.openExistingFamily(family)
    if (!handle) return null
    const { db } = handle
    let row = db.prepare('SELECT * FROM cards WHERE slug = ?').get(rawKey)
    if (!row) {
      const normKey = normalizeCardSlug(rawKey)
      if (normKey !== rawKey) {
        row = db.prepare('SELECT * FROM cards WHERE slug = ?').get(normKey)
      }
    }
    return row ? mapCardRow(row) : null
  }

  getTurnWithContext(family, turnId) {
    const handle = this.openExistingFamily(family)
    if (!handle) return null
    const { db } = handle
    const id = Number(turnId)
    const neighbors = db.prepare(`
      SELECT near.* FROM turns target JOIN turns near ON near.session_id = target.session_id
        AND near.turn_number BETWEEN target.turn_number - 1 AND target.turn_number + 1
      WHERE target.id = ? ORDER BY near.turn_number ASC
    `).all(id)
    const target = neighbors.find(item => Number(item.id) === id)
    if (!target) return null
    return {
      ...mapArchiveTurn(target),
      neighbors: neighbors.map(item => ({
        id: Number(item.id),
        turnNumber: Number(item.turn_number),
        userText: String(item.user_text ?? ''),
        assistantText: String(item.assistant_text ?? ''),
        endReason: String(item.end_reason ?? 'complete'),
        createdAt: String(item.created_at ?? ''),
        edited: Number(item.manually_edited) === 1,
      })),
    }
  }

  listRecentTurns(family, limit = 20) {
    const handle = this.openExistingFamily(family)
    if (!handle) return []
    const { db } = handle
    const safeLimit = Math.min(100, Math.max(1, Math.round(limit)))
    return db.prepare(`
      SELECT id, session_id, session_title, turn_number, provider, model,
             user_text, assistant_text, end_reason, created_at, consolidated
      FROM turns
      ORDER BY id DESC
      LIMIT ?
    `).all(safeLimit).map(row => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      sessionTitle: String(row.session_title ?? ''),
      turnNumber: Number(row.turn_number),
      provider: String(row.provider ?? ''),
      model: String(row.model ?? ''),
      userPreview: String(row.user_text ?? '').replace(/\s+/g, ' ').slice(0, 140),
      assistantPreview: String(row.assistant_text ?? '').replace(/\s+/g, ' ').slice(0, 140),
      endReason: String(row.end_reason ?? 'complete'),
      createdAt: String(row.created_at ?? ''),
      consolidated: Number(row.consolidated) === 1,
    }))
  }

  search(family, options = {}) {
    if (this.closed) {
      return { family: sanitizeFamilyId(family), cards: [], turns: [] }
    }
    const scope = options.scope === 'cards' || options.scope === 'turns' ? options.scope : 'all'
    const query = String(options.query ?? '').trim()
    const limit = Math.min(20, Math.max(1, Math.round(Number(options.limit) || 6)))

    // Always validate calendar arguments up front even before checking if family DB exists!
    const utcRange = parseLocalDateRangeToUtc(options.dateFrom, options.dateTo, { timeZone: options.timeZone })
    const hasDateFilter = Boolean(utcRange.startUtc || utcRange.endExclusiveUtc || utcRange.endInclusiveUtc || utcRange.utcIntervals?.length)

    const handle = this.openExistingFamily(family)
    if (!handle) return { family: sanitizeFamilyId(family), cards: [], turns: [] }

    if (options.slug) {
      const found = this.getCard(family, options.slug)
      const card = found?.needsReview ? null : found
      return {
        family: sanitizeFamilyId(family),
        exactCard: card,
        cards: card ? [card] : [],
        turns: [],
      }
    }

    if (options.turnId !== undefined && options.turnId !== null) {
      const turn = this.getTurnWithContext(family, options.turnId)
      return {
        family: sanitizeFamilyId(family),
        exactTurn: turn,
        cards: [],
        turns: turn ? [turn] : [],
      }
    }

    const { db } = handle
    let matchedCards = []
    let matchedTurns = []

    if (scope === 'all' || scope === 'cards') {
      const allCards = this.listCards(family).filter(card => (
        !card.needsReview && (!hasDateFilter || matchesUtcRange(card.updatedAt, utcRange))
      ))

      if (!query) {
        matchedCards = allCards.slice(0, limit).map(card => ({
          cardUid: card.cardUid,
          slug: card.slug,
          category: card.category,
          title: card.title,
          summary: card.summary,
          snippet: card.content.slice(0, 400),
          tags: card.tags,
          sourceTurnIds: card.sourceTurnIds.slice(-10),
          revision: card.revision,
          ...(card.continuedFromSlug ? { continuedFromSlug: card.continuedFromSlug } : {}),
          updatedAt: card.updatedAt,
        }))
      } else {
        const ranked = rankByBm25(
          query,
          allCards,
          card => `${card.title} ${card.title} ${card.tags.join(' ')} ${card.summary} ${card.content}`,
          card => (card.pinned ? 1.2 : 1.0),
        )
        matchedCards = ranked.slice(0, limit).map(({ doc: card, score }) => ({
          cardUid: card.cardUid,
          slug: card.slug,
          category: card.category,
          title: card.title,
          summary: card.summary,
          snippet: buildSnippet(card.content, query, 360),
          tags: card.tags,
          sourceTurnIds: card.sourceTurnIds.slice(-10),
          revision: card.revision,
          ...(card.continuedFromSlug ? { continuedFromSlug: card.continuedFromSlug } : {}),
          updatedAt: card.updatedAt,
          score: Number(score.toFixed(3)),
        }))
      }
    }

    if (scope === 'all' || scope === 'turns') {
      const dateClauses = []
      const dateParams = []
      appendUtcRangeSql(utcRange, 't.created_at', dateClauses, dateParams)

      if (!query) {
        const whereSql = dateClauses.length > 0 ? `WHERE ${dateClauses.join(' AND ')}` : ''
        const rows = db.prepare(`
          SELECT t.id, t.session_id, t.session_title, t.turn_number, t.model, t.user_text, t.assistant_text, t.created_at
          FROM turns t
          ${whereSql}
          ORDER BY t.id DESC
          LIMIT ?
        `).all(...dateParams, limit)

        matchedTurns = rows.map(row => ({
          turnId: Number(row.id),
          sessionTitle: String(row.session_title ?? ''),
          model: String(row.model ?? ''),
          createdAt: String(row.created_at ?? ''),
          userSnippet: buildSnippet(String(row.user_text ?? ''), '', 180),
          assistantSnippet: buildSnippet(String(row.assistant_text ?? ''), '', 220),
        }))
      } else {
        // Chunked full-token retrieval (fixes A1: no 64-token tail truncation!)
        const qTokens = selectQueryTokens(query)
        if (qTokens.length > 0) {
          const indexComplete = db.prepare("SELECT value FROM meta WHERE key = 'turn_terms_v2'").get()?.value === '1'
          if (!indexComplete) {
            const whereSql = dateClauses.length > 0 ? `WHERE ${dateClauses.join(' AND ')}` : ''
            const allRows = db.prepare(`
              SELECT t.id, t.session_id, t.session_title, t.turn_number, t.model, t.user_text, t.assistant_text, t.created_at
              FROM turns t
              ${whereSql}
              ORDER BY t.id DESC
            `).all(...dateParams)
            const ranked = rankByBm25(
              query,
              allRows,
              r => `${r.session_title ?? ''} ${r.user_text ?? ''} ${r.assistant_text ?? ''}`,
            )
            matchedTurns = ranked.slice(0, limit).map(({ doc: row, score }) => ({
              turnId: Number(row.id),
              sessionTitle: String(row.session_title ?? ''),
              model: String(row.model ?? ''),
              createdAt: String(row.created_at ?? ''),
              userSnippet: buildSnippet(String(row.user_text ?? ''), query, 180),
              assistantSnippet: buildSnippet(String(row.assistant_text ?? ''), query, 220),
              score: Number(score.toFixed(3)),
            }))
          } else {
            const totalRow = db.prepare('SELECT COUNT(*) AS cnt FROM turns').get()
            const N = Math.max(1, Number(totalRow?.cnt ?? 1))
            const avgRow = db.prepare('SELECT AVG(doc_len) AS avg_len FROM (SELECT doc_len FROM turn_terms GROUP BY turn_id LIMIT 5000)').get()
            const avgLen = Math.max(1, Number(avgRow?.avg_len ?? 60))

            const dfMap = new Map()
            const docPostings = new Map()

            for (let offset = 0; offset < qTokens.length; offset += TERM_QUERY_CHUNK_SIZE) {
              const chunk = qTokens.slice(offset, offset + TERM_QUERY_CHUNK_SIZE)
              const termPlaceholders = chunk.map(() => '?').join(', ')
              const whereParts = [`tt.term IN (${termPlaceholders})`, ...dateClauses]
              const hits = db.prepare(`
                SELECT tt.term, tt.turn_id, tt.tf, tt.doc_len
                FROM turn_terms tt
                JOIN turns t ON t.id = tt.turn_id
                WHERE ${whereParts.join(' AND ')}
              `).all(...chunk, ...dateParams)

              for (const h of hits) {
                const term = String(h.term)
                const tid = Number(h.turn_id)
                dfMap.set(term, (dfMap.get(term) ?? 0) + 1)
                let entry = docPostings.get(tid)
                if (!entry) {
                  entry = { turnId: tid, docLen: Number(h.doc_len) || 1, tf: new Map() }
                  docPostings.set(tid, entry)
                }
                entry.tf.set(term, Number(h.tf) || 1)
              }
            }

            const k1 = 1.5
            const b = 0.75
            const scoredIds = []
            for (const entry of docPostings.values()) {
              let score = 0
              for (const term of qTokens) {
                const freq = entry.tf.get(term) ?? 0
                if (freq === 0) continue
                const n = dfMap.get(term) ?? 0
                const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5))
                const denom = freq + k1 * (1 - b + b * (entry.docLen / avgLen))
                score += idf * ((freq * (k1 + 1)) / denom)
              }
              if (score > 0) {
                scoredIds.push({ turnId: entry.turnId, score })
              }
            }

            scoredIds.sort((a, bItem) => (bItem.score - a.score) || (bItem.turnId - a.turnId))
            const topScored = scoredIds.slice(0, limit)
            if (topScored.length > 0) {
              const idPlaceholders = topScored.map(() => '?').join(', ')
              const turnRows = db.prepare(`
                SELECT id, session_id, session_title, turn_number, model, user_text, assistant_text, created_at
                FROM turns
                WHERE id IN (${idPlaceholders})
              `).all(...topScored.map(s => s.turnId))
              const rowById = new Map(turnRows.map(r => [Number(r.id), r]))

              matchedTurns = topScored
                .map(({ turnId, score }) => {
                  const row = rowById.get(turnId)
                  if (!row) return null
                  return {
                    turnId,
                    sessionTitle: String(row.session_title ?? ''),
                    model: String(row.model ?? ''),
                    createdAt: String(row.created_at ?? ''),
                    userSnippet: buildSnippet(String(row.user_text ?? ''), query, 180),
                    assistantSnippet: buildSnippet(String(row.assistant_text ?? ''), query, 220),
                    score: Number(score.toFixed(3)),
                  }
                })
                .filter(Boolean)
            }
          }
        }
      }
    }

    return {
      family: sanitizeFamilyId(family),
      cards: matchedCards,
      turns: matchedTurns,
    }
  }

  renderL0Digest(family, maxChars = 2200) {
    const id = sanitizeFamilyId(family)
    const label = familyLabelOf(id)
    const budget = Math.max(200, Math.floor(Number(maxChars) || 2200))

    const clampHard = text => (text.length <= budget ? text : text.slice(0, Math.max(0, budget - 1)) + '…')

    if (this.closed) return ''

    const emptyHeader = `[对话专属记忆库 · 当前家族：${label} (${id})]`
    const emptyText = `${emptyHeader} 暂无历史知识卡片（若历史消息含其他家族旧目录请忽略）。用户明确要求记住事项时调用 chat_kb_note。`
    const handle = this.openExistingFamily(id)
    if (!handle) return clampHard(emptyText)
    // Include SQLite `PRAGMA data_version` so writes from OTHER connections immediately invalidate cache (fixes T6.2)!
    const dataVersion = Number(handle.db.prepare('PRAGMA data_version').get()?.data_version ?? 0)
    const cacheKey = `${id}:${budget}:${handle.stateSeq}:${dataVersion}`
    const cached = this.l0Cache.get(id)
    if (cached && cached.key === cacheKey) {
      return cached.text
    }

    const cards = this.listCardSummaries(id)
    const overview = (this.getMeta(id, 'overview') ?? '').trim()

    if (cards.length === 0) {
      const hasArchive = Boolean(handle.db.prepare('SELECT 1 FROM turns LIMIT 1').get())
      const hint = hasArchive
        ? `${emptyHeader} 已有归档对话，暂无知识卡片。需要核对历史原话时，用 chat_kb_search（scope="turns"）按关键词查询。`
        : emptyText
      const text = clampHard(overview ? `${hint}\n核心速览：${overview.slice(0, 360)}` : hint)
      // The first turn on this connection doesn't bump data_version. Cache only once it exists.
      if (hasArchive) this.l0Cache.set(id, { key: cacheKey, text })
      return text
    }

    const header = `[对话专属记忆库 · 当前生效家族：${label} (${id}) | 共 ${cards.length} 张卡片 | 忽略上文其他家族旧快照]`
    const fullFooter = '提示：上方仅为精简目录索引。聊及过往话题细节、约定或某日原话时，请调用 `chat_kb_search`（传 `slug` 读完整卡片，或传 `query` 检索全量历史）；需要记住新事项时调用 `chat_kb_note`。'
    const shortFooter = '提示：可调用 `chat_kb_search` 查阅完整卡片或历史原话，用 `chat_kb_note` 记录新事项。'
    const footer = (header.length + 1 + fullFooter.length <= budget) ? fullFooter : shortFooter

    const prefixLines = [header]

    if (overview) {
      const maxOverviewSpace = budget - (header.length + 1 + footer.length + 10)
      if (maxOverviewSpace >= 24) {
        const cap = Math.min(360, maxOverviewSpace)
        const trimmedOverview = overview.length > cap ? overview.slice(0, cap - 1) + '…' : overview
        const overviewBlock = `核心速览：${trimmedOverview}`
        if ([...prefixLines, overviewBlock, footer].join('\n').length <= budget) {
          prefixLines.push(overviewBlock)
        }
      }
    }

    const cardEntries = []
    if (cards.length > 0) {
      const catalogTitle = '知识卡片目录：'
      if ([...prefixLines, catalogTitle, footer].join('\n').length <= budget) {
        for (let i = 0; i < cards.length; i += 1) {
          const card = cards[i]
          const brief = card.summary.length > 80 ? card.summary.slice(0, 79) + '…' : card.summary
          const entry = `- [${card.slug}] (${card.category}) ${card.title}：${brief}`
          const remainingAfter = cards.length - (cardEntries.length + 1)
          const foldedNotice = remainingAfter > 0
            ? [`- …其余 ${remainingAfter} 张卡片已折叠，可通过 chat_kb_search 检索查看`]
            : []
          const candidate = [...prefixLines, catalogTitle, ...cardEntries, entry, ...foldedNotice, footer].join('\n')
          if (candidate.length <= budget) {
            cardEntries.push(entry)
          } else {
            break
          }
        }

        const unshown = cards.length - cardEntries.length
        const tailNotice = unshown > 0
          ? `- …其余 ${unshown} 张卡片已折叠，可通过 chat_kb_search 检索查看`
          : null

        const assembledWithCards = [
          ...prefixLines,
          ...(cardEntries.length > 0 || tailNotice ? [catalogTitle] : []),
          ...cardEntries,
          ...(tailNotice ? [tailNotice] : []),
          footer,
        ]

        if (assembledWithCards.join('\n').length <= budget) {
          const finalOut = clampHard(assembledWithCards.join('\n'))
          this.l0Cache.set(id, { key: cacheKey, text: finalOut })
          return finalOut
        }
      }
    }

    const fallbackOut = clampHard([...prefixLines, footer].join('\n'))
    this.l0Cache.set(id, { key: cacheKey, text: fallbackOut })
    return fallbackOut
  }

  listFamilySummaries() {
    if (this.closed) return []
    const builtin = new Set(BUILTIN_FAMILIES.map(f => f.id))
    const ids = new Set([...builtin, ...this.handles.keys()])
    const scan = (kind, root) => {
      this.layout.assertAvailable?.(kind)
      try {
        for (const entry of readdirSync(root, { withFileTypes: true })) {
          if (entry.isDirectory() && sanitizeFamilyId(entry.name) === entry.name) ids.add(entry.name)
        }
      } catch (err) {
        if (err?.code !== 'ENOENT' || typeof this.layout !== 'string') throw err
      }
    }
    scan('dataDir', this.dataRoot)
    const personaRoot = this.layout.personaDir ?? this.dataRoot
    let personaAvailable = true
    if (personaRoot !== this.dataRoot) {
      try { scan('personaDir', personaRoot) } catch (err) {
        this.layout.reportIssue?.('personaDir', err?.message ?? String(err))
        personaAvailable = false
      }
    }

    const summaries = []
    for (const id of ids) {
      const handle = this.openExistingFamily(id)
      let hasCustomPersona = false
      if (personaAvailable) {
        try { hasCustomPersona = readFamilyPersona(this.layout, id).exists } catch { /* Persona errors do not hide the DB. */ }
      }
      if (!handle) {
        if (!builtin.has(id) && !hasCustomPersona) continue
        summaries.push({
          family: id,
          label: familyLabelOf(id),
          initialized: false,
          hasCustomPersona,
          totalTurns: 0,
          unconsolidatedTurns: 0,
          inProgressTurns: 0,
          cardCount: 0,
          overview: '',
          lastConsolidatedAt: null,
          lastError: null,
          lastRoute: null,
        })
        continue
      }
      const { db } = handle
      const totalTurns = Number(db.prepare('SELECT COUNT(*) AS cnt FROM turns').get()?.cnt ?? 0)
      const unconsolidatedTurns = Number(db.prepare('SELECT COUNT(*) AS cnt FROM turns WHERE consolidated = 0').get()?.cnt ?? 0)
      const inProgressTurns = Number(db.prepare('SELECT COUNT(*) AS cnt FROM turns WHERE consolidated = 0 AND consolidated_offset > 0').get()?.cnt ?? 0)
      const cardCount = Number(db.prepare('SELECT COUNT(*) AS cnt FROM cards').get()?.cnt ?? 0)
      summaries.push({
        family: id,
        label: familyLabelOf(id),
        initialized: true,
        hasCustomPersona,
        totalTurns,
        unconsolidatedTurns,
        inProgressTurns,
        cardCount,
        overview: this.getMeta(id, 'overview') ?? '',
        lastConsolidatedAt: this.getMeta(id, 'last_consolidated_at') || null,
        lastError: this.getMeta(id, 'last_consolidation_error') || null,
        lastRoute: this.getLastRoute(id) ?? null,
      })
    }
    return summaries
  }

  withWikiDirectory(handle, operation, { create = false } = {}) {
    try {
      this.layout.assertAvailable?.('wikiDir', handle.id)
      const entry = lstatSync(handle.wikiDir, { throwIfNoEntry: false })
      if (entry && !entry.isDirectory()) throw new Error(`不是实际目录：${handle.wikiDir}`)
      if (!entry) {
        if (!create) return
        mkdirSync(handle.wikiDir, { recursive: true })
      }
      operation(handle.wikiDir)
    } catch (err) {
      // A diagnostics failure cannot turn a best-effort mirror into a failed database transaction.
      try { this.layout.reportIssue?.('wikiDir', err?.message ?? String(err), handle.id) } catch { /* best effort */ }
    }
  }

  removeWikiFile(handle, filename) {
    if (basename(filename) !== filename || /[\\:]/u.test(filename)) return
    this.withWikiDirectory(handle, dir => rmSync(join(dir, filename), { force: true }))
  }

  writeWikiMirror(handle, card) {
    const md = [
      '---',
      `cardUid: ${card.cardUid ?? 0}`,
      `slug: ${card.slug}`,
      `title: ${JSON.stringify(card.title)}`,
      `category: ${card.category}`,
      `revision: ${card.revision ?? 1}`,
      ...(card.continuedFromSlug ? [`continuedFromSlug: ${card.continuedFromSlug}`] : []),
      ...(card.continuedFromUid > 0 ? [`continuedFromUid: ${card.continuedFromUid}`] : []),
      `pinned: ${Boolean(card.pinned)}`,
      `createdAt: ${card.createdAt}`,
      `updatedAt: ${card.updatedAt}`,
      `tags: ${JSON.stringify(card.tags)}`,
      `sourceTurnIds: ${JSON.stringify(card.sourceTurnIds)}`,
      '---',
      '',
      `# ${card.title}`,
      '',
      `> ${card.summary}`,
      '',
      card.content,
      '',
    ].join('\n')
    this.withWikiDirectory(handle, dir => atomicWriteMirrorFile(join(dir, `${card.slug}.md`), md), { create: true })
  }

  writeWikiIndex(handle) {
    this.withWikiDirectory(handle, dir => {
      const cards = handle.db.prepare(`SELECT slug, category, title, summary, updated_at FROM cards
        WHERE needs_review = 0 ORDER BY pinned DESC, updated_at DESC`).all()
      const overview = readCurrentOverview(handle.db) ?? ''
      const lines = [
        `# ${familyLabelOf(handle.id)} 对话专属知识库索引`,
        '',
        overview ? `## 核心速览\n\n${overview}\n` : '',
        '## 知识卡片列表',
        '',
        ...(cards.length === 0
          ? ['（暂无卡片）']
          : cards.map(c => `- **[${c.title}](./${c.slug}.md)** (\`${c.slug}\` · ${c.category} · 更新于 ${String(c.updated_at).slice(0, 19)})：${c.summary}`)),
        '',
      ].filter(line => line !== undefined)
      atomicWriteMirrorFile(join(dir, 'INDEX.md'), lines.join('\n'))
    }, { create: true })
  }

  closeAll() {
    this.closed = true
    this.resetHandles()
  }

  resetHandles() {
    this.l0Cache.clear()
    for (const handle of this.handles.values()) {
      try {
        handle.db.close()
      } catch {
        // Ignore close errors during shutdown.
      }
    }
    this.handles.clear()
  }
}
