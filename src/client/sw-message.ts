// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Validation of the one message shape the worker may post.
 *
 * The worker and the page share an origin but not a module realm; everything
 * arriving through `postMessage` is untrusted and must decode to a target this
 * version understands before any navigation runs.
 */

import { isClickId, isDeliveryId } from '../shared/ids.ts'
import { type ClickTarget, decodeTarget } from '../shared/target.ts'
import type { NavigateMessage } from './sw-types.ts'

/** A validated worker message plus its decoded target. */
export interface ParsedNavigateMessage {
  readonly message: NavigateMessage
  readonly target: ClickTarget
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function clickFields(value: Record<string, unknown>) {
  const { clickId, deliveryId, target: wireTarget } = value
  if (typeof clickId !== 'string' || !isClickId(clickId)) return null
  if (typeof deliveryId !== 'string' || !isDeliveryId(deliveryId)) return null
  if (typeof wireTarget !== 'string') return null
  return { clickId, deliveryId, wireTarget }
}

/** Match the plugin's notification tag and data before closing or handling a click. */
export function parseClickData(value: unknown, tag: string) {
  if (!isRecord(value)) return null
  const fields = clickFields(value)
  if (fields === null || tag !== `ddn:${fields.deliveryId}`) return null
  if (typeof value.deepLink !== 'string') return null
  const target = decodeTarget(fields.wireTarget)
  if (target === null) return null
  return { ...fields, deepLink: value.deepLink, target }
}

/** The worker only hands DSH navigation to pages; it opens external URLs itself. */
export function parseNavigateMessage(value: unknown): ParsedNavigateMessage | null {
  if (!isRecord(value) || value.type !== 'ddn:navigate') return null
  const fields = clickFields(value)
  if (fields === null) return null
  const target = decodeTarget(fields.wireTarget)
  if (target?.kind !== 'session' && target?.kind !== 'page') return null
  return {
    message: {
      type: 'ddn:navigate',
      clickId: fields.clickId,
      deliveryId: fields.deliveryId,
      target: fields.wireTarget,
    },
    target,
  }
}
