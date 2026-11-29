@echo off
setlocal
cd /d "%~dp0"
set "PORT=8767"
where python >nul 2>nul
if %errorlevel%==0 (
  start "" "http://127.0.0.1:%PORT%/"
  python -m http.server %PORT% --bind 127.0.0.1
  goto :eof
)
where py >nul 2>nul
if %errorlevel%==0 (
  start "" "http://127.0.0.1:%PORT%/"
  py -3 -m http.server %PORT% --bind 127.0.0.1
  goto :eof
)
echo Python was not found. Install Python 3, or open index.html directly.
pause
