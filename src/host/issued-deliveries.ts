// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Delivery ids this process actually handed to a browser page.
 *
 * The ack route accepts diagnostics for real browser deliveries only. A page
 * that runs with the owner's authority must not be able to invent click rows
 * for deliveries the host never issued. The set is bounded and lives for the
 * process lifetime; an ack that arrives after the host restarted is ignored.
 */
export class IssuedDeliveries {
  private readonly ids = new Set<string>()
  private readonly limit: number

  constructor(limit = 4096) {
    this.limit = limit
  }

  add(deliveryId: string): void {
    // Re-adding moves the id to the young end so the oldest issued id is
    // forgotten first.
    this.ids.delete(deliveryId)
    this.ids.add(deliveryId)
    while (this.ids.size > this.limit) {
      const oldest = this.ids.values().next()
      if (oldest.done === true) break
      this.ids.delete(oldest.value)
    }
  }

  has(deliveryId: string): boolean {
    return this.ids.has(deliveryId)
  }

  get size(): number {
    return this.ids.size
  }
}
