// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import type { NativePipelineState, PagePipelineDiagnostics } from './contract.ts'

/** An unchecked helper can describe its limitations, but cannot promise a working action. */
export function desktopClickHint(
  state: NativePipelineState | null,
  value: unknown,
): PagePipelineDiagnostics['desktopClick'] {
  if (state !== 'ready' && state !== 'unchecked') return undefined
  if (value === 'button' || value === 'display') return value
  if (state === 'ready' && (value === 'window' || value === 'action')) return value
  return undefined
}
