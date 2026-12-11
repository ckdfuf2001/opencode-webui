@echo off
setlocal
cd /d "%~dp0\.."

if not exist "logs" mkdir logs

REM .env 의 PORT/OPENCODE_SERVER_PORT/HOST 를 자식 프로세스에 명시적으로 넘긴다.
REM 이 스크립트를 띄운 셸에 환경변수 PORT 가 남아 있으면(다른 설치본, 시스템 전역
REM 5002 등) vite/백엔드가 그 값을 우선해 엉뚱한 백엔드·opencode 에 붙는다.
REM 증상: UI 가 다른 인스턴스 데이터를 보여주고 설정 저장/삭제가 안 먹힌다.
for /f "usebackq tokens=1,* delims==" %%a in (".env") do (
  if /i "%%a"=="PORT" set "PORT=%%b"
  if /i "%%a"=="HOST" set "HOST=%%b"
  if /i "%%a"=="OPENCODE_SERVER_PORT" set "OPENCODE_SERVER_PORT=%%b"
  if /i "%%a"=="OPENCODE_HOST" set "OPENCODE_HOST=%%b"
)
echo [DEV START] resolved from .env - PORT=%PORT% OPENCODE_SERVER_PORT=%OPENCODE_SERVER_PORT%

echo [DEV START] launching pnpm dev (backend + frontend)...
where pnpm >nul 2>&1
if %errorlevel% neq 0 (
  echo [DEV START] ERROR: pnpm not found in PATH
  exit /b 1
)
where bun >nul 2>&1
if %errorlevel% neq 0 (
  echo [DEV START] WARN: bun not found - backend may not start
)

REM kill any previous dev instance first to avoid port conflicts
call "%~dp0stop_dev.bat" >nul 2>&1

echo [DEV START] starting pnpm dev ^> logs\dev.log ^(also logs\dev.err.log^)
REM Use cmd /c with proper redirection so concurrently/bun/vite output is fully captured to logs
REM < NUL gives the hidden process EOF on stdin so pnpm's occasional confirm
REM prompt (e.g. reinstall question) resolves with the default instead of
REM hanging forever on a hidden console that can never receive a keypress.
powershell -NoProfile -Command "$cmd = 'pnpm dev < NUL 1^> logs\dev.log 2^> logs\dev.err.log'; $p = Start-Process -FilePath 'cmd.exe' -ArgumentList @('/c', $cmd) -WorkingDirectory (Get-Location).Path -WindowStyle Hidden -PassThru; $p.Id | Out-File -Encoding ascii logs\dev.pid; Write-Host ('[DEV START] pid ' + $p.Id + ' (cmd /c pnpm dev)')"
REM Also ensure logs are flushed and contain output
powershell -NoProfile -Command "Start-Sleep -Milliseconds 500; if (Test-Path 'logs\dev.log') { Write-Host ('[DEV START] log size ' + (Get-Item 'logs\dev.log').Length + ' bytes') }"

REM wait and check health (30s) on the .env PORT only.
REM 5002 is NOT a fallback: a portable/second instance on 5002 would be reported
REM as "healthy" while this dev backend is still dead (missing deps, port conflict).
if not defined PORT set "PORT=5001"
set "HEALTH_WAIT=0"
:wait_health
timeout /t 1 /nobreak >nul
curl -sf -m 3 "http://127.0.0.1:%PORT%/api/health" >nul 2>&1
if errorlevel 1 goto :wait_health_retry
echo [DEV START] backend healthy - http://127.0.0.1:%PORT%
set "FRONT_WAIT=0"
:wait_frontend
curl -sf -m 2 "http://127.0.0.1:5173/" >nul 2>&1
if errorlevel 1 goto :frontend_retry
goto :frontend_ok
:frontend_retry
set /a FRONT_WAIT+=1
if %FRONT_WAIT% GEQ 30 goto :frontend_not_ready
timeout /t 1 /nobreak >nul
goto :wait_frontend
:frontend_ok
echo [DEV START] frontend ready - http://127.0.0.1:5173
goto :health_ok
:frontend_not_ready
echo [DEV START] frontend (5173) not ready yet - check logs\dev.log
:health_ok
echo [DEV START] ports: webui=http://127.0.0.1:%PORT% frontend=http://127.0.0.1:5173 >> "logs\dev.log"
echo [DEV START] ports: webui http://127.0.0.1:%PORT% / frontend http://127.0.0.1:5173
echo [DEV START] logs: logs\dev.log / logs\dev.err.log / pid logs\dev.pid
exit /b 0
:wait_health_retry
set /a HEALTH_WAIT+=1
if %HEALTH_WAIT% LSS 30 goto :wait_health
echo [DEV START] backend NOT healthy on http://127.0.0.1:%PORT% - check logs\dev.log
echo [DEV START] NOTE: http://127.0.0.1:5002 may be another running instance (portable), not this dev server.
if exist "logs\dev.pid" type "logs\dev.pid"
endlocal
