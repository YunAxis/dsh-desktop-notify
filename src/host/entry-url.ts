// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { type ClickTarget, encodeTarget } from '../shared/target.ts'

/** Fragment key the browser half reads on startup. */
export const DEEP_LINK_KEY = 'dsh-notify'

export type DeepLink = (target: ClickTarget) => string

/** A notification authorizes its target, not a DSH login. */
export function buildDeepLink(base: string, target: ClickTarget): string {
  const source = new URL(base)
  if (source.protocol !== 'http:' && source.protocol !== 'https:') {
    throw new RangeError('deep link base must be HTTP(S)')
  }
  if (source.username !== '' || source.password !== '') {
    throw new RangeError('deep link base must not carry credentials')
  }
  const url = new URL(source.origin)
  url.hash = `${DEEP_LINK_KEY}=${encodeURIComponent(encodeTarget(target))}`
  return url.href
}
