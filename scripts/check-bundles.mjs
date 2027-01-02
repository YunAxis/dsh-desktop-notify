// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Exercise the published entry points after compilation and minification. */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { Script } from 'node:vm'

const root = new URL('../', import.meta.url)
const manifest = JSON.parse(await readFile(new URL('package.json', root), 'utf8'))
const host = await import(new URL(manifest.exports['.'], root).href)
assert.equal(typeof host.apply, 'function')
assert.ok(host.inject.includes('webServer'))
assert.ok(host.Config)

// DSH and the browser both load classic scripts. Separate globals catch
// accidental page dependencies in the worker and module-only syntax in either.
async function bundle(path) {
  return new Script(await readFile(new URL(path, root), 'utf8'), { filename: path })
}

const client = await bundle(manifest.exports['./client'])
const entries = []
client.runInNewContext({
  window: { __ModuleLoader__: { load: (entry) => entries.push(entry) } },
})
assert.equal(entries.length, 1)
assert.equal(entries[0].id, manifest.name)
const plugin = entries[0].factory((name) => {
  assert.equal(name, 'react')
  return {}
})
assert.equal(typeof plugin.apply, 'function')
// A mandatory form provider makes Cordis stop the notification stream on a settings reload.
assert.deepEqual(Array.from(plugin.inject), ['slots'])

const worker = await bundle('lib/sw.js')
const origin = 'https://dsh.example.test'
function registeredEvents(scope) {
  const events = []
  worker.runInNewContext({
    location: { origin },
    registration: { scope },
    addEventListener(name, listener) {
      assert.equal(typeof listener, 'function')
      events.push(name)
    },
  })
  return events.sort()
}
assert.deepEqual(registeredEvents(`${origin}/`), [])
assert.deepEqual(registeredEvents(`${origin}/dnotify/`), ['install', 'notificationclick'])
console.log('PASS host entry, client factory and notification worker scope')
