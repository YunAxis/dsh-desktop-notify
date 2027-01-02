// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { AckReport } from '../shared/contract.ts'
import type { TargetKind } from '../shared/target.ts'
import type { ClickRecord } from './ledger.ts'

/** Only host-observed facts, never the notification text, target value or receiver identity. */
export interface BrowserRecipient {
  readonly pageId: string
  readonly targetKind: TargetKind
}

/** One outstanding receipt per frame that reached a browser transport. */
export class IssuedDeliveries {
  private readonly pending = new Map<string, BrowserRecipient>()
  private readonly accepted = new Set<string>()
  private readonly limit: number

  constructor(limit = 4096) {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError('invalid receipt capacity')
    this.limit = limit
  }

  add(deliveryId: string, { pageId, targetKind }: BrowserRecipient): void {
    this.pending.delete(deliveryId)
    if (this.pending.size >= this.limit) {
      const oldest = this.pending.keys().next()
      if (!oldest.done) this.pending.delete(oldest.value)
    }
    this.pending.set(deliveryId, { pageId, targetKind })
  }

  /** Claim both identifiers synchronously. Duplicates must not consume another pending delivery. */
  acknowledge(report: AckReport, atMs: number): ClickRecord | null {
    const { deliveryId, clickId, entry, result } = report
    const recipient = this.pending.get(deliveryId)
    if (!recipient || this.accepted.has(clickId)) return null
    this.pending.delete(deliveryId)
    this.accepted.add(clickId)
    if (this.accepted.size > 256) {
      const oldest = this.accepted.keys().next()
      if (!oldest.done) this.accepted.delete(oldest.value)
    }
    return { clickId, entry, result, ...recipient, atMs }
  }

  has(deliveryId: string): boolean {
    return this.pending.has(deliveryId)
  }

  get size(): number {
    return this.pending.size
  }
}
