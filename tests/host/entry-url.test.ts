// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { buildDeepLink, DEEP_LINK_KEY } from '../../src/host/entry-url.ts'

const origin = 'https://dsh.example.invalid'

describe('buildDeepLink', () => {
  it('attaches the encoded wire form as a fragment', () => {
    const link = buildDeepLink(origin, { kind: 'session', sessionId: 's-1' })
    expect(link).toBe(`${origin}/#${DEEP_LINK_KEY}=session%3As-1`)
  })

  it('only retains the browser origin from the base', () => {
    const link = buildDeepLink(`${origin}/old?token=placeholder#other`, {
      kind: 'page',
      page: 'plugins',
    })
    expect(link).toBe(`${origin}/#${DEEP_LINK_KEY}=page%3Aplugins`)
    expect(new URL(link).search).toBe('')
  })

  it('rejects non-http and credential-bearing bases', () => {
    expect(() => buildDeepLink('file:///tmp/x', { kind: 'none' })).toThrow(RangeError)
    expect(() => buildDeepLink('https://user:pass@example.invalid/', { kind: 'none' })).toThrow(
      RangeError,
    )
  })
})
