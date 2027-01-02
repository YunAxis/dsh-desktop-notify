// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import {
  CHATGPT_RELOGIN_CODES,
  CHATGPT_RELOGIN_REPORT_PATH,
  type ChatGptCheck,
  type ChatGptReloginReport,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
} from '../shared/contract.ts'
import { boundedRequest, SAME_ORIGIN, waitForRetry } from './request-policy.ts'

const STATUS_PATH = '/_dsh/dsh-chatgpt-sub/getCodexBridgeStatus'
const REQUEST_TIMEOUT_MS = 1_500
const RETRY_DELAY_MS = 1_250

type Status = Pick<ChatGptReloginReport, 'code' | 'lastSyncAt'> | 'retry' | null

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inspectStatus(value: unknown): Status {
  if (!isRecord(value)) return null
  const { ok, bound, oauthInFlight, lastSyncAt, error } = value
  if (typeof ok !== 'boolean' || typeof bound !== 'boolean' || oauthInFlight !== false) return null

  const code = isRecord(error) ? error.code : undefined
  const synced =
    typeof lastSyncAt === 'number' && Number.isSafeInteger(lastSyncAt) && lastSyncAt > 0
  const terminal = CHATGPT_RELOGIN_CODES.find((candidate) => candidate === code)
  if (terminal !== undefined) {
    return !ok && !bound && synced ? { code: terminal, lastSyncAt } : null
  }

  // Credential clearing precedes the unbound snapshot. Only a previous bound
  // snapshot can still settle, including before the first sync after startup.
  if (!bound) return null
  if (lastSyncAt === null) return !ok && error === null ? 'retry' : null
  if (!synced) return null
  if (ok) return error === null ? 'retry' : null
  return typeof code === 'string' &&
    code.length > 0 &&
    code !== 'state.unbound' &&
    !code.startsWith('unbind.') &&
    !code.startsWith('oauth.')
    ? 'retry'
    : null
}

function readStatus(signal: AbortSignal, fetchImpl: typeof fetch): Promise<Status> {
  return boundedRequest(signal, REQUEST_TIMEOUT_MS, async (requestSignal) => {
    const response = await fetchImpl(STATUS_PATH, {
      ...SAME_ORIGIN,
      method: 'GET',
      signal: requestSignal,
    })
    if (requestSignal.aborted || response.status !== 200 || response.redirected) return null
    const mediaType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (mediaType !== 'application/json') return null
    const value: unknown = await response.json()
    return inspectStatus(value)
  })
}

/** A trusted stream challenge permits at most two reads and one positive report. */
export async function confirmChatGptRelogin(
  check: ChatGptCheck,
  pageId: string,
  signal: AbortSignal,
  fetchImpl: typeof fetch = (input, init) => fetch(input, init),
): Promise<void> {
  let status = await readStatus(signal, fetchImpl)
  if (status === 'retry') {
    await waitForRetry(signal, RETRY_DELAY_MS)
    status = await readStatus(signal, fetchImpl)
  }
  if (status === null || status === 'retry') return

  const report: ChatGptReloginReport = {
    checkId: check.checkId,
    pageId,
    code: status.code,
    lastSyncAt: status.lastSyncAt,
  }
  await boundedRequest(signal, REQUEST_TIMEOUT_MS, async (requestSignal) => {
    await fetchImpl(CHATGPT_RELOGIN_REPORT_PATH, {
      ...SAME_ORIGIN,
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_HEADER]: CLIENT_HEADER_VALUE },
      body: JSON.stringify(report),
      signal: requestSignal,
    })
  })
}
