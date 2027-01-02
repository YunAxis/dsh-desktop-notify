// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Branded identifiers and their generators.
 *
 * A brand keeps a page id from being passed where a delivery id belongs; the
 * generators take the randomness source as an argument so tests are
 * deterministic and the domain layer never touches a global.
 */

declare const PageIdBrand: unique symbol
declare const DeliveryIdBrand: unique symbol
declare const ClickIdBrand: unique symbol

/** Identity of one attached page. */
export type PageId = string & { readonly [PageIdBrand]: 'PageId' }

/** Identity of one notification delivery. */
export type DeliveryId = string & { readonly [DeliveryIdBrand]: 'DeliveryId' }

/** Identity of one observed click. */
export type ClickId = string & { readonly [ClickIdBrand]: 'ClickId' }

/** Deterministic test source returning a value in `[0, 1)`. */
export type RandomSource = () => number

const PAGE_ID_RE = /^p_[0-9a-f]{16}$/
const DELIVERY_ID_RE = /^d_[0-9a-f]{16}$/
const CLICK_ID_RE = /^c_[0-9a-f]{16}$/

/** Keep the wire size stable. These identify operations and never authorize them. */
function hex(random?: RandomSource): string {
  const bytes = new Uint8Array(8)
  if (random === undefined) globalThis.crypto.getRandomValues(bytes)
  else
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(random() * 256)
  let out = ''
  for (const value of bytes) out += value.toString(16).padStart(2, '0')
  return out
}

/** Generate a page id (`p_` + 8 random bytes). */
export function makePageId(random?: RandomSource): PageId {
  return `p_${hex(random)}` as PageId
}

/** Generate a delivery id (`d_` + 8 random bytes). */
export function makeDeliveryId(random?: RandomSource): DeliveryId {
  return `d_${hex(random)}` as DeliveryId
}

/** Generate a click id (`c_` + 8 random bytes). */
export function makeClickId(random?: RandomSource): ClickId {
  return `c_${hex(random)}` as ClickId
}

/** Narrow a wire value to a page id. */
export function isPageId(value: string): value is PageId {
  return PAGE_ID_RE.test(value)
}

/** Narrow a wire value to a delivery id. */
export function isDeliveryId(value: string): value is DeliveryId {
  return DELIVERY_ID_RE.test(value)
}

/** Narrow a wire value to a click id. */
export function isClickId(value: string): value is ClickId {
  return CLICK_ID_RE.test(value)
}

/** Parse a page id, or `null` when the value is outside the fixed shape. */
export function asPageId(value: string): PageId | null {
  return isPageId(value) ? value : null
}

/** Parse a delivery id, or `null` when the value is outside the fixed shape. */
export function asDeliveryId(value: string): DeliveryId | null {
  return isDeliveryId(value) ? value : null
}

/** Parse a click id, or `null` when the value is outside the fixed shape. */
export function asClickId(value: string): ClickId | null {
  return isClickId(value) ? value : null
}
