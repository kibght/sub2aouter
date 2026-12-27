import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import * as module from 'node:module'

test('workspace bridge rejects foreign senders and waits for storage before acknowledging and guiding model discovery', { skip: typeof module.stripTypeScriptTypes !== 'function' }, async () => {
  const source = (await readFile('scripts/infinite-canvas-integration/canvas-files/workspace/sub2-bridge.ts', 'utf8'))
    .replace(/^import .*\r?\n/gm, '').replace('export function installSub2Bridge', 'function installSub2Bridge')
  const compiled = module.stripTypeScriptTypes(source)
  const messages = []
  let listener
  let saved
  let writes = 0
  const host = { postMessage: (...args) => messages.push(args) }
  const window = {
    parent: host, opener: null, location: { origin: 'https://gateway.example' },
    addEventListener: (_name, fn) => { listener = fn },
    removeEventListener: (_name, fn) => { if (listener === fn) listener = undefined },
  }
  const state = { config: { channels: [] }, updateConfig: () => {}, setConfigDialogOpen: () => {} }
  const store = { getState: () => state, setState: (update) => Object.assign(state, update) }
  const install = new Function('window', 'useConfigStore', 'createModelChannel', 'createModelGroup', 'updateChannels', 'useThemeStore', `${compiled}\nreturn installSub2Bridge;`)(
    window, store, (value) => ({ groups: [], ...value }), (value) => ({ models: [], ...value }),
    (value) => { writes++; state.config.channels = value; return new Promise((resolve) => { saved = resolve }) },
    { getState: () => ({ setTheme: () => {} }) },
  )
  const dispose = install()
  assert.equal(messages[0][0].capabilities.legacyAgent, false)
  const data = { type: 'SUB2_CANVAS_INIT', version: 1, payload: { baseUrl: ' https://gateway.example ', apiKey: ' secret-key ', theme: 'dark' } }
  listener({ origin: 'https://other.example', source: host, data })
  listener({ origin: window.location.origin, source: {}, data })
  listener({ origin: window.location.origin, source: host, data: { ...data, version: 2 } })
  await new Promise(setImmediate)
  assert.equal(writes, 0)
  listener({ origin: window.location.origin, source: host, data })
  await new Promise(setImmediate)
  assert.equal(writes, 1)
  assert.equal(messages.length, 1)
  const channel = state.config.channels[0]
  assert.equal(channel.baseUrl, 'https://gateway.example')
  assert.equal(channel.groups[0].apiKey, 'secret-key')
  saved()
  await new Promise(setImmediate)
  assert.deepEqual(messages[1], [{ type: 'INFINITE_CANVAS_CONFIGURED', version: 1 }, window.location.origin])
  assert.equal(state.isConfigOpen, true)
  assert.equal(state.configSelection.groupId, channel.groups[0].id)
  assert.equal(state.autoFetchGroupId, channel.groups[0].id)
  assert.doesNotMatch(JSON.stringify(messages), /secret-key/)
  dispose()
  assert.equal(listener, undefined)
})
