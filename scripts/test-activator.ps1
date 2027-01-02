# Run with PowerShell 7 on Windows x64. No Show(), production registration or URI dispatch.
#Requires -Version 7.2
$ErrorActionPreference = 'Stop'
$nonce = [guid]::NewGuid().ToString('N')
$app = "Notify.Test.$nonce"
$cls = [guid]::NewGuid().ToString('B').ToUpperInvariant()
$temp = node -e "process.stdout.write(require('node:fs').realpathSync.native(process.env.RUNNER_TEMP || require('node:os').tmpdir()))"
if ($LASTEXITCODE -ne 0 -or !$temp) { throw 'Could not resolve temporary directory' }
$root = Join-Path $temp "Activator Test $nonce"
$dir = "$root\desktop-clicks"
$png = "$root\test icon.png"
$server = "$root\lib\desktop-activator.exe"
$probe = "$root\probe.exe"
$reg = 'HKCU:\Software\Classes'
$ak = "$reg\AppUserModelId\$app"
$ck = "$reg\CLSID\$cls"
function Assert($ok, $what) { if (!$ok) { throw "Failed: $what" } }
function Remove-TestKey($path) {
    $name = (Get-Item -LiteralPath $path).Name
    Assert ($name -cin @("HKEY_CURRENT_USER\Software\Classes\CLSID\$cls", "HKEY_CURRENT_USER\Software\Classes\AppUserModelId\$app")) 'temporary registry path'
    Remove-Item -LiteralPath $path -Recurse -Force
}
function Run([string]$exe, [string[]]$argv, [int]$expected=0, [int]$timeout=15000) {
    $si = [Diagnostics.ProcessStartInfo]::new($exe)
    $si.WorkingDirectory = $root
    $si.UseShellExecute = $false
    $si.CreateNoWindow = $true
    foreach ($a in $argv) { $si.ArgumentList.Add($a) }
    $si.RedirectStandardOutput = $si.RedirectStandardError = $true
    $p = [Diagnostics.Process]::Start($si)
    try {
        $stdout = $p.StandardOutput.ReadToEndAsync()
        $stderr = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit($timeout)) { $p.Kill($true); $p.WaitForExit(3000) | Out-Null; throw "Timeout: $exe" }
        if ($stdout.Result) { Write-Host $stdout.Result }
        if ($p.ExitCode -ne $expected -and $stderr.Result) { Write-Host $stderr.Result }
        Assert ($p.ExitCode -eq $expected) "$exe exited $($p.ExitCode), expected $expected at line $($MyInvocation.ScriptLineNumber)"
    } finally { $p.Dispose() }
}
function Ticket([string]$text, [int]$age=0) {
    $bytes = [Text.Encoding]::UTF8.GetBytes($text)
    $id = [Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes)).ToLowerInvariant()
    [IO.File]::WriteAllBytes("$dir\$id.ticket", $bytes)
    [IO.File]::SetLastWriteTimeUtc("$dir\$id.ticket", [datetime]::UtcNow.AddSeconds(-$age))
    return $id
}
Assert (!(Test-Path $root) -and !(Test-Path $ak) -and !(Test-Path $ck)) 'random identity collision'
$null = New-Item -Type Directory -Path $root
try {
    $null = New-Item -Type Directory -Path $dir,"$root\scripts","$root\assets"
    [IO.File]::WriteAllBytes($png, [Convert]::FromBase64String('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='))
    Copy-Item "$PSScriptRoot\build-activator.mjs" "$root\scripts"
    $src = [IO.File]::ReadAllText("$PSScriptRoot\..\assets\DesktopActivator.cs")
    $src = $src.Replace('YunAxis.DSH.DesktopNotify', $app).Replace('{51CFF9F0-32D4-4A22-966D-E837ED2E9D41}', $cls)
    $src = $src.Replace('Process.Start(new ProcessStartInfo("dsh://open") { UseShellExecute = true });','File.AppendAllText(Path.Combine(state, "calls"), "x");')
    # Only this isolated copy reports setup exceptions. Production callbacks stay silent.
    $src = $src.Replace('catch { return 1; }', 'catch (Exception error) { Console.Error.WriteLine(error); return 1; }')
    Assert ($src.Contains($app) -and $src.Contains($cls) -and $src.Contains('File.AppendAllText') -and $src -notmatch 'Process.Start|dsh:|51CFF9F0|YunAxis.DSH.DesktopNotify') 'isolation'
    [IO.File]::WriteAllText("$root\assets\DesktopActivator.cs", $src)
    Run (Get-Command node.exe).Source @("$root\scripts\build-activator.mjs")
    Run "$env:windir\Microsoft.NET\Framework64\v4.0.30319\csc.exe" @('/nologo','/target:winexe',"/out:$probe","$PSScriptRoot\ActivationProbe.cs")
    $register = @('--register',$dir,$png)
    $unregister = @('--unregister',$dir)
    foreach ($key in $ck,$ak) {
        # A clean runner need not have AppUserModelId or CLSID yet.
        $fixture = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($key.Substring('HKCU:\'.Length))
        $fixture.Dispose()
        Set-ItemProperty $key Foreign 123
        Run $server $register 1
        Run $server $unregister 1
        Assert ((Get-ItemPropertyValue $key Foreign) -eq 123 -and !((Get-Item $key).SubKeyCount)) 'foreign owner'
        Remove-TestKey $key
    }
    Run $server @('--register','desktop-clicks',$png) 1
    Run $server @('--register',$root,$png) 1
    Run $server @('--serve',$dir) 1
    $null = New-Item -Type Directory -Path "$root\alias"
    $junction = "$root\alias\desktop-clicks"
    $null = New-Item -ItemType Junction -Path $junction -Target $dir
    try { Run $server @('--register',$junction,$png) 1 } finally {
        Assert ((Resolve-Path -LiteralPath $junction).Path -eq "$root\alias\desktop-clicks" -and (Get-Item -LiteralPath $junction).LinkType -eq 'Junction') 'test junction'
        [IO.Directory]::Delete($junction)
    }
    Run $server $register
    Run $server $register
    Run $server @('--unregister',$junction) 1
    Assert ((Get-ItemPropertyValue $ak CustomActivator) -eq $cls) 'CustomActivator'
    Assert ((Get-Item "$ck\LocalServer32").GetValue('') -ceq "`"$server`" --serve `"$dir`"") 'command'
    $winrt = @'
$ErrorActionPreference = 'Stop'
$n = [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime]::CreateToastNotifier('APP_ID')
Write-Output $n.GetType().FullName
try { Write-Output ('Notifier setting: ' + $n.get_Setting()) }
catch {
    if ($_.Exception.GetBaseException().HResult -ne 0x80070490) { throw }
    Write-Output 'Setting: Element not found (0x80070490) before Show'
}
'@
    Run "$env:windir\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile','-NonInteractive','-Command',$winrt.Replace('APP_ID',$app))
    # Also exercise the exact shipped probe on the temporary, never-shown identity.
    $source = (Resolve-Path "$PSScriptRoot\..\src\host\native\win32-toast-scripts.ts").Path
    $helper = "$root\probe-toast.ps1"
    $copyHelper = @'
import { pathToFileURL } from 'node:url'
import { writeFileSync } from 'node:fs'
const { TOAST_HELPER_SCRIPT } = await import(pathToFileURL(process.argv[1]).href)
writeFileSync(process.argv[2], TOAST_HELPER_SCRIPT)
'@
    Run (Get-Command node.exe).Source @('--input-type=module','-e',$copyHelper,$source,$helper)
    Run "$env:windir\System32\WindowsPowerShell\v1.0\powershell.exe" @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$helper,'-Aumid',$app,'-Probe')
    $good = Ticket 'a.b_C-d' 7200
    $next = Ticket ('c.' + ('d'*8190)) 20
    $bad = @( (Ticket ''), (Ticket 'a!'), (Ticket "a$([char]0x80)"), (Ticket ('x'*8193)), (Ticket 'old' 259210), (Ticket 'future' -45), (Ticket 'mismatch'), (Ticket 'link') )
    [IO.File]::WriteAllText("$dir\$($bad[-2]).ticket",'changed')
    $linked = "$dir\$($bad[-1]).ticket"
    Assert ((Resolve-Path -LiteralPath $linked).Path -eq "$root\desktop-clicks\$($bad[-1]).ticket" -and !(Test-Path "$root\target")) 'test hard link source'
    Move-Item $linked "$root\target"
    $null = New-Item -ItemType HardLink -Path $linked -Target "$root\target"
    $cases = @($cls,'wrong',$good,$app,$good.ToUpperInvariant(),$app,"$good`n",$app,"..\$good",$app,'')
    foreach ($id in $bad) { $cases += @($app,$id) }
    Run $probe $cases
    Assert (!(Test-Path "$dir\calls") -and !(Test-Path "$dir\*.pending")) 'invalid input rejected'
    $start = [datetime]::UtcNow
    Run $probe @($cls,$app,$good,$app,$good,$app,$next)
    Assert ([IO.File]::ReadAllText("$dir\calls") -ceq 'xx') 'single use and burst'
    foreach ($id in $good,$next) {
        Assert (!(Test-Path "$dir\$id.ticket") -and [IO.File]::GetLastWriteTimeUtc("$dir\$id.pending") -ge $start) 'click time'
    }
    Assert ([IO.File]::ReadAllText("$dir\$good.pending") -ceq 'a.b_C-d') 'pending bytes'
    $before = [IO.File]::GetLastWriteTimeUtc("$dir\$good.pending")
    $duplicate = Ticket 'a.b_C-d' 7200
    Run $probe @($cls,$app,$duplicate)
    Assert ([IO.File]::ReadAllText("$dir\calls") -ceq 'xx' -and [IO.File]::GetLastWriteTimeUtc("$dir\$good.pending") -eq $before) 'pending not replaced'
    $unknown = "$ck\LocalServer32\Extra"
    $null = New-Item $unknown
    Run $server $unregister 1
    Assert ((Test-Path $unknown) -and (Test-Path $ak)) 'unrecognized registry subtree preserved'
    Remove-Item -LiteralPath $unknown
    Run $server $unregister
    Run $server $unregister
    Assert (!(Test-Path $ak) -and !(Test-Path $ck)) 'unregistration'
} finally {
    foreach ($k in $ak,$ck) { if (Test-Path $k) { Remove-TestKey $k } }
    $running = @(Get-Process -Name desktop-activator -ErrorAction SilentlyContinue | Where-Object Path -EQ $server)
    $expired = $false
    foreach ($p in $running) { if (!$p.WaitForExit(12000)) { $expired = $true; $p.Kill(); $null = $p.WaitForExit(3000) } }
    Assert ((Resolve-Path -LiteralPath $root).Path -eq (Join-Path $temp "Activator Test $nonce")) 'temporary path'
    Remove-Item -LiteralPath $root -Recurse -Force
    Assert (!$expired -and !(Test-Path $root)) 'bounded cleanup'
}
Write-Output 'PASS: isolated HKCU, WinRT notifier (no Show), COM cold start, invalid input, replay, burst, cleanup'
