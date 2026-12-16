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
  let disposeCompositionEffect: (() => void) | undefined
  try {
    composition = await compose(ctx, config)
    const active = composition
    disposeCompositionEffect = ctx.effect(() => {
      let withdraw: (() => void) | undefined
      if (typeof ctx.provide === 'function') {
        try {
          const dispose = ctx.provide('desktopNotify', active.api)
          if (typeof dispose === 'function') withdraw = dispose
          else logger.warn({}, 'api.service-no-disposer')
        } catch (error) {
          logger.warn(
            { error: error instanceof Error ? error.name : 'unknown' },
            'api.service-registration-failed',
          )
        }
      } else {
        logger.warn({}, 'api.service-unavailable')
      }
      return async () => {
        try {
          withdraw?.()
        } finally {
          await active.dispose()
        }
      }
    }, 'dsh-desktop-notify: composition')
    logger.info(
      {
        version: PLUGIN_VERSION,
        browser: config.browser,
        silence: config.silence,
        native: config.native,
      },
      'plugin.started',
    )
    const check = await active.selfCheckReady()
    logger.info(
      { ok: check.ok, failed: check.checks.filter((item) => !item.ok).map((item) => item.name) },
      'selfcheck.result',
    )
    if (!check.ok) {
      logger.warn(
        { failed: check.checks.filter((item) => !item.ok).map((item) => item.name) },
        'selfcheck.failed',
      )
    }
    const fatal = check.checks.filter(
      (item) => !item.ok && (item.name === 'dsh-version' || item.name === 'routes'),
    )
    if (fatal.length > 0) {
      logger.error({ failed: fatal.map((item) => item.name) }, 'selfcheck.fatal')
      // A known-incompatible host or an incomplete route table would leave the
      // plugin half-working. Refuse the load and let the Loader dispose the
      // remaining effects of this fiber; optional degradations (token key,
      // worker asset, native backend) remain available under /status.
      disposeCompositionEffect?.()
      await active.dispose()
      throw new Error(
        `dsh-desktop-notify: startup self-check failed: ${fatal.map((item) => item.name).join(', ')}`,
      )
    }
  } catch (error) {
    await composition?.dispose().catch(() => undefined)
    logger.error(
      { version: PLUGIN_VERSION, error: error instanceof Error ? error.name : 'unknown' },
      'plugin.start-failed',
    )
    throw error
  }
}
