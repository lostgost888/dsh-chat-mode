// @lostgost/dsh-chat-mode — Browser Memory Desk & Settings Surface
//
// Follows DSH UI plugin rules (`references/ui-plugin.md` & `references/practices.md`):
//   1. Uses `window.__ModuleLoader__.load({ id: "@lostgost/dsh-chat-mode", factory })`.
//   2. Only requires `react` from the host module table (never private UI primitive packages).
//   3. Uses `--dsw-alias-*` host theme tokens + dark/glass-safe button contrasts.
//   4. Per-family persona (`<family>/persona.md`) is managed directly in Memory Desk's 1st tab (`人设`).
//   5. Settings panel maintains per-field atomic `{ value, revision, editGen }` synchronization for
//      consolidation policy & tool allowlist, discarding out-of-order responses and protecting dirty drafts.

window.__ModuleLoader__.load({
  id: '@lostgost/dsh-chat-mode',
  factory: function (require) {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var ENDPOINT = '/plugins/local-chat-kb/api'
    var CSS_TAG = 'local-chat-kb/settings.css'
    var SETTINGS_ID = 'local-chat-kb-settings'
    var MODE_ZH = '对话模式（本地记忆）'
    var WORKSPACE_LABEL = '工作目录与聊天留存'
    var WORKSPACE_SAVE_TOOL = 'chat_workspace_save'
    var STORAGE_CHANGED = '存储位置或库修订已变更。此页的旧草稿与检查结果不会提交到新的存储状态。'

    var POLICY_FIELD_KEYS = [
      'autoConsolidate',
      'consolidateTurnThreshold',
      'consolidateIdleMinutes',
      'digestMaxChars',
      'showSettingsNav',
      'consolidatorRouteMode',
      'consolidatorProvider',
      'consolidatorModel',
      'extraAllowedTools',
    ]

    var navVisibilityListeners = new Set()
    var currentShowSettingsNav = true
    var nextRouteGroupId = 0

    function usesEnglish(locale) {
      try {
        return String(locale?.getSnapshot?.()?.active || locale?.active || navigator.language || '').toLowerCase().startsWith('en')
      } catch (_e) {
        return false
      }
    }

    function workspaceStateLabel(value) {
      return value === true ? '开启' : value === false ? '关闭' : '未确认'
    }

    function notifyNavVisibility(show) {
      var next = show !== false
      if (currentShowSettingsNav === next) return
      currentShowSettingsNav = next
      navVisibilityListeners.forEach(function (fn) {
        try { fn(next) } catch (_e) { /* ignore */ }
      })
    }

    var STYLES = [
      '.dcm-root { box-sizing: border-box; width: 100%; max-width: 760px; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family, inherit); display: flex; flex-direction: column; gap: 20px; padding: 4px 0 24px; }',
      '.dcm-root *, .dcm-root *::before, .dcm-root *::after { box-sizing: border-box; }',
      '.dcm-card { border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; padding: 16px 18px; background: var(--dsw-alias-bg-layer-1, transparent); display: flex; flex-direction: column; gap: 12px; }',
      '.dcm-head { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; flex-wrap: wrap; }',
      '.dcm-title { margin: 0; font-size: 15px; font-weight: 600; line-height: 22px; color: var(--dsw-alias-label-primary); }',
      '.dcm-sub { margin: 0; font-size: 12px; line-height: 18px; color: var(--dsw-alias-label-secondary); }',
      '.dcm-badge { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px; font-size: 11px; border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-secondary); background: transparent; }',
      '.dcm-badge-err { border-color: var(--dsw-alias-state-error-primary, #e05252); color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary)); }',
      '.dcm-tabs { display: flex; flex-wrap: wrap; gap: 6px; padding-top: 2px; align-items: center; }',
      '.dcm-tab { appearance: none; border: 1px solid var(--dsw-alias-border-l2); background: transparent; color: var(--dsw-alias-label-secondary); border-radius: 8px; padding: 5px 11px; font: inherit; font-size: 12px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px; transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease; }',
      '.dcm-tab:hover { color: var(--dsw-alias-label-primary); background: var(--dsw-alias-interactive-bg-hover); }',
      '.dcm-tab[data-active="true"] { border-color: var(--dsw-alias-border-l4, var(--dsw-alias-label-primary)); color: var(--dsw-alias-label-primary); font-weight: 500; background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-border-l2)); }',
      '.dcm-dot { width: 6px; height: 6px; border-radius: 999px; background: var(--dsw-alias-state-business-primary, currentColor); display: inline-block; }',
      '.dcm-textarea, .dcm-input { width: 100%; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: var(--dsw-alias-bg-layer-2, transparent); color: var(--dsw-alias-label-primary); font: inherit; font-size: 13px; line-height: 1.6; padding: 9px 11px; outline: none; }',
      '.dcm-textarea { min-height: 108px; resize: vertical; }',
      '.dcm-textarea:focus, .dcm-input:focus { border-color: var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary)); }',
      '.dcm-actions { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }',
      '.dcm-btn-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }',
      '.dcm-btn { appearance: none; border: 1px solid var(--dsw-alias-border-l2); border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; font-weight: 500; line-height: 18px; padding: 6px 13px; cursor: pointer; transition: background-color 0.14s ease, border-color 0.14s ease, color 0.14s ease; }',
      '.dcm-btn:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); border-color: var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); }',
      '.dcm-btn-primary { background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-border-l2)); color: var(--dsw-alias-label-primary); border-color: var(--dsw-alias-border-l4, var(--dsw-alias-label-secondary)); font-weight: 600; }',
      'body[data-ds-dark-theme] .dcm-btn-primary { background: rgba(79, 134, 247, 0.22); border-color: rgba(110, 160, 255, 0.55); color: var(--dsw-alias-label-primary); }',
      'body:not([data-ds-dark-theme]) .dcm-btn-primary { background: rgba(51, 103, 214, 0.10); border-color: rgba(51, 103, 214, 0.42); color: var(--dsw-alias-label-primary); }',
      '.dcm-btn-danger { border-color: var(--dsw-alias-state-error-primary, #e05252); color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary)); }',
      '.dcm-btn-primary:hover:not(:disabled) { filter: brightness(1.1); }',
      '.dcm-btn:disabled, .dcm-btn-primary:disabled, body[data-ds-dark-theme] .dcm-btn-primary:disabled, body:not([data-ds-dark-theme]) .dcm-btn-primary:disabled { background: transparent; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); border-color: var(--dsw-alias-border-l2); opacity: 0.58; cursor: not-allowed; filter: none; }',
      '.dcm-row { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 10px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }',
      '.dcm-row:last-child { border-bottom: none; padding-bottom: 0; }',
      '.dcm-row-label { display: flex; flex-direction: column; gap: 2px; min-width: 0; }',
      '.dcm-row-label strong { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }',
      '.dcm-row-label span { font-size: 12px; color: var(--dsw-alias-label-tertiary, var(--dsw-alias-label-secondary)); }',
      '.dcm-route-block { display: grid; gap: 10px; padding: 10px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }',
      '.dcm-route-row { flex-wrap: wrap; gap: 10px 16px; padding: 0; border: 0; }',
      '.dcm-route-row .dcm-row-label { flex: 1 1 19rem; }',
      '.dcm-route-row .dcm-row-label span { color: var(--dsw-alias-label-secondary); line-height: 1.5; }',
      '.dcm-route-options { flex: none; display: grid; gap: 8px; width: min(100%, 18rem); grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr)); }',
      '.dcm-route-option { display: flex; align-items: center; gap: 6px; min-height: 36px; padding: 6px 8px; border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); border-radius: 8px; color: var(--dsw-alias-label-primary); font-size: 13px; line-height: 1.4; overflow-wrap: anywhere; cursor: pointer; }',
      '.dcm-route-option input { appearance: auto; margin: 0; width: 16px; height: 16px; flex: none; cursor: inherit; }',
      '.dcm-route-option:hover { background: var(--dsw-alias-interactive-bg-hover); }',
      '.dcm-route-option:has(input:checked) { background: var(--dsw-alias-interactive-bg-active, var(--dsw-alias-bg-layer-2)); border-color: var(--dsw-alias-label-secondary); font-weight: 600; }',
      '.dcm-route-option:has(input:focus-visible), .dcm-route-field select:focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }',
      '.dcm-route-fields { display: grid; gap: 10px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 14rem), 1fr)); }',
      '.dcm-route-field { display: grid; gap: 4px; min-width: 0; font-size: 12px; color: var(--dsw-alias-label-primary); }',
      '.dcm-route-field select { min-width: 0; text-overflow: ellipsis; }',
      '.dcm-route-field option { color: CanvasText; background-color: Canvas; }',
      '.dcm-switch { appearance: none; width: 38px; height: 22px; border-radius: 999px; border: 1px solid var(--dsw-alias-border-l3, var(--dsw-alias-border-l2)); background: var(--dsw-alias-border-l2); position: relative; cursor: pointer; flex: none; padding: 0; transition: background-color 0.14s ease, border-color 0.14s ease; }',
      '.dcm-switch[aria-checked="true"] { background: var(--dsw-alias-state-success-primary, #2ba89c); border-color: transparent; }',
      '.dcm-switch::after { content: ""; position: absolute; top: 2px; left: 2px; width: 16px; height: 16px; border-radius: 50%; background: var(--dsw-alias-label-secondary); transition: transform 0.14s ease, background-color 0.14s ease; }',
      '.dcm-switch[aria-checked="true"]::after { transform: translateX(16px); background: #ffffff; }',
      '.dcm-switch:disabled { cursor: not-allowed; opacity: 0.58; }',
      '.dcm-num { width: 96px; text-align: right; }',
      '.dcm-fam-row { display: flex; flex-direction: column; gap: 8px; padding: 12px 0; border-bottom: 0.5px solid var(--dsw-alias-border-l2); }',
      '.dcm-fam-row:last-child { border-bottom: none; padding-bottom: 0; }',
      '.dcm-fam-top { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; }',
      '.dcm-fam-stats { font-size: 12px; color: var(--dsw-alias-label-secondary); display: flex; gap: 12px; flex-wrap: wrap; }',
      '.dcm-detail-box { margin-top: 6px; padding: 12px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-2, transparent); display: flex; flex-direction: column; gap: 10px; }',
      '.dcm-wiki-item { padding: 9px 10px; border-radius: 8px; border: 1px solid var(--dsw-alias-border-l2); background: var(--dsw-alias-bg-layer-1, transparent); display: flex; flex-direction: column; gap: 4px; }',
      '.dcm-wiki-pre { margin: 4px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: 12px; line-height: 1.55; color: var(--dsw-alias-label-secondary); }',
      '.dcm-chips { display: flex; flex-wrap: wrap; gap: 6px; }',
      '.dcm-chip { font-size: 11px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--dsw-alias-border-l2); color: var(--dsw-alias-label-secondary); font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }',
      '.dcm-msg-ok { font-size: 12px; color: var(--dsw-alias-state-success-primary, var(--dsw-alias-label-secondary)); }',
      '.dcm-msg-err { font-size: 12px; color: var(--dsw-alias-state-error-primary, var(--dsw-alias-label-primary)); }',
      '.dcm-desk { box-sizing: border-box; width: 100%; height: 100%; min-width: 0; min-height: 0; flex: 1 1 auto; overflow: auto; container: dcm-desk / inline-size; color: var(--dsw-alias-label-primary); font-family: var(--dsw-font-family, inherit); }',
      '.dcm-desk *, .dcm-desk *::before, .dcm-desk *::after { box-sizing: border-box; }',
      '.dcm-desk-inner { display: grid; gap: 14px; width: min(100%, 1440px); margin-inline: auto; padding: clamp(12px, 3cqw, 28px); }',
      '.dcm-desk-header, .dcm-desk-list, .dcm-desk-detail, .dcm-desk-stack, .dcm-desk-folder { display: grid; gap: 10px; min-width: 0; align-content: start; }',
      '.dcm-desk-heading { display: grid; gap: 3px; } .dcm-desk-heading h2 { margin: 0; font-size: clamp(19px, 4cqw, 26px); line-height: 1.3; font-weight: 650; }',
      '.dcm-desk-header > .dcm-head { align-items: center; } .dcm-desk p { margin: 0; }',
      '.dcm-desk-family, .dcm-desk-filter-fields { display: flex; flex-wrap: wrap; gap: 10px; align-items: flex-end; }',
      '.dcm-desk-family > .dcm-desk-folder { flex: 1 1 260px; } .dcm-desk-family > label { flex: 0 1 190px; }',
      '.dcm-storage-input { display: flex; align-items: center; gap: 8px; } .dcm-storage-input > input { min-width: 0; } .dcm-storage-input > button { flex: none; }',
      '.dcm-storage-grid { display: grid; gap: 12px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 210px), 1fr)); min-width: 0; }',
      '.dcm-storage-paths { margin: 0; display: grid; gap: 5px; font-size: 12px; } .dcm-storage-paths dd { margin: 0; color: var(--dsw-alias-label-secondary); }',
      '.dcm-storage-preview { display: block; color: var(--dsw-alias-label-primary); } .dcm-storage-list { margin: 0; padding-inline-start: 1.5em; font-size: 12px; }',
      '.dcm-desk-path { overflow-wrap: anywhere; word-break: break-word; user-select: text; }',
      '.dcm-desk-field { display: grid; gap: 4px; min-width: 0; font-size: 12px; font-weight: 550; color: var(--dsw-alias-label-primary); }',
      '.dcm-desk-filter-fields > label { flex: 1 1 138px; } .dcm-desk input, .dcm-desk select { min-height: 36px; min-width: 0; }',
      '.dcm-desk select option { color: CanvasText; background: Canvas; }',
      '.dcm-desk textarea { min-height: 130px; max-width: 100%; font-weight: 400; } .dcm-desk-turn-fields textarea { min-height: 205px; }',
      '.dcm-desk textarea[readonly] { cursor: text; } .dcm-desk :is(.dcm-btn, .dcm-input, .dcm-textarea, summary, .dcm-desk-item):focus-visible { outline: 2px solid var(--dsw-alias-label-primary); outline-offset: 2px; }',
      '.dcm-desk-tabs { display: flex; gap: 4px; flex-wrap: wrap; padding: 4px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 10px; background: var(--dsw-alias-bg-layer-1, transparent); }',
      '.dcm-desk-tabs > button { min-height: 34px; flex: 1 1 auto; border-color: transparent; }',
      '.dcm-desk-tabs > button[aria-current] { border-color: var(--dsw-alias-border-l3, var(--dsw-alias-label-secondary)); background: var(--dsw-alias-interactive-bg-active); font-weight: 650; }',
      '.dcm-desk-workspace { display: grid; gap: 12px; min-width: 0; }',
      '.dcm-desk-list, .dcm-desk-detail, .dcm-desk-overview { border: 1px solid var(--dsw-alias-border-l2); border-radius: 12px; background: var(--dsw-alias-bg-layer-1, transparent); padding: clamp(9px, 2cqw, 16px); }',
      '.dcm-desk-overview summary { cursor: pointer; color: var(--dsw-alias-label-primary); font-size: 13px; font-weight: 600; }',
      '.dcm-desk-overview > .dcm-desk-stack { margin-top: 10px; } .dcm-desk-overview .dcm-wiki-pre { max-height: 250px; overflow: auto; }',
      '.dcm-desk-item { display: grid; align-content: start; gap: 3px; width: 100%; min-width: 0; padding: 9px; border: 1px solid var(--dsw-alias-border-l2); border-radius: 9px; background: var(--dsw-alias-bg-layer-2, transparent); color: inherit; font: inherit; font-size: 13px; text-align: left; cursor: pointer; overflow-wrap: anywhere; }',
      '.dcm-desk-item:hover { background: var(--dsw-alias-interactive-bg-hover); } .dcm-desk-item[aria-current] { border-color: var(--dsw-alias-label-secondary); background: var(--dsw-alias-interactive-bg-active); }',
      '.dcm-desk-snippet { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }',
      '.dcm-desk-empty { min-height: 100px; display: grid; place-items: center; text-align: center; }',
      '.dcm-desk-turn-fields, .dcm-desk-gallery { display: grid; gap: 8px; grid-template-columns: repeat(auto-fit, minmax(min(100%, 230px), 1fr)); min-width: 0; }',
      '.dcm-desk-gallery { grid-template-columns: repeat(auto-fit, minmax(min(100%, 115px), 1fr)); }',
      '.dcm-desk-original, .dcm-desk-thumbnail { overflow: hidden; border-radius: 7px; min-width: 0; background: var(--dsw-alias-bg-layer-2, transparent); }',
      '.dcm-desk-original { display: grid; justify-items: center; } .dcm-desk-original img { display: block; width: auto; height: auto; max-width: 100%; max-height: 75vh; object-fit: contain; }',
      '.dcm-desk-thumbnail { display: grid; place-items: center; aspect-ratio: 4 / 3; color: var(--dsw-alias-label-secondary); font-size: 11px; } .dcm-desk-thumbnail img { width: 100%; height: 100%; min-height: 0; object-fit: cover; }',
      '.dcm-desk-confirm { min-width: 0; } .dcm-desk-confirm-body { display: grid; gap: 7px; margin-top: 6px; padding: 8px; overflow-wrap: anywhere; border: 1px solid var(--dsw-alias-state-error-primary, var(--dsw-alias-border-l3)); border-radius: 8px; }',
      '.dcm-desk .dcm-desk-back { justify-self: start; } .dcm-desk-list .dcm-sub, .dcm-desk-detail .dcm-sub { overflow-wrap: anywhere; }',
      '@container dcm-desk (max-width: 739px) { .dcm-desk-workspace[data-detail="true"] > .dcm-desk-list, .dcm-desk-workspace[data-detail="false"] > .dcm-desk-detail { display: none; } .dcm-desk-inner:has(.dcm-desk-workspace[data-detail="true"]) > .dcm-desk-overview { display: none; } }',
      '@container dcm-desk (min-width: 740px) { .dcm-desk-workspace { grid-template-columns: minmax(230px, 0.75fr) minmax(0, 1.55fr); align-items: start; } }',
    ].join('\n')

    function storageScope(storage) {
      if (!Number.isSafeInteger(storage?.revision)) return null
      var libraryId = storage.active?.libraryId ?? null
      var layoutId = storage.active?.layoutId
      return { libraryId, layoutId, revision: storage.revision, key: JSON.stringify([libraryId, layoutId, storage.revision]) }
    }

    var CLIENT_IANA_RE = /^[A-Za-z][A-Za-z0-9_+.-]*(?:\/[A-Za-z0-9_+.-]+)+$/
    function normalizeClientZone(candidate) {
      if (typeof candidate !== 'string') return ''
      var trimmed = candidate.trim()
      if (!trimmed || trimmed.toLowerCase() === 'auto') return ''
      if (trimmed !== 'UTC' && !CLIENT_IANA_RE.test(trimmed)) return ''
      try {
        var resolved = typeof Intl !== 'undefined' && Intl.DateTimeFormat
          ? new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
          : trimmed
        return (resolved === 'UTC' || CLIENT_IANA_RE.test(resolved)) ? resolved : ''
      } catch (_e) {
        return ''
      }
    }

    function detectBrowserTimeZone() {
      try {
        var tz = typeof Intl !== 'undefined' && Intl.DateTimeFormat ? new Intl.DateTimeFormat('en-US').resolvedOptions().timeZone : ''
        return normalizeClientZone(tz)
      } catch (_e) {
        return ''
      }
    }

    function callApi(body, scope) {
      if (body.op !== 'state' && body.op !== 'model_catalog') {
        if (!scope) return Promise.reject(new Error('请先读取存储状态。'))
        body = Object.assign({}, body, { libraryId: scope.libraryId, storageRevision: scope.revision })
      }
      var browserTz = detectBrowserTimeZone()
      return fetch(ENDPOINT, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json',
          ...(browserTz ? { 'x-dcm-client-timezone': browserTz } : {}),
          ...(body.op === 'archive_edit' ? { 'x-dcm-operation': 'archive_edit' } : {}),
        },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      }).then(function (res) {
        return res.text().then(function (rawText) {
          var data = null
          if (rawText && rawText.trim()) {
            try {
              data = JSON.parse(rawText)
            } catch (_e) {
              data = null
            }
          }
          if (!res.ok || !data || data.ok === false) {
            if ((res.status === 404 || res.status === 405) && !data) {
              throw new Error('宿主端' + MODE_ZH + '服务尚未就绪（HTTP ' + res.status + '），请前往「插件」页面点击该插件的「重试」或重启 DSH。')
            }
            var err = new Error((data && data.message) || ('请求失败 HTTP ' + res.status))
            err.status = res.status
            err.code = data && data.code
            err.path = data && data.path
            throw err
          }
          return data
        })
      })
    }

    var DESK_ID = 'local-chat-kb-desk'
    var DESK_TABS = { persona: '人设', archive: '对话归档', cards: '知识卡片', images: '图片' }
    var deskStores = new Map()
    var deskListeners = new Set()
    var deskChannel = null
    var deskRevision = 0

    function deskStore(scope) {
      if (!deskStores.has(scope.key)) {
        var state = { scope, family: '', tab: 'persona', views: {}, drafts: {}, busy: {}, notices: {}, intent: 0, lastSessionRoute: '' }
        deskStores.set(scope.key, {
          get: function () { return state },
          set: function (patch) {
            state = Object.assign({}, state, patch)
            deskListeners.forEach(function (listener) { listener() })
          },
        })
      }
      return deskStores.get(scope.key)
    }

    function subscribeDesk(listener) {
      deskListeners.add(listener)
      return function () { deskListeners.delete(listener) }
    }

    function getDeskRevision() { return deskRevision }

    function deskInvalidate() {
      deskRevision++
      deskListeners.forEach(function (listener) { listener() })
    }

    function deskChanged() {
      deskInvalidate()
      if (deskChannel) deskChannel.postMessage('changed')
    }

    function setDeskFamily(scope, family) {
      var store = deskStore(scope)
      store.set({ family: family, intent: store.get().intent + 1 })
    }

    var EMPTY_FILTERS = { query: '', sessionId: '', dateFrom: '', dateTo: '' }
    function deskPageStart() {
      return { selected: null, selectionTimeZone: null, before: null, stack: [], expectedTimeZone: null, zoneResetNotice: false }
    }
    var EMPTY_VIEW = Object.assign({ input: EMPTY_FILTERS, filters: EMPTY_FILTERS }, deskPageStart())

    function updateDeskView(scope, family, tab, patch) {
      var store = deskStore(scope)
      var views = store.get().views
      var key = family + ':' + tab
      var view = Object.assign({}, views[key] || EMPTY_VIEW, patch)
      store.set({ views: Object.assign({}, views, { [key]: view }) })
    }

    function deskJump(scope, family, tab, selected) {
      updateDeskView(scope, family, tab, { selected: selected, selectionTimeZone: null })
      deskStore(scope).set({ tab: tab })
    }

    // Every response is associated with both its request and refresh generation.
    // Check the generation at settlement too, before React has rerendered other mounts.
    function useDeskRead(request, enabled, generation, scope, requestEpoch) {
      var key = enabled ? JSON.stringify(request) : ''
      var [result, setResult] = React.useState(null)
      var [retry, setRetry] = React.useState(0)
      React.useEffect(function () {
        if (!key) return
        var active = true
        function settle(value) {
          if (active && deskRevision === generation) setResult(Object.assign({ key, scopeKey: scope?.key, generation, retry, requestEpoch }, value))
        }
        callApi(JSON.parse(key), scope).then(function (data) { settle({ data }) }, function (error) { settle({ error }) })
        return function () { active = false }
      }, [key, generation, retry, scope?.key, requestEpoch])
      var matching = result && result.key === key && result.scopeKey === scope?.key && result.requestEpoch === requestEpoch ? result : {}
      var current = matching.generation === generation && matching.retry === retry ? matching : {}
      return { data: current.data, error: current.error, pending: Boolean(key && !current.data && !current.error),
        cached: matching.data, cachedGeneration: matching.generation,
        retry: function () { setRetry(function (n) { return n + 1 }) } }
    }

    function setDeskDraft(scope, key, value) {
      var store = deskStore(scope)
      var drafts = Object.assign({}, store.get().drafts)
      if (value) drafts[key] = value
      else delete drafts[key]
      store.set({ drafts })
    }

    function turnIdentity(turn) { return turn.id + ':v' + turn.contentVersion }
    function cardIdentity(card) { return card.cardUid + ':v' + card.revision }
    function cardFields(card) { return { title: card.title || '', summary: card.summary || '', content: card.content || '' } }

    async function deskMutation(scope, family, request, success, onSuccess) {
      var store = deskStore(scope)
      if (store.get().busy[family]) return
      store.set({ busy: Object.assign({}, store.get().busy, { [family]: true }), notices: Object.assign({}, store.get().notices, { [family]: null }) })
      try {
        var data = await callApi(Object.assign({ family }, request), scope)
        if (onSuccess) onSuccess(data)
        deskChanged()
        store.set({ notices: Object.assign({}, store.get().notices, { [family]: { text: success } }) })
      } catch (error) {
        if (error.status === 409 || error.code === 'ECONFLICT') deskInvalidate()
        var message = error instanceof TypeError && !error.status
          ? '与本机记忆库的连接中断，操作结果未确认。连接恢复后请先刷新核对；未保存的草稿会保留。'
          : error.message
        store.set({ notices: Object.assign({}, store.get().notices, { [family]: { error: true, text: message } }) })
      } finally {
        store.set({ busy: Object.assign({}, store.get().busy, { [family]: false }) })
      }
    }

    function deskButton(text, onClick, options) {
      var opts = options || {}
      return h('button', Object.assign({}, opts, {
        type: 'button', onClick: onClick, className: 'dcm-btn' + (opts.className ? ' ' + opts.className : ''),
      }), text)
    }

    function deskStatus(text, error) {
      return h('p', { className: error ? 'dcm-msg-err' : 'dcm-sub', role: error ? 'alert' : 'status' }, text)
    }

    function deskReadStatus(read, label) {
      return read.error
        ? h('div', { className: 'dcm-btn-group' }, deskStatus(label + '失败：' + read.error.message, true), deskButton('重试', read.retry))
        : deskStatus('正在' + label + '…')
    }

    function DeskFolder({ scope, kind, family, path }) {
      var [message, setMessage] = React.useState(null)
      var [working, setWorking] = React.useState(false)
      var display = (message && message.path) || path || ''
      async function openFolder() {
        setWorking(true)
        try {
          var result = await callApi({ op: 'open_folder', kind, ...(family ? { family } : {}) }, scope)
          setMessage({ path: result.path, error: !result.opened, text: result.opened ? '已请求打开系统文件夹。' : (result.message || '无法打开系统文件夹。请复制路径。') })
        } catch (error) {
          setMessage({ path: error.path, error: true, text: '无法打开系统文件夹：' + error.message + '。可复制下方路径。' })
        } finally { setWorking(false) }
      }
      async function copy() {
        try {
          await navigator.clipboard.writeText(display)
          setMessage({ path: display, text: '已复制路径。' })
        } catch (_error) {
          setMessage({ path: display, error: true, text: '无法自动复制，请选中路径后手动复制。' })
        }
      }
      return h('div', { className: 'dcm-desk-folder' },
        h('strong', { className: 'dcm-sub' }, STORAGE_LABELS[kind]),
        h('div', { className: 'dcm-btn-group' },
          deskButton('打开文件夹', openFolder, { disabled: working || !display, 'aria-label': '打开' + STORAGE_LABELS[kind] }),
          deskButton('复制路径', copy, { disabled: !display, 'aria-label': '复制' + STORAGE_LABELS[kind] + '路径' }),
        ),
        display && h('code', { className: 'dcm-sub dcm-desk-path' }, display),
        message && deskStatus(message.text, message.error),
      )
    }

    function DeskConfirm({ label, explanation, identity, disabled, onConfirm }) {
      var [shown, setShown] = React.useState(null)
      var confirmation = React.useRef(null)
      var trigger = React.useRef(null)
      var open = shown !== null && shown === identity && !disabled
      React.useEffect(function () {
        if (open) confirmation.current?.focus()
        else if (shown !== null) setShown(null)
      }, [open, shown])
      function cancel() {
        setShown(null)
        trigger.current?.focus()
      }
      return h('div', { className: 'dcm-desk-confirm', onKeyDown: function (event) {
        if (open && event.key === 'Escape') { event.stopPropagation(); cancel() }
      } },
        deskButton(label, function () { setShown(identity) }, { className: 'dcm-btn-danger', disabled: disabled || open, ref: trigger, 'aria-expanded': open }),
        open && h('div', { className: 'dcm-desk-confirm-body' },
          h('p', { className: 'dcm-sub' }, explanation),
          h('div', { className: 'dcm-btn-group' },
            deskButton('取消', cancel, { ref: confirmation }),
            deskButton('确认' + label, function () { if (open) { setShown(null); onConfirm() } }, { className: 'dcm-btn-danger' }),
          ),
        ),
      )
    }

    function draftControls({ draft, changed, stale, busy, start, discard, save }) {
      return h('div', { className: 'dcm-desk-stack' },
        stale && deskStatus('此草稿基于旧版本。未覆盖已保存内容；请复制所需文字，再放弃草稿并重新编辑最新版。', true),
        h('div', { className: 'dcm-btn-group' }, draft ? [
          h('span', { key: 'label', className: 'dcm-badge' }, changed || stale ? '未保存草稿' : '编辑中'),
          deskButton('保存修改', save, { key: 'save', className: 'dcm-btn-primary', disabled: busy || stale || !changed }),
          deskButton(stale ? '放弃草稿，查看最新版' : '取消编辑', discard, { key: 'cancel', disabled: busy }),
        ] : deskButton('编辑全文', start, { className: 'dcm-btn-primary', disabled: busy })),
      )
    }

    function deskTextField(label, value, change, disabled, multiline, extra) {
      return h('label', { className: 'dcm-desk-field' },
        h('span', null, label),
        h(multiline ? 'textarea' : 'input', Object.assign({
          className: multiline ? 'dcm-textarea' : 'dcm-input', value: value || '', readOnly: !change, disabled,
          onChange: change && function (event) { change(event.target.value) },
        }, extra)),
      )
    }

    function turnImages(turn) {
      return (turn.attachments || []).filter(function (item) { return item && (item.type === 'image' || item.imageId != null) })
    }

    function imageOrigin(origin) {
      return ({ user: '用户上传', generated: '助手生成', edited: '助手修图' })[origin] || '来源未标注'
    }

    function imageDataUrl(data) {
      if (!data || !/^image\/(?:png|gif|jpeg|webp)$/i.test(data.mediaType) ||
          typeof data.data !== 'string' || !/^[a-z0-9+/]+=*$/i.test(data.data)) return ''
      return 'data:' + data.mediaType + ';base64,' + data.data
    }

    function DeskImage({ scope, family, turnId, imageId, name, thumbnail, generation }) {
      var element = React.useRef(null)
      var [visible, setVisible] = React.useState(!thumbnail)
      var [decodeError, setDecodeError] = React.useState(false)
      React.useEffect(function () {
        if (visible || !element.current || typeof IntersectionObserver !== 'function') return
        var observer = new IntersectionObserver(function (entries) {
          if (entries.some(function (entry) { return entry.isIntersecting })) { setVisible(true); observer.disconnect() }
        })
        observer.observe(element.current)
        return function () { observer.disconnect() }
      }, [visible])
      var request = { op: 'image_read', family, turnId, imageId }
      if (thumbnail) request.thumbnail = true
      var read = useDeskRead(request, visible, generation, scope)
      var url = imageDataUrl(read.data)
      React.useEffect(function () { setDecodeError(false) }, [url])
      return h('div', { className: thumbnail ? 'dcm-desk-thumbnail' : 'dcm-desk-original', ref: element },
        !visible || read.pending ? (thumbnail ? h('span', null, '图片预览') : deskStatus('正在读取原图…'))
          : !url || decodeError ? (thumbnail ? h('span', null, '无缩略图')
            : h('div', { className: 'dcm-btn-group' }, deskStatus('原图不可用' + (read.error ? '：' + read.error.message : '：浏览器无法显示此图片。'), true),
              read.error && deskButton('重试', read.retry)))
            : h('img', { src: url, alt: thumbnail ? '' : (name || '归档原图'), onError: function () { setDecodeError(true) } }),
      )
    }

    function DeskTurn({ family, turn, view, state, generation, timeZone }) {
      var scope = state.scope
      var key = family + ':turn:' + turn.id
      var draft = state.drafts[key]
      var version = turnIdentity(turn)
      var stale = Boolean(draft && draft.base !== version)
      var busy = Boolean(state.busy[family])
      var [selection, setSelection] = React.useState(null)
      var [preview, setPreview] = React.useState(null)
      var attachments = turnImages(turn)
      var fields = { userText: turn.userText || '', assistantText: turn.assistantText || '' }
      var changed = draft && Object.keys(fields).some(function (side) { return draft.fields[side] !== fields[side] })
      var selected = !draft && selection && selection.version === version && selection.end > selection.start ? selection : null
      var previewImage = attachments.find(function (image) { return image.imageId && image.imageId === preview })
      var args = { turnId: turn.id, expectedVersion: turn.contentVersion }
      var validVersion = Number.isSafeInteger(turn.contentVersion) && turn.contentVersion > 0
      function edit(patch, text, callback) {
        if (!validVersion) return
        return deskMutation(scope, family, Object.assign({ op: 'archive_edit' }, args, patch), text, callback)
      }
      function rememberSelection(side, event) {
        var control = event.currentTarget
        var start = control.selectionStart
        var end = control.selectionEnd
        setSelection(end > start ? { version, side, start, end } : null)
      }
      function save() {
        if (stale || !changed || deskStore(scope).get().drafts[key] !== draft) return
        var patch = {}
        Object.keys(fields).forEach(function (side) { if (draft.fields[side] !== fields[side]) patch[side] = draft.fields[side] })
        edit(patch, '归档已保存为人工修订。', function () { if (deskStore(scope).get().drafts[key] === draft) setDeskDraft(scope, key, null) })
      }
      function forget() {
        if (!selected || deskStore(scope).get().drafts[key]) return
        var text = fields[selected.side]
        edit({ [selected.side]: text.slice(0, selected.start) + text.slice(selected.end) }, '已从本库忘记选中片段。', function () { setSelection(null) })
      }
      return h('article', { className: 'dcm-desk-stack' },
        h('div', { className: 'dcm-head' },
          h('h3', { className: 'dcm-title' }, (turn.sessionTitle || turn.sessionId || '未命名会话') + ' · 第 ' + (turn.turnNumber ?? turn.id) + ' 轮'),
          turn.edited && h('span', { className: 'dcm-badge' }, '已人工修订'),
        ),
        h('p', { className: 'dcm-sub' }, [formatLocalTime(turn.createdAt, timeZone), '归档 #' + turn.id, '版本 ' + turn.contentVersion].filter(Boolean).join(' · ')),
        turn.sessionTitle && turn.sessionId && h('p', { className: 'dcm-sub' }, '会话 ID：', h('code', null, turn.sessionId)),
        turn.sessionId && deskButton('筛选此会话', function () {
          var filter = Object.assign({}, view.filters, { sessionId: turn.sessionId })
          updateDeskView(scope, family, 'archive', { input: filter, filters: filter, before: null, stack: [], selected: null })
        }),
        h('div', { className: 'dcm-desk-turn-fields' }, Object.keys(fields).map(function (side) {
          return h('div', { key: side, className: 'dcm-desk-stack' }, deskTextField(side === 'userText' ? '用户原话' : '助手答复', draft ? draft.fields[side] : fields[side],
            draft && function (value) { setDeskDraft(scope, key, { base: draft.base, fields: Object.assign({}, (deskStore(scope).get().drafts[key] || draft).fields, { [side]: value }) }) }, busy, true,
            !draft ? { onSelect: function (event) { rememberSelection(side, event) } } : undefined))
        })),
        draftControls({ draft, changed, stale, busy: busy || !validVersion,
          start: function () { if (!deskStore(scope).get().drafts[key]) setDeskDraft(scope, key, { base: version, fields }) },
          discard: function () { setDeskDraft(scope, key, null) }, save }),
        !draft && h('p', { className: 'dcm-sub' }, '在任一侧选中原文，可仅忘记这段。'),
        selected && h(DeskConfirm, { label: '忘记这段', identity: version + ':' + selected.side + ':' + selected.start + ':' + selected.end,
          disabled: busy || !validVersion, onConfirm: forget,
          explanation: '只移除' + (selected.side === 'userText' ? '用户原话' : '助手答复') + '中选中的 ' + (selected.end - selected.start) + ' 个文本位置：「' + fields[selected.side].slice(selected.start, selected.end).slice(0, 160) + '」。在本库内不可恢复，不会修改 DSH 原会话。' }),
        h('section', { className: 'dcm-desk-stack' },
          h('h4', { className: 'dcm-title' }, '本轮图片（' + attachments.length + '）'),
          !attachments.length && h('p', { className: 'dcm-sub' }, '此轮没有已记录的图片。'),
          attachments.map(function (image, index) {
            return h('div', { className: 'dcm-wiki-item', key: image.imageId || index },
              h('strong', null, image.name || '未命名图片'),
              h('span', { className: 'dcm-sub' }, imageOrigin(image.origin)),
              image.imageId ? h('div', { className: 'dcm-btn-group' },
                deskButton(preview === image.imageId ? '收起原图' : '查看原图', function () { setPreview(preview === image.imageId ? null : image.imageId) }),
                h(DeskConfirm, { label: '从本轮移除', identity: version + ':' + image.imageId,
                  disabled: busy || Boolean(draft) || !validVersion,
                  explanation: '只移除图片「' + (image.name || '未命名图片') + '」在本轮的关联。在本库内不可恢复；其他轮次和 DSH 原附件不受影响。',
                  onConfirm: function () { if (!deskStore(scope).get().drafts[key]) edit({ removeImageId: image.imageId }, '已移除本轮图片关联。') } }),
              ) : deskStatus('原图不可用：缺少图片标识。', true),
            )
          }),
          previewImage && h(DeskImage, { key: preview, family, turnId: turn.id, imageId: preview, name: previewImage.name, scope, generation }),
        ),
        draft && h('p', { className: 'dcm-sub' }, '请先保存或取消编辑，再操作原始归档和图片关联。'),
        h(DeskConfirm, { label: '删除整轮', identity: version, disabled: busy || Boolean(draft) || !validVersion,
          explanation: '将删除上方整轮原文、' + attachments.length + ' 个图片关联；受影响卡片 ' + (turn.affectedCards ?? 0) + ' 张。本库内不可恢复，不删除 DSH 原会话。',
          onConfirm: function () {
            if (deskStore(scope).get().drafts[key]) return
            deskMutation(scope, family, Object.assign({ op: 'archive_delete' }, args), '已从本库删除整轮。', function () {
              if ((deskStore(scope).get().views[family + ':archive'] || EMPTY_VIEW).selected === turn.id) updateDeskView(scope, family, 'archive', { selected: null })
            })
          } }),
      )
    }

    function DeskCard({ family, card, state }) {
      var scope = state.scope
      var key = family + ':card:' + card.slug
      var draft = state.drafts[key]
      var version = cardIdentity(card)
      var stale = Boolean(draft && draft.base !== version)
      var busy = Boolean(state.busy[family])
      var fields = cardFields(card)
      var changed = draft && Object.keys(fields).some(function (field) { return draft.fields[field] !== fields[field] })
      var validVersion = Number.isSafeInteger(card.cardUid) && card.cardUid > 0 && Number.isSafeInteger(card.revision) && card.revision > 0
      var args = { expectedCardUid: card.cardUid, expectedRevision: card.revision }
      return h('article', { className: 'dcm-desk-stack' },
        h('div', { className: 'dcm-head' }, h('h3', { className: 'dcm-title' }, '知识卡片 · ' + card.slug),
          h('span', { className: 'dcm-badge' }, '版本 ' + card.revision)),
        card.needsReview && deskStatus('待复核：部分来源已调整。请核查仍有效的来源，再保存更正。'),
        Object.entries({ title: '标题', summary: '摘要', content: '正文' }).map(function ([field, label]) {
          return h('div', { key: field }, deskTextField(label, draft ? draft.fields[field] : fields[field], draft && function (value) {
            setDeskDraft(scope, key, { base: draft.base, fields: Object.assign({}, (deskStore(scope).get().drafts[key] || draft).fields, { [field]: value }) })
          }, busy, field !== 'title'))
        }),
        draftControls({ draft, changed, stale, busy: busy || !validVersion,
          start: function () { if (!deskStore(scope).get().drafts[key]) setDeskDraft(scope, key, { base: version, fields }) },
          discard: function () { setDeskDraft(scope, key, null) },
          save: function () {
            if (!validVersion || stale || !changed || deskStore(scope).get().drafts[key] !== draft || !draft.fields.title.trim()) return
            deskMutation(scope, family, Object.assign({ op: 'upsert_card', card: Object.assign({ slug: card.slug }, draft.fields) }, args),
              '知识卡片已保存。', function () { if (deskStore(scope).get().drafts[key] === draft) setDeskDraft(scope, key, null) })
          } }),
        draft && !draft.fields.title.trim() && deskStatus('请输入卡片标题。', true),
        h('div', { className: 'dcm-btn-group' }, h('span', { className: 'dcm-sub' }, '来源轮次：'),
          card.sourceTurnIds?.length ? card.sourceTurnIds.map(function (id) {
            return deskButton('归档 #' + id, function () { deskJump(scope, family, 'archive', id) }, { key: id })
          }) : h('span', { className: 'dcm-sub' }, '暂无有效来源记录'),
        ),
        h(DeskConfirm, { label: '删除卡片', identity: version, disabled: busy || Boolean(draft) || !validVersion,
          explanation: '只删除此卡片，保留原始对话；可从「已删除卡片」恢复。',
          onConfirm: function () {
            if (deskStore(scope).get().drafts[key]) return
            deskMutation(scope, family, Object.assign({ op: 'delete_card', slug: card.slug }, args), '卡片已移至已删除记录。', function () {
              if ((deskStore(scope).get().views[family + ':cards'] || EMPTY_VIEW).selected === card.slug) updateDeskView(scope, family, 'cards', { selected: null })
            })
          } }),
      )
    }

    function DeskPersona({ family, persona, personaError, state }) {
      var scope = state.scope
      var record = persona || {}
      var key = family + ':persona'
      var draft = state.drafts[key]
      var version = String(record.revision || 'default')
      var stale = Boolean(draft && draft.base !== version)
      var busy = Boolean(state.busy[family])
      var savedText = String(record.text || '')
      var currentText = draft ? draft.text : savedText
      var changed = Boolean(draft && draft.text !== savedText)
      var trimmedEmpty = Boolean(draft && !String(draft.text || '').trim())
      var hasCustomFile = Boolean(record.exists)
      if (personaError || !persona) return deskStatus('家族人设暂不可读取：' + (personaError || '请在存储位置中检查人设目录。'), true)
      return h('section', { className: 'dcm-desk-detail dcm-desk-stack', 'aria-label': '家族人设' },
        h('div', { className: 'dcm-head' },
          h('h3', { className: 'dcm-title' }, '家族对话人设 · ' + family),
          h('span', { className: 'dcm-badge' }, hasCustomFile ? '专属 persona.md 已生效' : '内置默认（编辑保存后生成 persona.md）'),
        ),
        h('p', { className: 'dcm-sub' },
          '按模型家族独立存储于下方 persona.md。支持占位符 {{model}} 与 {{family}}（其余双花括号按字面安全保留）。直连模型下一轮即生效；AGY 桥接模型（Gemini / Claude）新开对话即生效。'
        ),
        record.path && h('code', { className: 'dcm-sub dcm-desk-path' }, record.path),
        deskTextField('人设全文', currentText, draft && function (value) {
          setDeskDraft(scope, key, { base: draft.base, text: value })
        }, busy, true, { rows: 6 }),
        h('span', { className: 'dcm-sub' }, utf8ByteCount(currentText) + ' / 16384 字节'),
        trimmedEmpty && deskStatus('人设文本不能为空；如需恢复内置默认人设，请取消编辑后点击「恢复内置默认」。', true),
        draftControls({
          draft,
          changed: changed && !trimmedEmpty,
          stale,
          busy,
          start: function () { if (!deskStore(scope).get().drafts[key]) setDeskDraft(scope, key, { base: version, text: savedText }) },
          discard: function () { setDeskDraft(scope, key, null) },
          save: function () {
            if (stale || !changed || trimmedEmpty || deskStore(scope).get().drafts[key] !== draft) return
            deskMutation(scope, family, { op: 'persona_save', text: draft.text, expectedRevision: version },
              '家族人设已写入 persona.md。', function () { if (deskStore(scope).get().drafts[key] === draft) setDeskDraft(scope, key, null) })
          },
        }),
        hasCustomFile && h(DeskConfirm, {
          label: '恢复内置默认',
          identity: family + ':persona:' + version,
          disabled: busy || Boolean(draft),
          explanation: '将删除当前家族目录下的专属 persona.md 文件，恢复使用内置默认人设模板。对话归档与知识卡片不受影响。',
          onConfirm: function () {
            if (deskStore(scope).get().drafts[key]) return
            deskMutation(scope, family, { op: 'persona_reset', expectedRevision: version }, '已移除专属 persona.md，恢复内置默认人设。')
          },
        }),
      )
    }

    function DeskOverview({ family, data, busy, scope }) {
      return h('details', { className: 'dcm-desk-overview', open: undefined },
        h('summary', null, '核心速览 · ' + (data.overviewCleared ? '已手动清空' : data.overview ? '可查看' : '尚未生成')),
        h('div', { className: 'dcm-desk-stack' },
          data.overview ? h('p', { className: 'dcm-wiki-pre' }, data.overview) :
            deskStatus(data.overviewCleared ? '自动整理不会回填，直到你主动重新生成。' : '当前家族还没有核心速览。'),
          h('div', { className: 'dcm-btn-group' },
            h(DeskConfirm, { label: '清空速览', identity: family + ':' + (data.overview || ''), disabled: busy || data.overviewCleared,
              explanation: '只清空当前家族的核心速览，不删知识卡片或对话归档。',
              onConfirm: function () { deskMutation(scope, family, { op: 'clear_overview' }, '已清空核心速览。') } }),
            deskButton('重新生成', function () { deskMutation(scope, family, { op: 'rebuild_overview' }, '已重新生成核心速览。') }, { disabled: busy }),
          ),
        ),
      )
    }

    function DeskFilters({ scope, family, tab, view, busy, timeZone }) {
      var [error, setError] = React.useState('')
      var input = view.input
      function field(label, key, type, placeholder) {
        return h('label', { className: 'dcm-desk-field', key }, h('span', null, label),
          h('input', { type, className: 'dcm-input', placeholder, value: input[key], onChange: function (event) {
            var current = (deskStore(scope).get().views[family + ':' + tab] || EMPTY_VIEW).input
            updateDeskView(scope, family, tab, { input: Object.assign({}, current, { [key]: event.target.value }) })
            setError('')
          } }))
      }
      function apply(event) {
        event.preventDefault()
        if (input.dateFrom && input.dateTo && input.dateFrom > input.dateTo) { setError('开始日期不能晚于结束日期。'); return }
        updateDeskView(scope, family, tab, Object.assign(deskPageStart(), { filters: Object.assign({}, input, { query: input.query.trim(), sessionId: input.sessionId.trim() }) }))
      }
      return h('form', { className: 'dcm-desk-stack', onSubmit: apply, 'aria-label': '筛选' },
        h('div', { className: 'dcm-desk-filter-fields' },
          field('关键词', 'query', 'search', tab === 'archive' ? '搜索用户原话与助手答复' : tab === 'images' ? '文件名或相关对话' : '标题、摘要或卡片标识'),
          tab !== 'cards' && [field('会话 ID（可选）', 'sessionId', 'text', '在归档详情可查看会话 ID'), field('开始日期', 'dateFrom', 'date'), field('结束日期', 'dateTo', 'date')],
        ),
        h('div', { className: 'dcm-btn-group' },
          h('button', { type: 'submit', className: 'dcm-btn dcm-btn-primary', disabled: busy }, '搜索'),
          deskButton('清除筛选', function () { setError(''); updateDeskView(scope, family, tab, Object.assign(deskPageStart(), { input: EMPTY_FILTERS, filters: EMPTY_FILTERS })) }, { disabled: busy }),
          view.filters.query && h('span', { className: 'dcm-badge' }, '关键词：' + view.filters.query),
          view.filters.sessionId && h('span', { className: 'dcm-badge' }, '已按会话筛选'),
          (view.filters.dateFrom || view.filters.dateTo) && h('span', { className: 'dcm-badge' }, (view.filters.dateFrom || '不限') + ' 至 ' + (view.filters.dateTo || '不限')),
          timeZone && h('span', { className: 'dcm-badge' }, '时区：' + timeZone),
        ),
        error && deskStatus(error, true),
      )
    }

    function DeskPagination({ view, next, busy, move }) {
      return h('nav', { className: 'dcm-btn-group', 'aria-label': '分页' },
        deskButton('上一页', function () { move(view.stack.at(-1), view.stack.slice(0, -1)) }, { disabled: busy || !view.stack.length }),
        h('span', { className: 'dcm-sub', role: 'status' }, '第 ' + (view.stack.length + 1) + ' 页'),
        deskButton('下一页', function () { move(next, view.stack.concat([view.before])) }, { disabled: busy || next == null }),
      )
    }

    function deskListButton({ id, selected, title, meta, preview, onClick, extra }) {
      return h('button', { key: id, type: 'button', className: 'dcm-desk-item', 'aria-current': selected ? 'true' : undefined, onClick },
        extra, h('strong', null, title), meta && h('span', { className: 'dcm-sub' }, meta),
        preview && h('span', { className: 'dcm-desk-snippet dcm-sub' }, preview),
      )
    }

    function DeskRecords({ family, tab, state, layout, summary, generation, locale }) {
      var scope = state.scope
      var view = state.views[family + ':' + tab] || EMPTY_VIEW
      var filters = view.filters
      var busy = Boolean(state.busy[family])
      var dated = tab !== 'cards' && Boolean(filters.dateFrom || filters.dateTo)
      var listRequest = { op: tab === 'archive' ? 'archive_list' : 'image_list', family, query: filters.query, before: view.before ?? undefined, limit: tab === 'images' ? 16 : 24 }
      if (tab !== 'cards') Object.keys(EMPTY_FILTERS).filter(function (key) { return key !== 'query' }).forEach(function (key) { listRequest[key] = filters[key] || undefined })
      if (dated && view.expectedTimeZone) listRequest.expectedTimeZone = view.expectedTimeZone
      // The stack identity distinguishes a restarted first page from an earlier identical request in another mount.
      var list = useDeskRead(listRequest, tab !== 'cards', generation, scope, dated ? view.stack : undefined)
      var pageZone = list.data?.effectiveTimeZone
      var reset = dated && Boolean(list.data?.paginationReset || (pageZone && view.selected != null && view.selectionTimeZone && pageZone !== view.selectionTimeZone))
      function currentView() {
        return deskRevision === generation && (deskStore(scope).get().views[family + ':' + tab] || EMPTY_VIEW) === view
      }
      React.useEffect(function () {
        if (reset && currentView()) updateDeskView(scope, family, tab, Object.assign(deskPageStart(), { zoneResetNotice: true }))
      }, [reset, view, scope, family, tab, generation])
      var selected = reset ? null : view.selected
      function move(before, stack) {
        if (!reset && currentView()) updateDeskView(scope, family, tab, { before, stack, expectedTimeZone: dated ? pageZone : null, zoneResetNotice: false })
      }
      var detailRequest = { op: tab === 'archive' ? 'archive_get' : 'card_get', family }
      detailRequest[tab === 'archive' ? 'turnId' : 'slug'] = selected
      var detail = useDeskRead(detailRequest, selected != null && tab !== 'images', generation, scope)
      var rows = []
      var next = null
      var resultLabel = tab === 'archive' ? '归档列表' : tab === 'cards' ? '知识卡片列表' : '家族图库'
      if (tab === 'cards' && summary.data) {
        var normalized = filters.query.toLowerCase()
        var all = (summary.data.cards || []).filter(function (card) {
          return [card.title, card.summary, card.slug].some(function (s) { return String(s || '').toLowerCase().includes(normalized) })
        })
        var offset = view.before ?? 0
        rows = all.slice(offset, offset + 24)
        next = all.length > offset + 24 ? offset + 24 : null
      } else if (list.data) {
        rows = list.data.items || []
        next = list.data.nextBefore
      }
      var focusTarget = React.useRef('')
      var listRegion = React.useRef(null)
      var detailRegion = React.useRef(null)
      React.useEffect(function () {
        if (!focusTarget.current) return
        var region = focusTarget.current === 'list' ? listRegion.current : detailRegion.current
        focusTarget.current = ''
        region?.focus()
      }, [family, tab, selected])
      function pick(id) {
        if (reset || !currentView()) return
        if (id !== selected) focusTarget.current = id == null ? 'list' : 'detail'
        updateDeskView(scope, family, tab, { selected: id, selectionTimeZone: dated && id != null ? pageZone : null })
      }
      var activeTz = normalizeClientZone(list.data && list.data.effectiveTimeZone)
        || normalizeClientZone(detail.data && detail.data.effectiveTimeZone)
        || normalizeClientZone(summary.data && summary.data.effectiveTimeZone)
        || detectBrowserTimeZone()
      var result = function (row) {
        if (tab === 'archive') {
          var images = turnImages(row)
          return deskListButton({ id: row.id, selected: selected === row.id,
            title: (row.sessionTitle || row.sessionId || '未命名会话') + ' · 第 ' + (row.turnNumber ?? row.id) + ' 轮',
            meta: [formatLocalTime(row.createdAt, activeTz), row.edited ? '已人工修订' : '', images.length ? images.length + ' 张图' : ''].filter(Boolean).join(' · '),
            preview: (row.userPreview || row.userText || row.assistantPreview || row.assistantText || '').slice(0, 180), onClick: function () { pick(row.id) } })
        }
        if (tab === 'cards') {
          return deskListButton({ id: row.cardUid || row.slug, selected: selected === row.slug, title: row.title || row.slug,
            meta: (row.needsReview ? '待复核 · ' : '') + row.slug, preview: row.summary, onClick: function () { pick(row.slug) } })
        }
        var id = row.turnId + ':' + row.imageId
        return deskListButton({ id, selected: selected?.id === id, title: row.name || '未命名图片',
          meta: imageOrigin(row.origin) + (row.width && row.height ? ' · ' + row.width + ' × ' + row.height : ''),
          extra: h(DeskImage, { family, turnId: row.turnId, imageId: row.imageId, name: row.name, thumbnail: true, scope, generation }),
          onClick: function () { pick(Object.assign({ id }, row)) } })
      }
      var draftKey = family + ':' + (tab === 'archive' ? 'turn' : 'card') + ':' + selected
      var unavailableDraft = detail.error && state.drafts[draftKey]
      var detailContent = selected == null ? h('div', { className: 'dcm-desk-empty' }, deskStatus('从列表选择一条记录查看详情。'))
        : tab === 'images' ? h('article', { className: 'dcm-desk-stack' }, h('h3', { className: 'dcm-title' }, selected.name || '原图'),
          h('p', { className: 'dcm-sub' }, [imageOrigin(selected.origin), selected.sessionTitle || selected.sessionId, formatLocalTime(selected.createdAt, activeTz)].filter(Boolean).join(' · ')),
          h(DeskImage, { key: selected.id, family, turnId: selected.turnId, imageId: selected.imageId, name: selected.name, scope, generation }),
          deskButton('查看来源轮次', function () { deskJump(scope, family, 'archive', selected.turnId) }))
        : !detail.data ? h(React.Fragment, null, deskReadStatus(detail, '读取详情'), unavailableDraft &&
          h('div', { className: 'dcm-desk-stack' }, deskStatus('记录暂不可读取。草稿未丢失，可选中文字复制，不会提交到本库。'),
            Object.entries(unavailableDraft.fields).map(function ([field, value]) {
              var label = { userText: '用户原话', assistantText: '助手答复', title: '标题', summary: '摘要', content: '正文' }[field]
              return h('div', { key: field }, deskTextField(label, value, null, false, field !== 'title'))
            }),
            deskButton('放弃草稿', function () { setDeskDraft(scope, draftKey, null) })))
          : tab === 'archive' && detail.data.turn ? h(DeskTurn, { key: family + ':' + selected, family, turn: detail.data.turn, view, state, generation, timeZone: activeTz })
            : tab === 'cards' && detail.data.card ? h(DeskCard, { key: family + ':' + selected, family, card: detail.data.card, state })
              : deskStatus('找不到这条记录。它可能已从记忆库移除。', true)
      var read = tab === 'cards' ? summary : list
      return h('div', { className: 'dcm-desk-workspace', 'data-detail': selected != null, 'data-layout': layout },
        h('section', { className: 'dcm-desk-list', 'aria-label': resultLabel, ref: listRegion, tabIndex: -1 },
          h(DeskFilters, { key: family + ':' + tab, scope, family, tab, view, busy, timeZone: activeTz }),
          reset ? deskStatus(usesEnglish(locale) ? 'Returning to page 1 in the current time zone…' : '正在按当前时区返回第一页…') : !read.data ? deskReadStatus(read, '读取' + resultLabel) : h(React.Fragment, null,
            dated && view.zoneResetNotice && deskStatus(usesEnglish(locale) ? 'The time zone changed. You’re back on page 1.' : '时区已更改，已返回第一页。'),
            rows.length ? h('div', { className: tab === 'images' ? 'dcm-desk-gallery' : 'dcm-desk-stack' }, rows.map(result))
              : deskStatus(view.before != null ? '这一页没有记录，请返回上一页。' : '没有匹配的记录。可清除筛选或切换家族。'),
            h(DeskPagination, { next, view, busy, move })),
          tab === 'cards' && summary.data && h(DeskCardHistory, { family, state, history: summary.data.deletedHistory || [], timeZone: activeTz }),
        ),
        h('section', { className: 'dcm-desk-detail', 'aria-label': '当前记录详情', ref: detailRegion, tabIndex: -1 },
          selected != null && deskButton('← 返回列表', function () { pick(null) }, { className: 'dcm-desk-back' }),
          detailContent,
        ),
      )
    }

    function DeskCardHistory({ family, state, history, timeZone }) {
      var scope = state.scope
      var busy = Boolean(state.busy[family])
      return h('details', { className: 'dcm-desk-overview' },
        h('summary', null, '已删除卡片（' + history.length + '）'),
        h('div', { className: 'dcm-desk-stack' },
          h('p', { className: 'dcm-sub' }, '这里只管理卡片副本，不会修改来源对话。'),
          history.map(function (row) {
            function restore() {
              var currentView = deskStore(scope).get().views[family + ':cards'] || EMPTY_VIEW
              var intent = deskStore(scope).get().intent
              deskMutation(scope, family, { op: 'restore_card', historyId: row.historyId }, '卡片已恢复，可编辑后保存。', function (data) {
                var card = data.restored
                if (card?.slug && deskStore(scope).get().intent === intent && deskStore(scope).get().tab === 'cards' && (deskStore(scope).get().views[family + ':cards'] || EMPTY_VIEW) === currentView) {
                  var draftKey = family + ':card:' + card.slug
                  if (!deskStore(scope).get().drafts[draftKey]) setDeskDraft(scope, draftKey, { base: cardIdentity(card), fields: cardFields(card) })
                  deskJump(scope, family, 'cards', card.slug)
                }
              })
            }
            return h('div', { className: 'dcm-wiki-item', key: row.historyId },
              h('strong', null, row.title || row.slug),
              h('span', { className: 'dcm-sub' }, formatLocalTime(row.archivedAt, timeZone)),
              row.summary && h('p', { className: 'dcm-desk-snippet dcm-sub' }, row.summary),
              h('div', { className: 'dcm-btn-group' }, deskButton('恢复后编辑', restore, { disabled: busy }),
                h(DeskConfirm, { label: '永久移除此副本', identity: family + ':' + row.historyId, disabled: busy,
                  explanation: '移除后此副本不可恢复，不会删除来源对话。',
                  onConfirm: function () { deskMutation(scope, family, { op: 'purge_card_history', historyId: row.historyId }, '已永久移除此卡片副本。') } }),
              ),
            )
          }),
        ),
      )
    }

    // Each mount loads its own state and pins its scope. A newly mounted desk never
    // chooses the key from another mount's cache or inherits a prior store's drafts.
    function DeskView(props) {
      var generation = React.useSyncExternalStore(subscribeDesk, getDeskRevision)
      var routeRequest = { op: 'state' }
      if (props.activeRoute) { routeRequest.provider = props.activeRoute.provider; routeRequest.model = props.activeRoute.model }
      var catalog = useDeskRead(routeRequest, true, generation)
      var pool = catalog.data || catalog.cached
      var incoming = storageScope(pool?.storage)
      var [scope, setScope] = React.useState(null)
      React.useEffect(function () {
        if (incoming && !scope) setScope(incoming)
      }, [incoming?.key, scope?.key])
      if (incoming && scope && incoming.key !== scope.key) {
        var drafts = deskStore(scope).get().drafts
        return h('div', { className: 'dcm-desk-inner' }, deskStatus(STORAGE_CHANGED, true),
          Object.keys(drafts).length > 0 && h('details', { className: 'dcm-desk-overview' },
            h('summary', null, '载入前可复制本页未保存草稿（只读）'),
            h('textarea', { className: 'dcm-input', rows: 8, readOnly: true, value: JSON.stringify(drafts, null, 2) })),
          deskButton('载入当前库', function () { setScope(incoming) }))
      }
      if (!incoming || !scope) return h('div', { className: 'dcm-desk-inner' },
        catalog.data && !incoming ? deskStatus('宿主未返回可用的存储状态。', true) : deskReadStatus(catalog, '读取家族'))
      return h(BoundDeskView, Object.assign({}, props, { key: scope.key, scope, generation: catalog.cachedGeneration, pool }))
    }

    function BoundDeskView({ layout, windowAction, windowLabel, activeRoute, scope, generation, pool, locale }) {
      var store = deskStore(scope)
      var state = React.useSyncExternalStore(subscribeDesk, store.get)
      var families = new Map()
      ;(pool?.families || []).concat(pool?.builtinFamilies || []).forEach(function (row) {
        var id = row.family || row.id
        if (id && !families.has(id)) families.set(id, row.label || id)
      })
      var available = Boolean(pool.storage.active && pool.storage.healthy)
      var family = available ? state.family || pool.activeFamily || families.keys().next().value || '' : ''
      if (family && !families.has(family)) families.set(family, family)
      var summary = useDeskRead({ op: 'desk_family', family }, Boolean(family), generation, scope)
      var busy = Boolean(state.busy[family])
      var notice = state.notices[family]
      var [navError, setNavError] = React.useState('')
      var routeKey = activeRoute && JSON.stringify([activeRoute.sessionId, activeRoute.provider, activeRoute.model])
      var entryIntent = React.useMemo(function () { return store.get().intent }, [routeKey])
      React.useEffect(function () {
        if (routeKey && routeKey !== store.get().lastSessionRoute && family && pool.activeFamily) {
          store.set({ lastSessionRoute: routeKey })
          if (store.get().intent === entryIntent) setDeskFamily(scope, pool.activeFamily)
        }
      }, [routeKey, pool.activeFamily, family, entryIntent])
      return h('div', { className: 'dcm-desk', 'aria-label': '记忆库管理台', 'data-presentation': layout },
        h('div', { className: 'dcm-desk-inner' },
          h('header', { className: 'dcm-desk-header' },
            h('div', { className: 'dcm-head' },
              h('div', { className: 'dcm-desk-heading' },
                h('h2', null, '记忆库'), h('span', { className: 'dcm-sub' }, '仅管理' + MODE_ZH + '的家族记忆，不修改 DSH 原会话。'),
              ),
              h('div', { className: 'dcm-btn-group' },
                windowAction && deskButton(windowLabel, function () {
                  try { windowAction(); setNavError('') }
                  catch (error) { setNavError(error.message || '无法切换窗口。') }
                }),
                deskButton('刷新', deskInvalidate, { disabled: busy }),
              ),
            ),
            navError && deskStatus(navError, true),
            h(StorageHealth, { storage: pool.storage }),
            family && h('div', { className: 'dcm-desk-family' },
              h('label', { className: 'dcm-desk-field' }, '模型家族',
                h('select', { className: 'dcm-input', value: family, onChange: function (event) { setDeskFamily(scope, event.target.value) } },
                  Array.from(families).map(function ([id, label]) { return h('option', { key: id, value: id }, label === id ? id : label + ' · ' + id) }))),
            ),
            family && summary.data?.paths && h('details', { className: 'dcm-desk-overview' },
              h('summary', null, '当前家族的存储目录'),
              h('div', { className: 'dcm-storage-grid' }, STORAGE_KEYS.map(function (kind) {
                var path = summary.data.paths[kind]
                return path && h(DeskFolder, { key: kind + ':' + path, scope, kind, family, path })
              }))),
            family && h('nav', { className: 'dcm-desk-tabs', 'aria-label': '记忆库分类' },
              Object.entries(DESK_TABS).map(function ([key, label]) {
                return deskButton(label, function () { store.set({ tab: key }) }, { key, 'aria-current': state.tab === key ? 'page' : undefined })
              })),
          ),
          !available && deskStatus('请到「设置 → ' + MODE_ZH + ' → 存储位置」处理后刷新。'),
          pool.storage.lastResult?.message && deskStatus(pool.storage.lastResult.message),
          busy && deskStatus('正在处理当前家族的操作…'),
          notice && deskStatus(notice.text, notice.error),
          state.tab === 'persona'
            ? (family ? (summary.data ? h(DeskPersona, { key: family, family, persona: summary.data.persona, personaError: summary.data.personaError, state }) : deskReadStatus(summary, '读取家族人设')) : null)
            : h(React.Fragment, null,
                summary.data ? h(DeskOverview, { key: family, family, data: summary.data, busy, scope }) :
                  (family && summary.error && state.tab !== 'cards' ? deskReadStatus(summary, '读取家族概览') : null),
                family && h(DeskRecords, { family, tab: state.tab, state, layout, summary, generation, locale }),
              ),
        ),
      )
    }

    var deskLayout = null

    function memoryIcon(props) {
      return h('svg', { width: props.size || 16, height: props.size || 16, viewBox: '0 0 24 24',
        fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
        h('rect', { x: 3.5, y: 5, width: 17, height: 15, rx: 2 }),
        h('path', { d: 'M3.5 10h17m-10.5 4h4' }),
      )
    }

    function openMemoryDesk() {
      if (!deskLayout) throw new Error('宿主的一级面板导航尚未就绪。')
      deskLayout.selectPanel(DESK_ID)
    }

    function DeskSettingsEntry({ scope, close }) {
      var [error, setError] = React.useState('')
      function jumpToDesk(targetTab) {
        try {
          if (targetTab) deskStore(scope).set({ tab: targetTab })
          openMemoryDesk()
          if (typeof close === 'function') close()
        } catch (failure) { setError(failure.message) }
      }
      return h('div', { className: 'dcm-desk-stack' },
        h('div', { className: 'dcm-btn-group' },
          deskButton('打开记忆库管理台', function () { jumpToDesk() }, { className: 'dcm-btn-primary' }),
          deskButton('编辑家族人设', function () { jumpToDesk('persona') }),
        ),
        error && deskStatus(error, true),
      )
    }

    function registerMemoryDesk(ctx) {
      ctx.slots.inject('main', function () {
        return ctx.slots.register({ name: 'main', key: DESK_ID }, function () { return h(DeskView, { layout: 'main', locale: ctx.locale }) })
      })
      ctx.slots.inject('sidebar.panellist', function () {
        return ctx.slots.register({ name: 'sidebar.panellist', id: DESK_ID, order: 29, label: '记忆库' }, memoryIcon)
      })
      if (typeof ctx.inject !== 'function') return
      ctx.inject(['layout'], function (scope) {
        var layout = scope.layout
        deskLayout = layout
        return function () { if (deskLayout === layout) deskLayout = null }
      })
      ctx.inject(['sidebarRightTabs', 'sidebarRight'], function (scope) {
        var controller = scope.sidebarRight
        var stops = []
        try {
          stops.push(scope.sidebarRightTabs.register({ id: DESK_ID, kind: DESK_ID, title: function () { return '记忆库' },
            guide: [{ id: DESK_ID, order: 29, title: function () { return '记忆库' },
              description: function () { return '在聊天旁查看并管理当前模型家族的人设、归档、卡片与图片。' }, icon: memoryIcon }] }))
          stops.push(scope.slots.inject('sidebar.right.pane.tab', function () {
            return scope.slots.register({ name: 'sidebar.right.pane.tab', key: DESK_ID }, function DeskSidebar(props) {
              var info = props.useTabInfo()
              var model = props.useProjection('modelSelection')
              var route = model?.next ?? model?.lastUsed
               var floating = info.panel.isFloating
               return h(DeskView, { layout: floating ? 'float' : 'sidebar', locale: ctx.locale,
                activeRoute: route && info.tab.visible ? { sessionId: props.sessionId, provider: route.provider, model: route.model } : null,
                windowLabel: floating ? '停靠回右侧栏' : '在窗口中打开',
                windowAction: function () {
                  if (floating) controller.dock(info.panel.id)
                  else controller.float(info.tab.id)
                },
              })
            })
          }))
          stops.push(scope.slots.inject('sidebar.right.pane.tab.title', function () {
            return scope.slots.register({ name: 'sidebar.right.pane.tab.title', key: DESK_ID }, function () {
              return h(React.Fragment, null, h(memoryIcon, { size: 14 }), h('span', null, '记忆库'))
            })
          }))
        } catch (error) {
          stops.reverse().forEach(function (stop) { if (typeof stop === 'function') stop() })
          throw error
        }
        return function () { stops.reverse().forEach(function (stop) { if (typeof stop === 'function') stop() }) }
      })
    }

    function utf8ByteCount(str) {
      try {
        return new TextEncoder().encode(String(str || '')).length
      } catch (_e) {
        return String(str || '').length
      }
    }

    function formatLocalTime(isoStr, timeZone) {
      var raw = String(isoStr || '').trim()
      if (!raw) return ''
      var d = new Date(raw)
      if (isNaN(d.getTime())) return raw.slice(0, 16).replace('T', ' ')
      var pad = function (n) { return String(n).padStart(2, '0') }
      var tz = normalizeClientZone(timeZone) || detectBrowserTimeZone()
      if (tz && typeof Intl !== 'undefined' && Intl.DateTimeFormat) {
        try {
          var parts = new Intl.DateTimeFormat('en-US', {
            timeZone: tz,
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            hourCycle: 'h23',
          }).formatToParts(d)
          var map = {}
          parts.forEach(function (p) { map[p.type] = p.value })
          if (map.year && map.month && map.day && map.hour != null && map.minute != null) {
            var hr = pad(Number(map.hour) % 24)
            return String(map.year).padStart(4, '0') + '-' + pad(Number(map.month)) + '-' + pad(Number(map.day)) + ' ' + hr + ':' + pad(Number(map.minute))
          }
        } catch (_e) {}
      }
      return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes())
    }

    function catalogOptions(items, value, placeholder, loaded) {
      var options = [h('option', { key: '', value: '', disabled: true }, placeholder)]
      if (value && !items.some(function (item) { return item.id === value })) {
        options.push(h('option', { key: value, value: value, disabled: true }, value + (loaded ? '（未在当前目录中）' : '')))
      }
      return options.concat(items.map(function (item) {
        var label = item.name === item.id ? item.name : item.name + '（' + item.id + '）'
        return h('option', { key: item.id, value: item.id }, label)
      }))
    }

    var STORAGE_LABELS = { dataDir: '记忆库主目录', mediaDir: '图片目录', personaDir: '人设目录', wikiDir: '卡片 Markdown 镜像目录' }
    var STORAGE_KEYS = Object.keys(STORAGE_LABELS)
    var STORAGE_OPERATIONS = { move: '搬迁当前库', attach: '接入已有库', create: '创建空库' }
    var RETAINED_COPY = '不会删除原位置的文件。之后的编辑或遗忘不会同步到保留的副本。'

    function StorageHealth({ storage }) {
      return h('div', { className: 'dcm-desk-stack' },
        !storage.healthy && deskStatus('存储位置异常。请检查下方原因，必要时到设置重新检测或重新定位。', true),
        (storage.issues || []).map(function (issue, i) { return h('div', { key: i }, deskStatus(issue, true)) }),
        storage.pending?.error && deskStatus('重启时未能应用位置：' + storage.pending.error, true),
      )
    }

    function storageDraft(paths) {
      return Object.fromEntries(STORAGE_KEYS.map(function (kind) { return [kind, paths[kind] ?? (kind === 'dataDir' ? '' : null)] }))
    }

    // Only a display preview. The Host canonicalizes, validates and resolves the actual paths.
    function storageFamilyPaths(paths, family) {
      function join(root, ...parts) {
        var sep = root.includes('\\') && !root.includes('/') ? '\\' : '/'
        return root.replace(/[\\/]+$/, '') + sep + parts.join(sep)
      }
      var data = paths.dataDir
      return {
        dataDir: join(data, family, 'kb.sqlite'),
        mediaDir: paths.mediaDir ? join(paths.mediaDir, family) : join(data, family, 'media'),
        personaDir: join(paths.personaDir || data, family, 'persona.md'),
        wikiDir: paths.wikiDir ? join(paths.wikiDir, family) : join(data, family, 'wiki'),
      }
    }

    function StoragePaths({ title, paths, derived }) {
      return h('div', { className: 'dcm-desk-stack' },
        h('strong', { className: 'dcm-sub' }, title),
        !paths ? deskStatus('没有可确认的生效位置。') : h('dl', { className: 'dcm-storage-paths' }, STORAGE_KEYS.map(function (kind) {
          return h('div', { key: kind }, h('dt', null, STORAGE_LABELS[kind]),
            h('dd', null, paths[kind] == null ? '跟随主目录' : h('code', { className: 'dcm-desk-path' }, paths[kind]),
              derived && h('code', { className: 'dcm-storage-preview dcm-desk-path' }, derived[kind])))
        })),
      )
    }

    function storageBytes(value) {
      if (typeof value !== 'number' || !Number.isFinite(value)) return '未能计算'
      if (value < 1024) return value + ' 字节'
      var unit = Math.min(4, Math.floor(Math.log(value) / Math.log(1024)))
      return (value / 1024 ** unit).toFixed(1) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][unit]
    }

    function StorageCheckPreview({ storage, check, operation = 'move' }) {
      var families = check.families || []
      return h('section', { className: 'dcm-detail-box', 'aria-label': '路径检查结果' },
        h('div', { className: 'dcm-storage-grid' },
          h(StoragePaths, { title: '当前使用', paths: storage.active }),
          h(StoragePaths, { title: '检查后的目标', paths: check.target })),
        deskStatus('受影响家族：' + (families.length ? families.join('、') : '未列出；下方为路径规则示例。')),
        (families.length ? families : ['<家族>']).map(function (family) {
          return h('details', { key: family, className: 'dcm-desk-overview', open: families.length <= 1 ? true : undefined },
            h('summary', null, '最终路径 · ' + family),
            h('div', { className: 'dcm-storage-grid' },
              storage.active && h(StoragePaths, { title: '当前路径', paths: storage.active, derived: storageFamilyPaths(storage.active, family) }),
              h(StoragePaths, { title: '目标路径', paths: check.target, derived: storageFamilyPaths(check.target, family) })))
        }),
        operation === 'move' ? deskStatus('预计搬运量：' + storageBytes(check.bytes)) : deskStatus('此操作不搬运当前数据。'),
        (check.volumes || []).length ? h('ul', { className: 'dcm-storage-list' }, check.volumes.map(function (volume) {
          return h('li', { key: volume.path }, h('code', { className: 'dcm-desk-path' }, volume.path),
            (operation === 'move' ? ' · 预计写入：' + storageBytes(volume.bytes) : '') + ' · 可用：' + storageBytes(volume.free))
        })) : deskStatus('未能计算目标卷空间。'),
        (check.warnings || []).map(function (warning, i) { return h('div', { key: i }, deskStatus(warning, true)) }),
      )
    }

    function StorageSettings({ scope, storage, settings, nextSnapshotReqSeq, isCurrent, onState, onConflict }) {
      var [draft, setDraft] = React.useState(function () { return storageDraft(storage.active || storage.defaults) })
      var [check, setCheck] = React.useState(null)
      var [operation, setOperation] = React.useState('')
      var [confirming, setConfirming] = React.useState(false)
      var [acknowledged, setAcknowledged] = React.useState(false)
      var [working, setWorking] = React.useState(false)
      var [error, setError] = React.useState('')
      var busy = React.useRef(false)
      var checked = React.useRef(null)
      var mainInput = React.useRef(null)
      var formId = React.useState(function () { return 'dcm-storage-' + (++nextRouteGroupId) })[0]
      var pending = storage.pending
      var mutable = !working && !pending
      var legal = check ? Object.keys(STORAGE_OPERATIONS).filter(function (kind) { return check.operations.includes(kind) }) : []

      function clearCheck() {
        checked.current = null
        setCheck(null)
        setOperation('')
        setConfirming(false)
        setAcknowledged(false)
      }

      function change(next) {
        clearCheck()
        setError('')
        setDraft(next)
      }

      async function run(request, accept) {
        if (busy.current || !isCurrent()) return
        busy.current = true
        setWorking(true)
        setError('')
        try {
          var result = await callApi(request, scope)
          if (isCurrent()) await accept(result)
        } catch (failure) {
          if (!isCurrent()) return
          setError(failure.message || String(failure))
          if (failure.status === 409) {
            clearCheck()
            onConflict()
          }
        } finally {
          busy.current = false
          setWorking(false)
        }
      }

      function inspect() {
        if (!mutable) return
        clearCheck()
        return run({ op: 'storage_check', target: draft }, function (result) {
          if (!result.check?.target || !Array.isArray(result.check.operations)) throw new Error('宿主未返回可用的检查结果。')
          checked.current = result.check
          setCheck(result.check)
          setOperation(Object.keys(STORAGE_OPERATIONS).find(function (kind) { return result.check.operations.includes(kind) }) || '')
        })
      }

      function updateStorage(request) {
        var reqSeq = nextSnapshotReqSeq()
        return run(request, async function (data) {
          // Some hosts acknowledge a plan without a snapshot. Read actual state;
          // never locally synthesize an applied or pending result.
          var snapshot = request.op === 'storage_plan' && !data.storage ? await callApi({ op: 'state' }) : data
          if (!storageScope(snapshot.storage)) throw new Error('宿主未返回更新后的存储状态，请刷新状态。')
          clearCheck()
          onState(snapshot, reqSeq)
          deskChanged()
        })
      }

      function submit() {
        if (!mutable || !confirming || !check?.token || checked.current !== check || !legal.includes(operation) || (operation !== 'move' && !acknowledged)) return
        return updateStorage({ op: 'storage_plan', target: check.target, operation, token: check.token, confirmed: true,
          ...(operation === 'create' ? { confirmEmpty: true } : {}), ...(operation === 'attach' ? { confirmTools: true } : {}) })
      }

      function pathField(kind, hint) {
        var follow = kind !== 'dataDir' && draft[kind] === null
        var label = STORAGE_LABELS[kind]
        return h('div', { className: 'dcm-desk-stack' },
          h('label', { className: 'dcm-desk-field', htmlFor: formId + '-' + kind }, label),
          kind !== 'dataDir' && h('label', { className: 'dcm-sub' },
            h('input', { type: 'checkbox', 'aria-label': label + '跟随主目录', checked: follow, disabled: !mutable,
              onChange: function (event) { if (!busy.current) change(Object.assign({}, draft, { [kind]: event.target.checked ? null : '' })) } }), '跟随主目录'),
          hint && h('span', { className: 'dcm-sub' }, hint),
          h('div', { className: 'dcm-storage-input' },
            h('input', { className: 'dcm-input', id: formId + '-' + kind, value: draft[kind] ?? '', placeholder: follow ? '随主目录计算' : '本机绝对路径',
              spellCheck: false, disabled: follow || !mutable, ref: kind === 'dataDir' ? mainInput : undefined,
              onChange: function (event) { if (!busy.current) change(Object.assign({}, draft, { [kind]: event.target.value })) } }),
            storage.canBrowse && !follow && deskButton('浏览…', function () {
              if (!mutable) return
              return run({ op: 'storage_browse' }, function (data) {
                if (typeof data.path === 'string' && data.path) change(Object.assign({}, draft, { [kind]: data.path }))
              })
            }, { disabled: !mutable, 'aria-label': '浏览' + label })),
        )
      }

      var complete = STORAGE_KEYS.every(function (kind) { return draft[kind] === null || draft[kind].trim() !== '' })
      var beforeTools = Array.isArray(settings?.extraAllowedTools) ? settings.extraAllowedTools : null
      var targetTools = Array.isArray(check?.settings?.extraAllowedTools) ? check.settings.extraAllowedTools : null
      function toolList(tools) { return tools ? tools.join('、') || '（无额外放行）' : '（宿主未提供清单）' }
      return h('section', { className: 'dcm-card', 'aria-label': '存储位置' },
        h('div', { className: 'dcm-head' }, h('h3', { className: 'dcm-title' }, '存储位置'),
          h('span', { className: 'dcm-badge' + (storage.healthy && !storage.issues?.length ? '' : ' dcm-badge-err') },
            storage.healthy ? (storage.issues?.length ? '部分目录异常' : '正常') : '需要处理')),
        h(StorageHealth, { storage }),
        storage.active && h(DeskFolder, { key: storage.active.dataDir, scope, kind: 'dataDir', path: storage.active.dataDir }),
        storage.active && !pending && h('details', { className: 'dcm-desk-overview' }, h('summary', null, '当前生效的目录设置'),
          h(StoragePaths, { title: '当前使用', paths: storage.active })),
        storage.lastResult?.message && h('div', { className: 'dcm-detail-box' },
          deskStatus(storage.lastResult.message),
          storage.lastResult.from && h(StoragePaths, { title: '原使用位置（文件保留）', paths: storage.lastResult.from }),
          storage.lastResult.from && h(StoragePaths, { title: '实际生效位置', paths: storage.active }),
          storage.lastResult.from && deskStatus(RETAINED_COPY)),
        pending && h('section', { className: 'dcm-detail-box', 'aria-label': '重启计划' },
          h('h4', { className: 'dcm-title' }, (pending.error ? '计划应用失败' : '等待重启') + ' · ' + (STORAGE_OPERATIONS[pending.operation] || '存储位置变更')),
          deskStatus('重启 DSH 才会应用计划。在成功切换前，当前生效位置不会改变。'),
          h('div', { className: 'dcm-storage-grid' },
            h(StoragePaths, { title: '当前使用', paths: storage.active }),
            h(StoragePaths, { title: '重启后使用（计划目标）', paths: pending.target })),
          h('div', { className: 'dcm-btn-group' },
            deskButton('取消待应用计划', function () { return updateStorage({ op: 'storage_cancel' }) }, { disabled: working }),
            pending.error && deskButton('重试计划（下次重启）', function () { return updateStorage({ op: 'storage_retry' }) }, { disabled: working }))),
        !pending && h(React.Fragment, null,
          pathField('dataDir', '包含数据库、对话归档和知识卡片记录。'),
          pathField('mediaDir', '单独存放原图、元数据和缩略图，不移动 DSH 原附件。'),
          h('details', { className: 'dcm-desk-overview' }, h('summary', null, '高级设置'),
            h('div', { className: 'dcm-desk-stack' }, pathField('personaDir'), pathField('wikiDir', '只改变 Markdown 镜像，卡片正文仍以数据库为准。')))),
        h('div', { className: 'dcm-btn-group' },
          !pending && deskButton('检查位置', inspect, { disabled: !mutable || !complete }),
          !pending && deskButton('恢复默认路径', function () { if (!busy.current) change(storageDraft(storage.defaults)) }, { disabled: !mutable }),
          !storage.healthy && !pending && deskButton('重新定位', function () { mainInput.current?.focus() }, { disabled: working }),
          deskButton('重新检测', function () { return updateStorage({ op: 'storage_recheck' }) }, { disabled: working })),
        !storage.healthy && !pending && deskStatus('若原位置不可用，可填写已知的正确位置并检查，不会自动回退或新建。'),
        working && deskStatus('正在请求宿主…'),
        error && deskStatus(error, true),
        check && !pending && h(React.Fragment, null,
          h(StorageCheckPreview, { storage, check, operation }),
          !legal.length ? deskStatus('没有可应用的操作。请按检查提示处理后重新检查。', true) :
            h('div', { className: 'dcm-desk-stack' },
              h('div', { className: 'dcm-btn-group', role: 'radiogroup', 'aria-label': '存储操作' }, legal.map(function (kind) {
                return h('label', { key: kind, className: 'dcm-route-option' },
                  h('input', { type: 'radio', name: formId, checked: kind === operation, disabled: working,
                    onChange: function () { setOperation(kind); setConfirming(false); setAcknowledged(false) } }), STORAGE_OPERATIONS[kind])
              })),
              !confirming ? deskButton('应用存储位置', function () { setConfirming(true) }, { disabled: working || !check.token, className: 'dcm-btn-primary' }) :
                h('div', { className: 'dcm-desk-confirm-body' },
                  deskStatus('这只会保存计划，需要重启 DSH 才能应用。' + RETAINED_COPY),
                  operation === 'move' && deskStatus('校验复制内容后才切换，仅搬迁发生变化的目录。'),
                  operation === 'create' && deskStatus('空库使用新库 ID 与默认策略；当前人设、归档、卡片、图片和白名单不会带到新库。'),
                  operation === 'attach' && h('div', { className: 'dcm-desk-stack' },
                    deskStatus('接入后启用目标库既有策略与工具白名单，不合并或导入当前库。'),
                    deskStatus('当前额外放行工具：' + toolList(beforeTools)),
                    deskStatus('目标额外放行工具：' + toolList(targetTools)),
                     check.settings && POLICY_FIELD_KEYS.concat('workspaceEnabled').filter(function (kind) {
                       return kind !== 'extraAllowedTools' && Object.hasOwn(check.settings, kind) && check.settings[kind] !== settings?.[kind]
                     }).map(function (kind) {
                       var summary = kind === 'workspaceEnabled'
                         ? WORKSPACE_LABEL + '：' + workspaceStateLabel(settings?.[kind]) + ' → ' + workspaceStateLabel(check.settings[kind])
                         : kind + '：' + (settings?.[kind] ?? '（未提供）') + ' → ' + check.settings[kind]
                       return h('div', { key: kind }, deskStatus(summary))
                    })),
                  operation !== 'move' && h('label', { className: 'dcm-sub' },
                    h('input', { type: 'checkbox', checked: acknowledged, disabled: working,
                      onChange: function (event) { setAcknowledged(event.target.checked) } }),
                    operation === 'create' ? '我确认创建空库，原数据不会随行' : '我确认启用目标库的策略与工具白名单'),
                  h('div', { className: 'dcm-btn-group' },
                    deskButton('返回检查结果', function () { setConfirming(false); setAcknowledged(false) }, { disabled: working }),
                    deskButton('确认并保存重启计划', submit, { className: 'dcm-btn-primary', disabled: working || (operation !== 'move' && !acknowledged) })))),
        ),
      )
    }

    function ChatModeSettingsPanel(props) {
      var statePair = React.useState(null)
      var snapshot = statePair[0]
      var setSnapshot = statePair[1]
      var binding = storageScope(snapshot?.storage)
      var bindingRef = React.useRef(null)
      var bindingChangedRef = React.useRef(false)
      var bindingSeqRef = React.useRef(0)
      var [bindingChanged, setBindingChanged] = React.useState(false)

      function boundCurrent() {
        return binding && binding.key === bindingRef.current?.key && !bindingChangedRef.current
      }

      function settingsApi(body) {
        if (!boundCurrent()) return Promise.reject(new Error(STORAGE_CHANGED))
        return callApi(body, binding)
      }

      var errPair = React.useState('')
      var loadErr = errPair[0]
      var setLoadErr = errPair[1]

      var noticePair = React.useState(null)
      var notice = noticePair[0]
      var setNotice = noticePair[1]

      var savingPolicyPair = React.useState(false)
      var savingPolicy = savingPolicyPair[0]
      var setSavingPolicy = savingPolicyPair[1]
      var [savingWorkspace, setSavingWorkspace] = React.useState(false)
      var [workspaceError, setWorkspaceError] = React.useState('')
      // Serialize the two local save actions; the server's field revisions arbitrate between panels.
      var policySaveReqRef = React.useRef(null)

      // Derive the switch value and CAS baseline together from the accepted server snapshot, never from a draft.
      var workspaceEnabled = snapshot?.settings?.workspaceEnabled
      var workspaceRevision = snapshot?.settingsMeta?.fieldRevisions?.workspaceEnabled
      var workspaceReady = typeof workspaceEnabled === 'boolean' && Number.isInteger(workspaceRevision) && workspaceRevision >= 1

      // Live mutable refs for atomic `{ value, revision, editGen }` tracking & out-of-order response protection
      var editGenRef = React.useRef({})
      var dirtyPolicyFieldsRef = React.useRef({})
      var baseFieldRevisionsRef = React.useRef({})
      var globalEditGenRef = React.useRef(0)
      var snapshotReqSeqRef = React.useRef(0)
      var latestAcceptedServerRevRef = React.useRef(0)
      var latestAppliedMutationSeqRef = React.useRef(0)
      var latestAppliedStateSeqRef = React.useRef(0)
      var restoringIdsRef = React.useRef({})

      var remoteConflictsPair = React.useState({})
      var remoteConflicts = remoteConflictsPair[0]
      var setRemoteConflicts = remoteConflictsPair[1]

      var restoringIdsPair = React.useState({})
      var restoringIds = restoringIdsPair[0]
      var setRestoringIds = restoringIdsPair[1]

      var resumingFamPair = React.useState('')
      var resumingFam = resumingFamPair[0]
      var setResumingFam = resumingFamPair[1]

      var dirtyPolicyPair = React.useState({})
      var dirtyPolicyMap = dirtyPolicyPair[0]
      var setDirtyPolicyMap = dirtyPolicyPair[1]

      var autoPair = React.useState(true)
      var autoConsolidate = autoPair[0]
      var setAutoConsolidate = autoPair[1]

      var thresholdPair = React.useState(10)
      var turnThreshold = thresholdPair[0]
      var setTurnThreshold = thresholdPair[1]

      var idlePair = React.useState(5)
      var idleMinutes = idlePair[0]
      var setIdleMinutes = idlePair[1]

      var digestMaxPair = React.useState(2200)
      var digestMaxChars = digestMaxPair[0]
      var setDigestMaxChars = digestMaxPair[1]

      var showNavPair = React.useState(true)
      var showSettingsNav = showNavPair[0]
      var setShowSettingsNav = showNavPair[1]

      // The same panel can be mounted by both settings entry points.
      var routeGroupId = React.useState(function () { return 'dcm-route-' + (++nextRouteGroupId) })[0]
      var routeModePair = React.useState('self')
      var routeMode = routeModePair[0]
      var setRouteMode = routeModePair[1]

      var fixedProviderPair = React.useState('')
      var fixedProvider = fixedProviderPair[0]
      var setFixedProvider = fixedProviderPair[1]

      var fixedModelPair = React.useState('')
      var fixedModel = fixedModelPair[0]
      var setFixedModel = fixedModelPair[1]

      var catalogPair = React.useState(null)
      var catalog = catalogPair[0]
      var setCatalog = catalogPair[1]
      var catalogRefresh = React.useState(0)
      React.useEffect(function () {
        setCatalog(null)
        if (routeMode !== 'fixed') return
        var active = true
        callApi({ op: 'model_catalog' }).then(function (data) {
          if (active) setCatalog(data)
        }, function () {
          if (active) setCatalog({ error: '无法读取模型目录，请刷新重试。' })
        })
        return function () { active = false }
      }, [routeMode, catalogRefresh[0]])

      var extraToolsPair = React.useState('')
      var extraToolsText = extraToolsPair[0]
      var setExtraToolsText = extraToolsPair[1]

      var expandedFamPair = React.useState(null)
      var expandedFamily = expandedFamPair[0]
      var setExpandedFamily = expandedFamPair[1]

      var detailsMapPair = React.useState({})
      var detailsByFamily = detailsMapPair[0]
      var setDetailsByFamily = detailsMapPair[1]

      var detailLoadingPair = React.useState({})
      var detailLoadingByFamily = detailLoadingPair[0]
      var setDetailLoadingByFamily = detailLoadingPair[1]

      var detailErrPair = React.useState({})
      var detailErrByFamily = detailErrPair[0]
      var setDetailErrByFamily = detailErrPair[1]

      var detailSeqRef = React.useRef({})

      var consolidatingFamPair = React.useState('')
      var consolidatingFam = consolidatingFamPair[0]
      var setConsolidatingFam = consolidatingFamPair[1]

      var confirmDeletePair = React.useState(null)
      var confirmDeleteKey = confirmDeletePair[0]
      var setConfirmDeleteKey = confirmDeletePair[1]

      function bumpEditGen(key) {
        globalEditGenRef.current += 1
        var next = globalEditGenRef.current
        editGenRef.current[key] = next
        return next
      }

      function getEditGen(key) {
        return editGenRef.current[key] || 0
      }

      function markPolicyFieldDirty(fieldKey, isDirty) {
        if (isDirty) dirtyPolicyFieldsRef.current[fieldKey] = true
        else delete dirtyPolicyFieldsRef.current[fieldKey]
        setDirtyPolicyMap(Object.assign({}, dirtyPolicyFieldsRef.current))
      }

      function nextSnapshotReqSeq() {
        snapshotReqSeqRef.current += 1
        return snapshotReqSeqRef.current
      }

      function readServerFieldRev(meta, fieldKey) {
        var revs = (meta && meta.fieldRevisions) || {}
        if (Number.isInteger(revs[fieldKey]) && revs[fieldKey] >= 1) {
          return revs[fieldKey]
        }
        if (fieldKey === 'extraAllowedTools' && Number.isInteger(meta && meta.toolsRevision) && meta.toolsRevision >= 1) {
          return meta.toolsRevision
        }
        return 1
      }

      function formatPolicyConflictLabel(fk, s) {
        if (fk === 'extraAllowedTools') {
          var srvList = Array.isArray(s.extraAllowedTools) && s.extraAllowedTools.length > 0
            ? s.extraAllowedTools.join(', ')
            : '（空）'
          return {
            label: '额外放行工具名',
            serverDisplay: srvList,
            summary: '额外放行工具名（服务端当前为：' + srvList + '）',
          }
        }
        var labelMap = {
          autoConsolidate: '自动后台静默整理',
          consolidateTurnThreshold: '触发自动整理的累积轮数阈值',
          consolidateIdleMinutes: '会话空闲等待分钟数',
          digestMaxChars: 'L0 精简目录注入预算',
          showSettingsNav: '左侧「设置」独立入口',
          consolidatorRouteMode: '整理模型选择策略',
          consolidatorProvider: '固定整理模型 Provider',
          consolidatorModel: '固定整理模型 Model',
        }
        var displayVal = String(s[fk] === undefined ? '' : s[fk])
        var lbl = labelMap[fk] || fk
        return {
          label: lbl,
          serverDisplay: displayVal,
          summary: lbl + '（服务端当前为：' + displayVal + '）',
        }
      }

      /**
       * Unified, strictly ordered, per-field atomic snapshot hydration (fixes T1, F1, N1, panel race):
       *   1. ALWAYS discards out-of-order responses whose server revision or request sequence is older
       *      than an already-applied snapshot or mutation — INCLUDING `forceAll` discard requests!
       *   2. If `forceAll: true` ("放弃未存草稿") was launched at `launchEditGen`, any field edited
       *      AFTER that launch (`getEditGen(key) > launchEditGen`) is preserved rather than clobbered.
       *   3. Clean fields synchronize BOTH displayed value AND baseline revision together.
       *   4. Dirty fields NEVER have their baseline revision silently advanced by refresh OR error
       *      recovery! Remote updates to dirty fields are surfaced in `remoteConflicts` so the user
       *      must explicitly choose to discard local drafts OR confirm overriding remote changes.
       */
      function resetBoundDrafts() {
        dirtyPolicyFieldsRef.current = {}
        editGenRef.current = {}
        baseFieldRevisionsRef.current = {}
        latestAcceptedServerRevRef.current = 0
        latestAppliedMutationSeqRef.current = 0
        latestAppliedStateSeqRef.current = 0
        detailSeqRef.current = {}
        restoringIdsRef.current = {}
        policySaveReqRef.current = null
        setDirtyPolicyMap({})
        setRemoteConflicts({})
        setExpandedFamily(null)
        setDetailsByFamily({})
        setDetailLoadingByFamily({})
        setDetailErrByFamily({})
        setConfirmDeleteKey(null)
        setRestoringIds({})
        setSavingPolicy(false)
        setSavingWorkspace(false)
        setConsolidatingFam('')
        setResumingFam('')
        setNotice(null)
      }

      function applyServerSnapshot(data, options) {
        var opts = options || {}
        var forceAll = Boolean(opts.forceAll)
        var launchEditGen = typeof opts.launchEditGen === 'number' ? opts.launchEditGen : null
        var isMutation = Boolean(opts.isMutation)
        var reqSeq = Number(opts.reqSeq || 0)
        var savedPolicyGens = opts.savedPolicyGens || null

        if (!data || typeof data !== 'object') {
          return { applied: false, remoteUpdatedDirtyFields: [] }
        }

        var incoming = storageScope(data.storage)
        if (!incoming) throw new Error('宿主未返回可用的存储状态。')
        var previous = bindingRef.current
        var rebound = Boolean(previous && incoming.key !== previous.key)
        var rejected = { applied: false, remoteUpdatedDirtyFields: [] }
        if (rebound && reqSeq < bindingSeqRef.current) return rejected
        var sameLayout = previous && incoming.libraryId === previous.libraryId && incoming.layoutId === previous.layoutId
        if (rebound && !opts.rebind && !(opts.storageAction && sameLayout)) {
          bindingSeqRef.current = reqSeq
          bindingChangedRef.current = true
          setBindingChanged(true)
          deskInvalidate()
          return rejected
        }
        if (bindingChangedRef.current && !opts.rebind) return rejected
        if (rebound || bindingChangedRef.current) {
          // Saving a pending path alone must not silently discard a separate policy form.
          if (sameLayout) forceAll = false
          else resetBoundDrafts()
          setWorkspaceError('')
          bindingChangedRef.current = false
          setBindingChanged(false)
          if (rebound) setNotice({ tone: 'ok', text: sameLayout ? '已更新存储计划，当前库和策略草稿不变。' : '已重新载入存储状态；旧草稿和缓存未沿用。' })
        }
        bindingRef.current = incoming
        bindingSeqRef.current = Math.max(bindingSeqRef.current, reqSeq)

        var meta = data.settingsMeta || {}
        var serverRev = Number.isInteger(meta.revision) ? meta.revision : 0

        // Strict ordering check applies UNCONDITIONALLY (even for `forceAll` discard requests!)
        var isOlderServerRev = serverRev > 0 && serverRev < latestAcceptedServerRevRef.current
        if (isOlderServerRev) {
          if (isMutation && savedPolicyGens) {
            // Our mutation succeeded on server before a newer snapshot arrived:
            // do NOT regress UI snapshot or other fields, only settle our own saved dirty flag(s)!
            Object.keys(savedPolicyGens).forEach(function (fk) {
              var staleFkRev = readServerFieldRev(meta, fk)
              if (staleFkRev > (baseFieldRevisionsRef.current[fk] || 1)) {
                baseFieldRevisionsRef.current[fk] = staleFkRev
              }
              if (getEditGen(fk) === savedPolicyGens[fk]) {
                delete dirtyPolicyFieldsRef.current[fk]
              }
            })
            setDirtyPolicyMap(Object.assign({}, dirtyPolicyFieldsRef.current))
          }
          return { applied: false, remoteUpdatedDirtyFields: [] }
        }
        if (!isMutation && reqSeq > 0) {
          if (reqSeq < latestAppliedMutationSeqRef.current || reqSeq < latestAppliedStateSeqRef.current) {
            return { applied: false, remoteUpdatedDirtyFields: [] }
          }
        }

        if (serverRev > 0) {
          latestAcceptedServerRevRef.current = Math.max(latestAcceptedServerRevRef.current, serverRev)
        }
        if (reqSeq > 0) {
          if (isMutation) {
            latestAppliedMutationSeqRef.current = Math.max(latestAppliedMutationSeqRef.current, reqSeq)
          } else {
            latestAppliedStateSeqRef.current = Math.max(latestAppliedStateSeqRef.current, reqSeq)
          }
        }

        var shouldDiscardField = function (revKey) {
          if (!forceAll) return false
          if (launchEditGen !== null && getEditGen(revKey) > launchEditGen) return false
          return true
        }

        setSnapshot(data)
        if (!data.storage.active || !data.storage.healthy || !data.settings) {
          notifyNavVisibility(true)
          return { applied: true, rebound: rebound, remoteUpdatedDirtyFields: [] }
        }
        var s = data.settings
        notifyNavVisibility(s.showSettingsNav !== false)

        var remoteUpdatedDirtyFields = []
        var nextConflicts = {}

        // Policy & allowlist fields (value + baseline revision synchronized atomically)
        if (forceAll) {
          var remainingDirtyPolicy = {}
          Object.keys(dirtyPolicyFieldsRef.current).forEach(function (fk) {
            if (!shouldDiscardField(fk)) {
              remainingDirtyPolicy[fk] = true
            }
          })
          dirtyPolicyFieldsRef.current = remainingDirtyPolicy
          setDirtyPolicyMap(Object.assign({}, remainingDirtyPolicy))
        } else if (savedPolicyGens) {
          Object.keys(savedPolicyGens).forEach(function (fk) {
            baseFieldRevisionsRef.current[fk] = readServerFieldRev(meta, fk)
            if (getEditGen(fk) === savedPolicyGens[fk]) {
              delete dirtyPolicyFieldsRef.current[fk]
            }
          })
          setDirtyPolicyMap(Object.assign({}, dirtyPolicyFieldsRef.current))
        }

        var policySetters = {
          autoConsolidate: function () { setAutoConsolidate(s.autoConsolidate !== false) },
          consolidateTurnThreshold: function () { setTurnThreshold(s.consolidateTurnThreshold || 10) },
          consolidateIdleMinutes: function () { setIdleMinutes(s.consolidateIdleMinutes || 5) },
          digestMaxChars: function () { setDigestMaxChars(s.digestMaxChars || 2200) },
          showSettingsNav: function () { setShowSettingsNav(s.showSettingsNav !== false) },
          consolidatorRouteMode: function () { setRouteMode(s.consolidatorRouteMode === 'fixed' ? 'fixed' : 'self') },
          consolidatorProvider: function () { setFixedProvider(s.consolidatorProvider || '') },
          consolidatorModel: function () { setFixedModel(s.consolidatorModel || '') },
          extraAllowedTools: function () {
            setExtraToolsText(Array.isArray(s.extraAllowedTools) ? s.extraAllowedTools.join(', ') : '')
          },
        }

        POLICY_FIELD_KEYS.forEach(function (fk) {
          var srvRev = readServerFieldRev(meta, fk)
          var isDirty = Boolean(dirtyPolicyFieldsRef.current[fk])
          if (!isDirty) {
            policySetters[fk]()
            baseFieldRevisionsRef.current[fk] = srvRev
          } else {
            var prevBase = baseFieldRevisionsRef.current[fk] || 1
            if (srvRev > prevBase) {
              var info = formatPolicyConflictLabel(fk, s)
              remoteUpdatedDirtyFields.push(info.summary)
              nextConflicts[fk] = {
                kind: 'policy',
                field: fk,
                revKey: fk,
                label: info.label,
                serverRev: srvRev,
                serverDisplay: info.serverDisplay,
                summary: info.summary,
              }
            }
          }
        })

        setRemoteConflicts(nextConflicts)
        return { applied: true, rebound: rebound, remoteUpdatedDirtyFields: remoteUpdatedDirtyFields }
      }

      /**
       * Explicitly confirm adopting the latest displayed remote revisions for currently conflicted
       * dirty fields ONLY (user-driven override acknowledgement; NEVER invoked automatically!).
       */
      function confirmOverrideRemoteConflicts() {
        var keys = Object.keys(remoteConflicts)
        if (keys.length === 0) return
        keys.forEach(function (rk) {
          var entry = remoteConflicts[rk]
          if (entry && Number.isInteger(entry.serverRev) && entry.serverRev >= 1) {
            baseFieldRevisionsRef.current[rk] = entry.serverRev
          }
        })
        setRemoteConflicts({})
        setNotice({
          tone: 'ok',
          text: '已确认保留本地草稿并对齐远端最新基线（' + keys.length + ' 项）；如需以当前草稿覆盖远端配置，请点击对应保存按钮提交。',
        })
      }

      /**
       * Discard ONLY the dirty fields that conflicted with remote updates, adopting server values.
       */
      function adoptRemoteForConflicts() {
        var keys = Object.keys(remoteConflicts)
        if (keys.length === 0 || !snapshot) return
        var s = snapshot.settings || {}
        var policySetters = {
          autoConsolidate: function () { setAutoConsolidate(s.autoConsolidate !== false) },
          consolidateTurnThreshold: function () { setTurnThreshold(s.consolidateTurnThreshold || 10) },
          consolidateIdleMinutes: function () { setIdleMinutes(s.consolidateIdleMinutes || 5) },
          digestMaxChars: function () { setDigestMaxChars(s.digestMaxChars || 2200) },
          showSettingsNav: function () { setShowSettingsNav(s.showSettingsNav !== false) },
          consolidatorRouteMode: function () { setRouteMode(s.consolidatorRouteMode === 'fixed' ? 'fixed' : 'self') },
          consolidatorProvider: function () { setFixedProvider(s.consolidatorProvider || '') },
          consolidatorModel: function () { setFixedModel(s.consolidatorModel || '') },
          extraAllowedTools: function () {
            setExtraToolsText(Array.isArray(s.extraAllowedTools) ? s.extraAllowedTools.join(', ') : '')
          },
        }

        keys.forEach(function (rk) {
          var entry = remoteConflicts[rk]
          if (!entry) return
          baseFieldRevisionsRef.current[rk] = entry.serverRev
          if (entry.kind === 'policy' && policySetters[entry.field]) {
            delete dirtyPolicyFieldsRef.current[entry.field]
            policySetters[entry.field]()
          }
        })

        setDirtyPolicyMap(Object.assign({}, dirtyPolicyFieldsRef.current))
        setRemoteConflicts({})
        setNotice({ tone: 'ok', text: '已采用远端最新值覆盖冲突草稿，其他未冲突草稿已保留。' })
      }

      function loadFamilyDetail(famId) {
        var nextSeq = (detailSeqRef.current[famId] || 0) + 1
        detailSeqRef.current[famId] = nextSeq
        setDetailLoadingByFamily(function (prev) {
          var next = Object.assign({}, prev)
          next[famId] = true
          return next
        })
        setDetailErrByFamily(function (prev) {
          var next = Object.assign({}, prev)
          delete next[famId]
          return next
        })
        return settingsApi({ op: 'family_detail', family: famId })
          .then(function (detail) {
            if (!boundCurrent() || detailSeqRef.current[famId] !== nextSeq) return
            setDetailsByFamily(function (prev) {
              var next = Object.assign({}, prev)
              next[famId] = detail
              return next
            })
          })
          .catch(function (err) {
            if (!boundCurrent() || detailSeqRef.current[famId] !== nextSeq) return
            setDetailErrByFamily(function (prev) {
              var next = Object.assign({}, prev)
              next[famId] = err.message || String(err)
              return next
            })
          })
          .finally(function () {
            if (!boundCurrent() || detailSeqRef.current[famId] !== nextSeq) return
            setDetailLoadingByFamily(function (prev) {
              var next = Object.assign({}, prev)
              next[famId] = false
              return next
            })
          })
      }

      function reload(forceDiscardDrafts, reloadOptions) {
        var rOpts = reloadOptions || {}
        var silent = Boolean(rOpts.silent)
        var reqSeq = nextSnapshotReqSeq()
        var launchEditGen = globalEditGenRef.current
        if (!silent) setLoadErr('')
        return callApi({ op: 'state' })
          .then(function (data) {
            var res = applyServerSnapshot(data, {
              reqSeq: reqSeq,
              isMutation: false,
              forceAll: Boolean(forceDiscardDrafts),
              rebind: rOpts.rebind === true,
              launchEditGen: launchEditGen,
            })
            if (!res.applied) return
            if (expandedFamily && !res.rebound) {
              loadFamilyDetail(expandedFamily)
            }
            if (!silent && !forceDiscardDrafts && !res.rebound) {
              if (res.remoteUpdatedDirtyFields.length > 0) {
                setNotice({
                  tone: 'err',
                  text: '检测到其他窗口已更新：' + res.remoteUpdatedDirtyFields.join('、') + '。您的本地草稿与原基线均保持未改动，请在下方冲突栏选择「采用远端值」或「确认保留本地并覆盖」。',
                })
              } else if (Object.keys(dirtyPolicyFieldsRef.current).length > 0) {
                setNotice({ tone: 'ok', text: '已刷新最新状态（本地未保存草稿已安全保留，无远端冲突）。' })
              }
            }
          })
          .catch(function (err) {
            if (!silent && reqSeq >= bindingSeqRef.current) setLoadErr(err.message || String(err))
          })
      }

      React.useEffect(function () {
        reload(true)
      }, [])

      function updatePolicyField(fieldKey, setter, nextValue) {
        bumpEditGen(fieldKey)
        setter(nextValue)
        markPolicyFieldDirty(fieldKey, true)
      }

      function saveWorkspace() {
        if (!boundCurrent() || !workspaceReady || policySaveReqRef.current !== null) return
        var reqSeq = nextSnapshotReqSeq()
        policySaveReqRef.current = reqSeq
        setSavingWorkspace(true)
        setWorkspaceError('')
        return settingsApi({
          op: 'save_policy',
          dirtyFields: ['workspaceEnabled'],
          baseFieldRevisions: { workspaceEnabled: workspaceRevision },
          extraToolsEdited: false,
          policy: { workspaceEnabled: !workspaceEnabled },
        })
          .then(function (data) {
            if (!boundCurrent() || policySaveReqRef.current !== reqSeq) return
            applyServerSnapshot(data, { reqSeq: reqSeq, isMutation: true })
          })
          .catch(function (err) {
            if (!boundCurrent() || policySaveReqRef.current !== reqSeq) return
            if (err?.code === 'ECONFLICT' || err?.status === 409) {
              setWorkspaceError('设置或存储状态已变更，本次未保存。请核对状态后再操作；如未更新，请点击「刷新状态」。')
              return reload(false, { silent: true })
            }
            setWorkspaceError('未能确认保存：' + (err.message || String(err)) + '。请刷新状态后重试。')
          })
          .finally(function () {
            if (policySaveReqRef.current !== reqSeq) return
            policySaveReqRef.current = null
            setSavingWorkspace(false)
          })
      }

      function savePolicyAndTools() {
        if (!boundCurrent() || !snapshot?.storage.active || policySaveReqRef.current !== null) return
        var dirtyKeys = Object.keys(dirtyPolicyFieldsRef.current)
        if (dirtyKeys.length === 0) {
          setNotice({ tone: 'ok', text: '当前策略与工具白名单无未保存更改。' })
          return
        }

        var routeTouched = dirtyKeys.indexOf('consolidatorRouteMode') >= 0 ||
          dirtyKeys.indexOf('consolidatorProvider') >= 0 ||
          dirtyKeys.indexOf('consolidatorModel') >= 0

        if (routeTouched && routeMode === 'fixed' && (!fixedProvider.trim() || !fixedModel.trim())) {
          setNotice({
            tone: 'err',
            text: '请先选择通道，再选择用于后台整理的模型。',
          })
          return
        }

        // A missing saved route can stay untouched; never commit a newly chosen, now-stale route.
        if (routeTouched && routeMode === 'fixed' &&
            (snapshot.settings.consolidatorRouteMode !== 'fixed' || snapshot.settings.consolidatorProvider !== fixedProvider || snapshot.settings.consolidatorModel !== fixedModel) &&
            (!catalogReady || !modelOptions.some(function (m) { return m.id === fixedModel }))) {
          setNotice({ tone: 'err', text: catalogReady ? '所选模型已不在当前目录中，请重新选择。' : '模型目录尚未就绪，请刷新后再保存。' })
          return
        }

        var extraList = extraToolsText
          .split(/[\s,，;；]+/)
          .map(function (item) { return item.trim() })
          .filter(Boolean)

        if (dirtyKeys.indexOf('extraAllowedTools') >= 0) {
          if (extraList.indexOf(WORKSPACE_SAVE_TOOL) >= 0) {
            setNotice({ tone: 'err', text: WORKSPACE_SAVE_TOOL + ' 由「' + WORKSPACE_LABEL + '」开关控制，不能加入额外白名单。' })
            return
          }
          var forbiddenSet = new Set(snapshot.forbiddenTools || [])
          var hitForbidden = extraList.filter(function (name) { return name.startsWith('mnemon_') || forbiddenSet.has(name) })
          if (hitForbidden.length > 0) {
            setNotice({
              tone: 'err',
              text: MODE_ZH + '禁止放行任何 mnemon_* 工具（含只读工具）、已知跨会话协作及高危工程工具。请移除：' + hitForbidden.join(', ') + '。',
            })
            return
          }
        }

        var effectiveDirtySet = new Set(dirtyKeys)
        if (routeTouched && routeMode === 'fixed') {
          effectiveDirtySet.add('consolidatorRouteMode')
          effectiveDirtySet.add('consolidatorProvider')
          effectiveDirtySet.add('consolidatorModel')
        }
        var submittedKeys = Array.from(effectiveDirtySet)
        var allValues = {
          autoConsolidate: autoConsolidate,
          consolidateTurnThreshold: Number(turnThreshold) || 10,
          consolidateIdleMinutes: Number(idleMinutes) || 5,
          digestMaxChars: Number(digestMaxChars) || 2200,
          showSettingsNav: showSettingsNav,
          consolidatorRouteMode: routeMode,
          consolidatorProvider: fixedProvider.trim(),
          consolidatorModel: fixedModel.trim(),
          extraAllowedTools: extraList,
        }

        var sparsePolicy = {}
        var sentGens = {}
        var baseRevs = {}
        submittedKeys.forEach(function (k) {
          sparsePolicy[k] = allValues[k]
          sentGens[k] = getEditGen(k)
          baseRevs[k] = baseFieldRevisionsRef.current[k] || 1
        })
        var reqSeq = nextSnapshotReqSeq()

        policySaveReqRef.current = reqSeq
        setSavingPolicy(true)
        setNotice(null)
        settingsApi({
          op: 'save_policy',
          dirtyFields: submittedKeys,
          baseFieldRevisions: baseRevs,
          expectedToolsRevision: baseFieldRevisionsRef.current.extraAllowedTools || 1,
          extraToolsEdited: effectiveDirtySet.has('extraAllowedTools'),
          policy: sparsePolicy,
        })
          .then(function (data) {
            if (!boundCurrent() || policySaveReqRef.current !== reqSeq) return
            applyServerSnapshot(data, {
              reqSeq: reqSeq,
              isMutation: true,
              savedPolicyGens: sentGens,
              adoptDirtyBaselines: false,
            })
            setNotice({ tone: 'ok', text: '策略与工具白名单设置已保存并立即生效。' })
          })
          .catch(function (err) {
            if (!boundCurrent() || policySaveReqRef.current !== reqSeq) return
            setNotice({ tone: 'err', text: err.message || String(err) })
            if (err && (err.code === 'ECONFLICT' || err.status === 409)) {
              reload(false, { silent: true })
            }
          })
          .finally(function () {
            if (policySaveReqRef.current !== reqSeq) return
            policySaveReqRef.current = null
            setSavingPolicy(false)
          })
      }

      function toggleExpandFamily(famId) {
        if (expandedFamily === famId) {
          setExpandedFamily(null)
          setConfirmDeleteKey(null)
          return
        }
        setExpandedFamily(famId)
        setConfirmDeleteKey(null)
        loadFamilyDetail(famId)
      }

      function triggerConsolidate(famId) {
        var reqSeq = nextSnapshotReqSeq()
        setConsolidatingFam(famId)
        setNotice(null)
        settingsApi({ op: 'consolidate_now', family: famId })
          .then(function (data) {
            if (!boundCurrent()) return
            applyServerSnapshot(data, {
              reqSeq: reqSeq,
              isMutation: false,
              adoptDirtyBaselines: false,
            })
            var r = data.consolidationResult || {}
            if (!r.skipped) deskChanged()
            var summaryMsg = ''
            if (r.skipped) {
              if (r.reason === 'already-running') {
                summaryMsg = '该模型家族正在后台执行整理，请稍候点击「刷新状态」查看结果。'
              } else {
                summaryMsg = '该模型家族当前没有待整理的增量对话。'
              }
            } else {
              summaryMsg = '整理完成：已归纳 ' + (r.processedTurns || 0) + ' 轮对话' +
                (r.partialSlicesAdvanced ? ('（推进超长对话分片 ' + r.partialSlicesAdvanced + ' 段）') : '') +
                '，合并更新 ' + (r.upsertedCards || 0) + ' 张知识卡片' +
                (r.conflictsSkipped ? ('（跳过并发编辑冲突 ' + r.conflictsSkipped + ' 处）') : '') + '。'
            }

            if (expandedFamily === famId) {
              return loadFamilyDetail(famId).then(function () {
                if (boundCurrent()) setNotice({ tone: 'ok', text: summaryMsg })
              }).catch(function () {
                if (boundCurrent()) setNotice({ tone: 'ok', text: summaryMsg + '（刷新详情列表失败，可点击「刷新状态」重试）' })
              })
            }
            setNotice({ tone: 'ok', text: summaryMsg })
          })
          .catch(function (err) {
            if (!boundCurrent()) return
            setNotice({ tone: 'err', text: '整理失败：' + (err.message || String(err)) })
            // Silent data refresh ONLY: NEVER advances dirty field baselines or overwrites the error notice (fixes F1)!
            reload(false, { silent: true })
          })
          .finally(function () {
            if (boundCurrent()) setConsolidatingFam('')
          })
      }

      function resumeAutoConsolidate(famId) {
        var reqSeq = nextSnapshotReqSeq()
        setResumingFam(famId)
        setNotice(null)
        settingsApi({ op: 'resume_auto_consolidate', family: famId })
          .then(function (data) {
            if (!boundCurrent()) return
            applyServerSnapshot(data, {
              reqSeq: reqSeq,
              isMutation: false,
            })
            setNotice({ tone: 'ok', text: '已解除「' + famId + '」自动整理暂停状态，将在空闲后恢复后台整理。' })
          })
          .catch(function (err) {
            if (!boundCurrent()) return
            setNotice({ tone: 'err', text: '恢复自动整理失败：' + (err.message || String(err)) })
            if (err.status === 409) reload(false, { silent: true })
          })
          .finally(function () {
            if (boundCurrent()) setResumingFam('')
          })
      }

      function removeCard(famId, card) {
        var reqSeq = nextSnapshotReqSeq()
        // Advance per-family detail seq immediately so any earlier in-flight `family_detail` response
        // CANNOT resurrect the deleted card when it resolves late (fixes GPT panel race)!
        var opDetailSeq = (detailSeqRef.current[famId] || 0) + 1
        detailSeqRef.current[famId] = opDetailSeq
        settingsApi({
          op: 'delete_card',
          family: famId,
          slug: card.slug,
          expectedCardUid: card.cardUid,
          expectedRevision: card.revision,
        })
          .then(function (res) {
            if (!boundCurrent()) return
            deskChanged()
            setConfirmDeleteKey(null)
            if (res.snapshot) {
              applyServerSnapshot(res.snapshot, {
                reqSeq: reqSeq,
                isMutation: false,
              })
            }
            if (detailSeqRef.current[famId] === opDetailSeq) {
              setDetailsByFamily(function (prev) {
                var cur = prev[famId]
                if (!cur) return prev
                var next = Object.assign({}, prev)
                next[famId] = Object.assign({}, cur, {
                  cards: res.cards || [],
                  deletedHistory: res.deletedHistory || cur.deletedHistory || [],
                })
                return next
              })
            }
            setNotice({ tone: 'ok', text: '已删除并归档知识卡片 [' + card.slug + ']（可在下方归档记录中恢复）。' })
          })
          .catch(function (err) {
            setConfirmDeleteKey(null)
            if (!boundCurrent()) return
            setNotice({ tone: 'err', text: err.message || String(err) })
            if (err.status === 409) reload(false, { silent: true })
            else loadFamilyDetail(famId)
          })
      }

      function restoreCard(famId, historyId) {
        if (restoringIdsRef.current[historyId]) return
        restoringIdsRef.current[historyId] = true
        setRestoringIds(Object.assign({}, restoringIdsRef.current))

        var reqSeq = nextSnapshotReqSeq()
        var opDetailSeq = (detailSeqRef.current[famId] || 0) + 1
        detailSeqRef.current[famId] = opDetailSeq
        settingsApi({
          op: 'restore_card',
          family: famId,
          historyId: historyId,
        })
          .then(function (res) {
            if (!boundCurrent()) return
            deskChanged()
            if (res.snapshot) {
              applyServerSnapshot(res.snapshot, {
                reqSeq: reqSeq,
                isMutation: false,
              })
            }
            if (detailSeqRef.current[famId] === opDetailSeq) {
              setDetailsByFamily(function (prev) {
                var cur = prev[famId]
                if (!cur) return prev
                var next = Object.assign({}, prev)
                next[famId] = Object.assign({}, cur, {
                  cards: res.cards || [],
                  deletedHistory: res.deletedHistory || cur.deletedHistory || [],
                })
                return next
              })
            }
            setNotice({
              tone: 'ok',
              text: (res.restored && res.restored.alreadyRestored)
                ? ('卡片 [' + res.restored.slug + '] 已处于恢复状态，无需重复创建。')
                : ('已恢复卡片 [' + (res.restored && res.restored.slug) + ']。'),
            })
          })
          .catch(function (err) {
            if (!boundCurrent()) return
            setNotice({ tone: 'err', text: err.message || String(err) })
            if (err.status === 409) reload(false, { silent: true })
          })
          .finally(function () {
            if (!boundCurrent()) return
            delete restoringIdsRef.current[historyId]
            setRestoringIds(Object.assign({}, restoringIdsRef.current))
          })
      }

      function addDiscoveredToolToDraft(toolName) {
        var name = String(toolName || '').trim()
        if (!name) return
        var currentList = extraToolsText
          .split(/[\s,，;；]+/)
          .map(function (item) { return item.trim() })
          .filter(Boolean)
        if (currentList.indexOf(name) >= 0) return
        var nextText = currentList.concat([name]).join(', ')
        updatePolicyField('extraAllowedTools', setExtraToolsText, nextText)
        setNotice({ tone: 'ok', text: '已将工具 "' + name + '" 加入上方额外放行白名单草稿，点击「保存策略与白名单」后生效。' })
      }

      if (bindingChanged) {
        return h('div', { className: 'dcm-root' }, h('section', { className: 'dcm-card', 'aria-label': '存储位置' },
          deskStatus(STORAGE_CHANGED + ' 载入其他库将放弃未保存的策略草稿。', true),
          loadErr && deskStatus(loadErr, true),
          deskButton('载入当前库', function () { reload(true, { rebind: true }) }, { className: 'dcm-btn-primary' })))
      }

      if (loadErr) {
        return h('div', { className: 'dcm-root' },
          h('div', { className: 'dcm-card' },
            h('p', { className: 'dcm-msg-err' }, '无法读取' + MODE_ZH + '状态：' + loadErr),
            h('div', { className: 'dcm-btn-group' },
              h('button', { type: 'button', className: 'dcm-btn', onClick: function () { reload(false) } }, '重试')
            )
          )
        )
      }

      if (!snapshot) {
        return h('div', { className: 'dcm-root' },
          h('p', { className: 'dcm-sub' }, '正在加载' + MODE_ZH + '配置…')
        )
      }

      var storagePanel = h(StorageSettings, { key: binding.key, scope: binding, storage: snapshot.storage, settings: snapshot.settings,
        nextSnapshotReqSeq, isCurrent: boundCurrent,
        onState: function (data, reqSeq) {
          if (boundCurrent()) applyServerSnapshot(data, { reqSeq, isMutation: true, storageAction: true })
        },
        onConflict: function () { if (boundCurrent()) reload(false, { silent: true }) },
      })
      if (!snapshot.storage.active || !snapshot.storage.healthy || !snapshot.settings) {
        return h('div', { className: 'dcm-root' }, storagePanel,
          deskStatus('当前没有可用的策略与白名单。重新定位存储后再管理家族和策略。'))
      }

      var providerGroups = (catalog && catalog.groups) || []
      var chosenGroup = providerGroups.find(function (group) { return group.id === fixedProvider })
      var modelOptions = chosenGroup ? chosenGroup.models : []
      var catalogReady = Boolean(catalog && !catalog.error)
      var catalogHint = !catalog ? '正在读取模型目录…' : catalog.error || (
        catalog.failedProviders.length ? '未能读取：' + catalog.failedProviders.join('、') + '。可刷新重试。' :
        providerGroups.length ? '与聊天窗口使用同一份模型列表。' : '暂无可选模型，请先到「设置 → 模型」配置通道。'
      )

      var familySummaries = snapshot.families || []
      var panelTz = normalizeClientZone(snapshot.effectiveTimeZone) || detectBrowserTimeZone()
      var runtimeStatus = snapshot.runtimeStatus || { healthy: true, activeChatSessions: 0, mountErrors: [] }
      var addableTools = (snapshot.environment?.blockedOtherTools || []).filter(function (tool) { return tool.name !== WORKSPACE_SAVE_TOOL })

      var hasAnyDirtyPolicy = Object.keys(dirtyPolicyMap).length > 0
      var hasAnyUnsaved = hasAnyDirtyPolicy
      var conflictEntries = Object.keys(remoteConflicts).map(function (k) { return remoteConflicts[k] })

      return h('div', { className: 'dcm-root' },
        storagePanel,
        notice
          ? h('div', { className: notice.tone === 'err' ? 'dcm-msg-err' : 'dcm-msg-ok' }, notice.text)
          : null,

        conflictEntries.length > 0
          ? h('div', { className: 'dcm-card' },
              h('p', { className: 'dcm-msg-err' },
                '远端配置冲突（共 ' + conflictEntries.length + ' 项未保存字段已被其他窗口更新，当前保存将被安全拦截）：' +
                conflictEntries.map(function (c) { return c.summary }).join('；')
              ),
              h('div', { className: 'dcm-btn-group' },
                h('button', {
                  type: 'button',
                  className: 'dcm-btn dcm-btn-primary',
                  onClick: adoptRemoteForConflicts,
                }, '采用远端最新值'),
                h('button', {
                  type: 'button',
                  className: 'dcm-btn dcm-btn-danger',
                  onClick: confirmOverrideRemoteConflicts,
                }, '确认保留本地草稿并允许覆盖远端')
              )
            )
          : null,

        runtimeStatus.mountErrors && runtimeStatus.mountErrors.length > 0
          ? h('div', { className: 'dcm-card' },
              h('p', { className: 'dcm-msg-err' },
                '检测到活跃会话隔离告警（共 ' + runtimeStatus.mountErrors.length + ' 项）：' +
                runtimeStatus.mountErrors[runtimeStatus.mountErrors.length - 1].message
              )
            )
          : null,

        // Section 1: Per-Family Isolated Knowledge Bases & Persona Entry
        h('section', { className: 'dcm-card' },
          h('div', { className: 'dcm-head' },
            h('h3', { className: 'dcm-title' }, '按模型家族隔离的专属记忆与知识库'),
            h('div', { className: 'dcm-btn-group' },
              panelTz ? h('span', { className: 'dcm-badge' }, '时区：' + panelTz) : null,
              hasAnyUnsaved
                ? h('button', { type: 'button', className: 'dcm-btn', onClick: function () { reload(true) } }, '放弃未存草稿')
                : null,
              h('button', { type: 'button', className: 'dcm-btn', onClick: function () { reload(false) } }, '刷新状态')
            )
          ),
          h(DeskSettingsEntry, { scope: binding, close: props?.close }),
          h('p', { className: 'dcm-sub' },
            '各模型家族独立存储。在同一会话中切换模型时，DSH 原会话历史仍可随上下文发送。'
          ),
          h('div', null,
            familySummaries.map(function (fam) {
              var isOpen = expandedFamily === fam.family
              var isBusy = fam.consolidating || consolidatingFam === fam.family
              var famDetail = detailsByFamily[fam.family] || null
              var famTz = normalizeClientZone(famDetail && famDetail.effectiveTimeZone) || panelTz
              var isDetailLoading = Boolean(detailLoadingByFamily[fam.family])
              var detailErr = detailErrByFamily[fam.family] || ''
              var backoff = fam.backoff

              return h('div', { key: fam.family, className: 'dcm-fam-row' },
                h('div', { className: 'dcm-fam-top' },
                  h('div', { className: 'dcm-row-label' },
                    h('strong', null, fam.label + ' (' + fam.family + ')'),
                    h('div', { className: 'dcm-fam-stats' },
                      h('span', null, fam.personaError ? '人设: 不可读取' : fam.hasCustomPersona ? '人设: 专属 persona.md' : '人设: 内置默认'),
                      h('span', null, '全量对话: ' + fam.totalTurns + ' 轮'),
                      h('span', null, '待整理: ' + fam.unconsolidatedTurns + ' 轮'),
                      h('span', null, '知识卡片: ' + fam.cardCount + ' 张'),
                      fam.lastConsolidatedAt
                        ? h('span', null, '上次整理: ' + formatLocalTime(fam.lastConsolidatedAt, famTz))
                        : null
                    ),
                    (backoff && backoff.paused)
                      ? h('span', { className: 'dcm-msg-err' },
                          '自动整理已暂停（连续异常 ' + backoff.failures + ' 次' +
                          (backoff.errorKind === 'contract' ? ' · 模型未按约定格式返回' : backoff.errorKind === 'route' ? ' · 模型路由配置错误' : '') +
                          '；点击「立即整理」可手动试跑，或点击「恢复自动整理」解除暂停）' +
                          (fam.lastError || backoff.lastError ? ('：' + (fam.lastError || backoff.lastError)) : '')
                        )
                      : (backoff && backoff.nextAllowedAt)
                        ? h('span', { className: 'dcm-msg-err' },
                            '后台退避重试中（第 ' + backoff.failures + ' 次异常，下次自动重试：' + formatLocalTime(backoff.nextAllowedAt, famTz) + '）' +
                            (fam.lastError || backoff.lastError ? ('：' + (fam.lastError || backoff.lastError)) : '')
                          )
                        : fam.lastError
                          ? h('span', { className: 'dcm-msg-err' }, '最近整理异常：' + fam.lastError)
                          : null
                  ),
                  h('div', { className: 'dcm-btn-group' },
                    h('button', {
                      type: 'button',
                      className: 'dcm-btn',
                      onClick: function () { toggleExpandFamily(fam.family) },
                    }, isOpen ? '收起详情' : '查看知识库'),
                    (backoff && backoff.paused)
                      ? h('button', {
                          type: 'button',
                          className: 'dcm-btn',
                          disabled: resumingFam === fam.family,
                          onClick: function () { resumeAutoConsolidate(fam.family) },
                        }, resumingFam === fam.family ? '恢复中…' : '恢复自动整理')
                      : null,
                    h('button', {
                      type: 'button',
                      className: 'dcm-btn dcm-btn-primary',
                      disabled: isBusy || fam.unconsolidatedTurns === 0,
                      onClick: function () { triggerConsolidate(fam.family) },
                    }, isBusy ? '正在整理…' : ('立即整理' + (fam.unconsolidatedTurns > 0 ? ' (' + fam.unconsolidatedTurns + ')' : '')))
                  )
                ),
                isOpen
                  ? h('div', { className: 'dcm-detail-box' },
                      detailErr
                        ? h('div', { className: 'dcm-actions' },
                            h('span', { className: 'dcm-msg-err' }, '读取详情失败：' + detailErr),
                            h('button', { type: 'button', className: 'dcm-btn', onClick: function () { loadFamilyDetail(fam.family) } }, '重试读取')
                          )
                        : (isDetailLoading && !famDetail)
                          ? h('span', { className: 'dcm-sub' }, '正在读取知识卡片与历史记录…')
                          : !famDetail
                            ? h('span', { className: 'dcm-sub' }, '暂无数据')
                            : h(React.Fragment, null,
                                famDetail.overview
                                  ? h('div', null,
                                      h('strong', { style: { fontSize: '12px' } }, '核心速览 (L0)：'),
                                      h('p', { className: 'dcm-wiki-pre' }, famDetail.overview)
                                    )
                                  : null,
                                h('strong', { style: { fontSize: '12px' } },
                                  '知识卡片 (L1，共 ' + (famDetail.cards ? famDetail.cards.length : 0) + ' 张)：'
                                ),
                                !famDetail.cards || famDetail.cards.length === 0
                                  ? h('span', { className: 'dcm-sub' }, '暂无已提炼的知识卡片。进行对话并触发整理后将在此生成结构化主题卡。')
                                  : famDetail.cards.map(function (card) {
                                      // Bind revision into confirmation key so a v1->v2 refresh cancels stale v1 confirm
                                      var delKey = fam.family + ':' + card.cardUid + ':v' + (card.revision || 1) + ':' + card.slug
                                      var isConfirming = confirmDeleteKey === delKey
                                      return h('div', { key: (card.cardUid || card.slug), className: 'dcm-wiki-item' },
                                        h('div', { className: 'dcm-fam-top' },
                                          h('strong', { style: { fontSize: '13px' } },
                                            '[' + card.slug + '] (#' + (card.cardUid || 0) + ' · ' + card.category + ' · v' + (card.revision || 1) + ') ' + card.title
                                          ),
                                          isConfirming
                                            ? h('div', { className: 'dcm-btn-group' },
                                                h('button', {
                                                  type: 'button',
                                                  className: 'dcm-btn dcm-btn-danger',
                                                  onClick: function () { removeCard(fam.family, card) },
                                                }, '确认删除 (v' + (card.revision || 1) + ')'),
                                                h('button', {
                                                  type: 'button',
                                                  className: 'dcm-btn',
                                                  onClick: function () { setConfirmDeleteKey(null) },
                                                }, '取消')
                                              )
                                            : h('button', {
                                                type: 'button',
                                                className: 'dcm-btn',
                                                onClick: function () { setConfirmDeleteKey(delKey) },
                                              }, '删除卡片')
                                        ),
                                        h('span', { className: 'dcm-sub' },
                                          '更新于 ' + formatLocalTime(card.updatedAt, famTz) +
                                          (card.continuedFromSlug
                                            ? (' · 承接主卡 [' + card.continuedFromSlug + ']' +
                                              (card.continuedFromUid ? (' #' + card.continuedFromUid) : '') +
                                              (card.continuedFromArchived ? '（原主卡已归档删除）' : ''))
                                            : '')
                                        ),
                                        h('p', { className: 'dcm-wiki-pre' }, (card.summary || '').slice(0, 160))
                                      )
                                    }),
                                famDetail.deletedHistory && famDetail.deletedHistory.length > 0
                                  ? h('details', null,
                                      h('summary', { style: { cursor: 'pointer', fontSize: '12px' } },
                                        '最近已删除卡片归档（共 ' + famDetail.deletedHistory.length + ' 条，支持一键恢复）'
                                      ),
                                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '8px' } },
                                        famDetail.deletedHistory.map(function (hist) {
                                          return h('div', { key: hist.historyId, className: 'dcm-wiki-item' },
                                            h('div', { className: 'dcm-fam-top' },
                                              h('span', { className: 'dcm-sub' },
                                                '[' + hist.slug + '] (#' + hist.cardUid + ' · v' + hist.revision + ') ' + hist.title +
                                                ' · 删除于 ' + formatLocalTime(hist.archivedAt, famTz)
                                              ),
                                              h('button', {
                                                type: 'button',
                                                className: 'dcm-btn',
                                                disabled: Boolean(restoringIds[hist.historyId]),
                                                onClick: function () { restoreCard(fam.family, hist.historyId) },
                                              }, restoringIds[hist.historyId] ? '恢复中…' : '恢复卡片')
                                            ),
                                            h('p', { className: 'dcm-wiki-pre' }, hist.summary || hist.content.slice(0, 160))
                                          )
                                        })
                                      )
                                    )
                                  : null,
                                famDetail.recentTurns && famDetail.recentTurns.length > 0
                                  ? h('details', null,
                                      h('summary', { style: { cursor: 'pointer', fontSize: '12px' } },
                                        '查看最近归档的原始对话摘要预览 (L2，最近 ' + famDetail.recentTurns.length + ' 轮 · 每侧前 140 字预览，全量原文保存在本地库)'
                                      ),
                                      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '8px' } },
                                        famDetail.recentTurns.map(function (t) {
                                          return h('div', { key: t.id, className: 'dcm-wiki-item' },
                                            h('span', { className: 'dcm-sub' },
                                              '#' + t.id + ' · ' + formatLocalTime(t.createdAt, famTz) +
                                              (t.model ? (' · ' + t.model) : '') +
                                              (t.endReason && t.endReason !== 'complete' ? (' · [' + t.endReason + ']') : '') +
                                              (t.consolidated ? ' · [已归纳]' : ' · [待整理]')
                                            ),
                                            h('p', { className: 'dcm-wiki-pre' }, '用户：' + t.userPreview + '\n助手：' + t.assistantPreview)
                                          )
                                        })
                                      )
                                    )
                                  : null
                              )
                    )
                  : null
              )
            })
          )
        ),

        // Section 3: Conversation Policy & Strict Tool Lock
        h('section', { className: 'dcm-card' },
          h('div', { className: 'dcm-head' },
            h('h3', { className: 'dcm-title' }, '对话策略与工具集硬锁'),
            h('span', {
              className: 'dcm-badge' + (runtimeStatus.healthy ? '' : ' dcm-badge-err'),
            }, runtimeStatus.healthy
              ? ('双层工具硬锁已就绪 · 活跃对话会话 ' + (runtimeStatus.activeChatSessions || 0) + ' 个')
              : '存在活跃隔离告警，请检查上方提示')
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, WORKSPACE_LABEL),
              h('span', { id: routeGroupId + '-workspace-help' },
                '仅影响对话模式，默认开启；点击开关单独保存。开启后提供当前会话的工作目录。留存受宿主权限约束，仅适用于本地可写目录；助手可按需将本会话中可读取原始内容的图片、纯文本留言分别保存到该目录下的「聊天留存/图片」「聊天留存/留言」。' +
                '仅有路径或链接不算可保存的图片；不会自动保存，也不会覆盖已有文件。关闭后不再提供新的常规目录提示，且不能继续留存；已有历史和文件不受影响。'
              ),
              h('div', { className: workspaceError ? 'dcm-msg-err' : 'dcm-sub', 'aria-live': 'polite', 'aria-atomic': 'true' },
                (workspaceError || savingWorkspace ? '最近确认状态：' : '当前生效状态：') + workspaceStateLabel(workspaceEnabled) +
                (workspaceError ? '。' + workspaceError : savingWorkspace ? '。正在保存…' : savingPolicy ? '。正在保存其他策略，请稍候。' :
                  workspaceReady ? '' : '。尚未取得可更新的配置，请刷新状态。')
              )
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-label': WORKSPACE_LABEL,
              'aria-describedby': routeGroupId + '-workspace-help',
              'aria-checked': String(workspaceEnabled === true),
              className: 'dcm-switch',
              disabled: !workspaceReady || savingWorkspace || savingPolicy,
              onClick: saveWorkspace,
            })
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, '自动后台静默整理'),
              h('span', null, '当某模型家族未整理对话达到阈值且会话空闲后，通过宿主 LLM 辅助通道在后台无痕提炼知识卡片')
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': String(autoConsolidate),
              className: 'dcm-switch',
              onClick: function () { updatePolicyField('autoConsolidate', setAutoConsolidate, !autoConsolidate) },
            })
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, '触发自动整理的累积轮数阈值'),
              h('span', null, '某模型家族累积多少轮未整理对话后允许触发自动归纳（默认 10 轮）')
            ),
            h('input', {
              type: 'number',
              min: 1,
              max: 200,
              className: 'dcm-input dcm-num',
              value: turnThreshold,
              onChange: function (e) { updatePolicyField('consolidateTurnThreshold', setTurnThreshold, e.target.value) },
            })
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, '会话空闲等待时间（分钟）'),
              h('span', null, '最后一轮对话结束多久无新操作后执行后台归纳（默认 5 分钟；连续失败将持久化指数退避）')
            ),
            h('input', {
              type: 'number',
              min: 1,
              max: 1440,
              className: 'dcm-input dcm-num',
              value: idleMinutes,
              onChange: function (e) { updatePolicyField('consolidateIdleMinutes', setIdleMinutes, e.target.value) },
            })
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, 'L0 记忆目录最大字符预算'),
              h('span', null, '每轮作为动态运行时上下文注入的知识卡片微缩目录硬上限（400–8000，默认 2200 字符）')
            ),
            h('input', {
              type: 'number',
              min: 400,
              max: 8000,
              step: 100,
              className: 'dcm-input dcm-num',
              value: digestMaxChars,
              onChange: function (e) { updatePolicyField('digestMaxChars', setDigestMaxChars, e.target.value) },
            })
          ),
          h('div', { className: 'dcm-row' },
            h('div', { className: 'dcm-row-label' },
              h('strong', null, '在系统「设置」侧边栏显示快捷入口'),
              h('span', null, '关闭后仅保留「插件 → ' + MODE_ZH + '」详情页配置入口，可随时在此重新开启')
            ),
            h('button', {
              type: 'button',
              role: 'switch',
              'aria-checked': String(showSettingsNav),
              className: 'dcm-switch',
              onClick: function () { updatePolicyField('showSettingsNav', setShowSettingsNav, !showSettingsNav) },
            })
          ),
          h('div', { className: 'dcm-route-block' },
            h('div', {
              className: 'dcm-row dcm-route-row',
              role: 'radiogroup',
              'aria-labelledby': routeGroupId,
              'aria-describedby': routeGroupId + '-help',
            },
              h('div', { className: 'dcm-row-label' },
                h('strong', { id: routeGroupId }, '后台整理使用的模型'),
                h('span', { id: routeGroupId + '-help' }, '默认跟随该家族最近一次对话使用的模型。')
              ),
              h('div', { className: 'dcm-route-options' },
                [['self', '跟随该家族模型'], ['fixed', '指定固定模型']].map(function (option) {
                  return h('label', { key: option[0], className: 'dcm-route-option' },
                    h('input', {
                      type: 'radio',
                      name: routeGroupId,
                      value: option[0],
                      checked: routeMode === option[0],
                      onChange: function (e) { updatePolicyField('consolidatorRouteMode', setRouteMode, e.target.value) },
                    }),
                    h('span', null, option[1])
                  )
                })
              )
            ),
            routeMode === 'fixed'
              ? h(React.Fragment, null,
                  h('div', { className: 'dcm-route-fields' },
                    h('label', { className: 'dcm-route-field' },
                      h('span', null, '通道（必选）'),
                      h('select', { className: 'dcm-input', required: true, value: fixedProvider,
                        disabled: !providerGroups.length,
                        onChange: function (e) {
                          var provider = e.target.value
                          if (provider === fixedProvider) return
                          updatePolicyField('consolidatorProvider', setFixedProvider, provider)
                          updatePolicyField('consolidatorModel', setFixedModel, '')
                        },
                      }, catalogOptions(providerGroups, fixedProvider, '请选择通道', catalogReady))
                    ),
                    h('label', { className: 'dcm-route-field' },
                      h('span', null, '模型（必选）'),
                      h('select', { className: 'dcm-input', required: true, value: fixedModel,
                        disabled: !modelOptions.length,
                        onChange: function (e) { updatePolicyField('consolidatorModel', setFixedModel, e.target.value) },
                      }, catalogOptions(modelOptions, fixedModel, fixedProvider ? '请选择模型' : '请先选择通道', catalogReady))
                    )
                  ),
                  h('div', { className: 'dcm-actions' },
                    h('span', { className: 'dcm-sub', role: 'status' }, catalogHint),
                    h('button', { type: 'button', className: 'dcm-btn', disabled: !catalog,
                      onClick: function () { catalogRefresh[1](function (n) { return n + 1 }) },
                    }, '刷新模型列表')
                  )
                )
              : null
          ),
          h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '8px' } },
            h('strong', { style: { fontSize: '13px' } }, '额外放行工具名（可选，默认空白锁死）'),
            h('span', { className: 'dcm-sub' },
              MODE_ZH + '默认屏蔽新装的第三方和 MCP 工具。已知终端、文件写改、跨会话协作（包括等待、读取和黑板）及所有 mnemon_* 工具不能放行。其他工具请确认安全后填入精确工具名（逗号分隔）：'
            ),
            h('input', {
              type: 'text',
              className: 'dcm-input',
              placeholder: '默认为空（仅允许内置联网搜索、生图/视频与对话专属知识库工具）',
              value: extraToolsText,
              onChange: function (e) { updatePolicyField('extraAllowedTools', setExtraToolsText, e.target.value) },
            }),
            snapshot.environment
              ? h('div', { className: 'dcm-detail-box', style: { marginTop: '4px' } },
                  h('strong', { style: { fontSize: '12px' } }, '当前 DSH 环境能力探测（白板 DSH 兼容）'),
                  h('div', { className: 'dcm-chips' },
                    h('span', { className: 'dcm-chip' }, '已发现 ' + snapshot.environment.installedCount + ' 项 · ' + (snapshot.environment.readyAgents ? '已装配私有会话 ' + snapshot.environment.readyAgents + ' 个' : '私有会话尚未装配')),
                    h('span', { className: 'dcm-chip' }, '专属记忆库：' + (snapshot.environment.capabilities?.chatKbReady ? '会话可用' : '尚未装配')),
                    h('span', { className: 'dcm-chip' },
                      '联网搜索：' + (snapshot.environment.capabilities?.hasWebSearch ? '会话可用' : snapshot.environment.activeAllowedTools?.some(t => t.name === 'web_fetch') ? '仅可读取网页' : '尚未装配（可选）')
                    ),
                    h('span', { className: 'dcm-chip' },
                      '图像/视频生成：' + (snapshot.environment.capabilities && snapshot.environment.capabilities.hasMediaGen ? '已就绪' : '未安装桥接（可选，可在下方放行其他生图插件）')
                    ),
                    h('span', { className: 'dcm-chip' }, '全局 Mnemon 记忆：' + MODE_ZH + '不可用'),
                    h('span', { className: 'dcm-chip' },
                      '后台自动整理：' + (snapshot.environment.capabilities && snapshot.environment.capabilities.hasLlmConsolidation ? '已就绪' : '宿主 LLM 未就绪')
                    )
                  ),
                  snapshot.environment.activeAllowedTools?.length > 0 && h('div', null, '已装配会话可用（并集）：' + snapshot.environment.activeAllowedTools.map(t => t.name).join('、')),
                  snapshot.environment.pendingTools?.length > 0 && h('div', null, '已允许但尚未装配：' + snapshot.environment.pendingTools.join('、')),
                   addableTools.length > 0
                     ? h('details', null,
                         h('summary', { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-primary)' } },
                           '检测到 ' + addableTools.length + ' 个当前已安装但默认拦截的其他工具（若包含您自装的搜索/生图/视频插件，可展开一键加入白名单）'
                         ),
                         h('div', { style: { display: 'flex', flexDirection: 'column', gap: '6px', paddingTop: '8px' } },
                           addableTools.map(function (t) {
                            var currentDraftNames = extraToolsText.split(/[\s,，;；]+/).map(function (x) { return x.trim() }).filter(Boolean)
                            var inDraft = currentDraftNames.indexOf(t.name) >= 0
                            var catLabel = t.category === 'media'
                              ? '疑似多模态/生图'
                              : t.category === 'web'
                                ? '疑似联网/检索'
                                : t.category === 'local-engineering'
                                  ? '本地工程类（谨慎）'
                                  : '第三方/MCP'
                            return h('div', { key: t.name, className: 'dcm-wiki-item' },
                              h('div', { className: 'dcm-fam-top' },
                                h('span', { style: { fontSize: '12px' } },
                                  h('strong', null, t.name),
                                  ' · [' + catLabel + ']'
                                ),
                                h('button', {
                                  type: 'button',
                                  className: 'dcm-btn',
                                  disabled: inDraft,
                                  onClick: function () { addDiscoveredToolToDraft(t.name) },
                                }, inDraft ? '已在草稿中' : '+ 加入白名单')
                              ),
                              t.description
                                ? h('span', { className: 'dcm-sub' }, t.description)
                                : null
                            )
                          })
                        )
                      )
                    : h('span', { className: 'dcm-sub' },
                        '当前未发现其他未放行的第三方工具（已硬屏蔽高危工程工具及 Mnemon 工具 ' + (snapshot.environment.blockedForbiddenCount || 0) + ' 项）。'
                      )
                )
              : null,
            h('details', null,
              h('summary', { style: { cursor: 'pointer', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' } },
                '查看内置兼容白名单（共 ' + (snapshot.builtinAllowedTools ? snapshot.builtinAllowedTools.length : 0) + ' 项，未安装的可选桥接工具会自动安全跳过）'
              ),
              h('div', { className: 'dcm-chips', style: { paddingTop: '8px' } },
                (snapshot.builtinAllowedTools || []).map(function (tName) {
                  var missingList = (snapshot.environment && snapshot.environment.missingBuiltinTools) || []
                  var isMissing = missingList.some(function (m) { return m.name === tName })
                  return h('span', {
                    key: tName,
                    className: 'dcm-chip',
                    style: isMissing ? { opacity: 0.6 } : null,
                    title: isMissing ? '当前 DSH 未安装对应可选插件（不影响' + MODE_ZH + '运行）' : '当前环境已就绪',
                  }, tName + (isMissing ? '（未安装）' : ''))
                })
              )
            )
          ),
          h('div', { className: 'dcm-actions', style: { paddingTop: '6px' } },
            h('span', { className: 'dcm-sub' },
              '仅持久化显式保存的字段，未改字段继续跟随 Cordis 配置。工作目录与聊天留存开关单独保存。' + (hasAnyDirtyPolicy ? '（有未保存修改）' : '')
            ),
            h('button', {
              type: 'button',
              className: 'dcm-btn dcm-btn-primary',
              disabled: savingPolicy || savingWorkspace,
              onClick: savePolicyAndTools,
            }, savingPolicy ? '保存中…' : '保存策略与白名单')
          )
        )
      )
    }

    function apply(ctx) {
      if (ctx && typeof ctx.effect === 'function') {
        ctx.effect(function () {
          if (typeof window.BroadcastChannel === 'function') {
            deskChannel = new window.BroadcastChannel('local-chat-kb:memory-changed')
            deskChannel.onmessage = function (event) { if (event.data === 'changed') deskInvalidate() }
          }
          return function () {
            if (deskChannel) { deskChannel.close(); deskChannel = null }
          }
        })
      }
      if (typeof document !== 'undefined' && ctx && typeof ctx.effect === 'function') {
        ctx.effect(function () {
          if (document.querySelector('style[data-plugin-css=' + JSON.stringify(CSS_TAG) + ']') !== null) {
            return function () {}
          }
          var styleEl = document.createElement('style')
          styleEl.dataset.plugin = '@lostgost/dsh-chat-mode'
          styleEl.dataset.pluginCss = CSS_TAG
          styleEl.textContent = STYLES
          document.head.appendChild(styleEl)
          return function () {
            if (styleEl.parentNode) styleEl.parentNode.removeChild(styleEl)
          }
        })
      }

      if (ctx && ctx.slots && typeof ctx.slots.inject === 'function') {
        registerMemoryDesk(ctx)
        ctx.slots.inject('plugins.bundle.config', function () {
          return ctx.slots.register({
            name: 'plugins.bundle.config',
            key: '@lostgost/dsh-chat-mode',
            inject: function () { return {} },
          }, ChatModeSettingsPanel)
        })

        ctx.slots.inject('settings.section', function () {
          var activeUnregister = null
          var disposed = false

          function mountSettingsNav() {
            if (disposed || activeUnregister) return
            if (typeof ctx.slots.entries === 'function') {
              var existingEntries = ctx.slots.entries('settings.section') || []
              var hasCollision = existingEntries.some(function (entry) {
                return entry && (entry.id === SETTINGS_ID || (entry.options && entry.options.id === SETTINGS_ID))
              })
              if (hasCollision) return
            }
            try {
              activeUnregister = ctx.slots.register({
                name: 'settings.section',
                id: SETTINGS_ID,
                order: 28,
                label: function () { return usesEnglish(ctx.locale) ? 'Chat (Local Memory)' : MODE_ZH },
                inject: function () { return {} },
              }, ChatModeSettingsPanel)
            } catch (_e) {
              activeUnregister = null
            }
          }

          function unmountSettingsNav() {
            if (typeof activeUnregister === 'function') {
              var stop = activeUnregister
              activeUnregister = null
              try { stop() } catch (_e) { /* ignore */ }
            }
          }

          function syncNav(show) {
            if (show !== false) mountSettingsNav()
            else unmountSettingsNav()
          }

          syncNav(currentShowSettingsNav)
          navVisibilityListeners.add(syncNav)

          callApi({ op: 'state' })
            .then(function (data) {
              if (data && data.settings) {
                notifyNavVisibility(data.settings.showSettingsNav !== false)
              }
            })
            .catch(function () {
              // Keep default mounted when backend is still warming up
            })

          return function () {
            disposed = true
            navVisibilityListeners.delete(syncNav)
            unmountSettingsNav()
          }
        })
      }
    }

    exports.name = 'dsh-chat-mode-client'
    exports.inject = ['slots', 'locale']
    exports.apply = apply
    return module.exports
  },
})
