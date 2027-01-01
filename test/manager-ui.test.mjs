import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.apply = apply', `exports.apply = apply
    exports.fixture = { storageScope, deskStore, deskInvalidate, getDeskRevision, updateDeskView, setDeskFamily, setDeskDraft,
      useDeskRead, DeskSettingsEntry, DeskPersona, DeskRecords, DeskTurn, DeskCard, DeskFolder, DeskConfirm, DeskImage, DeskPagination, DeskFilters,
      DeskView, BoundDeskView, StorageSettings, StorageCheckPreview, StoragePaths, StorageHealth, ChatModeSettingsPanel }`)

const paths = (dataDir = 'X:/记忆主目录', extra = {}) => ({ dataDir, mediaDir: null, personaDir: null, wikiDir: null, ...extra })
const profileStorage = (extra = {}) => ({ revision: 7, active: { ...paths(), libraryId: 'lib-a' }, defaults: paths('X:/默认目录'),
  pending: null, healthy: true, issues: [], canBrowse: false, ...extra })
const responseState = (storage = profileStorage(), extra = {}) => ({ ok: true, storage, settings: { extraAllowedTools: ['original_tool'] },
  settingsMeta: { revision: 1 }, families: [{ family: 'grok', label: 'Grok' }], ...extra })
const token = { libraryId: 'lib-a', storageRevision: 7 }

function fixture(respond = request => request.op === 'state' ? responseState() : { ok: true }) {
  let factory
  let current
  const requests = []
  const urls = []
  const copied = []
  const api = runInNewContext(source, {
    window: { __ModuleLoader__: { load(spec) { assert.equal(spec.id, '@lostgost/dsh-chat-mode'); factory = spec.factory } } },
    navigator: { clipboard: { async writeText(path) { copied.push(path) } } },
    async fetch(url, options) {
      urls.push(url)
      const request = JSON.parse(options.body)
      requests.push(request)
      const data = await respond(request)
      return { status: data.status || 200, ok: data.ok !== false, text: async () => JSON.stringify(data) }
    },
  })
  const React = {
    createElement(type, props, ...children) { return { type, props: props || {}, children: children.flat(Infinity) } },
    Fragment: Symbol('fragment'),
    useSyncExternalStore(_subscribe, get) { return get() },
    useMemo(factory) { return factory() },
    useState(init) {
      const index = current.cursor++
      const hook = current
      if (!(index in hook.state)) hook.state[index] = typeof init === 'function' ? init() : init
      return [hook.state[index], value => { hook.state[index] = typeof value === 'function' ? value(hook.state[index]) : value }]
    },
    useEffect(effect, deps) {
      const hook = current
      const index = hook.cursor++
      const previous = hook.effects[index]
      if (!previous || deps.some((dep, i) => dep !== previous.deps[i])) {
        hook.commit.push(() => {
          previous?.cleanup?.()
          hook.effects[index] = { deps, cleanup: effect() }
        })
      }
    },
    useRef(value) {
      const index = current.cursor++
      return current.state[index] ||= { current: value }
    },
  }
  assert.equal(api, undefined)
  const plugin = factory(name => { assert.equal(name, 'react'); return React })
  function mount(Component) {
    const hook = { cursor: 0, state: [], effects: [], commit: [] }
    return props => {
      current = hook
      hook.cursor = 0
      hook.commit = []
      const result = Component(props)
      hook.commit.forEach(commit => commit())
      return result
    }
  }
  const exported = plugin.fixture
  const scope = exported.storageScope(profileStorage())
  const desk = exported.deskStore(scope)
  return { ...exported, plugin, scope, requests, urls, copied, mount, getDesk: desk.get, deskSet: desk.set,
    setDeskFamily: (...args) => exported.setDeskFamily(scope, ...args),
    updateDeskView: (...args) => exported.updateDeskView(scope, ...args),
    setDeskDraft: (...args) => exported.setDeskDraft(scope, ...args) }
}

function nodes(node, result = []) {
  if (node && typeof node === 'object' && node.children) {
    result.push(node)
    node.children.forEach(child => nodes(child, result))
  }
  return result
}

function button(node, label) {
  return nodes(node).find(el => el.type === 'button' && el.children.join('') === label)
}
async function flush() { await new Promise(resolve => setImmediate(resolve)) }

function confirmAction(f, element) {
  const mount = f.mount(f.DeskConfirm)
  button(mount(element.props), element.props.label).props.onClick()
  button(mount(element.props), '确认' + element.props.label).props.onClick()
}

test('管理台注册一级正文和右栏导航，并调用宿主浮动/停靠接口', () => {
  const f = fixture()
  const registered = new Map()
  const calls = []
  const cleanups = []
  let guide
  const locale = { getSnapshot: () => ({ active: 'en' }) }
  const ctx = {
    get locale() {
      assert.ok(f.plugin.inject.includes('locale'), 'cannot get property "locale" without inject')
      return locale
    },
    slots: {
      entries: () => [{ id: 'chat-mode' }],
      inject(_name, register) { return register() },
      register(opts, component) {
        const key = `${opts.name}/${opts.key || opts.id || ''}`
        registered.set(key, { opts, component })
        return () => registered.delete(key)
      },
    },
    layout: { selectPanel(id) { calls.push(['select', id]) } },
    sidebarRightTabs: { register(def) { guide = def; return () => { guide = null } } },
    sidebarRight: { float(id) { calls.push(['float', id]) }, dock(id) { calls.push(['dock', id]) } },
    inject(_deps, apply) { cleanups.push(apply(ctx)) },
  }
  f.plugin.apply(ctx)
  assert.equal(f.plugin.name, 'dsh-chat-mode-client')
  assert.equal(registered.get('sidebar.panellist/local-chat-kb-desk').opts.label, '记忆库')
  assert.equal(registered.get('settings.section/local-chat-kb-settings').opts.label(), 'Chat (Local Memory)')
  assert.ok(registered.has('plugins.bundle.config/@lostgost/dsh-chat-mode'))
  const main = registered.get('main/local-chat-kb-desk').component()
  assert.equal(main.props.layout, 'main')
  assert.equal(main.props.locale, locale)
  assert.equal(guide.kind, 'local-chat-kb-desk')
  assert.equal(guide.title('sidebar://local-chat-kb-desk'), '记忆库')
  assert.equal(guide.guide[0].title(), '记忆库')
  const sidebar = registered.get('sidebar.right.pane.tab/local-chat-kb-desk').component
  const base = { sessionId: 'session-a', useProjection(name) { assert.equal(name, 'modelSelection'); return { next: { provider: 'xai', model: 'grok' } } } }
  f.setDeskFamily('grok')
  f.updateDeskView('grok', 'archive', { input: { query: '草稿搜索' }, selected: 7 })
  f.setDeskDraft('grok:turn:7', { base: '7:v1', fields: { userText: '未保存' } })
  const docked = sidebar({ ...base, useTabInfo: () => ({ panel: { id: 'dock-1', isFloating: false }, tab: { id: 'native-tab', visible: true } }) })
  assert.equal(docked.type, main.type)
  assert.equal(docked.props.locale, locale)
  assert.equal(docked.props.activeRoute.sessionId, 'session-a')
  docked.props.windowAction()
  const floating = sidebar({ ...base, useTabInfo: () => ({ panel: { id: 'float-1', isFloating: true }, tab: { id: 'native-tab', visible: true } }) })
  assert.equal(floating.type, main.type)
  assert.equal(floating.props.locale, locale)
  assert.equal(floating.props.layout, 'float')
  floating.props.windowAction()
  const settings = f.mount(f.DeskSettingsEntry)({ scope: f.scope, close() { calls.push(['close-settings']) } })
  assert.equal(f.getDesk().tab, 'persona')
  f.deskSet({ tab: 'archive' })
  button(settings, '打开记忆库管理台').props.onClick()
  assert.equal(f.getDesk().tab, 'archive')
  button(settings, '编辑家族人设').props.onClick()
  assert.equal(f.getDesk().tab, 'persona')
  assert.deepEqual(calls, [['float', 'native-tab'], ['dock', 'float-1'], ['select', 'local-chat-kb-desk'], ['close-settings'], ['select', 'local-chat-kb-desk'], ['close-settings']])
  assert.equal(f.getDesk().views['grok:archive'].selected, 7)
  assert.equal(f.getDesk().views['grok:archive'].input.query, '草稿搜索')
  assert.equal(f.getDesk().drafts['grok:turn:7'].fields.userText, '未保存')
  cleanups.reverse().forEach(dispose => dispose())
  assert.equal(guide, null)
  assert.equal(registered.has('sidebar.right.pane.tab/local-chat-kb-desk'), false)
})

test('迟到的列表读取不能覆盖新筛选；突变失效后旧详情也不再显示', async () => {
  let finishFirst, finishDetail
  const f = fixture(request => request.query === '旧查询' ? new Promise(resolve => { finishFirst = resolve }) :
    request.op === 'archive_get' ? new Promise(resolve => { finishDetail = resolve }) : { ok: true, items: [request.query] })
  const list = f.mount(request => f.useDeskRead(request, true, f.getDeskRevision(), f.scope))
  const oldReq = { op: 'archive_list', family: 'grok', query: '旧查询' }
  const newReq = { ...oldReq, query: '新查询' }
  assert.equal(list(oldReq).pending, true)
  assert.equal(list(newReq).pending, true)
  await flush()
  assert.equal(list(newReq).data.items[0], '新查询')
  finishFirst({ ok: true, items: ['旧结果'] })
  await flush()
  assert.equal(list(newReq).data.items[0], '新查询')
  const read = f.mount(request => f.useDeskRead(request, true, f.getDeskRevision(), f.scope))
  const detailReq = { op: 'archive_get', family: 'grok', turnId: 7 }
  assert.equal(read(detailReq).pending, true)
  const late = finishDetail
  f.deskInvalidate()
  late({ ok: true, turn: { id: 7, contentVersion: 1 } })
  await flush()
  assert.equal(read(detailReq).data, undefined)
  finishDetail({ ok: true, turn: { id: 7, contentVersion: 2 } })
  await flush()
  assert.equal(read(detailReq).data.turn.contentVersion, 2)
})

for (const [tab, op, cursor] of [['archive', 'archive_list', 2], ['images', 'image_list', 16]]) {
  test(`R2-05: ${tab} switches back to page one across mounts and ignores late old-zone pages`, async () => {
    let finishOldPage
    let zone = 'Asia/Tokyo'
    const row = name => tab === 'archive' ? { id: 25, sessionTitle: name } : { turnId: 25, imageId: 'image', name }
    const f = fixture(request => {
      if (request.op !== op) return { ok: true }
      const page = { ok: true, effectiveTimeZone: zone, items: [row(zone)], nextBefore: cursor }
      if (request.before != null && zone === 'Asia/Tokyo') return new Promise(resolve => { finishOldPage = () => resolve(page) })
      if (request.expectedTimeZone && request.expectedTimeZone !== zone) page.paginationReset = true
      return page
    })
    const filters = { query: '保留', sessionId: 's', dateFrom: '2026-12-30', dateTo: '' }
    f.updateDeskView('grok', tab, { filters, input: { ...filters, query: '未提交' } })
    const locale = { getSnapshot: () => ({ active: tab === 'images' ? 'en-US' : 'zh' }) }
    const window = layout => {
      const mount = f.mount(f.DeskRecords)
      return () => mount({ family: 'grok', tab, state: f.getDesk(), layout, summary: {}, generation: f.getDeskRevision(), locale })
    }
    const main = window('main'), float = window('float')
    const listItem = tree => nodes(tree).find(el => el.props.className === 'dcm-desk-item')
    const pagination = tree => {
      const nav = nodes(tree).find(el => el.type === f.DeskPagination)
      return nav && f.DeskPagination(nav.props)
    }
    const getView = () => f.getDesk().views['grok:' + tab]
    const notice = tree => nodes(tree).find(el => el.props.role === 'status' && el.children.includes(tab === 'images'
      ? 'The time zone changed. You’re back on page 1.' : '时区已更改，已返回第一页。'))
    const mountFilters = f.mount(f.DeskFilters)
    const filterForm = tree => mountFilters(nodes(tree).find(el => el.type === f.DeskFilters).props)
    main(); float(); await flush()
    listItem(main()).props.onClick()
    assert.ok(getView().selected)
    const oldNext = button(pagination(main()), '下一页').props.onClick
    oldNext()
    main()
    assert.equal(f.requests.filter(r => r.op === op).at(-1).before, cursor)
    assert.equal(f.requests.filter(r => r.op === op).at(-1).expectedTimeZone, 'Asia/Tokyo')

    zone = 'Asia/Shanghai'
    float(); await flush()
    const resetting = float()
    assert.equal(listItem(resetting), undefined)
    assert.equal(resetting.props['data-detail'], false)
    assert.equal(getView().before, null)
    assert.equal(getView().stack.length, 0)
    assert.equal(getView().selected, null)
    assert.equal(getView().filters.query, '保留')
    assert.equal(getView().input.query, '未提交')

    oldNext()
    assert.equal(getView().before, null)
    assert.equal(listItem(main()), undefined)
    assert.equal(listItem(float()), undefined)
    assert.equal(notice(float()), undefined, 'not yet back on page 1 while the replacement read is pending')
    await flush()
    assert.deepEqual(f.requests.filter(r => r.op === op).at(-1), {
      ...token, op, family: 'grok', query: '保留', sessionId: 's', dateFrom: '2026-12-30', limit: tab === 'archive' ? 24 : 16,
    })
    assert.ok(listItem(float()).children.some(child => child?.children?.some(text => /Shanghai/.test(text))))
    assert.ok(notice(float()))
    finishOldPage()
    await flush()
    assert.ok(listItem(main()).children.some(child => child?.children?.some(text => /Shanghai/.test(text))))
    assert.ok(notice(main()))
    assert.equal(button(pagination(main()), '上一页').props.disabled, true)
    assert.equal(getView().before, null)

    if (tab === 'archive') {
      button(pagination(main()), '下一页').props.onClick()
      main(); await flush()
      assert.equal(notice(main()), undefined, 'pagination clears the notice')
      button(pagination(main()), '上一页').props.onClick()
    } else {
      filterForm(main()).props.onSubmit({ preventDefault() {} })
      main(); await flush()
      assert.equal(notice(main()), undefined, 'a new search clears the notice')
    }

    // A selection made on page one has no cursor; refreshing under a new zone still clears it.
    main(); await flush()
    listItem(main()).props.onClick()
    assert.ok(getView().selected)
    zone = 'Asia/Tokyo'
    f.deskInvalidate()
    main(); await flush(); main()
    assert.equal(getView().selected, null)
    assert.equal(getView().before, null)
    main(); await flush()
    assert.ok(notice(main()))
    button(filterForm(main()), '清除筛选').props.onClick()
    main(); await flush()
    assert.equal(notice(main()), undefined, 'clearing filters clears the notice')
  })
}

test('R2-05: undated pagination leaves the cursor and selection unchanged on a zone switch', async () => {
  let zone = 'Asia/Tokyo'
  const f = fixture(request => ({ ok: true, effectiveTimeZone: zone, items: [], nextBefore: request.before == null ? 2 : null }))
  const mount = f.mount(f.DeskRecords)
  const render = () => mount({ family: 'grok', tab: 'archive', state: f.getDesk(), layout: 'main', summary: {}, generation: f.getDeskRevision() })
  f.updateDeskView('grok', 'archive', { selected: 25 })
  render(); await flush()
  const nav = nodes(render()).find(el => el.type === f.DeskPagination)
  zone = 'Asia/Shanghai'
  button(f.DeskPagination(nav.props), '下一页').props.onClick()
  render(); await flush()
  assert.equal(f.requests.at(-1).before, 2)
  assert.equal(f.requests.at(-1).expectedTimeZone, undefined)
  const tree = render()
  assert.equal(tree.props['data-detail'], true)
  assert.equal(f.getDesk().views['grok:archive'].stack.length, 1)
  assert.equal(nodes(tree).some(el => el.children.includes('时区已更改，已返回第一页。')), false)
})

test('共享草稿不会被其他入口刷新重设版本；删除整轮需要确认并携带版本', async () => {
  const f = fixture()
  const turn = { id: 7, contentVersion: 1, userText: '旧话', assistantText: '原样', affectedCards: 2,
    attachments: [{ type: 'file', name: '备注.pdf' }, { type: 'image', imageId: 'image-1', name: '图 A' }, { type: 'image', name: '旧图' }] }
  const left = f.mount(f.DeskTurn)
  const right = f.mount(f.DeskTurn)
  const props = (data = turn) => ({ family: 'grok', turn: data, state: f.getDesk(), view: { filters: {} } })
  const fields = tree => nodes(tree).filter(n => n.type === 'textarea')
  button(left(props()), '编辑全文').props.onClick()
  fields(left(props()))[0].props.onChange({ target: { value: '我的草稿' } })
  assert.equal(fields(right(props()))[0].props.value, '我的草稿')
  const newer = { ...turn, contentVersion: 2, userText: '另一窗口已保存' }
  const stale = right(props(newer))
  assert.equal(button(stale, '保存修改').props.disabled, true)
  assert.equal(fields(stale)[0].props.value, '我的草稿')
  assert.equal(f.getDesk().drafts['grok:turn:7'].base, '7:v1')
  button(stale, '放弃草稿，查看最新版').props.onClick()
  const clean = right(props(newer))
  assert.equal(fields(clean)[0].props.value, '另一窗口已保存')
  const remove = nodes(clean).find(n => n.type === f.DeskConfirm && n.props.label === '删除整轮')
  assert.match(remove.props.explanation, /2 个图片关联；受影响卡片 2 张/)
  assert.equal(nodes(clean).some(n => n.children.includes('备注.pdf')), false)
  assert.equal(nodes(clean).some(n => n.children.includes('原图不可用：缺少图片标识。')), true)
  assert.equal(f.requests.length, 0)
  confirmAction(f, remove)
  await flush()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'archive_delete', family: 'grok', turnId: 7, expectedVersion: 2 })
})

test('忘记仅删除所选一侧的指定区间；不同版本卡片拒绝旧草稿', async () => {
  const f = fixture()
  const turn = { id: 7, contentVersion: 4, userText: '青柠·青柠·保留', assistantText: '青柠仍在另一侧', attachments: [] }
  const mountTurn = f.mount(f.DeskTurn)
  const props = { family: 'grok', turn, state: f.getDesk(), view: { filters: {} } }
  nodes(mountTurn(props)).filter(n => n.type === 'textarea')[0].props.onSelect({ currentTarget: { selectionStart: 3, selectionEnd: 5 } })
  const span = nodes(mountTurn(props)).find(n => n.type === f.DeskConfirm && n.props.label === '忘记这段')
  confirmAction(f, span)
  await flush()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'archive_edit', family: 'grok', turnId: 7, expectedVersion: 4, userText: '青柠··保留' })
  const mountCard = f.mount(f.DeskCard)
  const card = { slug: 'one', cardUid: 13, revision: 2, title: '标题', summary: '', content: '正文' }
  const render = value => mountCard({ family: 'grok', card: value, state: f.getDesk() })
  button(render(card), '编辑全文').props.onClick()
  nodes(render(card)).find(n => n.type === 'input').props.onChange({ target: { value: '新标题' } })
  assert.equal(button(render({ ...card, cardUid: 14 }), '保存修改').props.disabled, true)
  button(render(card), '保存修改').props.onClick()
  await flush()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'upsert_card', family: 'grok', expectedCardUid: 13, expectedRevision: 2, card: { slug: 'one', title: '新标题', summary: '', content: '正文' } })
})

test('图库按关键词、会话和日期分页，原图仅在打开指定条目后读取', async () => {
  const image = { turnId: 10, imageId: 'selected-image', name: '例会照片', mediaType: 'image/png', origin: 'user' }
  const f = fixture(request => request.op === 'image_list'
    ? { ok: true, effectiveTimeZone: 'Asia/Tokyo', items: [image], nextBefore: request.before == null ? 16 : null }
    : { ok: true, mediaType: 'image/png', data: 'iVBORw0KGgo=' })
  const render = f.mount(f.DeskRecords)
  const view = () => render({ family: 'grok', tab: 'images', state: f.getDesk(), layout: 'main', summary: {}, generation: f.getDeskRevision() })
  f.updateDeskView('grok', 'images', { filters: { query: '例会', sessionId: 'session-a', dateFrom: '2026-12-01', dateTo: '2026-12-05' } })
  view()
  await flush()
  assert.deepEqual(f.requests[0], { ...token, op: 'image_list', family: 'grok', query: '例会', limit: 16, sessionId: 'session-a', dateFrom: '2026-12-01', dateTo: '2026-12-05' })
  let tree = view()
  assert.equal(f.requests.some(r => r.op === 'image_read'), false)
  const pagination = nodes(tree).find(el => el.type === f.DeskPagination)
  button(f.DeskPagination(pagination.props), '下一页').props.onClick()
  view()
  await flush()
  assert.equal(f.requests.at(-1).before, 16)
  assert.equal(f.requests.at(-1).expectedTimeZone, 'Asia/Tokyo')
  tree = view()
  nodes(tree).find(el => el.type === 'button' && el.props.className === 'dcm-desk-item').props.onClick()
  const original = nodes(view()).find(el => el.type === f.DeskImage && !el.props.thumbnail)
  const renderImage = f.mount(f.DeskImage)
  renderImage(original.props)
  await flush()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'image_read', family: 'grok', turnId: 10, imageId: 'selected-image' })
  assert.match(nodes(renderImage(original.props)).find(el => el.type === 'img').props.src, /^data:image\/png;base64,/)
  button(view(), '查看来源轮次').props.onClick()
  assert.equal(f.getDesk().views['grok:archive'].selected, 10)
})

test('打开失败仍显示宿主实际路径且保持复制入口', async () => {
  const f = fixture(() => ({ ok: true, opened: false, path: 'X:/合成 路径/grok', message: '无桌面能力' }))
  const mount = f.mount(f.DeskFolder)
  const props = { scope: f.scope, kind: 'mediaDir', family: 'grok', path: 'X:/初始' }
  await button(mount(props), '打开文件夹').props.onClick()
  const tree = mount(props)
  assert.equal(nodes(tree).find(node => node.type === 'code').children[0], 'X:/合成 路径/grok')
  assert.equal(nodes(tree).find(node => node.props.role === 'alert').children[0], '无桌面能力')
  assert.equal(button(tree, '复制路径').props.disabled, false)
  await button(tree, '复制路径').props.onClick()
  assert.deepEqual(f.copied, ['X:/合成 路径/grok'])
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'open_folder', kind: 'mediaDir', family: 'grok' })
  assert.deepEqual(f.urls, ['/plugins/local-chat-kb/api'])
})

test('人设页签读写 <family>/persona.md：共享草稿、旧版本防覆盖与恢复内置默认确认', async () => {
  const f = fixture()
  const defaultPersona = {
    family: 'grok',
    path: 'X:/库/grok/persona.md',
    exists: false,
    isDefault: true,
    text: '你是 {{model}}，和用户自然交谈。',
    revision: 'default',
  }
  const left = f.mount(f.DeskPersona)
  const right = f.mount(f.DeskPersona)
  const props = (persona = defaultPersona) => ({ family: 'grok', persona, state: f.getDesk() })
  const textarea = tree => nodes(tree).find(n => n.type === 'textarea')

  // Built-in default state: shows badge & hides reset button until custom persona.md exists
  const initTree = left(props())
  assert.ok(nodes(initTree).some(n => n.children.includes('内置默认（编辑保存后生成 persona.md）')))
  assert.equal(nodes(initTree).find(n => n.type === f.DeskConfirm && n.props.label === '恢复内置默认'), undefined)

  // Shared draft across two mounted views
  button(initTree, '编辑全文').props.onClick()
  textarea(left(props())).props.onChange({ target: { value: '我是 Grok（{{model}}），保留字面 {{ keep }}。' } })
  assert.equal(textarea(right(props())).props.value, '我是 Grok（{{model}}），保留字面 {{ keep }}。')

  // External revision update disables blind save until user discards stale draft
  const customOnDisk = {
    ...defaultPersona,
    exists: true,
    isDefault: false,
    text: '外部编辑器写入的新人设',
    revision: 'sha256:1122334455667788',
  }
  const staleTree = right(props(customOnDisk))
  assert.equal(button(staleTree, '保存修改').props.disabled, true)
  button(staleTree, '放弃草稿，查看最新版').props.onClick()
  assert.equal(textarea(right(props(customOnDisk))).props.value, '外部编辑器写入的新人设')

  // Edit & save custom persona.md
  button(right(props(customOnDisk)), '编辑全文').props.onClick()
  textarea(right(props(customOnDisk))).props.onChange({ target: { value: '最终保存的 Grok 人设' } })
  button(right(props(customOnDisk)), '保存修改').props.onClick()
  await flush()
  assert.deepEqual(f.requests.at(-1), {
    ...token,
    op: 'persona_save',
    family: 'grok',
    text: '最终保存的 Grok 人设',
    expectedRevision: 'sha256:1122334455667788',
  })

  // Reset to built-in default deletes persona.md after explicit confirmation
  const cleanCustomTree = right(props(customOnDisk))
  assert.ok(nodes(cleanCustomTree).some(n => n.children.includes('专属 persona.md 已生效')))
  const resetConfirm = nodes(cleanCustomTree).find(n => n.type === f.DeskConfirm && n.props.label === '恢复内置默认')
  assert.ok(resetConfirm)
  confirmAction(f, resetConfirm)
  await flush()
  assert.deepEqual(f.requests.at(-1), {
    ...token,
    op: 'persona_reset',
    family: 'grok',
    expectedRevision: 'sha256:1122334455667788',
  })
})

function text(node) {
  return typeof node === 'string' ? node : node?.children?.map(text).join(' ') || ''
}

function element(node, component) {
  return nodes(node).find(n => n.type === component)
}

function pathInput(tree, kind) {
  return nodes(tree).find(n => n.type === 'input' && n.props.id?.endsWith('-' + kind))
}

function inputNamed(tree, label) {
  return nodes(tree).find(n => n.type === 'input' && n.props['aria-label'] === label)
}

function change(input, value) {
  input.props.onChange({ target: typeof value === 'boolean' ? { checked: value } : { value } })
}

function settingsViews(f) {
  const mountPanel = f.mount(f.ChatModeSettingsPanel)
  const forms = new Map()
  const page = () => mountPanel({})
  const form = () => {
    const view = element(page(), f.StorageSettings)
    assert.ok(view, 'storage form present')
    if (!forms.has(view.props.key)) forms.set(view.props.key, f.mount(f.StorageSettings))
    return forms.get(view.props.key)(view.props)
  }
  return { page, form }
}

function mockCheck(target, operations = ['move'], extra = {}) {
  return { ok: true, check: { target, operations, families: ['grok'], bytes: null,
    volumes: [{ path: 'Y:/', bytes: null, free: 2048 }], warnings: ['合成：请确认目标目录'], token: 'checked-only', ...extra } }
}

test('路径表单浏览、派生路径、失效检查、计划与取消以宿主状态为准', async () => {
  let storage = profileStorage({ canBrowse: true })
  let browsePath = null
  const main = 'Y:/合成 主目录'
  const media = 'Z:/合成 图片'
  const canonical = paths(main, { mediaDir: media })
  const f = fixture(request => {
    switch (request.op) {
      case 'state': return responseState(storage)
      case 'storage_browse': return { ok: true, path: browsePath }
      case 'storage_check': return mockCheck(canonical)
      case 'storage_plan':
        storage = { ...storage, revision: 8, pending: { operation: request.operation, target: request.target } }
        return { ok: true }
      case 'storage_cancel':
        storage = { ...storage, revision: 9, pending: null }
        return responseState(storage)
      case 'open_folder': return { ok: true, opened: true, path: storage.active.dataDir }
      default: assert.fail(`unexpected ${request.op}`)
    }
  })
  const ui = settingsViews(f)
  ui.page()
  await flush()
  const browseMain = () => nodes(ui.form()).find(n => n.props['aria-label'] === '浏览记忆库主目录')
  await browseMain().props.onClick()
  assert.equal(pathInput(ui.form(), 'dataDir').props.value, 'X:/记忆主目录')
  browsePath = main
  await browseMain().props.onClick()
  assert.equal(pathInput(ui.form(), 'dataDir').props.value, main)
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'storage_browse' })
  change(inputNamed(ui.form(), '图片目录跟随主目录'), false)
  assert.equal(button(ui.form(), '检查位置').props.disabled, true)
  change(pathInput(ui.form(), 'mediaDir'), media)
  const beforeCheck = f.requests.length
  assert.equal(pathInput(ui.form(), 'personaDir').props.disabled, true)
  assert.equal(pathInput(ui.form(), 'wikiDir').props.disabled, true)
  await button(ui.form(), '检查位置').props.onClick()
  assert.deepEqual(f.requests[beforeCheck], { ...token, op: 'storage_check', target: canonical })
  const preview = f.StorageCheckPreview(element(ui.form(), f.StorageCheckPreview).props)
  assert.match(text(preview), /预计搬运量：未能计算/)
  assert.match(text(preview), /合成：请确认目标目录/)
  assert.match(text(preview), /可用：2.0 KiB/)
  const groups = nodes(preview).filter(node => node.type === f.StoragePaths)
  assert.match(text(f.StoragePaths(groups.find(x => x.props.title === '目标路径').props)), /Z:\/合成 图片\/grok.*Y:\/合成 主目录\/grok\/persona.md.*Y:\/合成 主目录\/grok\/wiki/)
  button(ui.form(), '应用存储位置').props.onClick()
  const staleSubmit = button(ui.form(), '确认并保存重启计划').props.onClick
  change(pathInput(ui.form(), 'dataDir'), 'Y:/重新编辑')
  staleSubmit()
  assert.equal(f.requests.some(r => r.op === 'storage_plan'), false)
  assert.equal(button(ui.form(), '应用存储位置'), undefined)
  await button(ui.form(), '检查位置').props.onClick()
  button(ui.form(), '应用存储位置').props.onClick()
  await button(ui.form(), '确认并保存重启计划').props.onClick()
  assert.deepEqual(f.requests.at(-2), { ...token, op: 'storage_plan', operation: 'move', target: canonical, token: 'checked-only', confirmed: true })
  assert.deepEqual(f.requests.at(-1), { op: 'state' })
  assert.match(text(ui.form()), /等待重启/)
  assert.doesNotMatch(text(ui.form()), /成功应用|已搬迁/)
  const folder = f.mount(f.DeskFolder)(element(ui.form(), f.DeskFolder).props)
  assert.match(text(folder), /X:\/记忆主目录/)
  await button(folder, '打开文件夹').props.onClick()
  assert.deepEqual(f.requests.at(-1), { ...token, storageRevision: 8, op: 'open_folder', kind: 'dataDir' })
  await button(ui.form(), '取消待应用计划').props.onClick()
  assert.deepEqual(f.requests.at(-1), { ...token, storageRevision: 8, op: 'storage_cancel' })
  assert.equal(button(ui.form(), '取消待应用计划'), undefined)
  button(ui.form(), '恢复默认路径').props.onClick()
  assert.equal(pathInput(ui.form(), 'dataDir').props.value, 'X:/默认目录')
  assert.equal(f.requests.at(-1).op, 'storage_cancel', '恢复默认只修改草稿')
  assert.equal(f.urls.every(url => url === '/plugins/local-chat-kb/api'), true)
})

test('无活动库仍可检查；仅显示合法操作，接入和新建要二次确认', async () => {
  for (const operation of ['attach', 'create']) {
    const checkedTarget = paths('Q:/合成 目标')
    const storage = profileStorage({ active: null, revision: 0, healthy: false, issues: ['固定入口损坏'] })
    const f = fixture(request => request.op === 'storage_check'
      ? mockCheck(checkedTarget, [operation], { settings: operation === 'attach' ? { extraAllowedTools: ['target_tool'] } : undefined })
      : request.op === 'storage_plan' ? responseState({ ...storage, revision: 1, pending: { operation, target: checkedTarget } })
        : responseState(storage, { settings: null, families: [] }))
    const ui = settingsViews(f)
    ui.page()
    await flush()
    const health = f.StorageHealth(element(ui.form(), f.StorageHealth).props)
    assert.match(text(health), /固定入口损坏/)
    assert.equal(button(ui.page(), '保存策略与白名单'), undefined)
    assert.equal(nodes(ui.form()).some(node => node.children.includes('浏览…')), false)
    change(pathInput(ui.form(), 'dataDir'), checkedTarget.dataDir)
    await button(ui.form(), '检查位置').props.onClick()
    assert.deepEqual(f.requests.at(-1), { op: 'storage_check', target: checkedTarget, libraryId: null, storageRevision: 0 })
    assert.equal(nodes(ui.form()).filter(node => node.type === 'input' && node.props.type === 'radio').length, 1)
    button(ui.form(), '应用存储位置').props.onClick()
    assert.equal(button(ui.form(), '确认并保存重启计划').props.disabled, true)
    await button(ui.form(), '确认并保存重启计划').props.onClick()
    assert.equal(f.requests.some(r => r.op === 'storage_plan'), false)
    assert.match(text(ui.form()), operation === 'attach' ? /目标额外放行工具：target_tool/ : /原数据不会随行/)
    const ack = nodes(ui.form()).find(n => n.type === 'input' && n.props.type === 'checkbox' && !n.props['aria-label'])
    change(ack, true)
    await button(ui.form(), '确认并保存重启计划').props.onClick()
    assert.deepEqual(f.requests.at(-1), { libraryId: null, storageRevision: 0, op: 'storage_plan', operation,
      target: checkedTarget, token: 'checked-only', confirmed: true,
      ...(operation === 'attach' ? { confirmTools: true } : { confirmEmpty: true }) })
    assert.match(text(ui.form()), /等待重启/)
  }
})

test('失败计划可重试但不冒充生效；重新检测和模拟重启后展示宿主状态', async () => {
  const target = paths('U:/重启目标')
  const old = profileStorage().active
  let storage = profileStorage({ issues: ['mediaDir：合成图片盘离线'],
    pending: { operation: 'move', target, error: '校验失败：U:/重启目标' } })
  const f = fixture(request => {
    if (request.op === 'storage_retry') storage = { ...storage, revision: 8, pending: { operation: 'move', target } }
    if (request.op === 'storage_recheck') storage = { ...storage, issues: [] }
    return responseState(storage)
  })
  const ui = settingsViews(f)
  ui.page()
  await flush()
  assert.match(text(ui.form()), /部分目录异常/)
  assert.match(text(f.StorageHealth(element(ui.form(), f.StorageHealth).props)), /校验失败：U:\/重启目标/)
  await button(ui.form(), '重试计划（下次重启）').props.onClick()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'storage_retry' })
  assert.match(text(ui.form()), /等待重启/)
  assert.equal(button(ui.form(), '重试计划（下次重启）'), undefined)
  await button(ui.form(), '重新检测').props.onClick()
  assert.deepEqual(f.requests.at(-1), { ...token, storageRevision: 8, op: 'storage_recheck' })
  assert.match(text(ui.form()), /等待重启/)
  assert.equal(element(ui.form(), f.DeskFolder).props.path, old.dataDir)
  storage = { ...storage, pending: null, active: { ...target, libraryId: 'lib-a' }, revision: 9,
    lastResult: { message: '宿主报告：已校验两个家族，原缺失图片 1 张。', from: old } }
  const restarted = settingsViews(f)
  restarted.page()
  await flush()
  assert.match(text(restarted.form()), /宿主报告：已校验两个家族，原缺失图片 1 张/)
  assert.match(text(restarted.form()), /遗忘不会同步到保留的副本/)
  assert.equal(element(restarted.form(), f.DeskFolder).props.path, target.dataDir)
})

test('断线后设置页只在重试成功后恢复；跨会话工具不能从白名单草稿提交', async () => {
  let offline = true
  const f = fixture(request => {
    if (offline) throw new Error('合成连接中断')
    if (request.op === 'model_catalog') return { ok:true, groups:[], failedProviders:[] }
    return responseState(profileStorage(), { forbiddenTools:['session_read','session_wait'] })
  })
  const ui = settingsViews(f)
  ui.page(); await flush()
  assert.match(text(ui.page()), /合成连接中断/)
  assert.equal(button(ui.page(), '保存策略与白名单'), undefined)
  offline = false
  button(ui.page(), '重试').props.onClick(); await flush()
  const tools = nodes(ui.page()).find(n => n.type === 'input' && n.props.value === 'original_tool')
  change(tools, 'session_read，session_wait')
  await button(ui.page(), '保存策略与白名单').props.onClick()
  assert.match(text(ui.page()), /跨会话协作.*session_read.*session_wait/)
  assert.equal(f.requests.some(r => r.op === 'save_policy'), false)
})

test('计划变更不应清除同一库的独立策略草稿；创建空库不显示搬运量', async () => {
  let storage = profileStorage()
  const f = fixture(request => {
    if (request.op === 'storage_check') return mockCheck(request.target, ['move', 'create'])
    if (request.op === 'storage_plan') storage = { ...storage, revision: 8, pending: { operation: request.operation, target: request.target } }
    if (request.op === 'storage_cancel') storage = { ...storage, revision: 9, pending: null }
    if (request.op === 'model_catalog') return { ok: true, groups: [], failedProviders: [] }
    return responseState(storage, { settings: { extraAllowedTools: ['before'] } })
  })
  const ui = settingsViews(f)
  ui.page(); await flush()
  const getTools = () => nodes(ui.page()).find(n => n.type === 'input' && ['before', 'unsaved-policy'].includes(n.props.value))
  change(getTools(), 'unsaved-policy')
  change(pathInput(ui.form(), 'dataDir'), 'N:/new')
  await button(ui.form(), '检查位置').props.onClick()
  const radio = i => nodes(ui.form()).filter(n => n.type === 'input' && n.props.type === 'radio')[i]
  radio(1).props.onChange()
  assert.match(text(f.StorageCheckPreview(element(ui.form(), f.StorageCheckPreview).props)), /不搬运当前数据/)
  radio(0).props.onChange()
  button(ui.form(), '应用存储位置').props.onClick()
  await button(ui.form(), '确认并保存重启计划').props.onClick()
  assert.equal(getTools().props.value, 'unsaved-policy')
  await button(ui.form(), '取消待应用计划').props.onClick()
  assert.equal(getTools().props.value, 'unsaved-policy')
  assert.equal(f.requests.some(r => r.op === 'save_policy'), false)
})

test('并行设置页独立绑定，另一库不能继承策略、路径检查或过期回调', async () => {
  let storage = profileStorage()
  const newStorage = profileStorage({ revision: 8, active: { ...paths('N:/不同库'), libraryId: 'lib-b' } })
  const f = fixture(request => {
    switch (request.op) {
      case 'state': return responseState(storage, { settings: { extraAllowedTools: [storage.active.libraryId] } })
      case 'storage_check': return mockCheck(request.target)
      case 'model_catalog': return { ok: true, groups: [], failedProviders: [] }
      case 'save_policy': return request.libraryId !== storage.active.libraryId
        ? { ok: false, status: 409, code: 'ECONFLICT', message: '修订已变化' } : responseState(storage)
      default: assert.fail(request.op)
    }
  })
  const a = settingsViews(f)
  a.page()
  await flush()
  const tools = tree => nodes(tree).find(n => n.type === 'input' && (n.props.value === 'lib-a' || n.props.value === 'lib-b' || n.props.value === 'my-old-draft' || n.props.value === 'my-new-draft'))
  change(tools(a.page()), 'my-old-draft')
  const oldSave = button(a.page(), '保存策略与白名单').props.onClick
  change(pathInput(a.form(), 'dataDir'), 'N:/旧草稿路径')
  await button(a.form(), '检查位置').props.onClick()
  button(a.form(), '应用存储位置').props.onClick()
  const oldPlan = button(a.form(), '确认并保存重启计划').props.onClick
  storage = newStorage
  const b = settingsViews(f)
  b.page()
  await flush()
  assert.equal(tools(b.page()).props.value, 'lib-b')
  assert.equal(pathInput(b.form(), 'dataDir').props.value, 'N:/不同库')
  assert.equal(button(b.form(), '应用存储位置'), undefined)
  oldSave()
  await flush()
  assert.deepEqual(f.requests.find(r => r.op === 'save_policy')?.libraryId, 'lib-a')
  assert.match(text(a.page()), /旧草稿与检查结果不会提交/)
  button(a.page(), '载入当前库').props.onClick()
  await flush()
  assert.equal(tools(a.page()).props.value, 'lib-b')
  assert.equal(pathInput(a.form(), 'dataDir').props.value, 'N:/不同库')
  oldSave()
  await oldPlan()
  assert.equal(f.requests.filter(r => r.op === 'save_policy').length, 1)
  assert.equal(f.requests.some(r => r.op === 'storage_plan'), false)
  change(tools(a.page()), 'my-new-draft')
  button(a.page(), '保存策略与白名单').props.onClick()
  await flush()
  const save = f.requests.at(-1)
  assert.equal(save.libraryId, 'lib-b')
  assert.equal(save.storageRevision, 8)
  assert.deepEqual(save.policy, { extraAllowedTools: ['my-new-draft'] })
  assert.equal(Object.hasOwn(save, 'target'), false)
  const fixed = nodes(a.page()).find(n => n.type === 'input' && n.props.type === 'radio' && n.props.value === 'fixed')
  change(fixed, 'fixed')
  a.page()
  await flush()
  assert.deepEqual(f.requests.at(-1), { op: 'model_catalog' })
  assert.ok(f.requests.filter(r => r.op === 'state').every(r => !Object.hasOwn(r, 'libraryId') && !Object.hasOwn(r, 'storageRevision')))
})

test('右栏与主窗口各读一次活动状态；新库不读取旧草稿、旧选择及旧代际人设', async () => {
  let currentStorage = profileStorage()
  const otherStorage = profileStorage({ revision: 8, active: { ...paths('N:/不同库'), libraryId: 'lib-b' } })
  const actualPaths = paths('N:/不同库/grok', { mediaDir: 'F:/图/grok', personaDir: 'J:/人设/grok', wikiDir: 'N:/不同库/grok/wiki' })
  const f = fixture(request => request.op === 'desk_family' ? { ok: true, paths: actualPaths, persona: null, personaError: '独立人设盘离线' }
    : request.op === 'archive_delete' ? { ok: false, status: 409, message: '旧库已切换' } : responseState(currentStorage))
  const left = f.mount(f.DeskView)
  const right = f.mount(f.DeskView)
  const mountBound = f.mount(f.BoundDeskView)
  left({ layout: 'main' })
  await flush()
  left({ layout: 'main' })
  const oldDesk = left({ layout: 'main' })
  assert.equal(oldDesk.props.scope.libraryId, 'lib-a')
  f.setDeskFamily('grok')
  f.updateDeskView('grok', 'archive', { selected: 99 })
  f.setDeskDraft('grok:turn:99', { base: '99:v1', fields: { userText: '旧库草稿' } })
  const oldTurn = f.mount(f.DeskTurn)({ family: 'grok', turn: { id: 55, contentVersion: 1 }, state: f.getDesk(), view: { filters: {} } })
  const remove = nodes(oldTurn).find(n => n.type === f.DeskConfirm && n.props.label === '删除整轮')
  currentStorage = otherStorage
  right({ layout: 'sidebar' })
  await flush()
  right({ layout: 'sidebar' })
  const newDesk = right({ layout: 'sidebar' })
  assert.equal(newDesk.props.scope.libraryId, 'lib-b')
  assert.equal(f.deskStore(newDesk.props.scope).get().drafts['grok:turn:99'], undefined)
  assert.equal(f.deskStore(newDesk.props.scope).get().views['grok:archive'], undefined)
  mountBound(newDesk.props)
  await flush()
  const tree = mountBound(newDesk.props)
  const folders = nodes(tree).filter(n => n.type === f.DeskFolder)
  assert.deepEqual(folders.map(n => [n.props.kind, n.props.path]), Object.entries(actualPaths))
  assert.ok(folders.every(n => n.props.scope.libraryId === 'lib-b' && n.props.family === 'grok'))
  const persona = f.mount(f.DeskPersona)(element(tree, f.DeskPersona).props)
  assert.match(text(persona), /独立人设盘离线/)
  assert.doesNotMatch(text(persona), /内置默认/)
  assert.equal(button(persona, '编辑全文'), undefined)
  assert.ok(button(tree, '知识卡片'))
  assert.deepEqual(f.requests.at(-1), { libraryId: 'lib-b', storageRevision: 8, family: 'grok', op: 'desk_family' })
  confirmAction(f, remove)
  await flush()
  assert.deepEqual(f.requests.at(-1), { ...token, op: 'archive_delete', family: 'grok', turnId: 55, expectedVersion: 1 })
  left({ layout: 'main' })
  await flush()
  assert.match(text(left({ layout: 'main' })), /旧草稿与检查结果不会提交/)
  button(left({ layout: 'main' }), '载入当前库').props.onClick()
  assert.equal(left({ layout: 'main' }).props.scope.libraryId, 'lib-b')
  assert.equal(f.deskStore(newDesk.props.scope).get().notices.grok, undefined)
})
