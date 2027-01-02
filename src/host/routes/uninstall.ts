// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `POST /dnotify/uninstall-windows`: remove the click protocol this plugin
 * registered, before the plugin itself is uninstalled.
 *
 * Requires the JSON body `{"confirm":true}` so a stray retry cannot delete the
 * key. The backend checks the `Owner` value and refuses a key another program
 * owns; removing the AUMID key is not needed while the plugin is installed and
 * clearing the toast history stays part of normal disposal.
 */

import { z } from 'zod'
import type { PeerScope, WebRouteLike } from '../dsh.ts'
import {
  isDirectHostRequest,
  isJsonContentType,
  parseJson,
  readBoundedBody,
  sendJson,
  sendProblem,
} from './http.ts'

/** Smallest body that can carry the confirmation. */
const BODY_MAX_BYTES = 256
const ConfirmationSchema = z.strictObject({ confirm: z.literal(true) })

/** Dependencies of the uninstall route. */
export interface UninstallWindowsDeps {
  /** Remove the owned click key; false when nothing owned was registered. */
  readonly unregister: () => Promise<boolean>
}

/** Build the handler. */
export function createUninstallWindowsHandler(deps: UninstallWindowsDeps): WebRouteLike['handler'] {
  return async (req, res, peer?: PeerScope) => {
    // The route removes a HKCU key, so it is restricted to the local owner even
    // though the route table already requires a Peer. A delegated or shared
    // browser session must not be able to mutate the host profile.
    if (peer?.principal.kind !== 'owner') {
      sendProblem(
        res,
        'forbidden',
        '仅本机所有者可卸载 Windows 注册项。',
        '/dnotify/uninstall-windows',
      )
      return
    }
    if (!isDirectHostRequest(req)) {
      sendProblem(
        res,
        'forbidden',
        '仅宿主本机可卸载 Windows 注册项。',
        '/dnotify/uninstall-windows',
      )
      return
    }
    if (!isJsonContentType(req)) {
      sendProblem(
        res,
        'body-invalid',
        '请求体必须是 application/json。',
        '/dnotify/uninstall-windows',
      )
      return
    }
    const body = await readBoundedBody(req, BODY_MAX_BYTES, peer?.signal)
    if (peer.signal?.aborted === true) {
      sendProblem(res, 'forbidden', '当前所有者会话已失效。', '/dnotify/uninstall-windows')
      return
    }
    if (!body.ok) {
      sendProblem(res, 'body-invalid', '请求体无法读取。', '/dnotify/uninstall-windows')
      return
    }
    const json = parseJson(body.text)
    if (!json.ok || typeof json.value !== 'object' || json.value === null) {
      sendProblem(res, 'body-invalid', '请求体不是合法 JSON。', '/dnotify/uninstall-windows')
      return
    }
    if (
      !Object.hasOwn(json.value, 'confirm') ||
      !ConfirmationSchema.safeParse(json.value).success
    ) {
      sendProblem(res, 'body-invalid', '需要显式 confirm:true。', '/dnotify/uninstall-windows')
      return
    }
    sendJson(res, 200, { removed: await deps.unregister() })
  }
}
