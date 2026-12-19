// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { isLocalOnlyDeployment, resolveBrowserOrigin } from '../../src/host/advertised-origin.ts'

const BIND = 'http://127.0.0.1:3080'

function resolve(services: Record<string, unknown>): string {
  return resolveBrowserOrigin(
    (name) => services[name],
    () => BIND,
  )
}

describe('native deployment boundary', () => {
  it('blocks explicit remote authorities without treating older hosts as remote', () => {
    const bind = () => BIND
    expect(isLocalOnlyDeployment(bind, bind, () => ({ allowsRemoteAuthorities: true }))).toBe(false)
    for (const service of [undefined, {}, { allowsRemoteAuthorities: false }]) {
      expect(isLocalOnlyDeployment(bind, bind, () => service)).toBe(true)
    }
  })

  it('allows only known loopback listener and browser origins', () => {
    expect(
      isLocalOnlyDeployment(
        () => BIND,
        () => 'https://[::1]:8443',
      ),
    ).toBe(true)
    expect(
      isLocalOnlyDeployment(
        () => 'http://0.0.0.0:3080',
        () => BIND,
      ),
    ).toBe(false)
    expect(
      isLocalOnlyDeployment(
        () => BIND,
        () => 'https://public.example',
      ),
    ).toBe(false)
    expect(
      isLocalOnlyDeployment(
        () => BIND,
        () => 'not a URL',
      ),
    ).toBe(false)
    expect(
      isLocalOnlyDeployment(
        () => {
          throw new Error('unbound')
        },
        () => BIND,
      ),
    ).toBe(false)
    expect(
      isLocalOnlyDeployment(
        () => BIND,
        () => {
          throw new Error('unavailable')
        },
      ),
    ).toBe(false)
  })
})

describe('resolveBrowserOrigin', () => {
  it('uses the advertised WebApp root when a public URL is configured', () => {
    expect(
      resolve({
        webApp: { getAdvertisedUrl: () => 'https://app.example/dsh' },
      }),
    ).toBe('https://app.example')
  })

  it('falls back to webStartup.publicUrl when WebApp is not mounted yet', () => {
    expect(
      resolve({
        webStartup: { publicUrl: 'https://proxy.example:8443/ui/' },
      }),
    ).toBe('https://proxy.example:8443')
  })

  it('falls back to the bind origin when no public URL exists', () => {
    expect(resolve({})).toBe(BIND)
    expect(resolve({ webApp: { getAdvertisedUrl: () => 'not a url' } })).toBe(BIND)
    expect(resolve({ webApp: { getAdvertisedUrl: () => 'ftp://files.example/' } })).toBe(BIND)
  })

  it('stays on the bind origin when the advertised source throws', () => {
    expect(
      resolve({
        webApp: {
          getAdvertisedUrl: () => {
            throw new Error('not ready')
          },
        },
        webStartup: { publicUrl: 'https://public.example/' },
      }),
    ).toBe('https://public.example')
  })
})
