// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Native click planning: only pages on the local surface may receive a
 * navigate command. The caller supplies that scope rather than reusing the
 * latest Web page across devices.
 */

import type { ClickTarget } from '../shared/target.ts'
import { type DeliveryPage, pickAttachedPage } from './page-selection.ts'

/** What a click handler should do next. */
export type ActivationPlan =
  | { readonly kind: 'ignore' }
  | { readonly kind: 'deliver'; readonly pageId: string }
  | { readonly kind: 'open-deep-link' }
  | { readonly kind: 'open-url'; readonly url: string }

/**
 * Plan one activation.
 *
 * A `session` or built-in-page target is delivered to an attached page when
 * one exists; otherwise the host opens the target's deep link. A `url` target
 * always opens externally: it never becomes a DSH page. `none` does nothing.
 */
export function planActivation(
  target: ClickTarget,
  pages: readonly DeliveryPage[],
  now: number,
): ActivationPlan {
  switch (target.kind) {
    case 'none':
      return { kind: 'ignore' }
    case 'url':
      return { kind: 'open-url', url: target.url }
    case 'session':
    case 'page': {
      const page = pickAttachedPage(pages, now)
      return page === undefined
        ? { kind: 'open-deep-link' }
        : { kind: 'deliver', pageId: page.pageId }
    }
  }
}
