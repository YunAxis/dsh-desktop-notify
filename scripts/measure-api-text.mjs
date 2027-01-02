// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const short = { title: 'Task finished', message: '同步完成 🐋' }
const log = { title: short.title, message: 'task completed  \n'.repeat(65_536) }
const { metrics } = JSON.parse(
  readFileSync(new URL('../perf-budget.json', import.meta.url), 'utf8'),
)
const { budget, runs: rounds } = metrics.api_log_preview_us

/** Measure payload normalization without starting a host or displaying anything. */
async function run(root, input, iterations) {
  const { createNotifyApi } = await import(pathToFileURL(resolve(root, 'lib/host/api.js')).href)
  let last
  const api = createNotifyApi({
    config: { api: true },
    now: () => 1,
    notifier: {
      enqueue(intent) {
        last = intent
        return { lane: 'browser', delivered: true }
      },
    },
  })
  const samples = []
  for (let round = 0; round <= rounds; round++) {
    const start = performance.now()
    for (let i = 0; i < iterations; i++) api.pushAlways(input)
    const us = ((performance.now() - start) * 1000) / iterations
    if (round > 0) samples.push(us)
  }
  const expected = input.message.replace(/\s+/g, ' ').trim()
  assert.equal(last.body, expected.length > 400 ? `${expected.slice(0, 399)}…` : expected)
  api.close()
  return samples.sort((a, b) => a - b)[Math.floor(rounds / 2)]
}

const roots = process.argv.slice(2)
for (const [index, root] of (roots.length ? roots : ['.']).entries()) {
  const ordinary = await run(root, short, 50_000)
  const long = await run(root, log, 16)
  console.log(
    `Build ${index + 1}: median μs/call, short ${ordinary.toFixed(3)}, ${Buffer.byteLength(log.message)} B log ${long.toFixed(3)} (budget ${budget})`,
  )
}
