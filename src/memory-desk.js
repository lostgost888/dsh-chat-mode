import { lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import { sanitizeFamilyId } from './family.js'
import { readFamilyPersona, resetFamilyPersona, saveFamilyPersona } from './persona.js'
import { familyPaths } from './storage.js'
import { resolveEffectiveTimeZone } from './timezone.js'

const OPERATIONS = new Set([
  'desk_family',
  'open_folder',
  'persona_get',
  'persona_save',
  'persona_reset',
  'archive_list',
  'archive_get',
  'archive_edit',
  'archive_delete',
  'card_get',
  'purge_card_history',
  'clear_overview',
  'rebuild_overview',
  'image_list',
  'image_read',
])
const DIRECTORY_KINDS = new Set(['dataDir', 'mediaDir', 'personaDir', 'wikiDir'])
const problem = (code, message) => Object.assign(new Error(message), { code })
const archiveImageId = a => a?.type === 'image' ? (a.ref?.attachmentId || a.attachmentId || a.id || '') : ''
function describeTurn(turn) {
  if (!turn) throw problem('ENOTFOUND', '这条归档已经不存在，请刷新列表。')
  return { ...turn, attachments: turn.attachments.map(a => archiveImageId(a) ? { ...a, imageId: archiveImageId(a) } : a) }
}

// A calendar page's cursor/offset is only valid for the effective zone that produced it.
// The expected zone is a precondition, never an input to effective zone resolution.
function deskPage(body, effectiveTimeZone) {
  const dated = [body.dateFrom, body.dateTo].some(value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value.trim()))
  const reset = dated && (body.before != null || body.expectedTimeZone != null) && body.expectedTimeZone !== effectiveTimeZone
  return { before: reset ? undefined : body.before, ...(reset ? { paginationReset: true } : {}) }
}

/** Local desktop action, not an agent tool. Opening a directory uses the default opener, not “reveal its parent”. */
async function openStoreFolder(layout, kind, family, getController) {
  const root = typeof layout === 'string' ? layout : layout.dataDir
  const path = family ? familyPaths(layout, family)[kind] : resolve(layout[kind] ?? root)
  try {
    layout.assertAvailable?.(kind, family)
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return { path, opened: false, message: '该生效目录尚未建立，或不是真实目录。' }
  } catch (err) {
    return { path, opened: false, message: `当前目录不可用：${err?.message ?? String(err)}` }
  }
  try {
    const controller = getController()
    if (typeof controller?.open !== 'function' || controller.canOpen?.() !== true) {
      return { path, opened: false, message: '当前宿主没有可用的文件管理器，可复制路径。' }
    }
    const result = await controller.open({ path }, AbortSignal.timeout(10000))
    if (result?.opened) return { path, opened: true }
  } catch { /* The shell may be remote or unable to open a directory. Keep the path available. */ }
  return { path, opened: false, message: '文件夹未能打开，可复制路径后在文件管理器中打开。' }
}

