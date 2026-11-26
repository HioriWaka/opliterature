# start-local.ps1 -- local-first OP girl (ai-qa-assistant) launcher. ASCII only on purpose:
# PowerShell 5.1 reads a BOM-less .ps1 as ANSI, so CJK text turns into mojibake / parse errors.
#
# What it does:
#   1. clears the 8 proxy env vars (duplicate-case keys break Start-Process on Windows)
#   2. starts the Flask app through serve_opgirl.py on 127.0.0.1:<Port>, APP_BASE=/qa
#   3. waits for /health to answer 200
#   4. starts switcher.py on 127.0.0.1:<SwitchPort>, serving http://127.0.0.1:<SwitchPort>/qa/
#      and falling back to https://www.opliterature.com/qa/ whenever the local app is down
#
# Usage:
#   powershell -ExecutionPolicy Bypass -File start-local.ps1
#   powershell -ExecutionPolicy Bypass -File start-local.ps1 -NoSwitch
#   powershell -ExecutionPolicy Bypass -File start-local.ps1 -Stop
param(
  [int]$Port = 5099,
  [int]$SwitchPort = 5080,
  [string]$Cloud = "https://www.opliterature.com",
  [string]$TrustUser = "",
  [string]$Python = "",
  [switch]$NoSwitch,
  [switch]$Open,
  [switch]$Stop
)

$ErrorActionPreference = "Stop"
$Q = [char]34   # double quote, built at runtime so this file stays easy to read

# repo root = ...\opliterature-deploy  (this file lives in proposals\local-opgirl-failover)
$here = $PSScriptRoot
$Root = Split-Path -Parent (Split-Path -Parent $here)
$AppDir = Join-Path $Root "opt\ai-qa-assistant"
$DataDir = Join-Path $Root ".local-opgirl"
$LogDir = Join-Path $DataDir "logs"
$PidApp = Join-Path $DataDir "app.pid"
$PidSw = Join-Path $DataDir "switcher.pid"
$ReadyFile = Join-Path $DataDir "app.ready"
$CookieFile = Join-Path $DataDir ".session-cookie"

function Clear-ProxyEnv {
  foreach ($v in @("HTTP_PROXY","http_proxy","HTTPS_PROXY","https_proxy","ALL_PROXY","all_proxy","NO_PROXY","no_proxy")) {
    Remove-Item ("Env:\" + $v) -ErrorAction SilentlyContinue
  }
}

function Test-Port([int]$p) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $iar = $c.BeginConnect("127.0.0.1", $p, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(400)) { return $false }
    $c.EndConnect($iar)
    return $true
  } catch { return $false } finally { $c.Close() }
}

function Wait-Http([string]$url, [int]$seconds) {
  $deadline = (Get-Date).AddSeconds($seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest -UseBasicParsing -Uri $url -TimeoutSec 3
      if ($r.StatusCode -eq 200) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 500
  }
  return $false
}

function Get-PythonPath {
  if ($Python -and (Test-Path $Python)) { return $Python }
  $c = Get-Command python -ErrorAction SilentlyContinue
  if ($c) { return $c.Source }
  foreach ($p in @(
      "C:\Users\hao'quan\AppData\Local\Programs\Python\Python312\python.exe",
      "C:\Python312\python.exe",
      "C:\Python311\python.exe")) {
    if (Test-Path $p) { return $p }
  }
  throw "python.exe not found; pass -Python <full path>"
}

function Qq([string]$s) { return ($Q + $s + $Q) }

Clear-ProxyEnv
New-Item -ItemType Directory -Force -Path $DataDir, $LogDir | Out-Null

if ($Stop) {
  foreach ($f in @($PidSw, $PidApp)) {
    if (Test-Path $f) {
      $theId = (Get-Content $f -Raw).Trim()
      if ($theId) {
        try { Stop-Process -Id ([int]$theId) -Force -ErrorAction Stop; Write-Host ("stopped pid " + $theId) }
        catch { Write-Host ("pid " + $theId + " not running") }
      }
      Remove-Item $f -Force -ErrorAction SilentlyContinue
    }
  }
  Remove-Item $ReadyFile -Force -ErrorAction SilentlyContinue
  Write-Host "local OP girl stopped."
  return
}

$py = Get-PythonPath

# Already running? The desktop shortcut is meant to be double-clicked repeatedly,
# so a second launch should just open the page instead of throwing.
if (Test-Port $Port) {
  $url = "http://127.0.0.1:" + $Port + "/"
  if (-not $NoSwitch -and (Test-Port $SwitchPort)) { $url = "http://127.0.0.1:" + $SwitchPort + "/qa/" }
  Write-Host "already running -> $url"
  if ($Open) { Start-Process $url }
  return
}
if (-not $NoSwitch -and (Test-Port $SwitchPort)) { throw ("port " + $SwitchPort + " already in use -- try -Stop first") }

