// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** DSH version gate used by tests and the compatibility self-check. */

import { satisfies, valid } from 'semver'
import { SUPPORTED_DSH_RANGE } from '../shared/version.ts'

/**
 * Whether this runtime version is inside the published compatibility window.
 *
 * DSH itself evaluates plugin `engines.dsh` with `includePrerelease: true`;
 * match that so a prerelease host line such as `0.3.0-rc.1` is accepted by the
 * self-check exactly when the host accepts the plugin.
 */
export function isSupportedDshVersion(version: string): boolean {
  const normalized = version.trim()
  if (valid(normalized) === null) return false
  return satisfies(normalized, SUPPORTED_DSH_RANGE, { includePrerelease: true })
}
