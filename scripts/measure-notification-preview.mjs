// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const rounds = 5
const batches = 64
const events = 32
const text = '🐋'.repeat(262_144)
const input = {
  type: 'assistant/message',
  data: {
    message: {
      content: [
        { type: 'text', text },
        { type: 'text', text: 'tail' },
      ],
    },
  },
}
const session = { id: 'preview' }
const noop = () => undefined

/** Time a built event listener without creating a DSH context or notifications. */
async function measure(root) {
  const url = pathToFileURL(resolve(root, 'lib/host/sessions.js'))
  const { startSessions } = await import(url.href)
  let receive
  const ctx = {
    effect: (execute) => execute(),
    on: (event, listener) => {
      if (event === 'session/event') receive = listener
      return noop
    },
  }
  startSessions(ctx, { notify: async () => undefined }, { warn: noop, error: noop })
  if (typeof receive !== 'function') throw new Error('session listener missing')
  for (let index = 0; index < 512; index++) receive(session, input)
  const samples = []
  for (let round = 0; round < rounds; round++) {
    const started = performance.now()
    for (let index = 0; index < events * batches; index++) receive(session, input)
    samples.push((performance.now() - started) / batches)
  }
  samples.sort((left, right) => left - right)
  return samples[Math.floor(samples.length / 2)]
}

const roots = process.argv.slice(2)
for (const [index, root] of (roots.length === 0 ? ['.'] : roots).entries()) {
  const ms = await measure(root)
  console.log(`Build ${index + 1}: median ${ms.toFixed(3)} ms / ${events} synthetic 1 MiB messages`)
}
