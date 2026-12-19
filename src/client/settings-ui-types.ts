// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Construction seams shared by the settings form and its modules. */

import type { BrowserPreferencesStore } from './browser-preferences.ts'
import type { ConfigFormSnapshotLike } from './dsh-ctx.ts'
import type { PagePipelineSource } from './page-pipeline.ts'

/** The subset of React this form drives. */
export interface ReactLike {
  createElement(
    type: unknown,
    props?: Record<string, unknown> | null,
    ...children: unknown[]
  ): unknown
  useState<T>(initial: T | (() => T)): [T, (value: T | ((previous: T) => T)) => void]
  useEffect(effect: () => undefined | (() => void), dependencies?: readonly unknown[]): void
  useRef<T>(initial: T): { current: T }
}

/** The page-provided config form face (the preferred source in 0.2.2). */
export interface PageFormLike {
  readonly state: ConfigFormSnapshotLike
  readonly mutate: (
    operations: readonly {
      readonly op: 'set'
      readonly path: readonly string[]
      readonly value: unknown
    }[],
    revision?: number,
  ) => Promise<boolean>
}

/** Construction seam; tests and the shell pass React. */
export interface SettingsUiOptions {
  readonly react: ReactLike
  readonly browserPreferences: BrowserPreferencesStore
  readonly pipeline: PagePipelineSource
}
