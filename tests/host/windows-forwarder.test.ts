// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 苏拾柒 and 沐云Mvyvn

import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const POWERSHELL =
  process.env.SystemRoot === undefined
    ? 'powershell.exe'
    : join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

const FORWARDER_SCRIPT = fileURLToPath(new URL('../../assets/notify-click.ps1', import.meta.url))

it('configures the compatibility forwarder for one HTTP hop and a 2xx response', async () => {
  const script = await readFile(FORWARDER_SCRIPT, 'utf8')
  expect(script).toMatch(/\$request\.AllowAutoRedirect = \$false[\s\S]*\$request\.GetResponse\(\)/)
  expect(script).toContain("if ($status -lt 200 -or $status -ge 300) { Fail 'request-failed' }")
})

it('requires one canonical argument and a pinned port even with an environment override', async () => {
  const script = await readFile(FORWARDER_SCRIPT, 'utf8')
  expect(script).toContain('$args.Count -ne 1')
  expect(script).not.toContain('$env:DSH_DDN_ACTIVATE_BASE')
  expect(script).toContain('[string]::Equals($inner, $target, [StringComparison]::Ordinal)')
})

const profiles: string[] = []
function temporaryProfile() {
  const path = mkdtempSync(join(tmpdir(), 'ddn-forwarder-'))
  profiles.push(path)
  return path
}

afterEach(async () => {
  for (const profile of profiles.splice(0)) await rm(profile, { recursive: true, force: true })
})

interface StubRequest {
  readonly method: string
  readonly url: string
  readonly body: string
}

interface StubServer {
  readonly server: Server
  readonly port: number
  readonly requests: StubRequest[]
}

async function startStub(status = 200): Promise<StubServer> {
  const requests: StubRequest[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf8')
    })
    request.on('end', () => {
      requests.push({ method: request.method ?? '', url: request.url ?? '', body })
      response.writeHead(status, { 'content-type': 'application/json' })
      response.end(status === 200 ? '{"plan":"delivered"}' : '{"type":"internal"}')
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('no stub port')
  return { server, port: (address as AddressInfo).port, requests }
}

async function closeStub(stub: StubServer): Promise<void> {
  await new Promise<void>((resolveClose) => {
    stub.server.close(() => resolveClose())
    stub.server.closeAllConnections()
  })
}

interface ForwarderResult {
  readonly code: number | null
  readonly stdout: string
  readonly stderr: string
}

function profileWithPort(port: number): string {
  const profile = temporaryProfile()
  mkdirSync(join(profile, 'dsh-desktop-notify'))
  writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), `${port}\n`)
  return profile
}

function runForwarder(
  args: readonly string[],
  env: NodeJS.ProcessEnv = {},
): Promise<ForwarderResult> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(
      POWERSHELL,
      [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        FORWARDER_SCRIPT,
        ...args,
      ],
      {
        windowsHide: true,
        env: {
          ...process.env,
          DSH_DDN_ACTIVATE_BASE: '',
          LOCALAPPDATA: env.LOCALAPPDATA ?? temporaryProfile(),
          ...env,
        },
      },
    )
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8')
    })
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8')
    })
    child.on('error', rejectRun)
    child.on('close', (code) => resolveRun({ code, stdout, stderr }))
  })
}

