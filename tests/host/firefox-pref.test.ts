// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createFirefoxPrefManager, FIREFOX_NOTIFICATION_PREF } from '../../src/host/firefox-pref.ts'

const roots: string[] = []
const DEFAULT_PROFILE_SECTION =
  '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n'

async function fixture(
  prefsValue: boolean,
): Promise<{ root: string; user: string; profile: string }> {
  const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
  roots.push(root)
  const profile = join(root, 'Profiles', 'p1')
  await mkdir(profile, { recursive: true })
  await writeFile(join(root, 'profiles.ini'), `[General]\nVersion=2\n\n${DEFAULT_PROFILE_SECTION}`)
  await writeFile(
    join(profile, 'prefs.js'),
    `user_pref("${FIREFOX_NOTIFICATION_PREF}", ${prefsValue ? 'true' : 'false'});\n`,
  )
  const user = join(profile, 'user.js')
  await writeFile(user, 'user_pref("browser.example", true);\n')
  return { root, user, profile }
}

function manager(root: string, platform: NodeJS.Platform = 'win32') {
  return createFirefoxPrefManager({ root, platform })
}

function expectUnavailableDefault(root: string) {
  const pref = manager(root)
  const status = pref.status()
  expect(status).toMatchObject({
    available: false,
    writable: false,
    profile: null,
    reason: 'default-profile-unavailable',
  })
  expect(pref.apply('set')).toMatchObject({
    profilePath: null,
    profileName: null,
    defaultProfile: true,
    snapshot: status,
  })
}

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})

