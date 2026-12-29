/**
 * Configuration normalization, sparse overrides persistence, single-source field
 * revisions, cross-process atomic file locking, and live disk/Cordis sync for
 * @lostgost/dsh-chat-mode.
 *
 * Persona text is stored exclusively in per-family
 * `<dataRoot>/<family>/persona.md` files (see `./persona.js`), NOT in `settings.json`.
 */

import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { dirname, join } from 'node:path'
import {
  DEFAULT_PERSONA_TEXT,
  MAX_PERSONA_BYTES,
  renderPersonaTemplate,
  resolveEffectivePersona,
} from './persona.js'
import { isForbiddenChatTool, isMnemonTool } from './tools.js'
import { WORKSPACE_SAVE_TOOL } from './workspace-save.js'

export {
  DEFAULT_PERSONA_TEXT,
  MAX_PERSONA_BYTES,
  renderPersonaTemplate,
  resolveEffectivePersona,
}

export const MAX_EXTRA_TOOLS = 64

export const DEFAULT_SETTINGS = Object.freeze({
  extraAllowedTools: Object.freeze([]),
  autoConsolidate: true,
  consolidateTurnThreshold: 10,
  consolidateIdleMinutes: 5,
  consolidatorRouteMode: 'self',
  consolidatorProvider: '',
  consolidatorModel: '',
  showSettingsNav: true,
  workspaceEnabled: true,
  digestMaxChars: 2200,
})

export const POLICY_KEYS = Object.freeze([
  'autoConsolidate',
  'consolidateTurnThreshold',
  'consolidateIdleMinutes',
  'consolidatorRouteMode',
  'consolidatorProvider',
  'consolidatorModel',
  'extraAllowedTools',
  'showSettingsNav',
  'workspaceEnabled',
  'digestMaxChars',
])

const POLICY_KEY_SET = new Set(POLICY_KEYS)
const ROUTE_KEYS = new Set(['consolidatorRouteMode', 'consolidatorProvider', 'consolidatorModel'])

const LOCK_TIMEOUT_MS = 5_000
const STALE_LOCK_MS = 15_000
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

function sleepSyncMs(ms) {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, Math.max(1, ms))
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      // Fallback busy wait only if SharedArrayBuffer is unavailable.
    }
  }
}

