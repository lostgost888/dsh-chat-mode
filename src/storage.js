// The profile pointer is the only commit point. No path comes from a session or a legacy library.
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  accessSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync,
  realpathSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { sanitizeFamilyId } from './family.js'
import { applyPlan, inspectPlan, verifyLibrary } from './migration.js'

export const KINDS = ['dataDir', 'mediaDir', 'personaDir', 'wikiDir']
const labels = { dataDir: '主库不可用', mediaDir: '图片留存暂停', personaDir: '人设存储故障', wikiDir: 'Markdown 镜像未同步' }
const win = process.platform === 'win32'
const key = path => win ? path.toLowerCase() : path
const reserved = /^(?:aux|con|prn|nul|com\d|lpt\d)(?:\.|$)/i
const packageRoot = resolve(import.meta.dirname, '..')
export const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export function requireValid(condition, message, code = 'EBADOP') {
  if (!condition) throw Object.assign(new Error(message), { code })
}
export function profileDirectory(home, profileKey) {
  requireValid(typeof profileKey === 'string' && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(profileKey) && !reserved.test(profileKey), '缺少有效的 DSH Profile 标识，无法安全确定存储位置。')
  return join(home, '.dsh-chat-mode', 'profiles', profileKey)
}
export function familyPaths(layout, family) {
  const id = sanitizeFamilyId(family)
  requireValid(!win || !reserved.test(id), '家族标识是系统保留名称。')
  const root = typeof layout === 'string' ? layout : layout.dataDir
  const dataDir = resolve(root, id)
  return {
    dataDir,
    mediaDir: layout.mediaDir ? resolve(layout.mediaDir, id) : join(dataDir, 'media'),
    personaDir: layout.personaDir ? resolve(layout.personaDir, id) : dataDir,
    wikiDir: layout.wikiDir ? resolve(layout.wikiDir, id) : join(dataDir, 'wiki'),
  }
}
export const stat = path => lstatSync(path, { throwIfNoEntry: false })
export function plainFile(path) {
  const s = stat(path)
  requireValid(!s || (s.isFile() && s.nlink === 1), `拒绝非普通文件或链接：${path}`)
  return s
}
export function readJson(path) {
  requireValid(plainFile(path), `缺少文件：${path}`)
  try { return JSON.parse(readFileSync(path, 'utf8')) } catch { throw new Error(`无法读取或解析 ${path}`) }
}
export function fileIdentity(path) {
  const s = lstatSync(path, { bigint: true })
  return [s.dev, s.ino, s.birthtimeNs].join(':')
}
export function flushPath(path, directory = false) {
  // Windows does not provide directory fsync via Node. File contents are flushed before publication.
  if (directory && win) return
  const fd = openSync(path, directory ? 'r' : 'r+')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}
