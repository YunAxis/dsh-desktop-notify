// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The Cordis entry named by package.json.
 *
 * The export surface stays this small on purpose: `name`, `inject`, and
 * `apply` are the whole contract the Loader needs. Everything else is built by
 * the composition root after the context is validated.
 */

import { PLUGIN_VERSION } from '../shared/version.ts'
import { compose } from './composition.ts'
import { parseConfig } from './config.ts'
import { asHostContext } from './dsh.ts'
import { createSafeLogger } from './logger.ts'

/** Settings schema the Loader/plugin page reads. */
export { Config } from './config.ts'

/** Cordis function-plugin name. */
export const name = 'dsh-desktop-notify'

/** The only required host service. */
export const inject = ['webServer']

/**
 * Load the plugin.
 *
 * Configuration is validated before any service is built, so a typo fails the
 * load with the offending key instead of silently disabling a channel.
 */
export async function apply(rawCtx: unknown, rawConfig: unknown): Promise<void> {
  const ctx = asHostContext(rawCtx)
  const config = parseConfig(rawConfig)
  const logger = createSafeLogger(ctx.logger, { debug: () => config.debug })
  let composition: Awaited<ReturnType<typeof compose>> | undefined
  try {
    composition = await compose(ctx, config)
    const active = composition
    const check = await active.selfCheckReady()
    const failed: string[] = []
    const fatal: string[] = []
    for (const { ok, name } of check.checks) {
      if (ok) continue
      failed.push(name)
      if (name === 'dsh-version' || name === 'routes') fatal.push(name)
    }
    logger.info({ ok: check.ok, failed }, 'selfcheck.result')
    if (!check.ok) logger.warn({ failed }, 'selfcheck.failed')
    if (fatal.length > 0) {
      logger.error({ failed: fatal }, 'selfcheck.fatal')
      // Roll back before publishing the API. Optional degradations stay visible via /status.
      throw new Error(`dsh-desktop-notify: startup self-check failed: ${fatal.join(', ')}`)
    }
    if (active.lifecycle.stopped) return
    ctx.effect(() => {
      if (ctx.provide === undefined) {
        logger.warn({}, 'api.service-unavailable')
        return
      }
      try {
        const withdraw = ctx.provide('desktopNotify', active.api)
        if (typeof withdraw === 'function') return active.lifecycle.onStop(withdraw)
        logger.warn({}, 'api.service-no-disposer')
      } catch (error) {
        logger.warn(
          { error: error instanceof Error ? error.name : 'unknown' },
          'api.service-registration-failed',
        )
      }
      return undefined
    }, 'dsh-desktop-notify: API')
    logger.info(
      {
        version: PLUGIN_VERSION,
        browser: config.browser,
        silence: config.silence,
        native: config.native,
      },
      'plugin.started',
    )
  } catch (error) {
    await composition?.dispose().catch(() => undefined)
    logger.error(
      { version: PLUGIN_VERSION, error: error instanceof Error ? error.name : 'unknown' },
      'plugin.start-failed',
    )
    throw error
  }
}