function clampInt(value, min, max, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

function unwrapVolatile(value) {
  if (value !== null && typeof value === 'object' && typeof value.get === 'function') {
    try {
      return value.get()
    } catch {
      return undefined
    }
  }
  return value
}

function sameJsonValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function readEffectiveFieldValue(settingsObj, fieldKey) {
  return settingsObj[fieldKey]
}

function isWorkspaceSaveTool(name) {
  return String(name ?? '').trim() === WORKSPACE_SAVE_TOOL
}

/**
 * Normalize raw policy settings (from Cordis config, JSON disk overrides, or API patch).
 * @param {any} raw
 * @param {{ strict?: boolean, validateFixedRoute?: boolean }} [options]
 */
export function normalizeSettings(raw = {}, options = {}) {
  const strict = options.strict === true
  const validateFixedRoute = options.validateFixedRoute ?? strict
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}

  const readField = key => unwrapVolatile(src[key])

  const extraAllowedTools = []
  const rawExtra = readField('extraAllowedTools')
  if (Array.isArray(rawExtra)) {
    if (strict) {
      const mnemonNames = rawExtra.filter(isMnemonTool).map(name => String(name).trim())
      if (mnemonNames.length > 0) {
        throw Object.assign(
          new Error(`对话模式禁止放行任何 mnemon_* 工具（包括只读工具）：${mnemonNames.join(', ')}。请移除这些名称后重试。`),
          { code: 'EBADOP' },
        )
      }
    }
    const seen = new Set()
    const rejected = []
    for (const item of rawExtra) {
      const name = String(item ?? '').trim()
      if (!name) continue
      if (isWorkspaceSaveTool(name)) {
        if (strict) {
          throw Object.assign(new Error(`${WORKSPACE_SAVE_TOOL} 由「工作目录与聊天留存」开关控制，不能加入额外白名单。`), { code: 'EBADOP' })
        }
        continue
      }
      if (!/^[\w.:-]{1,128}$/.test(name)) {
        if (strict) {
          throw Object.assign(new Error(`非法工具名格式: "${name}"`), { code: 'EBADOP' })
        }
        continue
      }
      if (isForbiddenChatTool(name)) {
        rejected.push(name)
        continue
      }
      if (seen.has(name) || extraAllowedTools.length >= MAX_EXTRA_TOOLS) continue
      seen.add(name)
      extraAllowedTools.push(name)
    }
    if (strict && rejected.length > 0) {
      throw Object.assign(
        new Error(`对话模式禁止放行已知高危终端、文件写改、跨会话协作或其他工程工具: ${rejected.join(', ')}`),
        { code: 'EBADOP' },
      )
    }
  }

  const rawAuto = readField('autoConsolidate')
  const autoConsolidate = typeof rawAuto === 'boolean' ? rawAuto : DEFAULT_SETTINGS.autoConsolidate

  const consolidateTurnThreshold = clampInt(
    readField('consolidateTurnThreshold'),
    1,
    200,
    DEFAULT_SETTINGS.consolidateTurnThreshold,
  )

  const consolidateIdleMinutes = clampInt(
    readField('consolidateIdleMinutes'),
    1,
    1440,
    DEFAULT_SETTINGS.consolidateIdleMinutes,
  )

  const rawRouteMode = readField('consolidatorRouteMode')
  const consolidatorRouteMode = rawRouteMode === 'fixed' ? 'fixed' : 'self'
  const consolidatorProvider = String(readField('consolidatorProvider') ?? '').trim().slice(0, 120)
  const consolidatorModel = String(readField('consolidatorModel') ?? '').trim().slice(0, 160)

  if (validateFixedRoute && consolidatorRouteMode === 'fixed' && (!consolidatorProvider || !consolidatorModel)) {
    throw Object.assign(
      new Error('指定固定整理模型时，必须同时填写完整的通道 provider 与模型 model（例如 deepseek 与 deepseek-chat）'),
      { code: 'EBADROUTE' },
    )
  }

  const rawShowNav = readField('showSettingsNav')
  const showSettingsNav = typeof rawShowNav === 'boolean' ? rawShowNav : DEFAULT_SETTINGS.showSettingsNav

  const rawWorkspaceEnabled = readField('workspaceEnabled')
  if (strict && rawWorkspaceEnabled !== undefined && typeof rawWorkspaceEnabled !== 'boolean') {
    throw Object.assign(new Error('工作目录与聊天留存（workspaceEnabled）必须是布尔值。'), { code: 'EBADOP' })
  }
  const workspaceEnabled = rawWorkspaceEnabled === undefined ? DEFAULT_SETTINGS.workspaceEnabled : rawWorkspaceEnabled === true

  const digestMaxChars = clampInt(
    readField('digestMaxChars'),
    400,
    6000,
    DEFAULT_SETTINGS.digestMaxChars,
  )

  return Object.freeze({
    extraAllowedTools: Object.freeze(extraAllowedTools),
    autoConsolidate,
    consolidateTurnThreshold,
    consolidateIdleMinutes,
    consolidatorRouteMode,
    consolidatorProvider,
    consolidatorModel,
    showSettingsNav,
    workspaceEnabled,
    digestMaxChars,
  })
}

/**
 * Sparse, field-revisioned policy & tool-allowlist settings store:
 *   1. Single authoritative revision counter per policy field (`fieldRevisions`), with
 *      `toolsRevision` strictly unified with `fieldRevisions.extraAllowedTools`.
 *   2. No-op saves (unchanged effective value) NEVER bump a field's revision.
 *   3. Cross-process exclusive lockfile (`settings.lock` via O_CREAT|O_EXCL) wraps the entire
 *      `reload -> validate -> write tmp -> rename` critical section.
 *   4. Sparse persistence (`_overrides`) keeps untouched fields following live Cordis config.
 */
export class SettingsStore {
  constructor(dataRoot, initialCordisConfig = {}, options = {}) {
    this.storage = options.storage
    this.dataRoot = dataRoot
    this.filePath = join(dataRoot, 'settings.json')
    this.lockPath = join(dataRoot, 'settings.lock')
    this.watchDisk = options?.watchDisk === true
    this.diskWatcher = null
    this.disposed = false
    this.cordisConfig = initialCordisConfig
    this.revision = 1
    /** @type {Record<string, number>} */
    this.fieldRevisions = { extraAllowedTools: 1 }
    /** @type {Record<string, any>} */
    this.diskOverrides = {}
    this.hasDiskOverride = false
    this.lastDiskSig = ''
    this.cached = this.storage && !this.storage.healthy ? DEFAULT_SETTINGS : this.reloadFromDiskAndCordis()
    this.listeners = new Set()
    if (this.watchDisk) {
      this.ensureDiskWatcher()
    }
  }

