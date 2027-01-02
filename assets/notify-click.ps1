# SPDX-License-Identifier: GPL-3.0-or-later
# notify-click.ps1 - protocol forwarder for a `dsh-notify:` toast click.
#
# This script is the only code the Windows shell runs when a toast is clicked.
# It receives exactly one argument, the URI the shell was asked to open, and
# treats it as data: the scheme is checked, the target is restricted to a
# loopback activation endpoint, and the capability token is forwarded with a
# single HTTP POST. It never invokes another process and never writes the URI
# or the token to stdout, stderr, or a log file.
#
# Canonical URI shape (Windows stays out of the host port):
#
#   dsh-notify:http://127.0.0.1:<port>/dnotify/activate?t=<token>
#
# Any page can invoke this protocol with any loopback port, so the host also
# records the port it listens on in %LOCALAPPDATA%\dsh-desktop-notify\activate-port.
# The URI port must match that record; a missing or mismatched record fails
# closed. No environment override can change the receiving origin.
#
# A failure writes one fixed reason to stderr and exits 1: no dialog, no
# browser fallback, no retry. The host owns the click plan, including opening
# a deep link, so this script must not open anything itself.

$ErrorActionPreference = 'Stop'
$scheme = 'dsh-notify:'
# Keep these in step with the host's token (8 KiB), target wire (4096) and
# activation URL (8 KiB) budgets. The URI additionally carries the scheme and
# the /dnotify/activate path, hence the small allowance above 8192.
$maxUriLength = 8256
$maxTokenLength = 8192
$activatePath = '/dnotify/activate'

function Fail([string]$reason) {
  [Console]::Error.WriteLine('dsh-notify: ' + $reason)
  exit 1
}

try {
  if ($args.Count -ne 1) { Fail 'argument-count' }
  $raw = [string]$args[0]
  if ($raw.Length -eq 0 -or $raw.Length -gt $maxUriLength) { Fail 'uri-length' }
  # A legal URI cannot contain a control character; rejecting them also keeps
  # a hostile URI out of any future diagnostic line.
  if ($raw -match '[\x00-\x1F\x7F]') { Fail 'uri-control-char' }
  if (-not $raw.StartsWith($scheme, [System.StringComparison]::OrdinalIgnoreCase)) { Fail 'scheme' }

  $inner = $raw.Substring($scheme.Length)
  $parsed = $null
  if (-not [uri]::TryCreate($inner, [System.UriKind]::Absolute, [ref]$parsed)) { Fail 'target-uri' }
  if (-not $parsed.Scheme.Equals('http', [System.StringComparison]::OrdinalIgnoreCase)) { Fail 'target-scheme' }
  # The host only ever listens on loopback; a URL naming any other host is not
  # a valid target for this capability, even if it looks equivalent.
  if (-not $parsed.Host.Equals('127.0.0.1', [System.StringComparison]::Ordinal)) { Fail 'target-host' }
  if ($parsed.IsDefaultPort -or $parsed.Port -lt 1 -or $parsed.Port -gt 65535) { Fail 'target-port' }
  if ($parsed.AbsolutePath -ne $activatePath) { Fail 'target-path' }

  $query = $parsed.Query
  if ($query.Length -lt 3 -or -not $query.StartsWith('?t=', [System.StringComparison]::Ordinal)) {
    Fail 'target-query'
  }
  $token = $query.Substring(3)
  # The activation route accepts only the token; extra parameters would make
  # this forwarder disagree with the host's parsed request.
  if ($token.Contains('&')) { Fail 'target-query' }
  if ($token.Length -gt $maxTokenLength) { Fail 'target-token' }
  # New desktop actions carry only a short ticket. Old signed capabilities
  # retain their existing route while their original host is still listening.
  if ($token -cnotmatch '\A(?:ddnw1\.[0-9a-f]{32}|ddn1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\z') { Fail 'target-token' }

  $port = $parsed.Port
  $target = 'http://127.0.0.1:' + $port + $activatePath + '?t=' + $token
  # System.Uri normalizes alternate hosts, user info, dot segments and escapes.
  if (-not [string]::Equals($inner, $target, [StringComparison]::Ordinal)) { Fail 'target-uri' }
  $localAppData = [string]$env:LOCALAPPDATA
  if ($localAppData.Length -eq 0) { Fail 'target-port-unavailable' }
  $portFile = Join-Path $localAppData 'dsh-desktop-notify\activate-port'
  if (-not [IO.File]::Exists($portFile)) { Fail 'target-port-unavailable' }
  $file = [IO.File]::OpenRead($portFile)
  try {
    if ($file.Length -lt 1 -or $file.Length -gt 7) { Fail 'target-port-mismatch' }
    $reader = [IO.StreamReader]::new($file, [Text.Encoding]::ASCII, $false)
    try { $recorded = $reader.ReadToEnd() } finally { $reader.Dispose() }
  } finally { $file.Dispose() }
  if ($recorded -cnotmatch '\A[1-9][0-9]{0,4}(?:\r?\n)?\z' -or [int]$recorded -ne $port) {
    Fail 'target-port-mismatch'
  }

  try {
    $request = [System.Net.WebRequest]::Create($target)
    $request.Method = 'POST'
    $request.ContentType = 'application/json'
    # A token must not be sent through a system proxy, even one configured for
    # loopback-looking hosts.
    $request.Proxy = [System.Net.GlobalProxySelection]::GetEmptyWebProxy()
    $request.AllowAutoRedirect = $false
    # A slow window restore, protocol fallback and renderer wake share one POST.
    $request.Timeout = 20000
    $request.ReadWriteTimeout = 5000
    $body = [System.Text.Encoding]::UTF8.GetBytes('{}')
    $request.ContentLength = $body.Length
    $stream = $request.GetRequestStream()
    try {
      $stream.Write($body, 0, $body.Length)
    } finally {
      $stream.Close()
    }
    $response = $request.GetResponse()
    try {
      $status = [int]$response.StatusCode
    } finally {
      $response.Close()
    }
    if ($status -lt 200 -or $status -ge 300) { Fail 'request-failed' }
  } catch {
    # The exception message can contain the token-bearing URL; never print it.
    Fail 'request-failed'
  }
  exit 0
} catch {
  Fail 'unexpected'
}
