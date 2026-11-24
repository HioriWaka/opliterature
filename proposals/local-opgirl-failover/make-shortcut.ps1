# make-shortcut.ps1 -- put the OP girl launchers on the Desktop.
# ASCII only: PowerShell 5.1 reads BOM-less .ps1 files as ANSI.
#
# v2 creates four shortcuts:
#   OP girl (local)          start the local instance + gateway, open 127.0.0.1:5080/qa/
#   OP girl (local) - stop   stop it
#   OP girl (tunnel)         open the reverse SSH tunnel (needed for pro on the cloud site)
#   OP girl (tunnel) - stop  close the tunnel
param(
  [int]$Port = 5099,
  [int]$SwitchPort = 5080,
  [string]$Desktop = ""
)
$ErrorActionPreference = "Stop"

$here = $PSScriptRoot
$Root = Split-Path -Parent (Split-Path -Parent $here)
$start = Join-Path $here "start-local.ps1"
$tunnel = Join-Path $here "start-tunnel.ps1"
if (-not (Test-Path $start)) { throw "start-local.ps1 not found next to this script" }
if (-not (Test-Path $tunnel)) { throw "start-tunnel.ps1 not found next to this script" }

if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath("Desktop") }
if (-not (Test-Path $Desktop)) { throw ("desktop folder not found: " + $Desktop) }

$Q = [char]34
$target = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$ico = Join-Path $here "opgirl.ico"
$sh = New-Object -ComObject WScript.Shell

function New-Lnk([string]$name, [string]$script, [string]$extra, [string]$desc) {
  $p = Join-Path $Desktop $name
  $a = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File " + $Q + $script + $Q + $extra
  $l = $sh.CreateShortcut($p)
  $l.TargetPath       = $target
  $l.Arguments        = $a
  $l.WorkingDirectory = $Root
  $l.WindowStyle      = 7
  $l.Description      = $desc
  if (Test-Path $ico) { $l.IconLocation = $ico }
  $l.Save()
  Write-Host ("created: " + $p)
}

# Local instance + local gateway (v1 behaviour, usable with no tunnel at all).
New-Lnk "OP girl (local).lnk" $start (" -Port " + $Port + " -SwitchPort " + $SwitchPort + " -Open") ("Start the local OP girl and open http://127.0.0.1:" + $SwitchPort + "/qa/")
New-Lnk "OP girl (local) - stop.lnk" $start " -Stop" "Stop the local OP girl and the switcher"

# Reverse SSH tunnel: makes the cloud site's OP girl-pro point at this PC.
New-Lnk "OP girl (tunnel).lnk" $tunnel "" "Open the reverse SSH tunnel so the cloud site can reach this PC's OP girl"
New-Lnk "OP girl (tunnel) - stop.lnk" $tunnel " -Stop" "Close the reverse SSH tunnel"
