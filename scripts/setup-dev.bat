@echo off
setlocal enabledelayedexpansion

set "WORKSPACE_PATH=.\workspace"
set "ENV_FILE=.env"

echo ==========================================
echo  OpenCode WebUI - Dev Environment Setup
echo ==========================================
echo.
echo [1/7] Checking prerequisites...

REM Python
where python >nul 2>nul
if %errorlevel%==0 (
  python -c "import sys;print^(sys.executable^)" > "%TEMP%\opencode-python-path.txt" 2>nul
  set /p PYTHON_REAL=<"%TEMP%\opencode-python-path.txt"
  echo "%PYTHON_REAL%" | findstr /i "WindowsApps" >nul
  if not errorlevel 1 (
    echo   [x] Python resolves to the Microsoft Store stub (WindowsApps^).
    echo       Install a real Python from https://www.python.org/downloads/
    echo       and check "Add python.exe to PATH", then re-run this script.
    exit /b 1
  )
  echo   [+] Python is installed: %PYTHON_REAL%
) else (
  echo   [x] Python is NOT installed.
  echo       Install it from: https://www.python.org/downloads/
  echo       and check "Add python.exe to PATH", then re-run this script.
  exit /b 1
)

REM Bun (optional since dev backend runs on node; only needed for dev:bun fallback)
where bun >nul 2>nul
if %errorlevel%==0 (
  echo   [+] Bun is installed
) else (
  echo   [.] Bun not found - skipping. Node dev does not need it.
  echo       Only required for dev:bun fallback. Install from https://bun.sh if needed.
)

REM pnpm 9.15.0 (repo packageManager pin; other majors change patch-hash layout).
REM The install step below is npx-pinned, so a global pnpm is not required.
set "PNPM_VER="
for /f "tokens=*" %%v in ('pnpm --version 2^>nul') do set "PNPM_VER=%%v"
if defined PNPM_VER (
  echo   [+] pnpm is installed: %PNPM_VER%
  if not "%PNPM_VER:~0,2%"=="9." echo   [.] WARNING: repo requires pnpm 9.x - install step uses npx-pinned 9.15.0.
) else (
  echo   [.] pnpm not found - install step uses npx-pinned 9.15.0, no global install needed.
)

REM OpenCode (optional)
if defined OPENCODE_BIN (
  if exist "%OPENCODE_BIN%" (
    echo   [+] OpenCode executable found via OPENCODE_BIN: %OPENCODE_BIN%
    goto :opencode_ok
  )
)
where opencode >nul 2>nul
if %errorlevel%==0 (
  echo   [+] OpenCode is installed
  goto :opencode_ok
)
if exist "bin\opencode.exe" (
  echo   [+] OpenCode executable found at .\bin\opencode.exe
  goto :opencode_ok
)
echo   [.] OpenCode executable not found - starting without an OpenCode connection.
echo       Set the binary path later under Settings (OpenCode tab), then restart the server.
:opencode_ok

REM Git
where git >nul 2>nul
if %errorlevel%==0 (
  echo   [+] Git is installed
) else (
  echo   [x] Git is NOT installed.
  echo       Install it from: https://git-scm.com
  exit /b 1
)

REM Tesseract OCR (lightweight, for image OCR with boxes) — auto-install if missing
if exist "bin\tesseract\tesseract.exe" (
  echo   [+] Tesseract bundled at .\bin\tesseract\tesseract.exe
  goto :tess_done
)
where tesseract >nul 2>nul
if %errorlevel%==0 (
  echo   [+] Tesseract found in PATH
  goto :tess_done
)
echo   [.] Tesseract not found — auto-installing to bin\tesseract (1회, offline면 vendor/tesseract 필요)...
call node scripts\install-tesseract.js
if exist "bin\tesseract\tesseract.exe" (
  echo   [+] Tesseract auto-installed
) else (
  echo   [.] Tesseract auto-install skipped/failed — image OCR will be unavailable.
  echo       Run manually: npm run tesseract:install
)
:tess_done

REM Git LFS (needed to check out the vendored bin/opencode.exe and bin/agent-browser from the repo)
where git-lfs >nul 2>nul
if %errorlevel%==0 goto :lfs_ok
git lfs version >nul 2>nul
if %errorlevel%==0 goto :lfs_ok
echo   [x] Git LFS is NOT installed.
echo       Install it from: https://git-lfs.com
echo       Then run: git lfs install ^&^& git lfs pull
exit /b 1
:lfs_ok
echo   [+] Git LFS is installed
git lfs install >nul 2>nul

REM Fresh clone/pull leaves LFS pointers until the objects are fetched.
if exist "bin\opencode.exe" (
  findstr /m "git-lfs.github.com/spec/v1" "bin\opencode.exe" >nul 2>nul
  if not errorlevel 1 (
    echo   [.] Vendored binaries are Git LFS pointers - running git lfs pull...
    git lfs pull
    if errorlevel 1 (
      echo   [x] git lfs pull failed. Check the network and retry:
      echo       git lfs install ^&^& git lfs pull
      exit /b 1
    )
  )
)

