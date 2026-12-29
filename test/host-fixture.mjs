import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

export const PRIVATE_PRESET = 'local-chat-kb'
export const TEST_API_PATH = '/plugins/local-chat-kb/api'
export const TEMP_PARENT = tmpdir()

export function makeTemp(prefix) {
  return mkdtempSync(join(TEMP_PARENT, prefix))
}

export function hostDependencies(home, agyAgentsDir = join(home, 'agy-agents')) {
  return { home, profileKey: 'test', agyAgentsDir }
}

export function initializeDataDir(openStorage, home, seed) {
  const storage = openStorage({ home, profileKey: 'test' })
  const dataDir = join(home, '.dsh-chat-mode', 'profiles', 'test', 'data')
  try {
    assert.equal(storage.active?.dataDir, dataDir)
    assert.equal(storage.healthy, true, JSON.stringify(storage.snapshot().issues))
  } finally {
    storage.close()
  }
  // The seed callback receives a certified test directory only after the active lock is released.
  // Register any SQLite families it created so the fixture has a complete 0.3.0 manifest.
  if (seed) {
    const families = seed(dataDir)
    const reopened = openStorage({ home, profileKey: 'test' })
    try {
      assert.equal(reopened.healthy, true, JSON.stringify(reopened.snapshot().issues))
      for (const family of families) reopened.layout.registerDatabase(family)
    } finally { reopened.close() }
  }
  return dataDir
}

// Preserve the module's Cordis metadata; replace only its entry point.
export function isolatedPlugin(plugin, dependencies) {
  const { default: definition, ...named } = plugin
  return { ...(definition ?? named), apply: (ctx, config) => plugin.applyWithDependencies(ctx, config, dependencies) }
}

export function storageIdentity(state) {
  assert.ok(Number.isInteger(state.storage.revision))
  return { libraryId: state.storage.active?.libraryId ?? null, storageRevision: state.storage.revision }
}

export function mockApi(getHandler, host = '127.0.0.1:8888') {
  async function raw(payload, origin = `http://${host}`) {
    const handler = getHandler()
    assert.equal(typeof handler, 'function', 'Web API route must be registered')
    const req = Object.assign(Readable.from([Buffer.from(JSON.stringify(payload))]), {
      method: 'POST', socket: { remoteAddress: '127.0.0.1' },
      headers: { host, origin, 'content-type': 'application/json', ...(payload.op === 'archive_edit' ? { 'x-dcm-operation': payload.op } : {}) },
    })
    let status, text
    await handler(req, { writeHead: code => { status = code }, end: chunk => { text = String(chunk ?? '') } })
    return { status, body: JSON.parse(text) }
  }
  async function current(payload, origin) {
    if (payload.op === 'state' || payload.op === 'model_catalog') return raw(payload, origin)
    const state = await raw({ op: 'state' })
    assert.equal(state.status, 200)
    return raw({ ...storageIdentity(state.body), ...payload }, origin)
  }
  return { raw, current }
}
