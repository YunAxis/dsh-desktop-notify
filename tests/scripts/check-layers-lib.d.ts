// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * Types for the plain-JavaScript guard library, so its unit tests are checked.
 */
declare module '*check-layers-lib.mjs' {
  export interface ImportSpec {
    readonly spec: string
    readonly line: number
  }

  export function stripComments(source: string): string
  export function importSpecs(source: string): ImportSpec[]
}
