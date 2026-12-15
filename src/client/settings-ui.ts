// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The plugin page's own configuration form (the v2 `plugins.bundle.config`
 * seat). The page supplies the plugin switch and title; this form owns the
 * notification settings, the per-kind switches, and the permission status.
 *
 * Writes go through `ctx.configForms.get(entryId)` or the page-supplied form.
 * The fields are volatile, so the notifier observes a write without a remount.
 * All styling lives in `styles.ts`; this file only composes class names so the
 * page stays correct with or without dsh-claude-style installed.
 *
 * The form's copy, pure value mapping, controls, hooks and view builders live
 * in sibling modules; this entry keeps the registration contract and the
 * public exports.
 */

import { type ClientContext, type ConfigFormLike, serviceOf } from './dsh-ctx.ts'
import { PACKAGE_NAME } from './settings-ui-model.ts'
import { createSettingsPage } from './settings-ui-page.ts'
import type { ReactLike, SettingsUiOptions } from './settings-ui-types.ts'
import { ensureStyles } from './styles.ts'

export { applyKindPatch } from './settings-ui-model.ts'
export type { ReactLike, SettingsUiOptions }

/**
 * Register the plugin-page form once. Returns false when the shell has no slot
 * service or no config form, so the page simply omits the form rather than
 * rendering a dead control.
 */
export function registerSettingsUi(ctx: ClientContext, options: SettingsUiOptions): boolean {
  const slots = ctx.slots
  const forms =
    ctx.configForms ?? serviceOf<{ get(id: string): ConfigFormLike }>(ctx, 'configForms')
  if (slots === undefined || forms === undefined) return false
  ensureStyles()
  const Settings = createSettingsPage({ react: options.react, ctx, forms })
  try {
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
