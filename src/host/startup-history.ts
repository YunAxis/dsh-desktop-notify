// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'

const COUNT = 10
export const MAX_SAMPLE_MS = 45_000
export const MAX_PAGE_WAIT_MS = 30_000

export interface StartupTiming {
  waitMs(): number
  observe(ms: number): void
}

function valid(ms: unknown): ms is number {
  return typeof ms === 'number' && Number.isSafeInteger(ms) && ms >= 0 && ms <= MAX_SAMPLE_MS
}

/** Nearest-rank P90 plus headroom. A new slow boot helps on the very next launch. */
export function pageWaitMs(samples: readonly number[]): number {
  const recent = samples.filter(valid).slice(-COUNT)
  const last = recent.at(-1) ?? 0
  const ordered = recent.sort((a, b) => a - b)
  const slow = Math.max(last, ordered[Math.ceil(ordered.length * 0.9) - 1] ?? 0)
  const floor = ordered.length < 3 ? 12_000 : 5_000
  return Math.min(MAX_PAGE_WAIT_MS, Math.max(floor, Math.ceil(slow * 1.25) + 1_500))
}

async function readSamples(path: string): Promise<number[]> {
  try {
    if (!(await lstat(path)).isFile()) return []
    const file = await open(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    )
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.size > 256) return []
      const bytes = Buffer.alloc(257)
      const { bytesRead } = await file.read(bytes)
      if (bytesRead !== stat.size) return []
      const data: unknown = JSON.parse(bytes.toString('utf8', 0, bytesRead))
      if (Array.isArray(data) && data.length <= COUNT && data.every(valid)) return data
    } finally {
      await file.close()
    }
  } catch {
    // History is optional, including on first launch.
  }
  return []
}

/** The caller supplies the already verified private plugin state directory. */
export function createStartupHistory(directory?: string) {
  const path = directory && join(directory, 'web-startup-ms.v1.json')
  let samples: number[] = []
  const ready = path
    ? readSamples(path).then((value) => {
        samples = value
      })
    : Promise.resolve()
  let saving: Promise<void> | undefined
  return {
    ready,
    waitMs: () => pageWaitMs(samples),
    observe(ms: number) {
      if (saving || !path || !valid(ms)) return
      saving = ready
        .then(async () => {
          const temp = `${path}.${randomUUID()}.tmp`
          const file = await open(temp, 'wx', 0o600)
          try {
            try {
              await file.writeFile(JSON.stringify([...samples.slice(1 - COUNT), ms]))
            } finally {
              await file.close()
            }
            await rename(temp, path)
          } catch (error) {
            await unlink(temp).catch(() => undefined)
            throw error
          }
        })
        .catch(() => undefined)
    },
    flush: () => saving ?? ready,
  }
}
