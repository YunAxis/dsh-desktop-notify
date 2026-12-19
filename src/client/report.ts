// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The page's presence report transport.
 *
 * The host can ask the page to rebuild a missing stream and report what it
 * knows about this page's access and native fallback. Both use the existing
 * acknowledgement, so a refresh requires no additional request.
 */

import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  type PagePipelineDiagnostics,
  type PageReport,
} from '../shared/contract.ts'

/** Where a page reports presence. */
const REPORT_ENDPOINT = '/dnotify/pages/report'

/** Upper bound for an ordinary report; a keepalive report is not waited on. */
const REPORT_TIMEOUT_MS = 5_000

/** A stale acknowledgement is not a reporting failure. */
export type ReportResult =
  | {
      readonly status: 'accepted'
      /** The host has no stream for this page and asks for one. */
      readonly reconnect: boolean
      readonly diagnostics?: PagePipelineDiagnostics
    }
  | { readonly status: 'stale'; readonly reconnect: boolean }
  | { readonly status: 'failed'; readonly reconnect: false }

const UNCONFIRMED = { status: 'failed', reconnect: false } as const satisfies ReportResult

/** Options of one report. */
export interface ReportOptions {
  readonly keepalive?: boolean
  readonly fetchImpl?: typeof fetch
  readonly endpoint?: string
}

function diagnosticsOf(value: unknown): PagePipelineDiagnostics | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { access, native, defaultFocusGateEnabled } = value as Partial<
    Record<keyof PagePipelineDiagnostics, unknown>
  >
  if (
    (access !== 'local' && access !== 'remote') ||
    (native !== 'ready' &&
      native !== 'unchecked' &&
      native !== 'unavailable' &&
      native !== 'blocked')
  )
    return undefined
  return {
    access,
    native,
    ...(typeof defaultFocusGateEnabled === 'boolean' ? { defaultFocusGateEnabled } : {}),
  }
}

/**
 * Post one presence report.
 *
 * A failed report supplies no diagnostics. The existing presence cycle sends
 * the next report without creating a separate retry timer.
 */
export async function postPageReport(
  report: PageReport,
  options: ReportOptions = {},
): Promise<ReportResult> {
  const keepalive = options.keepalive === true
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init))
  let response: Response
  try {
    response = await fetchImpl(options.endpoint ?? REPORT_ENDPOINT, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
      },
      credentials: 'same-origin',
      cache: 'no-store',
      keepalive,
      body: JSON.stringify(report),
      ...(keepalive ? {} : { signal: AbortSignal.timeout(REPORT_TIMEOUT_MS) }),
    })
  } catch {
    return UNCONFIRMED
  }
  // An unload report has no page left to reconnect, so its body is not read.
  if (!response.ok || keepalive) return UNCONFIRMED
  try {
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return UNCONFIRMED
    const {
      accepted,
      reason,
      stream,
      diagnostics: rawDiagnostics,
    } = body as Record<string, unknown>
    const reconnect = stream === 'reconnect'
    if (accepted === false && reason === 'stale') return { status: 'stale', reconnect }
    if (accepted !== true) return UNCONFIRMED
    const diagnostics = diagnosticsOf(rawDiagnostics)
    return {
      status: 'accepted',
      reconnect,
      ...(diagnostics === undefined ? {} : { diagnostics }),
    }
  } catch {
    return UNCONFIRMED
  }
}
