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
# NOTE: this file is UTF-8 *with BOM* on purpose, unlike the other .ps1 scripts here.
# Those are ASCII-only because PowerShell 5.1 reads BOM-less files as ANSI. This one
# shows Chinese in message boxes, so it carries a BOM and Windows PowerShell 5.1
# decodes it correctly. If an editor ever strips the BOM the Chinese turns into
# mojibake -- keep the BOM.

param(
  [string]$Server = "root@121.196.215.246",
  [string]$Key = "C:\devtools\remote-deploy.pem",
  [int]$RemotePort = 5099,
  [int]$LocalPort = 5099,
  [string]$Python = "",
  [switch]$NoLocal,
  [switch]$Quiet,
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

# --- message boxes ---------------------------------------------------------
# The shortcut runs minimized, so Write-Host and a thrown exception are invisible:
# the window flashes and closes and it looks like the double-click did nothing.
# Every exit path therefore says something in a box. Icons: 16 error, 32 question,
# 48 warning, 64 information.
$Shell = New-Object -ComObject WScript.Shell

function Show-Note([string]$msg, [int]$seconds = 6) {
  if ($Quiet) { return }
  [void]$Shell.Popup($msg, $seconds, "OP girl - tunnel", 64)
}

function Show-Problem([string]$msg) {
  if ($Quiet) { return }
  [void]$Shell.Popup($msg, 0, "OP girl - tunnel", 48)
}

function Get-TunnelProc {
  if (-not (Test-Path $PidFile)) { return $null }
  $raw = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
  $id = 0
  if (-not [int]::TryParse($raw, [ref]$id)) { return $null }
  return (Get-Process -Id $id -ErrorAction SilentlyContinue)
}

function Test-Port([int]$port) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $c.BeginConnect("127.0.0.1", $port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(400)) { return $false }
    $c.EndConnect($iar)
    return $true
  } catch { return $false } finally { $c.Close() }
}

if ($Stop) {
  $p = Get-TunnelProc
  if ($p) {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    Write-Host ("tunnel stopped (pid " + $p.Id + ")")
    Show-Note ("隧道已关闭（pid " + $p.Id + "）")
  } else {
    Write-Host "tunnel not running"
    Show-Note "隧道本来就没在跑。"
  }
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  return
}

if ($Status) {
  $p = Get-TunnelProc
  if ($p) {
    Write-Host ("tunnel running, pid " + $p.Id)
    Show-Note ("隧道在跑，pid " + $p.Id)
  } else {
    Write-Host "tunnel not running"
    Show-Note "隧道没在跑。"
  }
  return
}

# already running?
$existing = Get-TunnelProc
if ($existing -and (Test-Port $LocalPort)) {
  Write-Host ("already running, pid " + $existing.Id)
  Show-Note ("隧道已经在跑了（pid " + $existing.Id + "）。`n云端 OP娘-pro 现在走这台电脑上的实例。")
  return
}
if ($existing) {
  # The tunnel process is alive but nothing is listening behind it. Rebuild the
  # whole chain below instead of telling the user to start the local instance by
  # hand -- this shortcut is supposed to be a single click.
  Write-Host ("stale tunnel pid " + $existing.Id + " with nothing on " + $LocalPort + " -> rebuilding")
  Stop-Process -Id $existing.Id -Force -ErrorAction SilentlyContinue
  Remove-Item $PidFile -ErrorAction SilentlyContinue
}

if (-not (Test-Path $Key)) {
  Write-Host ("key not found: " + $Key)
  Show-Problem ("找不到 SSH 私钥：" + $Key)
  exit 1
}

# Duplicate-case proxy variables break Start-Process on Windows.
foreach ($v in @("HTTP_PROXY","http_proxy","HTTPS_PROXY","https_proxy","ALL_PROXY","all_proxy","NO_PROXY","no_proxy")) {
  Remove-Item ("Env:" + $v) -ErrorAction SilentlyContinue
}

# --- the local instance has to be up, or the tunnel forwards into a closed door ---
# A tunnel alone gives the cloud a pipe to 127.0.0.1:5099 with nobody behind it, and
# the site then reports pro as asleep. Starting it here is what makes the single
# shortcut do the whole job.
if (-not (Test-Port $LocalPort)) {
  if ($NoLocal) {
    Show-Problem ("本机 " + $LocalPort + " 上没有 OP girl，但你传了 -NoLocal，所以只开隧道。")
  } else {
    # No popup here: a message box is modal, and putting one in the middle of the
    # launch made the whole thing sit there waiting for a click on a window that
    # the minimized shortcut does not even show. Only the final outcome pops up.
    Write-Host ("nothing on 127.0.0.1:" + $LocalPort + " -> starting the local instance first")
    $starter = Join-Path $here "start-local.ps1"
    $localArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $starter, "-NoSwitch", "-Port", "$LocalPort")
    if ($Python) { $localArgs += @("-Python", $Python) }
    $startOut = Join-Path $LogDir "launch-local.out.log"
    $startErr = Join-Path $LogDir "launch-local.err.log"
    # No -Wait here. -Wait waits for the child AND its descendants, and the
    # descendants are the python app + switcher that keep running by design, so
    # the shortcut would hang with a console window open forever.
    $null = Start-Process -FilePath "powershell.exe" -ArgumentList $localArgs -WindowStyle Hidden -RedirectStandardOutput $startOut -RedirectStandardError $startErr
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline -and -not (Test-Port $LocalPort)) { Start-Sleep -Milliseconds 500 }
    if (-not (Test-Port $LocalPort)) {
      Show-Problem ("本地 OP girl 没起来。日志：`n" + (Join-Path $LogDir "app.err.log") + "`n`n先双击 OP girl (local) 看看它报什么错。")
      exit 1
    }
    Write-Host ("local instance is up on " + $LocalPort)
  }
}

