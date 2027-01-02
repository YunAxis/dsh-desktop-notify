// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Presence reports and best-effort click acknowledgements from pages and workers.
 *
 * The host can ask the page to rebuild a missing stream and report what it
 * knows about this page's access and native fallback. Both use the existing
 * acknowledgement, so a refresh requires no additional request.
 */

import {
  type AckReport,
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  type DesktopAck,
  type PagePipelineDiagnostics,
  type PageReport,
} from '../shared/contract.ts'
import { desktopClickHint } from '../shared/desktop-click.ts'
import { SAME_ORIGIN } from './request-policy.ts'

const ACK_TIMEOUT_MS = 1_500

/** Both the page and the worker report the click without risking a second action on failure. */
export async function postAck(report: AckReport | DesktopAck): Promise<void> {
  try {
    await fetch('/dnotify/ack', {
      ...SAME_ORIGIN,
      method: 'POST',
      headers: { 'content-type': 'application/json', [CLIENT_HEADER]: CLIENT_HEADER_VALUE },
      body: JSON.stringify(report),
      signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
    })
  } catch {
    // The click has already been handled; the acknowledgement is diagnostic only.
  }
}

/** Where a page reports presence. */
const REPORT_ENDPOINT = '/dnotify/pages/report'

/** Upper bound for an ordinary report; a keepalive report is not waited on. */
const REPORT_TIMEOUT_MS = 5_000

/** A stale acknowledgement is not a reporting failure. */
export type ReportResult =
  | {
      readonly status: 'accepted'
      readonly hostBrowserDisabled?: true
      /** The host has no stream for this page and asks for one. */
      readonly reconnect: boolean
      readonly diagnostics?: PagePipelineDiagnostics
    }
  | { readonly status: 'stale'; readonly reconnect: boolean }
  | { readonly status: 'denied'; readonly reconnect: false }
  | { readonly status: 'failed'; readonly reconnect: false }

const UNCONFIRMED = { status: 'failed', reconnect: false } as const satisfies ReportResult

/** Options of one report. */
export interface ReportOptions {
  readonly keepalive?: boolean
  readonly fetchImpl?: typeof fetch
  readonly endpoint?: string
}

function diagnosticsOf(value: unknown, desktop: boolean): PagePipelineDiagnostics | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const { access, native, desktopClick, defaultFocusGateEnabled } = value as Partial<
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
  const hint = desktop && access === 'local' ? desktopClickHint(native, desktopClick) : undefined
  return {
    access,
    native,
    ...(hint === undefined ? {} : { desktopClick: hint }),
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
      ...SAME_ORIGIN,
      keepalive,
      body: JSON.stringify(report),
      ...(keepalive ? {} : { signal: AbortSignal.timeout(REPORT_TIMEOUT_MS) }),
    })
  } catch {
    return UNCONFIRMED
  }
  // An unload report has no page left to reconnect, so its body is not read.
  if (response.redirected || keepalive) return UNCONFIRMED
  if (response.status === 401 || response.status === 403)
    return { status: 'denied', reconnect: false }
  if (!response.ok) return UNCONFIRMED
  try {
    const body: unknown = await response.json()
    if (typeof body !== 'object' || body === null) return UNCONFIRMED
    const {
      accepted,
      reason,
      stream,
      hostBrowserDisabled,
      diagnostics: rawDiagnostics,
    } = body as Record<string, unknown>
    const reconnect = stream === 'reconnect'
    if (accepted === false && reason === 'stale') return { status: 'stale', reconnect }
    const desktop = report.runtime === 'desktop'
    // Older hosts omit controls. Malformed controls cannot grant permission.
    if (
      accepted !== true ||
      reason !== undefined ||
      (stream !== undefined && !reconnect) ||
      (hostBrowserDisabled !== undefined && hostBrowserDisabled !== true)
    )
      return UNCONFIRMED
    const diagnostics = diagnosticsOf(rawDiagnostics, desktop)
    return {
      status: 'accepted',
      reconnect,
      ...(hostBrowserDisabled === true ? { hostBrowserDisabled: true } : {}),
      ...(diagnostics === undefined ? {} : { diagnostics }),
    }
  } catch {
    return UNCONFIRMED
  }
}
