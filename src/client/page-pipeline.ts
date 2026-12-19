// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { PagePipelineDiagnostics } from '../shared/contract.ts'

type HostObservation = Omit<PagePipelineDiagnostics, 'native'> & {
  readonly native: PagePipelineDiagnostics['native'] | null
}

export interface PagePipelineSnapshot {
  readonly host: HostObservation | null
  readonly connection: 'checking' | 'online' | 'offline'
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
    receive(seq: number, host: PagePipelineDiagnostics | null) {
      if (seq <= latestSeq) return
      latestSeq = seq
      // A missing reply proves neither a new location nor a working backend.
      update({ ...value, host: host ?? withoutNative(value.host) })
    },
    setConnection(connection: 'online' | 'offline', reportsSent = latestSeq) {
      if (connection === 'offline' && value.connection === 'online') {
        // An out-of-order reply from before disconnect cannot re-certify native.
        latestSeq = Math.max(latestSeq, reportsSent)
        update({ ...value, connection, host: withoutNative(value.host) })
        return
      }
      update({ ...value, connection })
    },
    setBrowserReady(browserReady: boolean) {
      update({ ...value, browserReady })
    },
  }
}
