# start-tunnel.ps1 -- reverse SSH tunnel so the cloud can reach this machine's OP girl.
#
# Direction matters. The cloud does NOT expose a port to the internet; the cloud's
# own Flask process connects to 127.0.0.1:5099 on the cloud host, and this tunnel
# makes that loopback port land on OUR 127.0.0.1:5099 in Shanghai. So:
#
#     browser -> cloud nginx :443/qa/ -> cloud Flask :5077 -> 127.0.0.1:5099 (cloud)
#             -> ssh -R tunnel -> 127.0.0.1:5099 (this PC) -> local OP girl
#
# Nothing on the cloud is exposed: sshd binds the remote end to loopback only
# (GatewayPorts=no on the server), and our local app also binds to 127.0.0.1.
#
# ASCII only: PowerShell 5.1 reads BOM-less .ps1 as ANSI, non-ASCII would break.

param(
  [string]$Server = "root@121.196.215.246",
  [string]$Key = "C:\devtools\remote-deploy.pem",
  [int]$RemotePort = 5099,
  [int]$LocalPort = 5099,
  [string]$Python = "",
  [switch]$Stop,
  [switch]$Status
)

$ErrorActionPreference = "Continue"

$here = $PSScriptRoot
$Root = Split-Path -Parent (Split-Path -Parent $here)
$DataDir = Join-Path $Root ".local-opgirl"
$LogDir = Join-Path $DataDir "logs"
$PidFile = Join-Path $DataDir "tunnel.pid"
$OutLog = Join-Path $LogDir "tunnel.out.log"
$ErrLog = Join-Path $LogDir "tunnel.err.log"

if (-not (Test-Path $LogDir)) { New-Item -ItemType Directory -Force -Path $LogDir | Out-Null }

$SshExe = "C:\devtools\Git\usr\bin\ssh.exe"
if (-not (Test-Path $SshExe)) { $SshExe = "ssh.exe" }

function Get-TunnelProc {
  if (-not (Test-Path $PidFile)) { return $null }
  $raw = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  $id = 0
  if (-not [int]::TryParse($raw, [ref]$id)) { return $null }
  return (Get-Process -Id $id -ErrorAction SilentlyContinue)
}

if ($Stop) {
  $p = Get-TunnelProc
  if ($p) {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Write-Host ("tunnel stopped (pid " + $p.Id + ")")
  } else {
    Write-Host "tunnel not running"
  }
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  return
}

if ($Status) {
  $p = Get-TunnelProc
  if ($p) {
    Write-Host ("tunnel running, pid " + $p.Id)
  } else {
    Write-Host "tunnel not running"
  }
}

# already running?
$existing = Get-TunnelProc
if ($existing) {
  Write-Host ("already running, pid " + $existing.Id)
  return
}

if (-not (Test-Path $Key)) { throw ("key not found: " + $Key) }

# Duplicate-case proxy variables break Start-Process on Windows.
foreach ($v in @("HTTP_PROXY","http_proxy","HTTPS_PROXY","https_proxy","ALL_PROXY","all_proxy","NO_PROXY","no_proxy")) {
  Remove-Item ("Env:\" + $v) -ErrorAction SilentlyContinue
}

# -N: no command, just the tunnel. ExitOnForwardFailure makes ssh die loudly if the
# remote port is already taken, instead of sitting there forwarding nothing.
# ServerAlive* keeps a dead NAT mapping from going unnoticed for hours.
$sshArgs = @(
  "-i", $Key,
  "-o", "BatchMode=yes",
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "ExitOnForwardFailure=yes",
  "-o", "ServerAliveInterval=20",
  "-o", "ServerAliveCountMax=3",
  "-o", "TCPKeepAlive=yes",
  "-N",
  "-R", ("127.0.0.1:" + $RemotePort + ":127.0.0.1:" + $LocalPort),
  $Server
)

$proc = Start-Process -FilePath $SshExe -ArgumentList $sshArgs -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog
$proc.Id | Set-Content -Path $PidFile -Encoding ascii
Write-Host ("tunnel pid " + $proc.Id + " -> " + $Server + " 127.0.0.1:" + $RemotePort + " => 127.0.0.1:" + $LocalPort)

Start-Sleep -Seconds 3
if ($proc.HasExited) {
  Write-Host "FAILED: ssh exited immediately. last lines of tunnel.err.log:"
  Get-Content $ErrLog -Tail 20 -ErrorAction SilentlyContinue | Write-Host
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  throw "ssh tunnel failed to start"
}
Write-Host "tunnel OK (ssh still running)"