export function atomicJson(path, value) {
  const tmp = `${path}.${randomUUID()}.tmp`
  plainFile(path)
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  try { renameSync(tmp, path) } finally { if (existsSync(tmp)) unlinkSync(tmp) }
  // Once renamed the caller must never restore a previous pointer on a post-commit error.
  try { flushPath(dirname(path), true) } catch { /* some platforms have no directory flush */ }
}
export const same = (a, b) => !a || !b ? a === b : key(a) === key(b)
function inside(path, parent) {
  const rel = relative(key(parent), key(path))
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
}
const overlap = (a, b) => inside(a, b) || inside(b, a)
export function existingParent(path) {
  while (!stat(path)) {
    requireValid(dirname(path) !== path, `无法访问磁盘：${path}`)
    path = dirname(path)
  }
  return path
}
// Verify each existing component, including junctions above not-yet-created targets.
export function safeDirectory(path) {
  const parent = existingParent(path)
  for (let p = parent; ; p = dirname(p)) {
    requireValid(stat(p)?.isDirectory(), `不是普通目录，或存在符号链接/联接：${p}`)
    if (dirname(p) === p) break
  }
  const real = realpathSync.native(parent)
  return resolve(real, relative(parent, path))
}
function absolutePath(input) {
  requireValid(typeof input === 'string' && isAbsolute(input) && !input.includes('\0') && !/^[/\\]{2}/.test(input), '请填写本机绝对路径，不支持网络共享、设备或相对路径。')
  if (win) {
    requireValid(/^[a-z]:[/\\]/i.test(input) && !input.slice(2).split(/[/\\]/).some(p => /[<>:"|?*]|[. ]$/.test(p) || reserved.test(p)), '路径包含不允许的 Windows 名称或字符。')
  }
  const path = resolve(input)
  requireValid(path !== parse(path).root, '不能使用磁盘根目录。')
  return path
}
function localDisk(path) {
  if (!win) return
  // A mapped drive can look exactly like a local drive (Z:\). Only interpolate a validated drive letter.
  const drive = parse(path).root[0]
  requireValid(/^[a-z]$/i.test(drive), '仅支持本地磁盘。')
  const type = execFileSync(join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), [
    '-NoProfile', '-NonInteractive', '-Command', `[IO.DriveInfo]::new('${drive}').DriveType.ToString()`,
  ], { windowsHide: true, encoding: 'utf8', timeout: 5000 }).trim()
  requireValid(['Fixed', 'Removable', 'Ram'].includes(type), `主库必须位于支持 SQLite 和 WAL 的本地磁盘：${path}`)
}
export function normalizeLayout(target, env, source, { startup = false } = {}) {
  const result = {}
  for (const kind of KINDS) {
    if (kind !== 'dataDir' && target?.[kind] === null) { result[kind] = null; continue }
    const path = absolutePath(target?.[kind])
    if (kind === 'dataDir') env.checkDisk(path)
    // Offline optional drives must not prevent the text library from mounting. Their
    // real paths and ownership are checked separately by assertAvailable before any I/O.
    const real = startup && kind !== 'dataDir' ? path : safeDirectory(path)
    const defaults = env.defaults.dataDir
    requireValid(!overlap(real, packageRoot) && !overlap(real, env.installDir || packageRoot), '不能使用插件安装目录或其上级、下级目录。')
    requireValid(!overlap(real, env.base) || (kind === 'dataDir' && same(real, defaults)), '不能覆盖固定入口或其他 Profile 的存储。')
    for (const [otherKind, other] of [...Object.entries(result), ...KINDS.map(k => [k, source?.[k]])]) {
      if (!other || (kind === otherKind && same(other, real))) continue
      requireValid(!overlap(real, other), `新旧目录不能嵌套、重叠或交叉使用：${real} 与 ${other}`)
    }
    result[kind] = real
  }
  return result
}
export function assertTree(layout, kind, family) {
  const path = familyPaths(layout, family)[kind]
  requireValid(same(safeDirectory(path), path), `家族目录实际位置发生变化：${path}`)
  if (kind === 'dataDir') {
    for (const suffix of ['', '-wal', '-shm', '-journal']) plainFile(join(path, 'kb.sqlite' + suffix))
  }
  if (kind === 'personaDir') plainFile(join(path, 'persona.md'))
}
export function listFamilies(layout) {
  const families = new Set()
  for (const kind of KINDS) {
    const root = layout[kind]
    if (!root) continue
    for (const e of readdirSync(root, { withFileTypes: true })) {
      if (sanitizeFamilyId(e.name) !== e.name) continue
      requireValid(!e.isSymbolicLink(), `家族目录不能为链接：${join(root, e.name)}`)
      if (e.isDirectory()) families.add(e.name)
    }
  }
  return [...families].sort()
}
export function readMarker(layout, kind = 'dataDir') {
  const root = layout[kind]
  requireValid(root && same(safeDirectory(root), root), `目录不再可用：${root}`)
  const m = readJson(join(root, 'library.json'))
  requireValid(m?.format === 1 && m.kind === kind && typeof m.libraryId === 'string' && /^[a-f0-9-]{36}$/.test(m.libraryId) && (!layout.libraryId || m.libraryId === layout.libraryId), `不是完整的 0.3.0 库或目录归属不符：${root}`)
  return m
}
export function validateRoots(layout, kind = 'dataDir') {
  const main = readMarker(layout)
  requireValid(typeof main.layoutId === 'string' && /^[a-f0-9-]{36}$/.test(main.layoutId) && main.layoutId === layout.layoutId && main.roots && main.databases instanceof Array, '主库标识或版本不匹配，请重新定位。')
  for (const k of KINDS.slice(1)) requireValid(Boolean(layout[k]) === Boolean(main.roots[k]), `独立目录种类不匹配：${k}`)
  if (kind !== 'dataDir' && layout[kind]) {
    const m = readMarker(layout, kind)
    requireValid(m.rootId === main.roots[kind], `独立目录不是当前库选定的副本：${layout[kind]}`)
  }
  return main
}
export function verifySettings(root) {
  const doc = readJson(join(root, 'settings.json'))
  requireValid(Number.isSafeInteger(doc?._revision) && doc._revision > 0 && doc._overrides && typeof doc._overrides === 'object' && !Array.isArray(doc._overrides), `库策略文件格式错误：${root}`)
  return doc
}

// SQLite's OS locks survive neither a crash nor process exit. A read transaction holds a shared
// lease for the complete runtime, including asynchronous captures. Migration needs every writer gone.
function acquire(env, layouts, exclusive) {
  const ids = new Set()
  for (const layout of layouts.filter(Boolean)) {
    if (layout.libraryId) ids.add('id:' + layout.libraryId)
    for (const kind of KINDS) if (layout[kind]) ids.add('path:' + key(layout[kind]))
  }
  const held = new Map()
  const release = () => { for (const db of held.values()) db.close(); held.clear() }
  function lock(file) {
    if (held.has(key(file))) return
    plainFile(file)
    const db = new DatabaseSync(file)
    try {
      if (exclusive) db.exec('BEGIN EXCLUSIVE')
      else {
        const binding = digest([env.profile, layouts[0].layoutId])
        try {
          db.exec('BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS owner (binding TEXT); DELETE FROM owner')
          db.prepare('INSERT INTO owner VALUES (?)').run(binding)
          db.exec('COMMIT')
        } catch (err) { if (err.errcode !== 5) throw err }
        db.exec('BEGIN')
        requireValid(db.prepare('SELECT binding FROM owner').get()?.binding === binding, '另一 Profile 正在使用此库或其保留副本。')
      }
      held.set(key(file), db)
    } catch (err) {
      db.close()
      if (err.errcode === 5) throw new Error('其他实例仍在使用记忆库，请完全退出其他实例后明确重试。')
      throw err
    }
  }
  // The root lock is also visible to a different OS home that can access this volume.
  release.addRoot = root => lock(join(root, '.local-chat-kb.lock'))
  try {
    for (const id of [...ids].sort()) lock(join(env.locks, digest(id) + '.lock'))
    return release
  } catch (err) { release(); throw err }
}
function withControl(env, fn) {
  const path = join(env.profile, '.control.lock')
  plainFile(path)
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=5000; BEGIN EXCLUSIVE')
    const result = fn(db)
    db.exec('COMMIT')
    return result
  } finally { db.close() }
}
function readPointer(env) {
  const d = readJson(env.file)
  const validPaths = layout => KINDS.every(k => (k !== 'dataDir' && layout?.[k] === null) || (typeof layout?.[k] === 'string' && isAbsolute(layout[k])))
  const validId = id => typeof id === 'string' && /^[a-f0-9-]{36}$/.test(id)
  requireValid(d?.format === 1 && Number.isSafeInteger(d.revision) && d.revision >= 1 &&
    (d.active === null || (validPaths(d.active) && validId(d.active.libraryId) && validId(d.active.layoutId))) &&
    (d.pending === null || (['move', 'create', 'attach'].includes(d.pending?.operation) && validPaths(d.pending.target))), '固定入口损坏，请重新定位。')
  return d
}
function finalize(layout) {
  if (!layout) return
  const file = join(layout.dataDir, 'library.json')
  const marker = readJson(file)
  if (marker?.next?.layoutId === layout.layoutId && marker.next.libraryId === layout.libraryId) atomicJson(file, marker.next)
}
function initialize(env) {
  const dir = env.defaults.dataDir
  normalizeLayout(env.defaults, env)
  requireValid(!stat(dir) || !readdirSync(dir).length, '默认目录已有内容，请检查位置并接入已有库。')
  mkdirSync(dir, { recursive: true })
  const active = { ...env.defaults, libraryId: randomUUID(), layoutId: randomUUID() }
  atomicJson(join(dir, 'settings.json'), { _revision: 1, _overrides: {}, _fieldRevisions: { extraAllowedTools: 1 } })
  atomicJson(join(dir, 'library.json'), { format: 1, kind: 'dataDir', libraryId: active.libraryId, layoutId: active.layoutId, roots: {}, databases: [] })
  const doc = { format: 1, revision: 1, active, pending: null }
  atomicJson(env.file, doc)
  return doc
}
function commitPending(env, doc) {
  const { pending: p, active } = doc
  let release
  try {
    requireValid(p.baseRevision + 1 === doc.revision && p.sourceLibraryId === (active?.libraryId ?? null), '来源库或修订号已改变，请重新检查。')
    const target = normalizeLayout(p.target, env, active)
    if (p.operation === 'attach') target.libraryId = readMarker(target).libraryId
    release = acquire(env, [active, target], true)
    // A sudden exit leaves an explicit failed plan, not a boot loop. All roots still use the old pointer.
    atomicJson(env.file, { ...doc, pending: { ...p, error: '上次应用被中断，请检查目标位置后重试或取消。' } })
    if (active) for (const kind of KINDS) {
      if (!active[kind]) continue
      try { readMarker(active, kind) } catch (err) {
        if (p.operation === 'move') throw err
        continue // Recovery may explicitly select a different library when the old disk is absent.
      }
      release.addRoot(active[kind])
    }
    const { layout, message } = applyPlan(env, active, p, release.addRoot)
    const next = { format: 1, active: layout, revision: doc.revision + 1, pending: null, lastResult: { from: active, message } }
    env.fault?.('beforeCommit')
    atomicJson(env.file, next)
    return next
  } catch (err) {
    const failed = { ...doc, revision: doc.revision + 1, pending: { ...p, error: `未应用 ${p.target?.dataDir}：${err.message}` } }
    atomicJson(env.file, failed)
    return failed
  } finally { release?.() }
}

export function openStorage({ home = homedir(), profileKey, installDir, fault, space, driveCheck } = {}) {
  const profile = profileDirectory(home, profileKey)
  const base = dirname(dirname(profile))
  const defaults = { dataDir: join(profile, 'data'), mediaDir: null, personaDir: null, wikiDir: null }
  const env = { base, profile, profileKey, installDir, defaults, file: join(profile, 'storage.json'), locks: join(base, 'locks'), fault, space, checkDisk: driveCheck ?? localDisk }
  let pointer = { format: 1, active: null, revision: 0, pending: null }
  let release, closed = false, invalidSignature
  const checks = new Set()
  const issues = new Map()
  const reportIssue = (kind, message, family) => {
    const id = family && kind !== 'dataDir' ? `${kind}:${family}` : kind
    if (message) issues.set(id, `${labels[kind] || kind}${family ? ` (${family})` : ''}：${message}`)
    else issues.delete(id)
  }
  try {
    for (const dir of [profile, env.locks]) {
      requireValid(same(safeDirectory(dir), dir), '固定入口不能使用目录联接。')
      mkdirSync(dir, { recursive: true })
    }
    withControl(env, db => {
      try {
        if (plainFile(env.file)) pointer = readPointer(env)
        else {
          requireValid(!db.prepare('PRAGMA user_version').get().user_version, '固定入口缺失，请重新定位已用库。')
          pointer = initialize(env)
        }
      } catch (err) {
        invalidSignature = plainFile(env.file) ? digest(readFileSync(env.file)) : null
        throw err
      }
      db.exec('PRAGMA user_version=1')
      if (pointer.pending && !pointer.pending.error) pointer = commitPending(env, pointer)
      if (!pointer.active) return
      mount()
    })
  } catch (err) { reportIssue('dataDir', err.message) }
  const active = pointer.active
  const layout = { ...(active ?? defaults), profileKey, assertAvailable, reportIssue, registerDatabase }
  function mount() {
    const paths = normalizeLayout(pointer.active, env, null, { startup: true })
    requireValid(KINDS.every(k => same(paths[k], pointer.active[k])), '入口不是规范化路径，请重新定位。')
    release = acquire(env, [pointer.active], false)
    try {
      env.fault?.('afterCommit')
      finalize(pointer.active)
    } catch (err) { release(); release = null; throw err }
  }
  function registerDatabase(family) {
    assertAvailable('dataDir', family)
    const main = validateRoots(layout)
    if (main.databases.includes(family)) return
    withControl(env, () => {
      const m = validateRoots(layout)
      if (!m.databases.includes(family)) atomicJson(join(layout.dataDir, 'library.json'), { ...m, databases: [...m.databases, family].sort() })
    })
  }
  function assertAvailable(kind = 'dataDir', family) {
    requireValid(!closed && !!release && !issues.has('dataDir'), issues.get('dataDir') ?? '记忆库尚未就绪，请重新检测或重新定位。', 'ESTORAGE')
    try {
      const m = validateRoots(layout, kind)
      const root = layout[kind] || layout.dataDir
      release.addRoot(root)
      accessSync(root, constants.R_OK | constants.W_OK)
      if (kind === 'dataDir') requireValid(plainFile(join(root, 'settings.json')), '记忆库策略文件丢失。')
      if (family) {
        assertTree(layout, kind, family)
        if (kind === 'dataDir' && m.databases.includes(family)) requireValid(stat(join(layout.dataDir, family, 'kb.sqlite')), `家族数据库丢失：${family}`)
      }
    } catch (err) { reportIssue(kind, err.message, kind === 'dataDir' ? undefined : family); throw err }
  }
  function recheck() {
    if (!active || closed) return
    issues.clear()
    try {
      if (!release) withControl(env, () => { latest(); mount() })
      validateRoots(layout)
      release.addRoot(layout.dataDir)
      verifyLibrary(layout, { mainOnly: true })
      for (const k of KINDS.slice(1)) try { assertAvailable(k) } catch { /* separate degraded services */ }
    } catch (err) { reportIssue('dataDir', err.message) }
  }
  if (!issues.size) recheck()
  function latest() {
    if (invalidSignature !== undefined) {
      requireValid((plainFile(env.file) ? digest(readFileSync(env.file)) : null) === invalidSignature, '固定入口已经变化，请重新启动。', 'ECONFLICT')
      return pointer
    }
    const current = readPointer(env)
    requireValid(digest(current.active) === digest(active), '生效的记忆库已变更，请重新启动。', 'ECONFLICT')
    pointer = current
    return pointer
  }
  function assertCurrent(body) {
    const doc = latest()
    requireValid(!closed && body.libraryId === (active?.libraryId ?? null) && body.storageRevision === doc.revision, '记忆库或存储修订已变化，请刷新后再试。', 'ECONFLICT')
  }
  function update(body) {
    return withControl(env, db => {
      assertCurrent(body)
      let pending = pointer.pending
      if (body.op === 'storage_cancel') {
        requireValid(pending, '没有可取消的变更。')
        pending = null
      } else if (body.op === 'storage_retry') {
        requireValid(pending?.error, '没有待重试的变更。')
        try {
          const check = inspectPlan(env, active, pending.target, pending.operation === 'move' && Boolean(release && !issues.has('dataDir')))
          requireValid(check.operations.includes(pending.operation) && check.attachToken === pending.attachToken, '目标库、操作或策略已经改变。')
        } catch (err) {
          requireValid(false, `${err.message} 请先处理原目标，或取消计划后重新选择位置。`)
        }
        pending = { ...pending, error: undefined, baseRevision: pointer.revision }
      } else {
        requireValid(body.op === 'storage_plan' && body.confirmed === true, '请先检查位置并明确确认。')
        requireValid(!pending && checks.has(body.token), '缺少有效检查结果或计划已改变，请重新检查。', 'ECONFLICT')
        const check = inspectPlan(env, active, body.target, Boolean(release && !issues.has('dataDir')))
        requireValid(check.token === body.token && check.operations.includes(body.operation), '目标状态已变化，请重新检查。', 'ECONFLICT')
        if (body.operation === 'create') requireValid(body.confirmEmpty === true, '请二次确认创建空库。')
        if (body.operation === 'attach') requireValid(body.confirmTools === true, '请明确确认目标库的工具白名单。')
        pending = { operation: body.operation, target: check.target, sourceLibraryId: active?.libraryId ?? null, baseRevision: pointer.revision, attachToken: check.attachToken }
      }
      const next = { ...pointer, revision: pointer.revision + 1, pending, lastResult: null }
      atomicJson(env.file, next)
      db.exec('PRAGMA user_version=1')
      invalidSignature = undefined
      checks.clear()
      pointer = next
    })
  }
  return {
    active, layout, profileKey, assertCurrent, assertAvailable, reportIssue, update, recheck,
    get healthy() { return Boolean(!closed && release && !issues.has('dataDir')) },
    snapshot() {
      try { latest() } catch (err) { reportIssue('dataDir', err.message) }
      if (this.healthy) {
        for (const k of KINDS) try { assertAvailable(k) } catch { /* recorded by component */ }
      }
      return { ...pointer, defaults, healthy: this.healthy, issues: [...issues.values()] }
    },
    check(body) {
      assertCurrent(body)
      const check = inspectPlan(env, active, body.target, this.healthy)
      if (checks.size >= 32) checks.delete(checks.values().next().value)
      checks.add(check.token)
      return check
    },
    close() { closed = true; release?.(); release = null },
  }
}
