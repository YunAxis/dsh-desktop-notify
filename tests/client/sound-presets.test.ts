// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { describe, expect, it } from 'vitest'
import { CHIMES, PRESETS, renderPreset, SOUND_RATE } from '../../src/client/sound-presets.ts'

describe('notification presets', () => {
  it.each(PRESETS)('%s has quiet edges, bounded peaks and a stable mono downmix', (preset) => {
    const [left, right] = renderPreset(preset)
    expect(left.length).toBe(right.length)
    expect(left.length).toBeLessThan(SOUND_RATE * 0.8)
    for (const channel of [left, right]) {
      expect(Math.abs(channel[0] ?? 1)).toBe(0)
      expect(Math.abs(channel.at(-1) ?? 1)).toBe(0)
      const peak = channel.reduce((p, s) => Math.max(p, Math.abs(s)), 0)
      expect(peak).toBeGreaterThan(0.1)
      expect(peak).toBeLessThanOrEqual(0.351)
    }
    let mono = 0,
      stereo = 0
    for (const [i, l] of left.entries()) {
      const r = right[i] ?? 0
      mono += ((l + r) / 2) ** 2
      stereo += (l * l + r * r) / 2
    }
    expect(mono / stereo).toBeGreaterThan(0.9)
    expect(mono / stereo).toBeLessThan(1)
  })

  it.each(PRESETS)(
    '%s has a separate audible onset for every strike, including on mono',
    (preset) => {
      const [left, right] = renderPreset(preset)
      const { gap, tones } = CHIMES[preset]
      expect(tones).toHaveLength(preset === 'halo' ? 3 : 2)
      const energyAt = (ms: number) => {
        const frame = (ms * SOUND_RATE) / 1000
        let energy = 0
        for (let i = frame; i < frame + (16 * SOUND_RATE) / 1000; i++) {
          energy += (((left[i] ?? 0) + (right[i] ?? 0)) / 2) ** 2
        }
        return energy
      }
      const first = energyAt(0)
      for (let i = 1; i < tones.length; i++) {
        const at = i * gap
        const next = energyAt(at)
        // Each new attack should stand out clearly above the previous tail.
        expect(next).toBeGreaterThan(first * 0.4)
        expect(next).toBeGreaterThan(energyAt(at - 16) * 25)
      }
    },
  )

  it('keeps the energy of pairs and triples comparable', () => {
    const energy = PRESETS.map((name) =>
      renderPreset(name).reduce((sum, ch) => sum + ch.reduce((e, v) => e + v * v, 0), 0),
    )
    expect(Math.max(...energy) / Math.min(...energy)).toBeLessThan(1.25)
  })
})