# --- model credentials: copied once from the cloud box, kept out of git ---
# .local-opgirl\opgirl-cloud.env holds OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL
# and is read here so the local instance can actually answer (and read images).
# Never printed, never committed (.local-opgirl/ is in .gitignore).
$CloudEnv = Join-Path $DataDir "opgirl-cloud.env"
if (Test-Path $CloudEnv) {
  foreach ($line in (Get-Content $CloudEnv)) {
    if ($line -match '^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)$') {
      [Environment]::SetEnvironmentVariable($Matches[1], $Matches[2].Trim(), "Process")
    }
  }
  Write-Host "credentials loaded from opgirl-cloud.env"
} else {
  Write-Host "no opgirl-cloud.env -> local instance answers text only (no vision)"
}

# --- trusted local identity -------------------------------------------
# How it usually works: the browser sends its "session" cookie, the app asks the
# cloud /api/me who that is. That breaks twice on a local instance:
#   1. the cookie is host-only for www.opliterature.com, so 127.0.0.1 never sees it
#   2. when the cloud box is down there is nobody to ask at all
# Both are fatal for a local-first setup, so we cache the real username once and
# hand it to the app via LOCAL_TRUST_USER. The app binds 127.0.0.1 only, so this
# never widens anything: the ground truth (the cloud) is not consulted on your own
# machine, and the cloud instance does not set this variable at all.
$UserFile = Join-Path $DataDir "local-user.txt"
$trustUser = ""
if ($TrustUser) {
  $trustUser = $TrustUser
} elseif (Test-Path $UserFile) {
  $trustUser = [System.IO.File]::ReadAllText($UserFile).Trim().Trim([char]0xFEFF)
} elseif (Test-Path $CookieFile) {
  try {
    $rawCookie = (Get-Content $CookieFile -Raw).Trim()
    if ($rawCookie -match '^session=') { $rawCookie = $rawCookie.Substring(8).Trim() }
    $resp = Invoke-WebRequest -UseBasicParsing -Uri ($Cloud + "/api/me") -Headers @{ Cookie = ("session=" + $rawCookie) } -TimeoutSec 8
    $who = ($resp.Content | ConvertFrom-Json).username
    if ($who) {
      $trustUser = [string]$who
      $utf8 = New-Object System.Text.UTF8Encoding($false)
      [System.IO.File]::WriteAllText($UserFile, $trustUser, $utf8)
      Write-Host ("cached local user: " + $trustUser)
    }
  } catch {
    Write-Host "cloud unreachable while resolving the cookie -> falling back to the local name"
  }
}
if (-not $trustUser) {
  # Nothing to resolve from: still run. The local store is a separate file anyway,
  # so a neutral name costs nothing and keeps the local instance usable offline.
  $trustUser = "local"
  Write-Host "using local identity 'local' (override with -TrustUser <your-name>)"
}
$utf8b = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($UserFile, $trustUser, $utf8b)
$env:LOCAL_TRUST_USER = $trustUser
Write-Host ("local identity: " + $trustUser)

# --- env for the Flask app: all of these are read at import time ---
$env:HOST = "127.0.0.1"
$env:PORT = "$Port"
$env:APP_BASE = "/qa"
$env:MAIN_SITE = $Cloud
$env:AI_CTX_FILE = (Join-Path $DataDir "contexts.json")
$env:READER_DATA_PATH = (Join-Path $Root "opt\novel-reader\assets\novel-data.js")
$env:PYTHONUNBUFFERED = "1"
# --- context window: bigger here than in the cloud on purpose ---
# cloud runs 24 messages / 12000 chars because it is the fallback that must stay cheap;
# this machine is the primary, so allow a longer memory (still bounded -- every turn
# resends the whole history, so the prompt grows linearly with these numbers).
# measured (real key, 40k-char full-text system prompt): 80 turns -> 27.7k prompt
# tokens / 1.3s; 160 -> 37.0k / 1.3s; 320 -> 55.5k / 1.2s; 640 -> 92.7k / 4.3s.
# keep messages * msg_chars >= max_chars, otherwise the char budget fills up first
# and the message budget is dead weight (40*1500=60k was fine, 40*500 effective was not;
# 80*2000=160k >= 60k so both gates actually get used).
$env:AI_CTX_MAX_MESSAGES = "80"
$env:AI_CTX_MAX_CHARS = "60000"
$env:AI_CTX_MSG_CHARS = "2000"
# --- flash budget: keep it identical to the cloud (24 / 12000 / 1200) ---
# flash on this machine only answers when the cloud forwards to us, so the
# smaller it is the more surprising the truncation feels. Code default is
# 12 / 6000 / 900; be explicit so both hosts behave the same.
$env:AI_FLASH_MAX_MESSAGES = "24"
$env:AI_FLASH_MAX_CHARS = "12000"
$env:AI_FLASH_MSG_CHARS = "1200"
# --- service guard (breaker): pause answers, keep the page alive ---
# state files follow AI_CTX_FILE, i.e. they land in .local-opgirl/guard.*
$env:AI_GUARD_ENABLED = "1"
# --- answer mode: pro (vision + big context) here, flash in the cloud ---
# the mode can still be switched in the UI; this is only the first-run default.
$env:AI_DEFAULT_MODE = "pro"
# cover index: which local covers to look at, and where the descriptions are cached
$env:AI_COVERS_DIR = (Join-Path $Root "opt\novel-reader\assets\covers")
$env:AI_COVER_INDEX_FILE = (Join-Path $DataDir "cover-index.json")
# --- multimodal: images live next to the context file, never inside it ---
$env:AI_IMAGE_DIR = (Join-Path $DataDir "images")
$env:AI_IMAGE_PER_MSG = "2"
$env:AI_IMAGE_MAX_BYTES = "4194304"
$env:AI_IMAGE_TTL_HOURS = "48"
# 4MB image + multipart overhead; the cloud nginx allows 50m so this is the only limit
$env:MAX_BODY_BYTES = "6291456"
# --- pro backend role ---
# the cloud forwards every "pro" request here, and it has already verified who the
# user is (it sits next to the main site). it passes that name in this header.
# trusting it is safe ONLY because this port is bound to 127.0.0.1 and reached
# through an SSH tunnel -- never expose 5099 to the internet.
$env:AI_PROXY_TRUST_HEADER = "X-Opgirl-User"
# this instance does not need a chat window: it is the pro backend + a small
# admin console. the chat UI is served by the cloud.
$env:LOCAL_CONSOLE = "1"

