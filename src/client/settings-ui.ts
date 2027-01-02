// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The plugin page's own configuration form (the v2 `plugins.bundle.config`
 * seat). The page supplies the plugin switch and title; this component owns
 * the host and per-kind form, the browser preferences, and permission status.
 *
 * Host and per-kind writes go through `ctx.configForms.get(entryId)` or the
 * page-supplied form. Browser-only writes use the page client's store.
 * All styling lives in `styles.ts`; view builders compose class names so the
 * page stays correct with or without dsh-claude-style installed.
 *
 * The form's copy, pure value mapping, controls, hooks and view builders live
 * in sibling modules; this entry keeps the registration contract and the
 * public exports.
 */

import { type ClientContext, type SlotsLike, serviceOf } from './dsh-ctx.ts'
import { PACKAGE_NAME } from './settings-ui-model.ts'
import { createSettingsPage } from './settings-ui-page.ts'
import type { ReactLike, SettingsUiOptions } from './settings-ui-types.ts'
import { ensureStyles } from './styles.ts'

export { applyKindPatch } from './settings-ui-model.ts'
export type { ReactLike, SettingsUiOptions }

/**
 * Register the plugin-page form once. A page-provided form and browser
 * preferences remain usable while the configForms service is unavailable.
 */
export function registerSettingsUi(ctx: ClientContext, options: SettingsUiOptions): boolean {
  const slots = serviceOf<SlotsLike>(ctx, 'slots')
  if (slots === undefined) return false
  try {
    ensureStyles()
    const Settings = createSettingsPage({ ...options, ctx })
    ctx.effect(
      () =>
        slots.inject('plugins.bundle.config', () =>
          slots.register(
            {
              name: 'plugins.bundle.config',
              key: PACKAGE_NAME,
              locale: 'dsh-desktop-notify',
            },
            Settings,
          ),
        ),
      'dsh-desktop-notify: settings page',
    )
  } catch {
    return false
  }
  return true
}
