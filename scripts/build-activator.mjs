import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

if (process.platform === 'win32') {
  const root = join(import.meta.dirname, '..')
  const compiler = ['Framework64', 'Framework']
    .map((name) => join(process.env.SystemRoot, 'Microsoft.NET', name, 'v4.0.30319', 'csc.exe'))
    .find((file) => existsSync(file))
  if (!compiler) throw new Error('Windows .NET Framework 4.x C# compiler not found')
  const x86 = process.arch === 'ia32' && !process.env.PROCESSOR_ARCHITEW6432
  mkdirSync(join(root, 'lib'), { recursive: true })
  execFileSync(
    compiler,
    [
      '/nologo',
      '/target:winexe',
      // DCOM needs the PE machine to match the runtime, even for a managed local server.
      x86 ? '/platform:x86' : '/platform:x64',
      '/optimize+',
      '/warnaserror+',
      `/out:${join('lib', 'desktop-activator.exe')}`,
      join('assets', 'DesktopActivator.cs'),
    ],
    { cwd: root, stdio: 'inherit', windowsHide: true, timeout: 30000 },
  )
}
