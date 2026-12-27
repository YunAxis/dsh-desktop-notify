// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import * as fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import {
  BUILTIN_PAGES,
  type ClickTarget,
  decodeTarget,
  encodeTarget,
  isBuiltinPage,
  isValidUrl,
  isValidUrlTarget,
  TARGET_WIRE_MAX,
} from '../../src/shared/target.ts'

const sessionIdArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,200}$/)

const urlArb = fc
  .tuple(
    fc.constantFrom('http', 'https'),
    fc.domain(),
    fc.stringMatching(/^[A-Za-z0-9/_-]{0,200}$/),
  )
  .map(([scheme, host, path]) => `${scheme}://${host}/${path}`)

const targetArb: fc.Arbitrary<ClickTarget> = fc.oneof(
  fc.constant({ kind: 'none' } as const),
  sessionIdArb.map((sessionId): ClickTarget => ({ kind: 'session', sessionId })),
  fc.constantFrom(...BUILTIN_PAGES).map((page): ClickTarget => ({ kind: 'page', page })),
  urlArb.map((url): ClickTarget => ({ kind: 'url', url })),
)

describe('click target wire format', () => {
  it('round-trips every target the grammar can express', () => {
    fc.assert(
      fc.property(targetArb, (target) => {
        expect(decodeTarget(encodeTarget(target))).toEqual(target)
      }),
    )
  })

  it('never throws on arbitrary wire input', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 3000 }), (raw) => {
        expect(() => decodeTarget(raw)).not.toThrow()
      }),
    )
  })

  it('returns null for values outside the grammar', () => {
    const invalid = [
      '',
      'nope',
      'game',
      'session:',
      'session:has space',
      'session:slash/inside',
      'session:tab\tinside',
      'page:',
      'page:settings',
      'page:settings-plugins-extra',
      'url:',
      'url:%',
      'url:%E0%A4%A',
      `url:${encodeURIComponent('javascript:alert(1)')}`,
      `url:${encodeURIComponent('data:text/html,hello')}`,
      `url:${encodeURIComponent('file:///etc/passwd')}`,
      `url:${encodeURIComponent('https://user:secret@example.com/')}`,
      `url:${encodeURIComponent(`https://example.com/${'a'.repeat(2100)}`)}`,
      `session:${'a'.repeat(201)}`,
    ]
    for (const raw of invalid) expect(decodeTarget(raw), raw).toBeNull()
  })

  it('rejects invalid targets at encode time instead of emitting an undecodable wire', () => {
    expect(() => encodeTarget({ kind: 'session', sessionId: 'bad id' })).toThrow(RangeError)
    expect(() => encodeTarget({ kind: 'url', url: 'javascript:alert(1)' })).toThrow(RangeError)
    expect(() =>
      encodeTarget({ kind: 'url', url: `https://example.com/${'你'.repeat(500)}` }),
    ).toThrow(RangeError)
  })

  it('keeps the raw URL limit and the encoded wire limit consistent', () => {
    const cjk = `https://example.com/${'你'.repeat(300)}`
    expect(isValidUrl(cjk)).toBe(true)
    expect(isValidUrlTarget(cjk)).toBe(true)
    expect(decodeTarget(encodeTarget({ kind: 'url', url: cjk }))).toEqual({
      kind: 'url',
      url: cjk,
    })

    const tooWide = `https://example.com/${'你'.repeat(500)}`
    expect(isValidUrl(tooWide)).toBe(true)
    expect(isValidUrlTarget(tooWide)).toBe(false)
    expect(isValidUrlTarget(`https://example.com/${'a'.repeat(2028)}`)).toBe(true)

    // Rejecting at encode time preserves the encode/decode contract.
    expect(() => encodeTarget({ kind: 'url', url: tooWide })).toThrow(RangeError)
    const wire = `url:${encodeURIComponent(tooWide)}`
    expect(wire.length).toBeGreaterThan(TARGET_WIRE_MAX)
    expect(decodeTarget(wire)).toBeNull()
  })

  it('rejects control characters before the URL parser silently strips them', () => {
    expect(isValidUrl('https://example.com/\n')).toBe(false)
    expect(isValidUrl('https://example.com/\t')).toBe(false)
    expect(isValidUrlTarget('https://example.com/\r\n')).toBe(false)
  })

  it('keeps built-in pages and the fixed account detail as the only page targets', () => {
    expect([...BUILTIN_PAGES]).toEqual(['settings-plugins', 'plugins', 'dsh-chatgpt-sub'])
    expect(isBuiltinPage('plugins')).toBe(true)
    expect(isBuiltinPage('settings')).toBe(false)
    expect(isBuiltinPage({ page: 'dsh-chatgpt-sub' })).toBe(false)
    expect(decodeTarget('page:plugins')).toEqual({ kind: 'page', page: 'plugins' })
    expect(decodeTarget('page:dsh-chatgpt-sub')).toEqual({ kind: 'page', page: 'dsh-chatgpt-sub' })
    expect(decodeTarget('page:dsh-chatgpt-sub/another')).toBeNull()
  })

  it('accepts only credential-free http and https URLs', () => {
    expect(isValidUrl('https://example.com/a?b=c')).toBe(true)
    expect(isValidUrl('http://127.0.0.1:3080/')).toBe(true)
    expect(isValidUrl('ftp://example.com/')).toBe(false)
    expect(isValidUrl('https://user:pass@example.com/')).toBe(false)
    expect(isValidUrl('https://')).toBe(false)
  })
})
