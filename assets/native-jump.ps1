# SPDX-License-Identifier: GPL-3.0-or-later
# One private, inherited pipe. Only the host can supply commands and toast XML.
param([Parameter(Mandatory=$true)][string]$AppId)
$ErrorActionPreference = 'Stop'
$wpf = Join-Path ([Runtime.InteropServices.RuntimeEnvironment]::GetRuntimeDirectory()) 'WPF'
Add-Type -Path (Join-Path $PSScriptRoot 'native-jump.cs') -ReferencedAssemblies @(
    'System.dll', 'System.Core.dll', "$wpf\UIAutomationClient.dll",
    "$wpf\UIAutomationTypes.dll", "$wpf\WindowsBase.dll"
)
$type = [Windows.UI.Notifications.ToastNotification,Windows.UI.Notifications,ContentType=WindowsRuntime]
$handler = $type.GetEvent('Activated').EventHandlerType
$notifier = [Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]::CreateToastNotifier($AppId)
$live = @{}
function Remove-Listener([string]$id) {
    $entry = $live[$id]
    if ($entry) {
        $live.Remove($id)
        try { $entry[0].remove_Activated($entry[1]) }
        catch { } # An expired event source must not take down other live toasts.
    }
}
[Console]::WriteLine('ready')
while ($null -ne ($line = [Console]::ReadLine())) {
    $fields = $line.Split(' ')
    $id = $fields[1]
    if ($id -cnotmatch '^[a-f0-9]{32}$') { break }
    switch -CaseSensitive ($fields[0]) {
        'probe' {
            if ($fields[2] -cnotmatch '^(chrome|firefox)$') { throw 'Invalid browser' }
            if ([DdnJump]::Prepare($fields[2])) { [Console]::WriteLine("available $id") }
            else { [Console]::WriteLine("missing $id") }
        }
        'show' {
            if ($fields.Length -ne 6 -or $live.ContainsKey($id) -or $live.Count -ge 64 -or
                $fields[2] -cnotmatch '^(chrome|firefox)$' -or $fields[3] -cnotmatch '^ddn-[0-9a-f]{12}$' -or
                $fields[4] -cnotmatch '^[a-zA-Z0-9._:-]{0,64}$') { throw 'Invalid toast' }
            try {
                $doc = [Windows.Data.Xml.Dom.XmlDocument,Windows.Data.Xml.Dom.XmlDocument,ContentType=WindowsRuntime]::new()
                $doc.LoadXml([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($fields[5])))
                $msg = $type::new($doc)
                $msg.Group = $fields[3]
                if ($fields[4]) { $msg.Tag = $fields[4] }
                $cb = [DdnJump]::Bind($handler, $id, $fields[2])
                $live[$id] = @($msg, $msg.add_Activated($cb), $cb)
                $notifier.Show($msg)
            } catch {
                Remove-Listener $id
                [Console]::WriteLine("failed $id")
                continue
            }
            [Console]::WriteLine("shown $id")
        }
        'forget' {
            [DdnJump]::Cancel($id)
            Remove-Listener $id
        }
        'find' {
            if ($fields[2] -cnotmatch '^[0-9a-f]{32}$') { throw 'Invalid marker' }
            [DdnJump]::Find($id, $fields[2])
            Remove-Listener $id
        }
        'select' { [DdnJump]::Permit($id) }
        'cancel' { [DdnJump]::Cancel($id) }
        default { throw 'Invalid command' }
    }
}
