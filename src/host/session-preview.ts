// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { Buffer } from 'node:buffer'
import { SESSION_ID_PATTERN } from '../shared/target.ts'

const EXCERPT_POINTS = 600
const EXCERPT_BLOCKS = 128

function excerpt(text: string, limit: number) {
  if (text.length <= limit) {
    let count = 0
    for (const _point of text) count += 1
    return { value: text, count }
  }
  // A sliced string can retain the entire response in the session cache.
  // Copy at most two UTF-16 units per point and scan only that small buffer.
  const bytes = Buffer.from(text.slice(0, limit * 2), 'utf16le')
  let end = 0
  let count = 0
  while (end < bytes.length && count < limit) {
    // Only a high surrogate followed by a low surrogate forms a pair.
    const high = (bytes[end + 1] ?? 0) & 0xfc
    const next = (bytes[end + 3] ?? 0) & 0xfc
    end += high === 0xd8 && next === 0xdc ? 4 : 2
    count += 1
  }
  return { value: bytes.toString('utf16le', 0, end), count }
}

function textOf(block: unknown): string | null {
  if (block === null || typeof block !== 'object' || !('type' in block) || block.type !== 'text')
    return null
  return 'text' in block && typeof block.text === 'string' ? block.text : null
}

/** Read only the beginning of a reply, including when the first block is whitespace. */
export function assistantPreview(content: unknown): string | null {
  if (typeof content === 'string') return excerpt(content, EXCERPT_POINTS).value
  if (!Array.isArray(content)) return null
  let remaining = EXCERPT_POINTS
  const parts: string[] = []
  for (let index = 0; index < Math.min(content.length, EXCERPT_BLOCKS) && remaining > 0; index++) {
    const text = textOf(content[index])
    if (text === null) continue
    let start = 0
    if (parts.length === 0) {
      const head = text.slice(0, 2 * EXCERPT_POINTS)
      start = head.length - head.trimStart().length
      if (start === head.length) continue
    } else {
      remaining -= 2
      if (remaining <= 0) break
    }
    const { value, count } = excerpt(text.slice(start), remaining)
    remaining -= count
    parts.push(value)
  }
  const result = parts.join('\n\n').trim()
  return result.length === 0 ? null : result
}

interface Preview {
  readonly turn: number | undefined
  readonly text: string
}

function newer(preview: Preview | undefined, turn: unknown): boolean {
  return typeof turn === 'number' && preview?.turn !== undefined && preview.turn > turn
}

/** One preview per active session. Older event shapes do not carry a turn number. */
export class SessionPreviews {
  private readonly items = new Map<string, Preview>()

  read(id: string, turn?: number): string | null {
    const preview = this.items.get(id)
    if (!preview || (turn !== undefined && preview.turn !== undefined && preview.turn !== turn))
      return null
    return preview.text
  }

  forget(id: string | null, turn: unknown): void {
    if (id !== null && !newer(this.items.get(id), turn)) this.items.delete(id)
  }

  remember(id: string | null, data: Record<string, unknown>): void {
    if (id === null || !SESSION_ID_PATTERN.test(id)) return
    const { turn, message } = data
    const previous = this.items.get(id)
    if (newer(previous, turn)) return
    if (data.interrupted === true) {
      this.items.delete(id)
      return
    }
    if (!message || typeof message !== 'object' || !('content' in message)) return
    const text = assistantPreview(message.content)
    if (text === null) return
    if (previous === undefined && this.items.size >= 128) {
      const oldest = this.items.keys().next().value
      if (oldest !== undefined) this.items.delete(oldest)
    }
    this.items.set(id, { turn: typeof turn === 'number' ? turn : undefined, text })
  }
}