# --- remote port preflight -------------------------------------------------
# sshd does NOT reliably free the -R port when our ssh dies (sleep, wifi drop,
# Ctrl-C, kill). The port stays LISTEN on the cloud bound to a dead sshd, and the
# next ssh -R fails with "remote port forwarding failed for listen port 5099".
# That is what made the shortcut look like it did nothing: ssh exited at once, the
# minimized window closed, and no message appeared anywhere. So before binding, ask
# the cloud who holds the port and kill only that pid.
# Manual equivalent, for the record:
#     ssh root@121.196.215.246 "kill <sshd pid from: ss -lntp | grep 5099>"
# Note: "systemctl restart sshd" does NOT work on this host (Unit not found).
#
# $Dollar is [char]36: PowerShell would otherwise expand a literal $P inside the
# double-quoted string below, but the remote shell must do that expanding.
$Dollar = [char]36
$Q = [char]34

function Get-RemotePortHolder {
  $pat = $Q + ":" + $RemotePort + " " + $Q
  $inner = "P=" + $Dollar + "(ss -lntnp 2>/dev/null | grep -F " + $pat + " | grep -o 'pid=[0-9]*' | head -1 | cut -d= -f2); " +
           "if [ -n " + $Q + $Dollar + "P" + $Q + " ]; then kill " + $Dollar + "P 2>/dev/null && echo KILLED; sleep 1; fi; " +
           "ss -lntn 2>/dev/null | grep -q " + $pat + " && echo BUSY || echo FREE"
  $probeArgs = @(
    "-i", $Key,
    "-o", "BatchMode=yes",
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", "ConnectTimeout=10",
    $Server, $inner
  )
  $out = & $SshExe @probeArgs 2>&1 | Out-String
  return $out.Trim()
}

function Clear-RemotePort {
  for ($i = 1; $i -le 3; $i++) {
    $r = Get-RemotePortHolder
    Write-Host ("remote port check " + $i + ": " + $r)
    if ($r -match "FREE") { return $true }
    if ($r -match "Permission denied|Could not resolve|Connection refused|timed out|No route to host") { return $false }
    Start-Sleep -Milliseconds 700
  }
  return $false
}

if (-not (Clear-RemotePort)) {
  Write-Host ("WARN: could not free remote port " + $RemotePort + "; trying ssh anyway.")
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

# Two attempts: the preflight can race with an sshd still tearing the old forward
# down, so if the first bind fails on "listen port" specifically, clear once more
# and go again rather than making the user run the shortcut twice.
$proc = $null
$tail = ""
for ($attempt = 1; $attempt -le 2; $attempt++) {
  $proc = Start-Process -FilePath $SshExe -ArgumentList $sshArgs -WindowStyle Hidden -PassThru -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog
  $proc.Id | Set-Content -Path $PidFile -Encoding ascii
  Write-Host ("tunnel pid " + $proc.Id + " -> " + $Server + " 127.0.0.1:" + $RemotePort + " => 127.0.0.1:" + $LocalPort)

  Start-Sleep -Seconds 3
  if (-not $proc.HasExited) { break }

  $tail = (Get-Content $ErrLog -Tail 20 -ErrorAction SilentlyContinue | Out-String)
  Remove-Item $PidFile -ErrorAction SilentlyContinue
  if ($attempt -lt 2 -and ($tail -match "listen port")) {
    Write-Host "bind refused by the cloud (stale forward). clearing again, retrying once..."
    [void](Clear-RemotePort)
    continue
  }
  Write-Host "FAILED: ssh exited immediately. last lines of tunnel.err.log:"
  Write-Host $tail
  Show-Problem ("隧道没连上。ssh 说：`n`n" + $tail.Trim() + "`n`n完整日志：" + $ErrLog)
  exit 1
}
Write-Host "tunnel OK (ssh still running)"

# Confirm from the cloud side. ssh -N happily stays up even when the forward did
# not take, so "the process is alive" is not the same as "the path works".
$through = ""
try {
  $probe = & $SshExe -i $Key -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=10 $Server ("curl -s -m 5 -o /dev/null -w %{http_code} http://127.0.0.1:" + $RemotePort + "/health") 2>&1 | Out-String
  $through = $probe.Trim()
} catch { }
Write-Host ("cloud-side check: " + $through)

if ($through -notmatch "200") {
  Show-Problem ("隧道进程活着，但从云端访问 127.0.0.1:" + $RemotePort + " 返回 " + $through + "，说明没打通。`n`n再双击一次这个快捷方式；如果还是不行，看 " + $ErrLog)
  exit 1
}
Show-Note ("OP娘-pro 已接通。`n`n云端 https://www.opliterature.com/qa/ 上的 pro 现在走这台电脑；本机关机或断网会自动退回 flash。")