$serve = Join-Path $here "serve_opgirl.py"
$appOut = Join-Path $LogDir "app.out.log"
$appErr = Join-Path $LogDir "app.err.log"

$appArgs = (Qq $serve) + " --host 127.0.0.1 --port " + $Port + " --app-dir " + (Qq $AppDir) + " --ready-file " + (Qq $ReadyFile)
$proc = Start-Process -FilePath $py -ArgumentList $appArgs -WorkingDirectory $AppDir -WindowStyle Hidden -PassThru -RedirectStandardOutput $appOut -RedirectStandardError $appErr
$proc.Id | Set-Content -Path $PidApp -Encoding ascii
Write-Host ("app started, pid " + $proc.Id + " ... waiting for /health")

if (-not (Wait-Http ("http://127.0.0.1:" + $Port + "/health") 40)) {
  Write-Host "FAILED: /health did not answer 200. last lines of app.err.log:"
  Get-Content $appErr -Tail 20 -ErrorAction SilentlyContinue | Write-Host
  try { Stop-Process -Id $proc.Id -Force } catch { }
  throw "local app failed to start"
}
Write-Host ("app OK -> http://127.0.0.1:" + $Port + "/health")

if ($NoSwitch) {
  Write-Host "no switcher (-NoSwitch). open the app WITHOUT the /qa prefix:"
  Write-Host ("  http://127.0.0.1:" + $Port + "/")
  if ($Open) { Start-Process ("http://127.0.0.1:" + $Port + "/") }
  return
}

$sw = Join-Path $here "switcher.py"
$swOut = Join-Path $LogDir "switcher.out.log"
$swErr = Join-Path $LogDir "switcher.err.log"

$swArgs = (Qq $sw) + " --listen-port " + $SwitchPort + " --local http://127.0.0.1:" + $Port + " --cloud " + $Cloud + " --cookie-file " + (Qq $CookieFile)
$sproc = Start-Process -FilePath $py -ArgumentList $swArgs -WorkingDirectory $Root -WindowStyle Hidden -PassThru -RedirectStandardOutput $swOut -RedirectStandardError $swErr
$sproc.Id | Set-Content -Path $PidSw -Encoding ascii

$base = "http://127.0.0.1:" + $SwitchPort
if (-not (Wait-Http ($base + "/__switch/status") 20)) {
  Write-Host "FAILED: switcher did not start. last lines of switcher.err.log:"
  Get-Content $swErr -Tail 20 -ErrorAction SilentlyContinue | Write-Host
  try { Stop-Process -Id $sproc.Id -Force } catch { }
  throw "switcher failed to start"
}

Write-Host ""
Write-Host "READY ------------------------------------------------------------"
Write-Host ("  console: " + $base + "/qa/        (local admin panel, not a chat window)")
Write-Host ("  app:     http://127.0.0.1:" + $Port + "/   (direct, no /qa prefix)")
Write-Host ("  status:  " + $base + "/__switch/status")
Write-Host ("  logs:    " + $LogDir)
Write-Host ("  stop:    powershell -ExecutionPolicy Bypass -File " + (Qq $PSCommandPath) + " -Stop")
Write-Host "  chat with OP girl at https://www.opliterature.com/qa/ (pro routes back here)"
Write-Host "-----------------------------------------------------------------"
if ($Open) { Start-Process ($base + "/qa/") }
