// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { PagePipelineDiagnostics, PageReport } from '../shared/contract.ts'
import type { ReportResult } from './report.ts'

type HostObservation = Omit<PagePipelineDiagnostics, 'native'> & {
  readonly native: PagePipelineDiagnostics['native'] | null
}

export interface PagePipelineSnapshot {
  readonly host: HostObservation | null
  /** Online requires confirmation after hello and after a change in delivery eligibility. */
  readonly connection: 'checking' | 'online' | 'offline' | 'unconfirmed'
  readonly browserReady: boolean
}

export interface PagePipelineSource {
  get(): PagePipelineSnapshot
  subscribe(listener: () => void): () => void
}

function withoutNative(host: HostObservation | null): HostObservation | null {
  return host === null ? null : { ...host, native: null }
}

/** One snapshot per loaded page, shared by its transport and settings slot only. */
export function createPagePipeline() {
  let value: PagePipelineSnapshot = { host: null, connection: 'checking', browserReady: true }
  let latestSeq = -1
  let lastSentEligible: boolean | undefined
  let greeted = false
  const listeners = new Set<() => void>()
  const update = (next: PagePipelineSnapshot): void => {
    if (
      next.host?.access === value.host?.access &&
      next.host?.native === value.host?.native &&
      next.host?.defaultFocusGateEnabled === value.host?.defaultFocusGateEnabled &&
      next.connection === value.connection &&
      next.browserReady === value.browserReady
    )
      return
    value = next
    for (const listen of listeners) listen()
  }
  return {
    get: () => value,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    /** A focus report or heartbeat with unchanged eligibility does not interrupt online state. */
    sent(report: Pick<PageReport, 'seq' | 'browserEnabled' | 'browserReady' | 'permission'>) {
      const eligible =
        report.browserEnabled !== false &&
        report.browserReady !== false &&
        (report.permission === undefined || report.permission === 'granted')
      const changed = lastSentEligible !== undefined && lastSentEligible !== eligible
      lastSentEligible = eligible
      if (!changed || !greeted) return
      latestSeq = Math.max(latestSeq, report.seq - 1)
      update({ ...value, connection: 'checking' })
    },
    /** Apply a current acknowledgement and return any still-relevant reconnect hint. */
    receive(seq: number, result: ReportResult): boolean {
      if (seq <= latestSeq) return false
      // The host has received a newer report. This reply cannot unset its facts.
      if (result.status === 'stale') return result.reconnect
      latestSeq = seq
      const confirmed = result.status === 'accepted' && !result.reconnect
      update({
        ...value,
        connection: greeted ? (confirmed ? 'online' : 'unconfirmed') : value.connection,
        host:
          result.status === 'accepted' && result.diagnostics !== undefined
            ? result.diagnostics
            : withoutNative(value.host),
      })
      return result.reconnect
    },
    hello(reportsSent: number) {
      latestSeq = Math.max(latestSeq, reportsSent)
      greeted = true
      update({ ...value, connection: 'checking' })
    },
    close(reportsSent: number) {
      latestSeq = Math.max(latestSeq, reportsSent)
      const host = greeted ? withoutNative(value.host) : value.host
      greeted = false
      update({ ...value, connection: 'offline', host })
    },
    setBrowserReady(browserReady: boolean) {
      update({ ...value, browserReady })
    },
  }
}
