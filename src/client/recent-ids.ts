// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Remember only validated identifiers, never messages or targets. */
export function createIdGuard(capacity: number): (id: string) => boolean {
  const seen = new Set<string>()
  return (id) => {
    if (seen.has(id)) return false
    if (seen.size >= capacity) {
      const oldest = seen.values().next()
      if (!oldest.done) seen.delete(oldest.value)
    }
    seen.add(id)
    return true
  }
}
