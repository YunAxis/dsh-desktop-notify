// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

/** Export the plugin's stereo presets and a sequential audition. */
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PRESETS, renderPreset, SOUND_RATE } from '../src/client/sound-presets.ts'

const directory = process.argv[2]
if (!directory) throw new Error('Usage: node scripts/export-sounds.mjs <output-directory>')
await mkdir(directory, { recursive: true })

function wave([left, right]) {
  const bytes = Buffer.alloc(44 + left.length * 4)
  bytes.write('RIFF', 0)
  bytes.writeUInt32LE(bytes.length - 8, 4)
  bytes.write('WAVEfmt ', 8)
  bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20)
  bytes.writeUInt16LE(2, 22)
  bytes.writeUInt32LE(SOUND_RATE, 24)
  bytes.writeUInt32LE(SOUND_RATE * 4, 28)
  bytes.writeUInt16LE(4, 32)
  bytes.writeUInt16LE(16, 34)
  bytes.write('data', 36)
  bytes.writeUInt32LE(bytes.length - 44, 40)
  for (let i = 0; i < left.length; i++) {
    bytes.writeInt16LE(Math.round(left[i] * 32767), 44 + i * 4)
    bytes.writeInt16LE(Math.round(right[i] * 32767), 46 + i * 4)
  }
  return bytes
}
const all = [
  new Float32Array(SOUND_RATE * 2 * PRESETS.length),
  new Float32Array(SOUND_RATE * 2 * PRESETS.length),
]
for (const [i, name] of PRESETS.entries()) {
  const samples = renderPreset(name)
  for (const [ch, data] of samples.entries()) all[ch].set(data, (i * 2 + 0.25) * SOUND_RATE)
  await writeFile(join(directory, `${i + 1}-${name}.wav`), wave(samples))
}
await writeFile(join(directory, 'all.wav'), wave(all))
