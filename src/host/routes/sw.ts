// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * `GET /dnotify/sw.js`: the service-worker script.
 *
 * The worker owns only /dnotify/, not the pages it can notify. The content
 * hash is the ETag for both full and revalidated responses.
 */

import type { LoggerLike, WebRouteLike } from '../dsh.ts'
import { sendProblem } from './http.ts'

/** One loaded worker artifact. */
export interface SwAsset {
  readonly body: Uint8Array
  readonly etag: string
}

/** Load the current worker artifact, or `null` when no build exists. */
export type SwLoader = () => Promise<SwAsset | null>

/** Build the worker handler. */
export function createSwHandler(load: SwLoader, logger: LoggerLike): WebRouteLike['handler'] {
  return async (req, res) => {
    let asset: SwAsset | null
    try {
      asset = await load()
    } catch {
      sendProblem(res, 'internal', '服务工作线程暂时不可用。', '/dnotify/sw.js')
      return
    }
    if (asset === null) {
      sendProblem(res, 'internal', '服务工作线程尚未构建。', '/dnotify/sw.js')
      return
    }

    res.setHeader('cache-control', 'no-cache')
    res.setHeader('service-worker-allowed', '/dnotify/')
    res.setHeader('etag', asset.etag)
    res.setHeader('x-content-type-options', 'nosniff')

    const ifNoneMatch = req.headers['if-none-match']
    if (ifNoneMatch === asset.etag) {
      res.statusCode = 304
      res.end()
      return
    }

    logger.debug({ bytes: asset.body.byteLength }, 'sw.served')
    res.statusCode = 200
    res.setHeader('content-type', 'text/javascript; charset=utf-8')
    res.end(asset.body)
  }
}
