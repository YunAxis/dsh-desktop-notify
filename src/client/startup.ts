// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Report dsh-market's upgrade count to the host startup brief.
 *
 * Only the page has a browser session for the same-origin market API. The
 * host requests the check in `hello` when active integrations are allowed and
 * its brief is still pending. A failed check reports `null`.
 */

import { CLIENT_HEADER, CLIENT_HEADER_VALUE, type HelloData } from '../shared/contract.ts'
import { boundedRequest, SAME_ORIGIN, waitForRetry } from './request-policy.ts'

const MARKET_SUMMARY = '/dsh-market/api/v1/updates/summary'
const MARKET_NOTIFICATIONS = '/dsh-market/update-notifications'
const STARTUP_REPORT = '/dnotify/startup-report'

/**
 * Total market budget, shorter than the host's market window.
 *
 * A cold cache runs a full update check, so one attempt needs several seconds.
 * Both attempts share this budget; an answer that lands after the host has
 * sent the brief cannot change it and is not worth the request.
 */
const MARKET_BUDGET_MS = 7_000

/** A market route that mounts after the page deserves one retry. */
const RETRY_DELAY_MS = 300

/** POST timeout; the host route answers with a fixed small body. */
const REPORT_TIMEOUT_MS = 3_000

/** How long the optional never-remind snapshot may take. */
const NOTIFICATION_STATE_TIMEOUT_MS = 1_500

function readMarketData(path: string, signal: AbortSignal, timeoutMs: number) {
  return boundedRequest(signal, timeoutMs, async (requestSignal) => {
    const response = await fetch(path, { ...SAME_ORIGIN, signal: requestSignal })
    if (requestSignal.aborted || !response.ok || response.redirected) return null
    const value: unknown = await response.json()
    return value
  })
}

/** Only a complete list can be adjusted for packages marked "never remind". */
async function readMarket(signal: AbortSignal, deadline: number): Promise<number | null> {
  const value = await readMarketData(MARKET_SUMMARY, signal, deadline - Date.now())
  if (typeof value !== 'object' || value === null) return null
  const { updatable: count, packages } = value as { updatable?: unknown; packages?: unknown }
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null
  if (count === 0 || !Array.isArray(packages) || packages.length !== count) return count
  const remaining = deadline - Date.now()
  if (remaining < 100) return count
  const snapshot = await readMarketData(
    MARKET_NOTIFICATIONS,
    signal,
    Math.min(NOTIFICATION_STATE_TIMEOUT_MS, remaining),
  )
  if (typeof snapshot !== 'object' || snapshot === null) return count
  const exempt = (snapshot as { updateExempt?: unknown }).updateExempt
  if (!Array.isArray(exempt) || exempt.length === 0) return count
  const quiet = new Set<unknown>(exempt)
  let muted = 0
  for (const row of packages) {
    if (typeof row !== 'object' || row === null) return count
    const name = (row as { name?: unknown }).name
    if (typeof name !== 'string') return count
    if (quiet.has(name)) muted += 1
  }
  return count - muted
}

/** Read the count, retrying a fast failure once. */
async function marketUpdatable(signal: AbortSignal): Promise<number | null> {
  const deadline = Date.now() + MARKET_BUDGET_MS
  const count = await readMarket(signal, deadline)
  if (signal.aborted || count !== null) return count
  const wait = Math.min(RETRY_DELAY_MS, deadline - Date.now())
  if (wait <= 0) return null
  await waitForRetry(signal, wait)
  return signal.aborted || Date.now() >= deadline ? null : readMarket(signal, deadline)
}

async function sendReport(signal: AbortSignal): Promise<void> {
  const updatable = await marketUpdatable(signal)
  await boundedRequest(signal, REPORT_TIMEOUT_MS, async (requestSignal) => {
    await fetch(STARTUP_REPORT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
      },
      ...SAME_ORIGIN,
      body: JSON.stringify({ updatable }),
      signal: requestSignal,
    })
  })
}

/** Share one read across reconnects within a mount, never across host shutdowns. */
export function createStartupReporter() {
  let pending: { controller: AbortController; promise: Promise<void> } | undefined
  const cancel = (): void => {
    const current = pending
    pending = undefined
    current?.controller.abort()
  }
  return {
    cancel,
    report(hello: Pick<HelloData, 'startupMarket'>): Promise<void> {
      if (hello.startupMarket !== true) {
        cancel()
        return Promise.resolve()
      }
      if (pending) return pending.promise
      const controller = new AbortController()
      const promise = sendReport(controller.signal).finally(() => {
        if (pending?.controller === controller) pending = undefined
      })
      pending = { controller, promise }
      return promise
    },
  }
}
