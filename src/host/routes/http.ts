// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/**
 * HTTP helpers shared by every route.
 *
 * Responses carry the same defensive headers, problems use RFC 9457, and the
 * body reader refuses anything past the protocol ceiling before parsing it.
 */

import { isUtf8 } from 'node:buffer'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CLIENT_HEADER,
  CLIENT_HEADER_VALUE,
  LIMITS,
  PROBLEM_BASE,
  PROBLEM_CODES,
  type Problem,
  type ProblemCode,
} from '../../shared/contract.ts'
import { isLoopbackHttpOrigin } from '../advertised-origin.ts'

/** Apply the headers every dynamic response carries. */
export function applyCommonHeaders(res: ServerResponse): void {
  // Send the response before closing a partial upload. Keeping this socket
  // alive would still leave the HTTP parser waiting for the remaining bytes.
  const req = res.req
  if (req?.httpVersionMajor === 1 && req.method === 'POST' && !req.complete) {
    res.shouldKeepAlive = false
  }
  res.setHeader('cache-control', 'no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('referrer-policy', 'no-referrer')
}

/** Send a JSON response. */
export function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload)
  res.statusCode = status
  applyCommonHeaders(res)
  res.setHeader('content-type', 'application/json; charset=utf-8')
  res.end(body)
}

/** Send one RFC 9457 problem. */
export function sendProblem(
  res: ServerResponse,
  code: ProblemCode,
  detail: string,
  instance: string,
): void {
  const meta = PROBLEM_CODES[code]
  const problem: Problem = {
    type: `${PROBLEM_BASE}${code}`,
    title: meta.title,
    status: meta.status,
    detail,
    instance,
  }
  const body = JSON.stringify(problem)
  res.statusCode = meta.status
  applyCommonHeaders(res)
  res.setHeader('content-type', 'application/problem+json; charset=utf-8')
  res.end(body)
}

/** Send a bodyless response with the common headers. */
export function sendEmpty(res: ServerResponse, status: number): void {
  res.statusCode = status
  applyCommonHeaders(res)
  res.end()
}

/** Send 405 with the one method a route accepts. */
export function sendMethodNotAllowed(res: ServerResponse, allow: string): void {
  res.statusCode = 405
  applyCommonHeaders(res)
  res.setHeader('allow', allow)
  res.end()
}

/** Read one header value; Node lowercases incoming names. */
export function headerValue(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name]
  return Array.isArray(value) ? value[0] : value
}

/** Method check that tolerates a missing method (never matches). */
export function isMethod(req: IncomingMessage, method: string): boolean {
  return req.method === method
}

/** Request URL resolved against a placeholder origin; only path/query are read. */
export function requestUrl(req: IncomingMessage): URL {
  try {
    return new URL(String(req.url), 'http://placeholder.invalid')
  } catch {
    return new URL('/', 'http://placeholder.invalid')
  }
}

/** Whether the request declares itself as this plugin's own script. */
export function hasClientHeader(req: IncomingMessage): boolean {
  return headerValue(req, CLIENT_HEADER) === CLIENT_HEADER_VALUE
}

/**
 * Same-origin check for data routes.
 *
 * A missing `Origin` is accepted (same-origin GETs may omit it); a present but
 * different origin, or `Sec-Fetch-Site: cross-site`, is rejected. The
 * webserver's configured origin is accepted in addition to the request Host:
 * a reverse proxy may rewrite Host while the browser still sends the public
 * origin.
 */
export function isSameOrigin(req: IncomingMessage, getAdvertisedOrigin?: () => string): boolean {
  if (headerValue(req, 'sec-fetch-site') === 'cross-site') return false
  const origin = headerValue(req, 'origin')
  if (origin === undefined || origin === '') return true
  const host = headerValue(req, 'host')
  if (host !== undefined && host !== '') {
    if (origin === `http://${host}` || origin === `https://${host}`) return true
  }
  try {
    return getAdvertisedOrigin !== undefined && origin === new URL(getAdvertisedOrigin()).origin
  } catch {
    // A host origin that is not known does not authorize a mismatch.
    return false
  }
}

/** Whether the body declares JSON as its media type. */
export function isJsonContentType(req: IncomingMessage): boolean {
  const value = headerValue(req, 'content-type')
  return value !== undefined && value.split(';', 1)[0]?.trim().toLowerCase() === 'application/json'
}

