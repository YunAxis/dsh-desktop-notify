// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * The web-only service worker: a binding, not a feature.
 *
 * It never claims DSH pages or registers a fetch listener. A dedicated
 * notification registration can still reach an uncontrolled DSH page.
 */

import type { AckReport } from '../shared/contract.ts'
import { CLIENT_HEADER, CLIENT_HEADER_VALUE } from '../shared/contract.ts'
import { handleNotificationClick, type NotificationClickPort } from './sw-click.ts'
import { WORKER_SCOPE_PATH } from './sw-paths.ts'
import type { ServiceWorkerScope } from './sw-types.ts'

/**
 * One cast: the DOM library has no `ServiceWorkerGlobalScope`, so the worker
 * global is narrowed through the structural type that lists what this file
 * uses.
 */
const scope = globalThis as unknown as ServiceWorkerScope

const ACK_PATH = '/dnotify/ack'

/** Outbound HTTP budget from CONTRIBUTING (≤1.5s); the click does not wait for the ledger. */
const ACK_TIMEOUT_MS = 1_500

/**
 * Report the click to the host.
 *
 * `credentials` stays at the fetch default (`same-origin`) so the DSH peer
 * cookie rides along; `X-DDN-Client` is the data-route guard against a
 * cross-site form. A failed ack is swallowed on purpose: the user's window is
 * already focused or opened, and the page reports its own outcome under the
 * same click id.
 */
async function sendAck(report: AckReport): Promise<void> {
  try {
    await fetch(ACK_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [CLIENT_HEADER]: CLIENT_HEADER_VALUE,
      },
      body: JSON.stringify(report),
      cache: 'no-store',
      signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
    })
  } catch {
    return
  }
}

const port: NotificationClickPort = {
  origin: scope.location.origin,
  matchAllWindows: () => scope.clients.matchAll({ type: 'window', includeUncontrolled: true }),
  // `WindowClient.focus()` resolves to null once the client is gone; a null
  // result is a refused focus, not a success.
  focusWindow: async (window) => (await window.focus()) !== null,
  postMessage: (window, message) => {
    window.postMessage(message)
  },
  openWindow: (url) => scope.clients.openWindow(url),
  postAck: (report) => sendAck(report),
  now: () => Date.now(),
}

if (scope.registration.scope === `${scope.location.origin}${WORKER_SCOPE_PATH}`) {
  scope.addEventListener('install', (event) => {
    event.waitUntil(scope.skipWaiting())
  })

  scope.addEventListener('notificationclick', (event) => {
    event.waitUntil(handleNotificationClick(port, event))
  })
}