  get toolsRevision() {
    return this.getFieldRevision('extraAllowedTools')
  }

  getDiskFileSignature() {
    try {
      const st = statSync(this.filePath, { bigint: true })
      return `${st.ino}:${st.size}:${st.mtimeNs}:${st.birthtimeNs}`
    } catch {
      return ''
    }
  }

  ensureDiskWatcher() {
    if (!this.watchDisk || this.disposed || this.diskWatcher || (this.storage && !this.storage.healthy)) return
    try {
      if (this.storage) this.storage.assertAvailable()
      else mkdirSync(this.dataRoot, { recursive: true })
      const watcher = watch(this.dataRoot, (_eventType, filename) => {
        if (this.disposed) return
        if (filename && String(filename) !== 'settings.json') return
        try {
          this.syncFromDiskIfChanged()
        } catch {
          // Ignore transient read errors during concurrent atomic rename.
        }
      })
      watcher.on?.('error', () => {
        try { watcher.close() } catch { /* ignore */ }
        if (this.diskWatcher === watcher) this.diskWatcher = null
      })
      watcher.unref?.()
      this.diskWatcher = watcher
    } catch {
      // Directory watch is optional; synchronous sync hooks remain authoritative.
    }
  }

  dispose() {
    this.disposed = true
    if (this.diskWatcher) {
      const w = this.diskWatcher
      this.diskWatcher = null
      try {
        w.close()
      } catch {
        // Ignore close errors during teardown.
      }
    }
  }

  syncFromDiskIfChanged() {
    this.storage?.assertAvailable()
    const sig = this.getDiskFileSignature()
    if (sig !== this.lastDiskSig) {
      const prevEffective = this.cached
      const prevRevision = this.revision
      const prevFieldRevs = JSON.stringify(this.fieldRevisions)
      const nextEffective = this.reloadFromDiskAndCordis()
      this.cached = nextEffective
      if (
        !sameJsonValue(prevEffective, nextEffective)
        || this.revision !== prevRevision
        || JSON.stringify(this.fieldRevisions) !== prevFieldRevs
      ) {
        this.emit()
      }
    }
    return this.cached
  }