/**
 * Whether this request reached the host from the same machine.
 *
 * The Firefox profile and restart target live on the DSH host, so a browser
 * connecting from another device must not edit them. A proxy header is treated
 * as remote even when the proxy itself connects over loopback: the forwarded
 * request did not necessarily originate here.
 */
export function isLoopbackRequest(req: IncomingMessage): boolean {
  const address = req.socket.remoteAddress
  if (
    address === undefined ||
    (address !== '::1' && !address.startsWith('127.') && !address.startsWith('::ffff:127.'))
  ) {
    return false
  }
  // Any forwarding signal means the loopback peer may be a proxy, not the
  // browser. `X-Forwarded-For` is the common case; `Forwarded`, `X-Real-IP`
  // and the other `X-Forwarded-*` fields must not be ignored just because a
  // particular proxy omits XFF. SSH tunnels cannot be distinguished here and
  // are intentionally documented as trusted local-equivalent access.
  if (
    Object.keys(req.headers).some(
      (name) => name === 'forwarded' || name === 'x-real-ip' || name.startsWith('x-forwarded-'),
    )
  ) {
    return false
  }
  return true
}

/** A page is local only with both loopback transport and a loopback authority. */
export function isDirectHostRequest(req: IncomingMessage): boolean {
  if (!isLoopbackRequest(req)) return false
  const authority = headerValue(req, 'host')
  if (authority === undefined || /[\s\\/?#@%]/.test(authority)) return false
  const origin = headerValue(req, 'origin')
  return (
    isLoopbackHttpOrigin(`http://${authority}`) &&
    (origin === undefined || isLoopbackHttpOrigin(origin))
  )
}

/** A body read outcome. */
export type BodyRead =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: 'too-large' | 'unreadable' }

const BODY_READ_TIMEOUT_MS = 10_000
const UNREADABLE = { ok: false, reason: 'unreadable' } as const

/** Keep transport errors handled until close, without retaining the reader or its buffers. */
function drainRequest(req: IncomingMessage): void {
  const ignore = (): void => undefined
  const done = (): void => {
    req.off('error', ignore)
    req.off('end', done)
    req.off('close', done)
  }
  req.on('error', ignore)
  req.once('end', done)
  req.once('close', done)
  if (!req.destroyed && !req.aborted) req.resume()
}

/** Cap the whole read, including partial uploads that never end. */
export function readBoundedBody(
  req: IncomingMessage,
  maxBytes: number = LIMITS.requestBodyBytes,
  signal?: AbortSignal,
): Promise<BodyRead> {
  if (req.aborted || req.destroyed || req.readableEnded) return Promise.resolve(UNREADABLE)
  if (signal?.aborted) {
    drainRequest(req)
    return Promise.resolve(UNREADABLE)
  }
  const declared = req.headers?.['content-length']
  if (declared !== undefined && /^\d+$/.test(declared) && Number(declared) > maxBytes) {
    drainRequest(req)
    return Promise.resolve({ ok: false, reason: 'too-large' })
  }
  return new Promise<BodyRead>((resolve) => {
    const chunks: Uint8Array[] = []
    let size = 0
    let settled = false
    const settle = (value: BodyRead, drain = false): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal?.removeEventListener('abort', stop)
      req.off('data', onData)
      req.off('end', onEnd)
      req.off('error', onFailure)
      req.off('aborted', stop)
      req.off('close', onFailure)
      if (drain) drainRequest(req)
      resolve(value)
    }
    const onData = (chunk: Uint8Array | string): void => {
      if (settled) return
      const bytes = typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.byteLength
      if (bytes === 0) return
      size += bytes
      if (size > maxBytes) {
        settle({ ok: false, reason: 'too-large' }, true)
        return
      }
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
    }
    const onEnd = (): void => {
      const body = Buffer.concat(chunks, size)
      settle(isUtf8(body) ? { ok: true, text: body.toString('utf8') } : UNREADABLE)
    }
    const onFailure = (): void => settle(UNREADABLE)
    const stop = (): void => settle(UNREADABLE, true)
    const timer = setTimeout(stop, BODY_READ_TIMEOUT_MS)
    timer.unref?.()
    signal?.addEventListener('abort', stop, { once: true })
    req.on('end', onEnd)
    req.on('error', onFailure)
    req.on('aborted', stop)
    req.on('close', onFailure)
    req.on('data', onData)
  })
}

/** Parse a JSON body; a non-JSON body is a validation failure, not an exception. */
export function parseJson(
  text: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}
