// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { assistantPreview } from '../../src/host/session-preview.ts'

const text = (value: string) => ({ type: 'text', text: value })

describe('assistant message previews', () => {
  it.each(['🐋', '汉字', 'a🐋b', 'x\ud800y\udc00'])('slices %s by code point', (unit) => {
    const reply = unit.repeat(1_000)
    const expected = Array.from(reply).slice(0, 600).join('')
    expect(assistantPreview(reply)).toBe(expected)
    expect(assistantPreview([text(` ${reply}`)])).toBe(expected)
    expect(assistantPreview([text('a'), text(reply)])).toBe(
      `a\n\n${Array.from(reply).slice(0, 597).join('')}`,
    )
  })

  it('never cuts a valid character after leading whitespace', () => {
    const preview = assistantPreview([text(`${' '.repeat(1_199)}🐋`)])
    expect(preview).toBe('🐋')
  })

  it('bounds whitespace scans and never reads beyond the block limit', () => {
    const tail = {
      get type(): string {
        throw new Error('late block')
      },
    }
    expect(assistantPreview([...Array(128).fill(text(' '.repeat(50_000))), tail])).toBeNull()
    expect(assistantPreview([null, {}, { type: 'reasoning' }, text('  '), text('ok')])).toBe('ok')
    expect(assistantPreview([text('a'.repeat(599)), text('tail')])).toBe('a'.repeat(599))
  })
})
