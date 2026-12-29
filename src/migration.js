// All operations here run before the first writable knowledge-base handle or watcher is mounted.
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, closeSync, constants, copyFileSync, linkSync, mkdirSync, mkdtempSync, openSync,
  readSync, readdirSync, rmSync, statfsSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { dirname, join, parse, relative } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { normalizeSettings } from './config.js'
import { assertDatabaseFormat } from './kb-store.js'
import { sanitizeFamilyId } from './family.js'
import {
  KINDS, assertTree, atomicJson, digest, existingParent, familyPaths, fileIdentity, flushPath, listFamilies, normalizeLayout,
  plainFile, readMarker, requireValid, safeDirectory, same, stat, validateRoots, verifySettings,
} from './storage.js'

const collision = '目标已有文件，请先将保留副本移至别处，或选择空目录。'
const database = (layout, family) => join(layout.dataDir, family, 'kb.sqlite')
const rootFor = (layout, kind) => layout[kind] || layout.dataDir
const changed = (source, target, kind) => !same(source[kind], target[kind]) || (!target[kind] && !same(source.dataDir, target.dataDir))
const isEmpty = path => !stat(path) || readdirSync(path).length === 0
const tables = ['turns', 'turn_terms', 'forgotten_turns', 'cards', 'card_history', 'pending_turn_links', 'meta']
function fingerprint(db) {
  assertDatabaseFormat(db, '记忆库快照')
  requireValid(db.prepare('PRAGMA quick_check').get().quick_check === 'ok', '数据库 quick_check 失败。')
  return digest([
    ...tables.map(t => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n),
    db.prepare('SELECT id,content_version,consolidated,consolidated_offset,manually_edited FROM turns ORDER BY id').all(),
    db.prepare('SELECT card_uid,revision,needs_review FROM cards ORDER BY slug').all(),
    db.prepare('SELECT key,value FROM meta ORDER BY key').all(),
  ])
}
export function verifyDatabase(path, snapshot, missing) {
  requireValid(plainFile(path)?.size > 0, `数据库缺失或为空：${path}`)
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const before = fingerprint(db)
    if (missing) {
      for (const row of db.prepare("SELECT attachments_json FROM turns WHERE attachments_json != '[]'").iterate()) {
        for (const item of JSON.parse(row.attachments_json)) {
          if (item.type !== 'image') continue
          const ref = item.ref ?? item.attachment ?? item
          const id = ref.attachmentId ?? ref.id
          if (/^sha256:[0-9a-f]{64}$/.test(id)) missing.add(id.slice(7))
        }
      }
    }
    // SQLite supplies a consistent snapshot including every committed WAL frame; never copy -wal/-shm.
    if (snapshot) {
      db.prepare('VACUUM INTO ?').run(snapshot)
      requireValid(verifyDatabase(snapshot) === before, `数据库修订、记录数或整理进度不一致：${path}`)
    }
    return before
  } finally { db.close() }
}
function databaseFamilies(layout, main) {
  const result = new Set(main.databases)
  for (const family of result) requireValid(typeof family === 'string' && sanitizeFamilyId(family) === family, '无效的数据库家族清单。')
  for (const e of readdirSync(layout.dataDir, { withFileTypes: true })) {
    if (sanitizeFamilyId(e.name) !== e.name) continue
    requireValid(!e.isSymbolicLink(), `拒绝家族目录链接：${e.name}`)
    if (e.isDirectory() && stat(database(layout, e.name))) result.add(e.name)
  }
  return [...result].sort()
}
export function verifyLibrary(layout, { mainOnly = false, shallow = false } = {}) {
  const main = validateRoots(layout)
  const settings = verifySettings(layout.dataDir)
  const databases = databaseFamilies(layout, main)
  for (const family of databases) {
    assertTree(layout, 'dataDir', family)
    const path = database(layout, family)
    requireValid(plainFile(path)?.size > 0, `数据库文件不存在：${path}`)
    if (!shallow) {
      accessSync(path, constants.R_OK | constants.W_OK)
      verifyDatabase(path)
    }
  }
  if (!mainOnly) {
    for (const k of KINDS.slice(1)) validateRoots(layout, k)
    for (const family of listFamilies(layout)) for (const k of KINDS.slice(1)) assertTree(layout, k, family)
  }
  if (!shallow) accessSync(layout.dataDir, constants.R_OK | constants.W_OK)
  return { main, settings, databases }
}
function checkFollowing(layout, kind) {
  for (const family of listFamilies(layout)) {
    assertTree(layout, kind, family)
    const dir = familyPaths(layout, family)[kind]
    requireValid(kind === 'personaDir' ? !stat(join(dir, 'persona.md')) : isEmpty(dir), `${collision} ${dir}`)
  }
}
function filesFor(layout, family, kind) {
  assertTree(layout, kind, family)
  const dir = familyPaths(layout, family)[kind]
  if (!stat(dir)) return []
  if (kind === 'personaDir') return plainFile(join(dir, 'persona.md')) ? ['persona.md'] : []
  if (kind === 'dataDir') return plainFile(database(layout, family)) ? ['kb.sqlite'] : []
  const filter = kind === 'mediaDir' ? /^[a-f0-9]{64}\.(?:png|jpg|webp|gif|json|thumb)$/ : /^(?:INDEX|[^.][^/\\]*)\.md$/
  return readdirSync(dir).filter(name => filter.test(name) && plainFile(join(dir, name))).sort()
}
function inventory(source, target) {
  const families = listFamilies(source)
  const files = []
  function add(kind, from, to, family) {
    const size = plainFile(from).size + (family && kind === 'dataDir' ? (plainFile(from + '-wal')?.size || 0) : 0)
    files.push({ kind, from, to, family, size })
  }
  for (const kind of KINDS) {
    if (!changed(source, target, kind)) continue
    if (kind === 'dataDir') add(kind, join(source.dataDir, 'settings.json'), join(target.dataDir, 'settings.json'))
    for (const family of families) {
      for (const name of filesFor(source, family, kind)) {
        add(kind, join(familyPaths(source, family)[kind], name), join(familyPaths(target, family)[kind], name), family)
      }
    }
  }
  return { families, files }
}
function capacity(env, target, files) {
  const volumes = new Map()
  for (const kind of KINDS) {
    if (!target[kind]) continue
    const path = target[kind]
    const parent = existingParent(path)
    const id = process.platform === 'win32' ? parse(parent).root.toLowerCase() : statSync(parent).dev
    if (!volumes.has(id)) {
      let free = null
      try {
        const fs = env.space ? env.space(parent) : statfsSync(parent)
        if (Number.isFinite(fs?.bavail * fs?.bsize)) free = fs.bavail * fs.bsize
      } catch { /* The UI distinguishes an unknown amount from zero. */ }
      volumes.set(id, { path, bytes: 0, free })
    }
    volumes.get(id).bytes += files.reduce((n, file) => n + (rootFor(target, file.kind) === path ? file.size : 0), 0)
  }
  return [...volumes.values()]
}
function analyze(env, source, proposed, healthy) {
  const target = normalizeLayout(proposed, env, source)
  const newMain = !source || !same(source.dataDir, target.dataDir)
  const operations = [], warnings = []
  let files = [], families = [], settings, attachToken
  if ((newMain || !healthy) && !isEmpty(target.dataDir)) {
    requireValid(plainFile(join(target.dataDir, 'library.json')), `非空目录不是本版记忆库。${collision}`)
    const m = readMarker(target)
    requireValid(!healthy || source.libraryId !== m.libraryId, `这是当前库的保留副本。${collision}`)
    const candidate = { ...target, libraryId: m.libraryId, layoutId: m.layoutId }
    const info = verifyLibrary(candidate, { shallow: true })
    settings = normalizeSettings(info.settings._overrides, { strict: true })
    attachToken = digest([m.libraryId, m.layoutId, info.settings])
    families = listFamilies(candidate)
    operations.push('attach')
  } else {
    requireValid(!source || KINDS.some(k => changed(source, target, k)), '实际位置没有变化。')
    for (const kind of KINDS) {
      if (source && !changed(source, target, kind)) continue
      if (target[kind]) requireValid(isEmpty(target[kind]), `${collision} ${target[kind]}`)
      else if (!newMain) checkFollowing({ ...source, [kind]: null }, kind)
    }
    if (source && healthy) {
      verifyLibrary(source, { shallow: true })
      ;({ files, families } = inventory(source, target))
      operations.push('move')
    }
    if (newMain && KINDS.every(k => !target[k] || isEmpty(target[k]))) operations.push('create')
  }
  requireValid(operations.length, '当前库不可用。请重新定位完整的库，或选择全新的空目录。')
  const volumes = capacity(env, target, files)
  if (volumes.some(v => v.free === null)) warnings.push('部分磁盘可用空间未能计算，重启时将重新检查。')
  for (const v of volumes) {
    if (v.free === null) continue
    requireValid(v.free >= 65536, `目标盘可用空间不足：${v.path}`)
    if (v.free < v.bytes + 65536) {
      requireValid(operations.includes('create'), `搬迁所需空间不足：${v.path}`)
      if (operations.includes('move')) operations.splice(operations.indexOf('move'), 1)
      warnings.push(`不能搬迁当前库，目标盘可用空间不足：${v.path}。创建空库不会带入现有数据。`)
    }
  }
  const token = digest([source?.layoutId, target, operations, attachToken])
  return { target, operations, families, files, volumes, warnings, settings, token, attachToken, bytes: files.reduce((n, f) => n + f.size, 0) }
}
export function inspectPlan(env, source, proposed, healthy) {
  try {
    const { files, ...preview } = analyze(env, source, proposed, healthy)
    return preview
  } catch (err) { throw Object.assign(err, { code: 'EBADOP' }) }
}
function sha(path) {
  const fd = openSync(path, 'r'), hash = createHash('sha256'), buffer = Buffer.allocUnsafe(256 * 1024)
  try {
    for (let n; (n = readSync(fd, buffer));) hash.update(buffer.subarray(0, n))
    return hash.digest('hex')
  } finally { closeSync(fd) }
}
function probe(root, sqlite) {
  const file = join(root, '.local-chat-kb-probe-' + randomUUID())
  writeFileSync(file, '', { flag: 'wx' })
  try {
    if (!sqlite) return
    const db = new DatabaseSync(file)
    try {
      requireValid(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode === 'wal', '磁盘不支持 SQLite WAL。')
      db.exec('BEGIN IMMEDIATE; CREATE TABLE probe (n); COMMIT')
    } finally { db.close() }
  } finally { unlinkSync(file) }
}
function publish(file, target) {
  const dir = dirname(target)
  requireValid(same(safeDirectory(dir), dir), `目录位置改变：${dir}`)
  mkdirSync(dir, { recursive: true })
  try { linkSync(file, target) } catch (err) {
    if (!['ENOSYS', 'ENOTSUP', 'EPERM', 'EXDEV'].includes(err.code)) throw err
    copyFileSync(file, target, constants.COPYFILE_EXCL)
  }
  unlinkSync(file)
  flushPath(target)
  flushPath(dir, true)
}
function verifyFinal(layout, main, files) {
  for (const kind of KINDS.slice(1)) if (layout[kind]) {
    requireValid(readMarker(layout, kind).rootId === main.roots[kind], '外置目录归属校验失败。')
  }
  verifySettings(layout.dataDir)
  for (const family of main.databases) {
    const db = database(layout, family)
    accessSync(db, constants.R_OK | constants.W_OK)
    const before = files.find(f => f.kind === 'dataDir' && f.family === family)?.fingerprint
    const after = verifyDatabase(db)
    requireValid(!before || before === after, `数据库验收失败：${family}`)
  }
  for (const f of files) if (f.hash) requireValid(f.hash === sha(f.to), `目标文件摘要不符：${f.to}`)
}
function missingImages(layout, groups) {
  let count = 0
  for (const [family, ids] of groups) {
    const dir = familyPaths(layout, family).mediaDir
    for (const id of ids) if (!['jpg', 'png', 'gif', 'webp'].some(ext => plainFile(join(dir, `${id}.${ext}`)))) count++
  }
  return count
}
export function applyPlan(env, source, plan, lockRoot) {
  const move = plan.operation === 'move'
  let phase = '核对路径及可用空间'
  const staging = new Map(), identities = new Map()
  const remember = path => identities.set(path, fileIdentity(path))
  const verifyPath = path => requireValid(same(safeDirectory(path), path) && fileIdentity(path) === identities.get(path), '目标目录在操作过程中发生变化：' + path)
  try {
    const { target, operations, files, families, attachToken } = analyze(env, source, plan.target, move)
    requireValid(operations.includes(plan.operation), '目标已变化，请取消并重新检查。')
    if (plan.operation === 'attach') {
      phase = '验证接入库和工具白名单'
      requireValid(attachToken && attachToken === plan.attachToken, '接入库或工具白名单已变化，请重新确认。')
      const { libraryId, layoutId } = readMarker(target)
      const layout = { ...target, libraryId, layoutId }
      for (const k of KINDS) if (layout[k]) lockRoot(layout[k])
      const confirmed = verifyLibrary(layout)
      requireValid(digest([libraryId, layoutId, confirmed.settings]) === plan.attachToken, '接入库的工具白名单已变化，请重新确认。')
      for (const k of KINDS) if (layout[k]) probe(layout[k], k === 'dataDir')
      return { layout, message: `已接入已有库（${families.join('、') || '空库'}），未合并原库。` }
    }
    const old = move ? verifyLibrary(source) : null
    const layout = { ...target, libraryId: move ? source.libraryId : randomUUID(), layoutId: randomUUID() }
    const main = { format: 1, kind: 'dataDir', libraryId: layout.libraryId, layoutId: layout.layoutId, roots: {}, databases: old?.databases ?? [] }
    const mainChanged = !move || changed(source, target, 'dataDir')
    const changedKinds = KINDS.filter(k => !move || changed(source, target, k))
    phase = '创建临时目录和验证写入权限'
    for (const kind of KINDS) {
      const root = layout[kind]
      if (!root) continue
      if (kind !== 'dataDir') main.roots[kind] = changedKinds.includes(kind) ? randomUUID() : old.main.roots[kind]
      if (changedKinds.includes(kind)) requireValid(isEmpty(root), `${collision} ${root}`)
      mkdirSync(root, { recursive: true })
      remember(root)
      lockRoot(root)
      probe(root, kind === 'dataDir')
    }
    for (const kind of changedKinds) {
      const root = rootFor(layout, kind)
      if (!staging.has(root)) {
        const stage = mkdtempSync(join(root, '.local-chat-kb-stage-'))
        remember(stage)
        staging.set(root, stage)
      }
    }
    const missing = new Map()
    if (move) for (const family of main.databases) missing.set(family, new Set())
    phase = '复制及校验'
    for (const f of files) {
      env.fault?.('copy', f)
      const root = rootFor(layout, f.kind)
      const tmp = join(staging.get(root), relative(root, f.to))
      mkdirSync(dirname(tmp), { recursive: true })
      if (f.kind === 'dataDir' && f.family) {
        f.fingerprint = verifyDatabase(f.from, tmp, missing.get(f.family))
      } else {
        copyFileSync(f.from, tmp, constants.COPYFILE_EXCL)
        f.hash = sha(f.from)
        requireValid(f.hash === sha(tmp), `文件摘要不符：${f.from}`)
        if (f.kind === 'mediaDir' && /\.(?:png|jpg|webp|gif)$/.test(f.from)) requireValid(f.from.endsWith(f.hash + f.from.slice(f.from.lastIndexOf('.'))), `原图与内容标识不符：${f.from}`)
      }
      f.tmp = tmp
    }
    if (!mainChanged) for (const [family, ids] of missing) verifyDatabase(database(source, family), null, ids)
    const missingCount = move ? missingImages(source, missing) : 0
    if (!move) {
      const path = join(staging.get(layout.dataDir), 'settings.json')
      atomicJson(path, { _revision: 1, _overrides: normalizeSettings({}), _fieldRevisions: { extraAllowedTools: 1 } })
      files.push({ tmp: path, to: join(layout.dataDir, 'settings.json'), hash: sha(path) })
    }
    phase = '发布目标文件'
    for (const f of files) {
      const root = rootFor(layout, f.kind || 'dataDir')
      verifyPath(root)
      verifyPath(staging.get(root))
      publish(f.tmp, f.to)
    }
    for (const k of changedKinds) if (k !== 'dataDir' && layout[k]) {
      const path = join(layout[k], 'library.json')
      writeFileSync(path, JSON.stringify({ format: 1, kind: k, libraryId: layout.libraryId, rootId: main.roots[k] }), { flag: 'wx', flush: true })
      flushPath(layout[k], true)
    }
    phase = '最终校验'
    env.fault?.('verify', layout)
    for (const k of KINDS) if (layout[k]) verifyPath(layout[k])
    verifyFinal(layout, main, files)
    // For a split-only move the old marker remains valid until storage.json selects the prepared generation.
    const marker = join(layout.dataDir, 'library.json')
    if (mainChanged) {
      writeFileSync(marker, JSON.stringify({ next: main }), { flag: 'wx', flush: true })
      flushPath(layout.dataDir, true)
    } else atomicJson(marker, { ...old.main, next: main })
    const unchanged = KINDS.filter(k => !changedKinds.includes(k)).map(k => ({ dataDir: '数据库', wikiDir: '卡片镜像', mediaDir: '图片', personaDir: '人设' })[k])
    const message = move
      ? `已搬迁 ${families.join('、') || '空库'}，校验 ${files.length} 个文件。未移动：${unchanged.join('、') || '无'}。原先缺失图片 ${missingCount} 张。原副本保留，后续编辑或遗忘不会同步。`
      : '已创建空库并使用默认策略，未带入原库数据或白名单。'
    return { layout, message }
  } catch (err) {
    // Never unlink published paths on rollback: a disk may already have been replaced.
    const hint = staging.size ? ' 未提交的目标不会启用；如已有文件，请移开后再重试。' : ''
    throw new Error(`${phase}失败：${err.message}${hint}`, { cause: err })
  } finally {
    for (const [root, path] of staging) {
      try { verifyPath(root); verifyPath(path); rmSync(path, { recursive: true, force: true }) }
      catch { /* Never follow a replaced directory to clean an abandoned stage. */ }
    }
  }
}