/** Adapter for the manager UI. No management operations are registered as conversation tools. */
export async function handleDeskRequest({ kb, media, rootCtx, getController, onPersonaUpdated }, body, options = {}) {
  if (!OPERATIONS.has(body.op)) return null
  const effectiveTimeZone = resolveEffectiveTimeZone({
    rootCtx,
    clientTimeZone: options?.clientTimeZone ?? body?.clientTimeZone,
  })
  const rootFolder = body.op === 'open_folder' && body.family === undefined
  const family = body.family
  const layout = kb.layout ?? kb.dataRoot
  if (!rootFolder && (typeof family !== 'string' || !family || sanitizeFamilyId(family) !== family)) throw problem('EBADOP', '请选择有效的模型家族。')
  switch (body.op) {
    case 'open_folder': {
      const { kind = 'dataDir' } = body
      if (Object.hasOwn(body, 'path')) throw problem('EBADOP', '仅支持打开记忆库目录，不接收自定义路径。')
      if (!DIRECTORY_KINDS.has(kind)) throw problem('EBADOP', '请选择有效的目录种类。')
      return openStoreFolder(layout, kind, family, getController)
    }
    case 'desk_family': {
      const paths = familyPaths(layout, family)
      let persona = null, personaError
      try { persona = readFamilyPersona(layout, family) } catch (err) { personaError = err?.message ?? String(err) }
      return {
        family,
        effectiveTimeZone,
        rootPath: resolve(kb.dataRoot),
        path: paths.dataDir,
        paths,
        persona,
        ...(personaError ? { personaError } : {}),
        overview: kb.getMeta(family, 'overview') || '',
        overviewCleared: kb.getMeta(family, 'overview_suppressed') === '1',
        cards: kb.listCards(family).map(({ content, ...summary }) => summary),
        deletedHistory: kb.listCardHistory(family, { eventType: 'delete', excludeActiveRestored: true, limit: 100 }).map(({ content, ...summary }) => summary),
      }
    }
    case 'persona_get':
      return { persona: readFamilyPersona(layout, family) }
    case 'persona_save': {
      const persona = saveFamilyPersona(layout, family, body.text, {
        expectedRevision: body.expectedRevision,
      })
      onPersonaUpdated?.(family, persona)
      return { persona }
    }
    case 'persona_reset': {
      const persona = resetFamilyPersona(layout, family, {
        expectedRevision: body.expectedRevision,
      })
      onPersonaUpdated?.(family, persona)
      return { persona }
    }
    case 'archive_list': {
      const { before, ...reset } = deskPage(body, effectiveTimeZone)
      const page = kb.listArchive(family, { ...body, before, timeZone: effectiveTimeZone })
      return { effectiveTimeZone, ...reset, nextBefore: page.nextBefore, items: page.items.map(turn => ({ ...describeTurn(turn), userText: turn.userText.slice(0, 240), assistantText: turn.assistantText.slice(0, 240) })) }
    }
    case 'archive_get': return { effectiveTimeZone, turn: describeTurn(kb.getArchiveTurn(family, body.turnId)) }
    case 'archive_edit': case 'archive_delete': {
      const patch = { expectedVersion: body.expectedVersion }
      if (body.op === 'archive_delete') patch.delete = true
      else {
        for (const field of ['userText', 'assistantText']) if (Object.hasOwn(body, field)) patch[field] = body[field]
        if (Object.hasOwn(body, 'removeImageId')) {
          const turn = kb.getArchiveTurn(family, body.turnId)
          if (!turn) throw problem('ENOTFOUND', '这条归档已经不存在。')
          if (typeof body.removeImageId !== 'string' || !body.removeImageId || !turn.attachments.some(a => archiveImageId(a) === body.removeImageId)) throw problem('ENOTFOUND', '这条归档没有所选图片。')
          patch.attachments = turn.attachments.filter(a => archiveImageId(a) !== body.removeImageId)
        }
        if (Object.keys(patch).length === 1) throw problem('EBADOP', '没有可保存的归档修改。')
      }
      const result = kb.changeArchiveTurn(family, body.turnId, patch)
      if (result.removedAttachments.length) await media.collect(family, result.removedAttachments)
      return { affectedCards: result.affectedCards, turn: result.turn ? describeTurn(result.turn) : null }
    }
    case 'card_get': {
      const card = kb.getCard(family, body.slug)
      if (!card) throw problem('ENOTFOUND', '这张卡片已经不存在，请刷新列表。')
      return { card }
    }
    case 'purge_card_history': return { deleted: kb.deleteHistory(family, body.historyId) }
    case 'clear_overview': case 'rebuild_overview': {
      const result = body.op === 'clear_overview' ? kb.clearOverview(family) : kb.rebuildOverview(family)
      return { overview: result.overview, overviewCleared: result.overviewSuppressed }
    }
    case 'image_list': {
      const { before, ...reset } = deskPage(body, effectiveTimeZone)
      const page = await media.list(family, { ...body, offset: before ?? 0, timeZone: effectiveTimeZone })
      const next = page.offset + page.images.length
      return { effectiveTimeZone, ...reset, items: page.images, nextBefore: page.images.length && next < page.total ? next : null, total: page.total, ...(page.warning ? { warning: page.warning } : {}) }
    }
    case 'image_read': {
      const item = await media.read(family, body.turnId, body.imageId, { thumbnail: body.thumbnail === true })
      if (!item?.data) throw problem('ENOTFOUND', body.thumbnail === true ? '缩略图不可用，可尝试打开原图。' : '原图不可用，或这条归档已移除它。')
      return { imageId: item.imageId, turnId: item.turnId, mediaType: item.mediaType, data: Buffer.from(item.data).toString('base64') }
    }
  }
}