describe('Firefox preference manager', () => {
  it('reports the default profile and its current value', async () => {
    const { root } = await fixture(false)
    const status = manager(root).status()
    expect(status).toEqual({
      available: true,
      writable: true,
      local: true,
      profile: 'default',
      configured: true,
      managed: false,
      value: false,
      reason: null,
    })
  })

  it('prefers primary installation defaults, then profile defaults, then recency with stable ties', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const rows = ['old', 'recent', 'tied', 'default']
    for (const [index, name] of rows.entries()) {
      const profile = join(root, name)
      await mkdir(profile)
      const prefs = join(profile, 'prefs.js')
      await writeFile(prefs, '')
      const timestamp = index === 1 || index === 2 ? 1_700_000_500 : 1_700_000_000
      await utimes(prefs, timestamp, timestamp)
    }
    const ini = join(root, 'profiles.ini')
    const sections = rows.map((name, index) => `[Profile${index}]\nName=${name}\nPath=${name}\n`)
    const pref = manager(root)

    await writeFile(ini, sections.join('\n'))
    expect(pref.status().profile).toBe('recent')

    const withDefault = `${sections.join('\n')}Default=1\n`
    await writeFile(ini, withDefault)
    expect(pref.status().profile).toBe('default')

    await writeFile(
      ini,
      `${withDefault}\n[Install4F96D1932A9F858E]\nDefault=./old\n\n[InstallABC123]\nDefault=${join(root, 'old')}\n`,
    )
    expect(pref.status().profile).toBe('old')
    expect(pref.apply('set')).toMatchObject({
      profileName: 'old',
      snapshot: { profile: 'old', configured: true, managed: true },
    })
    expect(await readFile(join(root, 'old', 'user.js'), 'utf8')).toContain(
      `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);`,
    )
    await expect(readFile(join(root, 'default', 'user.js'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('refuses to fall back when the default profile is outside the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const outer = await mkdtemp(join(tmpdir(), 'ddn-firefox-outside-'))
    roots.push(outer)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      `[Profile0]\nName=default\nIsRelative=0\nPath=${outer}\nDefault=1\n\n[Profile1]\nName=other\nIsRelative=1\nPath=Profiles/p1\n`,
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-outside-root',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('refuses to fall back when an install default in profiles.ini is outside the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const outer = await mkdtemp(join(tmpdir(), 'ddn-firefox-outside-'))
    roots.push(outer)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      `[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n\n[Install4F96D1932A9F858E]\nDefault=${relative(root, outer)}\n`,
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-outside-root',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('refuses to fall back when an install default in installs.ini is outside the root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const outer = await mkdtemp(join(tmpdir(), 'ddn-firefox-outside-'))
    roots.push(outer)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n',
    )
    await writeFile(
      join(root, 'installs.ini'),
      `[4F96D1932A9F858E]\nDefault=${relative(root, outer)}\n`,
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-outside-root',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('uses a valid modern installation record despite a broken legacy default and outside backup', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const outer = await mkdtemp(join(tmpdir(), 'ddn-firefox-outside-'))
    roots.push(outer)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await mkdir(join(root, 'Profiles', 'stale'), { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[General]\nVersion=2\n\n[Profile0]\nName=current\nIsRelative=1\nPath=Profiles/p1\n\n[Profile1]\nName=stale\nIsRelative=1\nPath=Profiles/stale\n\n[Profile2]\nName=broken\nDefault=1\n\n[Install4F96D1932A9F858E]\nDefault=Profiles/p1\n',
    )
    await writeFile(
      join(root, 'installs.ini'),
      `[4F96D1932A9F858E]\nDefault=${relative(root, outer)}\n`,
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({ available: true, profile: 'current', reason: null })
    const applied = pref.apply('set')
    expect(applied).toMatchObject({ profileName: 'current', defaultProfile: true })
    expect(await readFile(join(inside, 'user.js'), 'utf8')).toContain(
      `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);`,
    )
    await expect(readFile(join(root, 'Profiles', 'stale', 'user.js'), 'utf8')).rejects.toThrow()
  })

  it.each([
    ['a Version key', '[General]\nVersion=2\n'],
    ['an empty Version key', '[General]\nVersion=\n'],
    ['an Install section without Default', '[Install4F96D1932A9F858E]\nLocked=1\n'],
  ])('ignores a stale backup when profiles.ini has %s', async (_description, header) => {
    const { root, user } = await fixture(true)
    const stale = join(root, 'Profiles', 'stale')
    await mkdir(stale)
    const staleUser = join(stale, 'user.js')
    const original = 'user_pref("browser.stale", true);\n'
    await writeFile(staleUser, original)
    await writeFile(
      join(root, 'profiles.ini'),
      `${header}\n${DEFAULT_PROFILE_SECTION}\n[Profile1]\nName=stale\nPath=Profiles/stale\n`,
    )
    await writeFile(join(root, 'installs.ini'), '[4F96D1932A9F858E]\nDefault=Profiles/stale\n')

    const pref = manager(root)
    expect(pref.status()).toMatchObject({ writable: true, profile: 'default', reason: null })
    expect(pref.apply('set')).toMatchObject({
      profileName: 'default',
      defaultProfile: true,
      snapshot: { profile: 'default', configured: true, managed: true },
    })
    expect(await readFile(user, 'utf8')).toContain(
      `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);`,
    )
    expect(await readFile(staleUser, 'utf8')).toBe(original)
  })

  it('uses installs.ini only to recover a versionless index without an Install section', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const primary = join(root, 'Profiles', 'primary')
    const recovered = join(root, 'Profiles', 'recovered')
    await mkdir(primary, { recursive: true })
    await mkdir(recovered, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=primary\nIsRelative=1\nPath=Profiles/primary\nDefault=1\n\n[Profile1]\nName=recovered\nIsRelative=1\nPath=Profiles/recovered\n',
    )
    await writeFile(join(root, 'installs.ini'), '[4F96D1932A9F858E]\nDefault=Profiles/recovered\n')
    const pref = manager(root)
    expect(pref.status()).toMatchObject({ available: true, profile: 'recovered' })
    expect(pref.apply('set')).toMatchObject({
      profileName: 'recovered',
      defaultProfile: true,
      snapshot: { profile: 'recovered', configured: true, managed: true },
    })
    await expect(readFile(join(primary, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('ignores an unreadable backup when the modern installation record is valid', async () => {
    const { root, user } = await fixture(true)
    const profilesIni = await readFile(join(root, 'profiles.ini'), 'utf8')
    await writeFile(
      join(root, 'profiles.ini'),
      `${profilesIni}\n[Install4F96D1932A9F858E]\nDefault=Profiles/p1\n`,
    )
    await mkdir(join(root, 'installs.ini'))
    const pref = manager(root)
    expect(pref.status()).toMatchObject({ available: true, profile: 'default', reason: null })
    expect(pref.apply('set').error).toBeUndefined()
    expect(await readFile(user, 'utf8')).toContain(
      `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);`,
    )
  })

  it('refuses to guess when a versionless index has an unreadable recovery copy', async () => {
    const { root, user } = await fixture(true)
    const original = await readFile(user, 'utf8')
    await writeFile(join(root, 'profiles.ini'), DEFAULT_PROFILE_SECTION)
    await mkdir(join(root, 'installs.ini'))

    expectUnavailableDefault(root)
    expect(await readFile(user, 'utf8')).toBe(original)
  })

  it.each(['profiles.ini', 'installs.ini'])(
    'refuses to guess after an empty installation Default in %s',
    async (index) => {
      const { root, user } = await fixture(true)
      const original = await readFile(user, 'utf8')
      const primaryInstall =
        index === 'profiles.ini' ? '\n[Install4F96D1932A9F858E]\nDefault=\n' : ''
      const backupDefault = index === 'installs.ini' ? '' : 'Profiles/p1'
      await writeFile(join(root, 'profiles.ini'), `${DEFAULT_PROFILE_SECTION}${primaryInstall}`)
      await writeFile(join(root, 'installs.ini'), `[4F96D1932A9F858E]\nDefault=${backupDefault}\n`)

      expectUnavailableDefault(root)
      expect(await readFile(user, 'utf8')).toBe(original)
    },
  )

  it('rejects an unavailable modern installation record without using a valid backup instead', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const fallback = join(root, 'Profiles', 'fallback')
    await mkdir(fallback, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=fallback\nIsRelative=1\nPath=Profiles/fallback\nDefault=1\n\n[Install4F96D1932A9F858E]\nDefault=Profiles/missing\n',
    )
    await writeFile(join(root, 'installs.ini'), '[4F96D1932A9F858E]\nDefault=Profiles/fallback\n')
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-unavailable',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(fallback, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('rejects an installation target that is not a configured profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const other = join(root, 'Profiles', 'other')
    await mkdir(join(root, 'unlisted'), { recursive: true })
    await mkdir(other, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=other\nIsRelative=1\nPath=Profiles/other\nDefault=1\n\n[Install4F96D1932A9F858E]\nDefault=Profiles/other\n\n[InstallABC123]\nDefault=unlisted\n',
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      profile: null,
      reason: 'default-profile-unavailable',
    })
    expect(pref.apply('set').profilePath).toBeNull()
    await expect(readFile(join(other, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('refuses a missing install default in profiles.ini instead of writing another profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n\n[Install4F96D1932A9F858E]\nDefault=Profiles/missing\n',
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-unavailable',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('refuses a missing install default in installs.ini instead of writing another profile', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/p1\nDefault=1\n',
    )
    await writeFile(join(root, 'installs.ini'), '[4F96D1932A9F858E]\nDefault=Profiles/missing\n')
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-unavailable',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it.each([
    ['missing', ''],
    ['empty', 'Path=\n'],
  ])('refuses to guess when the legacy default has a %s Path', async (_description, pathLine) => {
    const { root, user } = await fixture(true)
    const original = await readFile(user, 'utf8')
    await writeFile(
      join(root, 'profiles.ini'),
      `[Profile0]\nName=other\nPath=Profiles/p1\n\n[Profile1]\nName=default\nDefault=1\n${pathLine}`,
    )

    expectUnavailableDefault(root)
    expect(await readFile(user, 'utf8')).toBe(original)
  })

  it('refuses a missing default profile directory in profiles.ini', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const inside = join(root, 'Profiles', 'p1')
    await mkdir(inside, { recursive: true })
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=default\nIsRelative=1\nPath=Profiles/missing\nDefault=1\n\n[Profile1]\nName=other\nIsRelative=1\nPath=Profiles/p1\n',
    )
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: false,
      writable: false,
      profile: null,
      reason: 'default-profile-unavailable',
    })
    const applied = pref.apply('set')
    expect(applied.profilePath).toBeNull()
    expect(applied.defaultProfile).toBe(true)
    await expect(readFile(join(inside, 'user.js'), 'utf8')).rejects.toThrow()
  })

  it('sets and reverts a managed block without touching other preferences', async () => {
    const { root, user } = await fixture(true)
    const pref = manager(root)
    expect(pref.status().configured).toBe(false)

    const set = pref.apply('set')
    expect(set.snapshot).toMatchObject({
      configured: true,
      managed: true,
      writable: true,
      reason: null,
      value: false,
    })
    expect(set.profilePath).toContain('Profiles')
    const afterSet = await readFile(user, 'utf8')
    expect(afterSet).toContain('browser.example')
    expect(afterSet).toContain('dsh-desktop-notify firefox pref')

    const revert = pref.apply('revert')
    expect(revert.snapshot).toMatchObject({
      configured: false,
      managed: true,
      writable: true,
      value: true,
    })
    const afterRevert = await readFile(user, 'utf8')
    expect(afterRevert).toContain('browser.example')
    expect(afterRevert).toContain('dsh-desktop-notify firefox pref')
    expect(afterRevert).toContain(`${FIREFOX_NOTIFICATION_PREF}", true`)
    expect(afterRevert).not.toContain(`${FIREFOX_NOTIFICATION_PREF}", false`)
  })

  it('reverts a stale false in prefs.js instead of leaving it configured', async () => {
    const { root, profile } = await fixture(true)
    const pref = manager(root)
    pref.apply('set')
    pref.apply('revert')
    // Firefox may persist the previous false into prefs.js after a restart.
    await writeFile(
      join(profile, 'prefs.js'),
      `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);\n`,
    )
    expect(pref.status()).toMatchObject({
      configured: false,
      managed: true,
      value: true,
    })
  })

  it('creates user.js when the profile has none', async () => {
    const { root, user } = await fixture(true)
    await rm(user)
    const result = manager(root).apply('set')
    expect(result.error).toBeUndefined()
    const text = await readFile(user, 'utf8')
    expect(text).toContain(`${FIREFOX_NOTIFICATION_PREF}", false`)
  })

  it('accepts a profile that has no prefs.js yet', async () => {
    const { root, profile } = await fixture(true)
    await rm(join(profile, 'prefs.js'))
    expect(manager(root).status()).toMatchObject({
      available: true,
      writable: true,
      reason: null,
    })
  })

  it('honors a user preference that appears after the managed block', async () => {
    const { root, user } = await fixture(true)
    const pref = manager(root)
    pref.apply('set')
    const text = await readFile(user, 'utf8')
    await writeFile(user, `${text}\nuser_pref("${FIREFOX_NOTIFICATION_PREF}", true);\n`)
    expect(pref.status()).toMatchObject({
      configured: false,
      managed: true,
      value: true,
    })
  })

  it('recognizes an immediately adjacent override and leaves user-owned assignments intact', async () => {
    const { root, user } = await fixture(true)
    const pref = manager(root)
    pref.apply('set')
    const text = await readFile(user, 'utf8')
    const original = `${text}user_pref("${FIREFOX_NOTIFICATION_PREF}", true);\n`
    await writeFile(user, original)
    expect(pref.status()).toMatchObject({
      configured: false,
      writable: false,
      reason: 'user-js-conflict',
    })
    expect(pref.apply('set').error).toBe('user-js-conflict')
    expect(await readFile(user, 'utf8')).toBe(original)
  })

  it.each(['manual', 'modified', 'extra', 'invalid encoding', 'near limit'])(
    'never overwrites %s user.js content',
    async (mode) => {
      const { root, user } = await fixture(true)
      const pref = manager(root)
      pref.apply('set')
      const block = await readFile(user, 'utf8')
      const original =
        mode === 'manual'
          ? Buffer.from(`  user_pref( "${FIREFOX_NOTIFICATION_PREF}", false );\r\n`)
          : mode === 'modified'
            ? Buffer.from(block.replace('// <<<', 'user_pref("other",true);\n// <<<'))
            : mode === 'extra'
              ? Buffer.from(block + block)
              : mode === 'near limit'
                ? Buffer.from(`//${'x'.repeat(1024 * 1024 - 12)}`)
                : Buffer.from([0x2f, 0x2f, 0xfe])
      await writeFile(user, original)
      expect(pref.apply('revert').error).toBeDefined()
      expect(await readFile(user)).toEqual(original)
    },
  )

  it('preserves surrounding bytes and line endings when toggling its own block', async () => {
    const { root, user } = await fixture(true)
    const pref = manager(root)
    const start = '\ufeff// my settings  \r\n\r\n'
    const end = '// final line  '
    await writeFile(user, start)
    expect(pref.apply('set').error).toBeUndefined()
    const original = await readFile(user, 'utf8')
    expect(original.startsWith(start)).toBe(true)
    await writeFile(user, original + end)
    expect(pref.apply('revert').error).toBeUndefined()
    expect(await readFile(user, 'utf8')).toBe(original.replace('false', 'true') + end)
  })

  it('refuses to overwrite a user.js it cannot read safely', async () => {
    const { root, user } = await fixture(true)
    const big = `//${'x'.repeat(1024 * 1024)}`
    await writeFile(user, big)
    const result = manager(root).apply('set')
    expect(result.error).toBe('user-js-too-large')
    expect(await readFile(user, 'utf8')).toBe(big)
  })

  it('reads a symlinked user.js but refuses to write through it', async () => {
    const { root, user } = await fixture(true)
    const target = join(root, 'shared-user.js')
    const original = `user_pref("${FIREFOX_NOTIFICATION_PREF}", false);\n`
    await writeFile(target, original)
    await rm(user)
    try {
      await symlink(target, user, 'file')
    } catch {
      // Windows without symlink privilege cannot exercise this branch.
      return
    }
    const pref = manager(root)
    expect(pref.status()).toMatchObject({
      available: true,
      writable: false,
      reason: 'user-js-symlink',
      configured: true,
      managed: false,
      value: false,
    })
    const result = pref.apply('set')
    expect(result.error).toBe('user-js-symlink')
    expect(result.profilePath).toBeNull()
    expect(await readFile(target, 'utf8')).toBe(original)
  })

  it('neither exposes nor changes the local profile to a remote browser', async () => {
    const { root, user } = await fixture(true)
    const before = await readFile(user, 'utf8')
    const pref = manager(root)
    expect(pref.status()).toMatchObject({ available: true, profile: 'default' })
    const remote = pref.status({ local: false })
    expect(remote).toMatchObject({
      available: false,
      profile: null,
      writable: false,
      local: false,
      reason: 'remote',
    })
    const result = pref.apply('set', { local: false })
    expect(result.profilePath).toBeNull()
    expect(result.snapshot).toEqual(remote)
    expect(await readFile(user, 'utf8')).toBe(before)
  })

  it('reports the Windows-only preference on another host platform', async () => {
    const { root } = await fixture(true)
    expect(manager(root, 'linux').status()).toMatchObject({
      available: false,
      writable: false,
      reason: 'not-windows',
    })
  })

  it('does not expose a profile whose path escapes the Firefox root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=evil\nIsRelative=1\nPath=../../outside\nDefault=1\n',
    )
    expect(manager(root).status().available).toBe(false)
  })

  it('does not follow a profile directory linked outside the Firefox root', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ddn-firefox-'))
    roots.push(root)
    const outside = await mkdtemp(join(tmpdir(), 'ddn-firefox-outside-'))
    roots.push(outside)
    const outsideUser = join(outside, 'user.js')
    const original = 'user_pref("browser.outside", true);\n'
    await writeFile(outsideUser, original)
    await mkdir(join(root, 'Profiles'), { recursive: true })
    try {
      await symlink(
        outside,
        join(root, 'Profiles', 'linked'),
        process.platform === 'win32' ? 'junction' : 'dir',
      )
    } catch {
      // A platform without directory links cannot exercise this branch.
      return
    }
    await writeFile(
      join(root, 'profiles.ini'),
      '[Profile0]\nName=linked\nIsRelative=1\nPath=Profiles/linked\nDefault=1\n',
    )
    const pref = manager(root)
    expect(pref.status().available).toBe(false)
    const result = pref.apply('set')
    expect(result.profilePath).toBeNull()
    expect(await readFile(outsideUser, 'utf8')).toBe(original)
  })

  it('reports unavailable when no Firefox root exists', () => {
    expect(manager(join(tmpdir(), 'ddn-missing-firefox-root')).status()).toEqual({
      available: false,
      writable: false,
      local: true,
      profile: null,
      configured: false,
      managed: false,
      value: null,
      reason: 'no-profile',
    })
  })
})
