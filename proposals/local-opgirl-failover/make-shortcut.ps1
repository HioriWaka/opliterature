# make-shortcut.ps1 -- put an "OP girl (local)" launcher on the Desktop.
# ASCII only: PowerShell 5.1 reads BOM-less .ps1 files as ANSI.
param(
  [int]$Port = 5099,
  [int]$SwitchPort = 5080,
  [string]$Desktop = ""
)
$ErrorActionPreference = "Stop"

$here = $PSScriptRoot
$Root = Split-Path -Parent (Split-Path -Parent $here)
$start = Join-Path $here "start-local.ps1"
if (-not (Test-Path $start)) { throw "start-local.ps1 not found next to this script" }

if (-not $Desktop) { $Desktop = [Environment]::GetFolderPath("Desktop") }
if (-not (Test-Path $Desktop)) { throw ("desktop folder not found: " + $Desktop) }

$lnkPath = Join-Path $Desktop "OP girl (local).lnk"
$target  = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
$args    = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File " + [char]34 + $start + [char]34 +
           " -Port " + $Port + " -SwitchPort " + $SwitchPort + " -Open"

$sh = New-Object -ComObject WScript.Shell
$lnk = $sh.CreateShortcut($lnkPath)
$lnk.TargetPath       = $target
$lnk.Arguments        = $args
$lnk.WorkingDirectory = $Root
$lnk.WindowStyle      = 7            # 7 = minimized, so only the browser shows
$lnk.Description      = "Start the local OP girl and open http://127.0.0.1:$SwitchPort/qa/"

$ico = Join-Path $here "opgirl.ico"
if (Test-Path $ico) { $lnk.IconLocation = $ico }
$lnk.Save()

# A second shortcut that just stops both processes.
$stopPath = Join-Path $Desktop "OP girl (local) - stop.lnk"
$s2 = $sh.CreateShortcut($stopPath)
$s2.TargetPath       = $target
$s2.Arguments        = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Minimized -File " + [char]34 + $start + [char]34 + " -Stop"
$s2.WorkingDirectory = $Root
$s2.WindowStyle      = 7
$s2.Description      = "Stop the local OP girl and the switcher"
if (Test-Path $ico) { $s2.IconLocation = $ico }
$s2.Save()

Write-Host ("created: " + $lnkPath)
Write-Host ("created: " + $stopPath)
