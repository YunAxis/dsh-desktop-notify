// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** DSH version gate used by tests and the compatibility self-check. */

import { satisfies, valid } from 'semver'
import { SUPPORTED_DSH_RANGE } from '../shared/version.ts'

/**
 * Whether this runtime version is inside the published compatibility window.
 *
 * Match DSH's `engines.dsh` check with `includePrerelease: true` so the
 * self-check also accepts in-range prereleases such as `0.4.0-rc.2`.
 */
export function isSupportedDshVersion(version: string): boolean {
  const normalized = version.trim()
  if (valid(normalized) === null) return false
  return satisfies(normalized, SUPPORTED_DSH_RANGE, { includePrerelease: true })
}