REM Verify the vendored binaries are real files, not LFS pointers left by a clone without git lfs pull
if exist "bin\opencode.exe" (
  findstr /m "git-lfs.github.com/spec/v1" "bin\opencode.exe" >nul 2>nul
  if not errorlevel 1 (
    echo   [x] Vendored binaries are still Git LFS pointers; run: git lfs install ^&^& git lfs pull
    exit /b 1
  )
)

echo.
echo [2/7] Creating workspace directories...
if not exist "%WORKSPACE_PATH%\repos" mkdir "%WORKSPACE_PATH%\repos"
if not exist "%WORKSPACE_PATH%\.config\opencode" mkdir "%WORKSPACE_PATH%\.config\opencode"

REM Install the domain guide (AGENTS.md) into the workspace if missing
if not exist "%WORKSPACE_PATH%\AGENTS.md" goto :agent_guide_missing
echo   [+] workspace\AGENTS.md already present
goto :agent_guide_done
:agent_guide_missing
if not exist "docs\agent-domain-guide.md" goto :agent_guide_none
copy "docs\agent-domain-guide.md" "%WORKSPACE_PATH%\AGENTS.md" >nul
echo   [+] Installed domain guide as workspace\AGENTS.md
goto :agent_guide_done
:agent_guide_none
echo   [.] Domain guide not found (docs\agent-domain-guide.md) - continuing.
:agent_guide_done

REM Install the domain guide as a global rules file (applies to every session)
if not exist "%WORKSPACE_PATH%\.config\opencode\AGENTS.md" goto :global_agent_missing
echo   [+] workspace\.config\opencode\AGENTS.md already present
goto :global_agent_done
:global_agent_missing
if not exist "docs\agent-domain-guide.md" goto :global_agent_none
copy "docs\agent-domain-guide.md" "%WORKSPACE_PATH%\.config\opencode\AGENTS.md" >nul
echo   [+] Installed domain guide as global rules (workspace\.config\opencode\AGENTS.md)
goto :global_agent_done
:global_agent_none
echo   [.] Domain guide not found (docs\agent-domain-guide.md) - continuing.
:global_agent_done

echo.
echo [3/7] Installing dependencies (pnpm 9.15.0 --frozen-lockfile, NODE_ENV=development)...
set "NODE_ENV=development"
call npx --yes pnpm@9.15.0 install --frozen-lockfile
if %errorlevel% neq 0 (
  echo   [x] pnpm install failed.
  exit /b 1
)
if not exist "frontend\node_modules\yjs\package.json" (
  echo   [x] install incomplete: frontend\node_modules\yjs is missing - dev run will fail to resolve yjs.
  echo       Re-run this script. If it persists, delete node_modules and frontend\node_modules, then re-run.
  exit /b 1
)
echo   [+] dependencies installed (yjs present)

echo.
echo [4/7] Installing Python conversion dependencies...
python -m pip install -r backend\requirements.txt
if %errorlevel% neq 0 (
  echo   [x] pip install failed. Run it manually:
  echo       python -m pip install -r backend\requirements.txt
  exit /b 1
)

echo.
echo [5/7] Creating environment file if missing...
if not exist "%ENV_FILE%" (
  copy .env.example ".env" >nul
  echo   [+] Created .env from .env.example
) else (
  echo   [+] .env already exists — backfilling missing defaults
  findstr /r "^GOMEMLIMIT=" "%ENV_FILE%" >nul 2>nul || (
    echo GOMEMLIMIT=2GiB>>"%ENV_FILE%"
    echo   [+] Backfilled GOMEMLIMIT=2GiB
  )
)

echo.
echo [6/7] Verifying runtime...
call node --version >nul 2>nul
if %errorlevel% neq 0 (
  echo   [x] node --version failed.
  exit /b 1
)
call bun --version >nul 2>nul
if %errorlevel% neq 0 (
  echo   [.] bun check skipped - not installed. Node dev does not need it.
)

echo.
echo [7/7] Verifying Playwright MCP (npx @playwright/mcp)...
where npx >nul 2>nul && npx --yes @playwright/mcp --help >nul 2>nul
if %errorlevel% neq 0 (
  echo   [.] Playwright MCP not yet cached — first run will auto-install via npx
) else (
  echo   [+] Playwright MCP ready
)

echo.
echo ==========================================
echo   Dev environment ready!
echo ==========================================
echo.
echo Available commands:
echo   npm run dev              Start both backend and frontend
echo   npm run dev:backend      Start backend only
echo   npm run dev:frontend     Start frontend only
echo.
exit /b 0