describe.skipIf(process.platform !== 'win32')('notify-click.ps1', () => {
  it('forwards a dsh-notify URI as one loopback POST without printing the token', async () => {
    const stub = await startStub()
    try {
      const token = `ddnw1.${'c'.repeat(32)}`
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe('')
      expect(result.stderr).toBe('')
      expect(stub.requests).toHaveLength(1)
      expect(stub.requests[0]).toMatchObject({
        method: 'POST',
        url: `/dnotify/activate?t=${token}`,
      })
      expect(result.stderr).not.toContain(token)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('accepts a token and URI above the old forwarder limits', async () => {
    const stub = await startStub()
    try {
      const token = `ddn1.${'a'.repeat(5000)}.signature`
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(0)
      expect(stub.requests[0]?.url).toBe(`/dnotify/activate?t=${token}`)
      expect(result.stderr).not.toContain(token)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('reports a failed POST without printing the token', async () => {
    const stub = await startStub(500)
    try {
      const token = 'ddn1.payload.signature'
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
      const result = await runForwarder([uri], { LOCALAPPDATA: profileWithPort(stub.port) })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('request-failed')
      expect(result.stderr).not.toContain(token)
      expect(stub.requests).toHaveLength(1)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('rejects a non-dsh-notify scheme and a non-loopback host', async () => {
    const schemeResult = await runForwarder(['http://127.0.0.1:3999/dnotify/activate?t=x'])
    expect(schemeResult.code).toBe(1)
    expect(schemeResult.stderr).toContain('scheme')
    expect(schemeResult.stderr).not.toContain('t=x')
    const hostResult = await runForwarder(['dsh-notify:http://192.0.2.1:3999/dnotify/activate?t=x'])
    expect(hostResult.code).toBe(1)
    expect(hostResult.stderr).toContain('target-host')
  }, 15_000)

  it('rejects a token outside the allowed charset without making a request', async () => {
    const result = await runForwarder([
      'dsh-notify:http://127.0.0.1:3999/dnotify/activate?t=ddn1!.signature',
    ])
    expect(result.code).toBe(1)
    expect(result.stderr).toContain('target-token')
    expect(result.stderr).not.toContain('ddn1!')
  }, 15_000)

  it('never substitutes an environment-provided port for the recorded one', async () => {
    const origin = await startStub()
    const override = await startStub()
    try {
      const uri = `dsh-notify:http://127.0.0.1:${origin.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], {
        LOCALAPPDATA: profileWithPort(origin.port),
        DSH_DDN_ACTIVATE_BASE: `http://127.0.0.1:${override.port}`,
      })
      expect(result.code).toBe(0)
      expect(origin.requests).toHaveLength(1)
      expect(override.requests).toHaveLength(0)
    } finally {
      await closeStub(origin)
      await closeStub(override)
    }
  }, 15_000)

  it('rejects ambiguous arguments and URI spellings without sending the ticket', async () => {
    const stub = await startStub()
    const token = `ddnw1.${'a'.repeat(32)}`
    const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=${token}`
    const LOCALAPPDATA = profileWithPort(stub.port)
    try {
      for (const args of [
        [uri, 'extra'],
        [`${uri}#fragment`],
        [uri.replace('127.', 'user@127.')],
        [uri.replace('dnotify', 'a/../dnotify')],
        [`${uri}&t=x`],
        [`${uri}0`],
      ]) {
        const result = await runForwarder(args, { LOCALAPPDATA })
        expect(result.code).toBe(1)
        expect(result.stderr).not.toContain(token)
      }
      expect(stub.requests).toHaveLength(0)
    } finally {
      await closeStub(stub)
    }
  }, 30_000)

  it('fails closed when the host has not recorded a receiving port', async () => {
    const stub = await startStub()
    const profile = temporaryProfile()
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('target-port-unavailable')
      expect(stub.requests).toHaveLength(0)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('refuses a URI port that disagrees with the recorded one', async () => {
    const stub = await startStub()
    const profile = temporaryProfile()
    mkdirSync(join(profile, 'dsh-desktop-notify'))
    writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), '1\n')
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(1)
      expect(result.stderr).toContain('target-port-mismatch')
      expect(stub.requests).toHaveLength(0)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)

  it('accepts a URI port that matches the recorded one', async () => {
    const stub = await startStub()
    const profile = temporaryProfile()
    mkdirSync(join(profile, 'dsh-desktop-notify'))
    writeFileSync(join(profile, 'dsh-desktop-notify', 'activate-port'), `${stub.port}\n`)
    try {
      const uri = `dsh-notify:http://127.0.0.1:${stub.port}/dnotify/activate?t=ddn1.a.b`
      const result = await runForwarder([uri], { LOCALAPPDATA: profile })
      expect(result.code).toBe(0)
      expect(stub.requests).toHaveLength(1)
    } finally {
      await closeStub(stub)
    }
  }, 15_000)
})
