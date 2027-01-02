// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { afterEach, describe, expect, it, vi } from 'vitest'
import { customSamples, importSound, isCustomSound } from '../../src/client/custom-sound.ts'
import { SOUND_RATE } from '../../src/client/sound-presets.ts'

afterEach(() => vi.unstubAllGlobals())

function decode(channels: number[], length = SOUND_RATE) {
  const read = vi.fn(async () => ({
    numberOfChannels: channels.length,
    length,
    getChannelData: (index: number) => new Float32Array(length).fill(channels[index] ?? 0),
  }))
  vi.stubGlobal(
    'OfflineAudioContext',
    class {
      decodeAudioData = read
    },
  )
  return read
}

const clip = () => new File(['private metadata'], 'private.wav')

describe('browser-local sound samples', () => {
  it('downmixes, fades, caps the peak and trims imports to three seconds of bare mono PCM', async () => {
    decode([-1, -0.8], SOUND_RATE * 4)
    const encoded = await importSound(clip())
    expect(isCustomSound(encoded)).toBe(true)
    expect(encoded).not.toContain('private')
    const samples = customSamples(encoded)
    expect(samples).toHaveLength(SOUND_RATE * 3)
    expect(samples[0]).toBe(0)
    expect(samples.at(-1)).toBe(0)
    expect(samples[100]).toBeCloseTo(-0.5, 4)
    expect(samples.at(-100)).toBeGreaterThan(-0.5)
    decode([0.3, -0.1], SOUND_RATE / 50)
    const short = await importSound(clip())
    expect(isCustomSound(short)).toBe(true)
    expect(customSamples(short)[100]).toBeCloseTo(0.1, 4)
  })

  it('rejects empty or large files before invoking the decoder', async () => {
    const read = decode([1])
    await expect(importSound(new File([], 'empty'))).rejects.toThrow('size')
    await expect(importSound(new File([new Uint8Array(1024 * 1024 + 1)], 'big'))).rejects.toThrow(
      'size',
    )
    expect(read).not.toHaveBeenCalled()
    read.mockRejectedValueOnce(new Error('unsupported'))
    await expect(importSound(clip())).rejects.toThrow('unsupported')
  })

  it('rejects short, silent, nonfinite or unsupported decoded samples', async () => {
    for (const channels of [
      [],
      [Number.NaN],
      [Infinity],
      [0],
      [0.3, -0.3],
      Array<number>(9).fill(0.1),
    ]) {
      decode(channels)
      await expect(importSound(clip())).rejects.toThrow()
    }
    decode([1], 479)
    await expect(importSound(clip())).rejects.toThrow('duration')
  })

  it('rejects invalid, odd-length and oversized data read from storage', () => {
    for (const data of [
      '',
      'abc',
      'A'.repeat(1276),
      '!'.repeat(1280),
      `${'A'.repeat(1287)}=`,
      'A'.repeat(192004),
    ]) {
      expect(isCustomSound(`pcm1:${data}`)).toBe(false)
    }
    expect(isCustomSound(`data:audio/wav;base64,${'A'.repeat(1280)}`)).toBe(false)
  })
})