  withDiskLock(fn) {
    if (this.storage) this.storage.assertAvailable()
    else mkdirSync(dirname(this.filePath), { recursive: true })
    const deadline = Date.now() + LOCK_TIMEOUT_MS
    let acquired = false

    while (!acquired) {
      try {
        const fd = openSync(this.lockPath, 'wx')
        try {
          writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }))
        } finally {
          closeSync(fd)
        }
        acquired = true
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err
        try {
          const st = statSync(this.lockPath)
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            try { unlinkSync(this.lockPath) } catch { /* raced with another cleaner */ }
            continue
          }
        } catch {
          continue
        }
        if (Date.now() >= deadline) {
          throw Object.assign(
            new Error('配置文件正被另一个进程写入且等待锁超时，请稍后重试'),
            { code: 'ECONFLICT' },
          )
        }
        sleepSyncMs(12 + Math.floor(Math.random() * 16))
      }
    }

    try {
      return fn()
    } finally {
      try {
        unlinkSync(this.lockPath)
      } catch {
        // Ignore unlock cleanup errors.
      }
    }
  }

  readDiskState() {
    let raw = null
    // Writers publish by rename. Never cache old bytes under the next file's signature.
    for (let attempt = 0; ; attempt++) {
      const before = this.getDiskFileSignature()
      raw = null
      try {
        if (existsSync(this.filePath)) {
          const parsed = JSON.parse(readFileSync(this.filePath, 'utf8'))
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed
        }
      } catch { /* missing or invalid policy is handled below */ }
      if (before === this.getDiskFileSignature()) {
        this.lastDiskSig = before
        break
      }
      if (attempt >= 2) throw new Error('工具策略正在被并发替换，请重新发起请求。')
    }

    if (this.storage && (!raw?._overrides || typeof raw._overrides !== 'object' || Array.isArray(raw._overrides))) {
      this.storage.reportIssue('dataDir', '库策略文件损坏或丢失，请修复后重新检测。')
      this.storage.assertAvailable()
    }
    if (!raw) {
      this.hasDiskOverride = false
      this.diskOverrides = {}
      return
    }

    this.hasDiskOverride = true
    if (Number.isInteger(raw._revision) && raw._revision >= 1) {
      this.revision = Math.max(this.revision, raw._revision)
    }

    if (raw._fieldRevisions && typeof raw._fieldRevisions === 'object' && !Array.isArray(raw._fieldRevisions)) {
      for (const [k, v] of Object.entries(raw._fieldRevisions)) {
        if (POLICY_KEY_SET.has(k) && Number.isInteger(v) && v >= 1) {
          this.fieldRevisions[k] = Math.max(this.fieldRevisions[k] ?? 1, v)
        }
      }
    }

    const sourceOverrides = (raw._overrides && typeof raw._overrides === 'object' && !Array.isArray(raw._overrides))
      ? raw._overrides
      : {}
    const filteredOverrides = {}
    for (const [k, v] of Object.entries(sourceOverrides)) {
      if (POLICY_KEY_SET.has(k)) {
        filteredOverrides[k] = v
      }
    }
    this.diskOverrides = filteredOverrides
  }

  computeMergedSettings() {
    const base = normalizeSettings(this.cordisConfig, { strict: false, validateFixedRoute: false })
    if (!this.hasDiskOverride || Object.keys(this.diskOverrides).length === 0) return base

    const mergedRaw = {
      ...base,
      ...this.diskOverrides,
    }
    return normalizeSettings(mergedRaw, { strict: false, validateFixedRoute: false })
  }

  reloadFromDiskAndCordis() {
    this.readDiskState()
    return this.computeMergedSettings()
  }

  get() {
    return this.cached
  }

  getFieldRevision(fieldKey) {
    return this.fieldRevisions[fieldKey] ?? 1
  }

  getMeta() {
    const fieldRevisionsSnapshot = {}
    for (const k of POLICY_KEYS) {
      fieldRevisionsSnapshot[k] = this.getFieldRevision(k)
    }
    return {
      revision: this.revision,
      toolsRevision: this.toolsRevision,
      fieldRevisions: fieldRevisionsSnapshot,
      hasDiskOverride: this.hasDiskOverride,
      overriddenKeys: Object.keys(this.diskOverrides),
    }
  }

  updateFromCordis(nextCordisConfig) {
    const prevEffective = this.reloadFromDiskAndCordis()
    this.cordisConfig = nextCordisConfig ?? {}
    const nextEffective = this.computeMergedSettings()

    const changedKeys = POLICY_KEYS.filter(fk => (
      !sameJsonValue(readEffectiveFieldValue(prevEffective, fk), readEffectiveFieldValue(nextEffective, fk))
    ))
    if (changedKeys.length > 0) {
      this.revision += 1
      for (const fk of changedKeys) {
        this.fieldRevisions[fk] = (this.fieldRevisions[fk] ?? 1) + 1
      }
    }

    this.cached = nextEffective
    this.emit()
  }

  commitDiskOverridesLocked(nextOverrides, candidateFieldKeys, validateRoute) {
    const prevEffective = this.cached
    const base = normalizeSettings(this.cordisConfig, { strict: false, validateFixedRoute: false })

    const candidateRaw = {
      ...base,
      ...nextOverrides,
    }

    if (!candidateFieldKeys.includes('extraAllowedTools') && Array.isArray(candidateRaw.extraAllowedTools)) {
      candidateRaw.extraAllowedTools = candidateRaw.extraAllowedTools.filter(name => !isForbiddenChatTool(name) && !isWorkspaceSaveTool(name))
    }

    const normalized = normalizeSettings(candidateRaw, {
      strict: true,
      validateFixedRoute: validateRoute,
    })

    const uniqueKeys = [...new Set(candidateFieldKeys)]
    const actuallyChangedKeys = uniqueKeys.filter(fk => (
      !sameJsonValue(readEffectiveFieldValue(prevEffective, fk), readEffectiveFieldValue(normalized, fk))
    ))

    const overridesChanged = !sameJsonValue(this.diskOverrides, nextOverrides)
    if (actuallyChangedKeys.length === 0 && !overridesChanged) {
      return normalized
    }

    if (actuallyChangedKeys.length > 0) {
      this.revision += 1
      for (const fk of actuallyChangedKeys) {
        this.fieldRevisions[fk] = (this.fieldRevisions[fk] ?? 1) + 1
      }
    }

    this.diskOverrides = nextOverrides
    this.hasDiskOverride = true

    const diskPayload = {
      _revision: this.revision,
      _fieldRevisions: { ...this.fieldRevisions },
      _overrides: nextOverrides,
    }

    if (this.storage) this.storage.assertAvailable()
    else mkdirSync(dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    writeFileSync(tmp, JSON.stringify(diskPayload, null, 2) + '\n', 'utf8')

    let renamed = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmp, this.filePath)
        renamed = true
        break
      } catch (err) {
        if ((err?.code === 'EPERM' || err?.code === 'EBUSY') && attempt < 4) {
          sleepSyncMs(15 * (attempt + 1))
          continue
        }
        try { unlinkSync(tmp) } catch { /* ignore */ }
        throw err
      }
    }
    if (!renamed) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
      throw new Error('写入配置文件失败')
    }

    this.lastDiskSig = this.getDiskFileSignature()
    this.cached = normalized
    this.emit()
    return normalized
  }

  /**
   * Fine-grained policy & allowlist update with single-source per-field conflict detection.
   * Serialized cross-process via `withDiskLock`.
   */
  savePolicyPatch(patch = {}, options = {}) {
    return this.withDiskLock(() => {
      this.cached = this.reloadFromDiskAndCordis()
      const prev = this.cached
      const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
      const baseRevs = options.baseFieldRevisions && typeof options.baseFieldRevisions === 'object'
        ? options.baseFieldRevisions
        : {}
      const explicitDirtySet = Array.isArray(options.dirtyFields)
        ? new Set(options.dirtyFields.map(String))
        : null

      const effectivePatch = {}
      const candidateKeys = []

      for (const [k, v] of Object.entries(src)) {
        if (!POLICY_KEY_SET.has(k)) continue
        if (k === 'extraAllowedTools' && options.extraToolsEdited === false) continue
        if (explicitDirtySet && !explicitDirtySet.has(k)) continue

        const currentFieldRev = this.getFieldRevision(k)
        let expectedFieldRev = Number.isInteger(baseRevs[k]) ? baseRevs[k] : undefined

        if (
          k === 'extraAllowedTools'
          && expectedFieldRev === undefined
          && Number.isInteger(options.expectedToolsRevision)
        ) {
          expectedFieldRev = options.expectedToolsRevision
        }

        if (expectedFieldRev !== undefined && expectedFieldRev !== currentFieldRev) {
          if (explicitDirtySet || (k === 'extraAllowedTools' && options.extraToolsEdited === true)) {
            throw Object.assign(
              new Error(`配置项 "${k}" 已在其他窗口更新，请先点击「刷新状态」同步最新版本后再修改`),
              { code: 'ECONFLICT' },
            )
          }
          continue
        }

        if (!explicitDirtySet && expectedFieldRev === undefined && currentFieldRev > 1) {
          const otherKeysChanged = Object.entries(src).some(
            ([ok, ov]) => ok !== k && POLICY_KEY_SET.has(ok) && !sameJsonValue(ov, prev[ok]) && !sameJsonValue(ov, DEFAULT_SETTINGS[ok]),
          )
          if (otherKeysChanged && sameJsonValue(v, DEFAULT_SETTINGS[k]) && !sameJsonValue(prev[k], DEFAULT_SETTINGS[k])) {
            continue
          }
        }

        effectivePatch[k] = v
        candidateKeys.push(k)
      }

      if (candidateKeys.length === 0) {
        return this.cached
      }

      const nextOverrides = {
        ...this.diskOverrides,
        ...effectivePatch,
      }
      const routeTouched = Object.keys(effectivePatch).some(k => ROUTE_KEYS.has(k))
      return this.commitDiskOverridesLocked(nextOverrides, candidateKeys, routeTouched)
    })
  }

  /**
   * Generic policy patch helper with optimistic concurrency support.
   * Serialized cross-process via `withDiskLock`.
   */
  savePatch(patch = {}, options = {}) {
    return this.withDiskLock(() => {
      this.cached = this.reloadFromDiskAndCordis()
      const src = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {}
      if (Number.isInteger(options.expectedRevision) && options.expectedRevision !== this.revision) {
        throw Object.assign(
          new Error('配置已被其他窗口修改，请刷新后再试'),
          { code: 'ECONFLICT' },
        )
      }

      const nextOverrides = { ...this.diskOverrides }
      const touched = []

      for (const [k, v] of Object.entries(src)) {
        if (POLICY_KEY_SET.has(k)) {
          nextOverrides[k] = v
          touched.push(k)
        }
      }

      const routeTouched = Object.keys(src).some(k => ROUTE_KEYS.has(k))
      return this.commitDiskOverridesLocked(nextOverrides, touched, routeTouched)
    })
  }

  subscribe(listener) {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  emit() {
    for (const listener of [...this.listeners]) {
      try {
        listener(this.cached)
      } catch {
        // Listener errors must not break persistence.
      }
    }
  }
}
