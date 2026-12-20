// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** The host limits one wire frame, including fields and delimiters, to 32 KiB UTF-8. */
const MAX_FRAME_BYTES = 32 * 1024
/** The host uses at most two non-empty lines (event and single-line JSON data). */
const MAX_FRAME_LINES = 256

export interface SseMessage {
  readonly event: string
  readonly data: string
}

/** Incremental SSE framing with a bounded partial line and no rescans of old chunks. */
export function createSseParser(
  onMessage: (message: SseMessage) => void,
  onPing?: () => void,
): { push(chunk: Uint8Array): void } {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true })
  let line = new Uint8Array(0)
  let lineBytes = 0
  let frameBytes = 0
  let frameLines = 0
  let skipLf = false
  let atStart = true
  let event = ''
  const data: string[] = []
  let comment = false

  const append = (bytes: Uint8Array): void => {
    const needed = lineBytes + bytes.length
    if (needed > line.length) {
      const grown = new Uint8Array(
        Math.min(MAX_FRAME_BYTES, Math.max(256, needed, line.length * 2)),
      )
      grown.set(line.subarray(0, lineBytes))
      line = grown
    }
    line.set(bytes, lineBytes)
    lineBytes = needed
  }

  const finishFrame = (): void => {
    const message = data.length ? { event: event || 'message', data: data.join('\n') } : null
    const ping = message === null && comment
    frameBytes = 0
    frameLines = 0
    event = ''
    data.length = 0
    comment = false
    if (message !== null) onMessage(message)
    else if (ping) onPing?.()
  }

  const finishLine = (chunk: Uint8Array, start: number, end: number): void => {
    if (start === end && lineBytes === 0) {
      atStart = false
      finishFrame()
      return
    }
    let bytes = chunk.subarray(start, end)
    if (lineBytes > 0) {
      append(bytes)
      bytes = line.subarray(0, lineBytes)
      lineBytes = 0
    }
    let text = decoder.decode(bytes)
    if (atStart) {
      atStart = false
      if (text.startsWith('\uFEFF')) text = text.slice(1)
    }
    if (text === '') {
      finishFrame()
      return
    }
    frameLines += 1
    if (frameLines > MAX_FRAME_LINES) throw new RangeError('SSE frame has too many lines')
    if (text.startsWith(':')) {
      comment = true
      return
    }
    const colon = text.indexOf(':')
    const field = colon < 0 ? text : text.slice(0, colon)
    const valueStart = text[colon + 1] === ' ' ? colon + 2 : colon + 1
    const value = colon < 0 ? '' : text.slice(valueStart)
    if (field === 'event') event = value
    else if (field === 'data') data.push(value)
  }

  return {
    push(chunk) {
      let start = 0
      for (let offset = 0; offset < chunk.length; offset += 1) {
        const byte = chunk[offset]
        // Count CRLF as one delimiter, matching the host's LF wire budget.
        if (skipLf) {
          skipLf = false
          if (byte === 10) {
            start = offset + 1
            continue
          }
        }
        const length = offset - start + 1
        if (frameBytes + length > MAX_FRAME_BYTES) throw new RangeError('SSE frame is too large')
        if (byte !== 10 && byte !== 13) continue
        frameBytes += length
        skipLf = byte === 13
        finishLine(chunk, start, offset)
        start = offset + 1
      }
      if (start < chunk.length) {
        frameBytes += chunk.length - start
        append(chunk.subarray(start))
      }
    },
  }
}
