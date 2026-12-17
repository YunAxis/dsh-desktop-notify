// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Desktop-runtime facts shared by the routes and the status snapshot.
 *
 * Without profile metadata, only an attached local Desktop renderer is a
 * reason to prefer the shell. A remote browser's fresher report cannot flip
 * that choice.
 */

import type { Runtime } from '../shared/contract.ts'
import type { PageRegistry } from './page-registry.ts'

/** The scheme the DSH Desktop shell registers for raising its window. */
export const DESKTOP_OPEN_URL = 'dsh://open'

/** Fallback for hosts that do not publish their profile runtime. */
export function currentRuntime(registry: PageRegistry): Runtime {
  return registry.nativeDesktopPages().some((page) => page.streams > 0) ? 'desktop' : 'web'
}

/**
 * Runtime implied by the host profile, when the profile service exists.
 *
 * The Desktop host runs the `desktop` profile even before a page reports, so
 * this is the only fact that keeps "no page yet" from being mistaken for the
 * web runtime. A missing service or a non-profile object yields `null` and the
 * page registry remains authoritative.
 */
export function runtimeFromProfile(value: unknown): Runtime | null {
  if (typeof value !== 'object' || value === null) return null
  const name = (value as { name?: unknown }).name
  return name === 'desktop' || name === 'web' ? name : null
}
