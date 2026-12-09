#!/bin/sh
set -e

echo "=========================================="
echo "  OpenCode Writer UI - Dev Environment Setup"
echo "=========================================="
echo

echo "[1/7] Checking prerequisites..."

# Python
if command -v python3 >/dev/null 2>&1; then
  PYTHON=python3
elif command -v python >/dev/null 2>&1; then
  PYTHON=python
else
  echo "  [x] Python is NOT installed. Install it from: https://www.python.org/downloads/"
  exit 1
fi
echo "  [+] Python is installed: $("$PYTHON" -c 'import sys; print(sys.executable)')"

# Bun
if command -v bun >/dev/null 2>&1; then
  echo "  [+] Bun is installed"
else
  echo "  [x] Bun is NOT installed. Install it from: https://bun.sh"
  exit 1
fi

# pnpm 9.15.0 (repo packageManager pin; other majors change patch-hash layout).
# The install step below is npx-pinned, so a global pnpm is not required.
if command -v pnpm >/dev/null 2>&1; then
  echo "  [+] pnpm is installed: $(pnpm --version 2>/dev/null || echo unknown)"
else
  echo "  [.] pnpm not found - install step uses npx-pinned 9.15.0."
fi

# OpenCode (optional; start without a connection if not installed)
if command -v opencode >/dev/null 2>&1; then
  echo "  [+] OpenCode is installed"
else
  echo "  [.] OpenCode TUI is NOT installed - starting without an OpenCode connection."
  echo "      Set the binary path later under Settings -> OpenCode, then restart the server."
fi

# Git
if command -v git >/dev/null 2>&1; then
  echo "  [+] Git is installed"
else
  echo "  [x] Git is NOT installed. Install it from: https://git-scm.com"
  exit 1
fi

# Tesseract OCR (lightweight image OCR) — auto-install if missing
if [ -f "bin/tesseract/tesseract" ] || [ -f "bin/tesseract/tesseract.exe" ]; then
  echo "  [+] Tesseract bundled at bin/tesseract"
elif command -v tesseract >/dev/null 2>&1; then
  echo "  [+] Tesseract found in PATH"
else
  echo "  [.] Tesseract not found — auto-installing to bin/tesseract..."
  if node scripts/install-tesseract.js; then
    echo "  [+] Tesseract auto-installed"
  else
    echo "  [.] Tesseract auto-install skipped/failed — image OCR will be unavailable (run: npm run tesseract:install)"
  fi
fi

# Git LFS (needed to check out the vendored binaries from the repo)
if command -v git-lfs >/dev/null 2>&1 || git lfs version >/dev/null 2>&1; then
  echo "  [+] Git LFS is installed"
else
  echo "  [x] Git LFS is NOT installed. Install it from: https://git-lfs.com (then run: git lfs install && git lfs pull)"
  exit 1
fi
git lfs install >/dev/null 2>&1 || true

# Fresh clone/pull leaves LFS pointers until the objects are fetched.
if [ -f "bin/opencode.exe" ] && grep -aq "git-lfs.github.com/spec/v1" "bin/opencode.exe"; then
  echo "  [.] Vendored binaries are Git LFS pointers - running git lfs pull..."
  if ! git lfs pull; then
    echo "  [x] git lfs pull failed. Check the network and retry: git lfs install && git lfs pull"
    exit 1
  fi
fi
if [ -f "bin/opencode.exe" ] && grep -aq "git-lfs.github.com/spec/v1" "bin/opencode.exe"; then
  echo "  [x] Vendored binaries are still Git LFS pointers; run: git lfs install && git lfs pull"
  exit 1
fi

WORKSPACE_PATH="./workspace"

echo
echo "[2/7] Creating workspace directories..."
mkdir -p "$WORKSPACE_PATH/repos"
mkdir -p "$WORKSPACE_PATH/.config/opencode"

# Install the domain guide (AGENTS.md) into the workspace if missing
if [ -f "docs/agent-domain-guide.md" ] && [ ! -f "$WORKSPACE_PATH/AGENTS.md" ]; then
  cp docs/agent-domain-guide.md "$WORKSPACE_PATH/AGENTS.md"
  echo "  [+] Installed domain guide (docs/agent-domain-guide.md) as workspace/AGENTS.md"
else
  if [ -f "$WORKSPACE_PATH/AGENTS.md" ]; then
    echo "  [+] workspace/AGENTS.md already present"
  fi
fi

# Install the domain guide as a global rules file (applies to every session)
if [ -f "docs/agent-domain-guide.md" ] && [ ! -f "$WORKSPACE_PATH/.config/opencode/AGENTS.md" ]; then
  cp docs/agent-domain-guide.md "$WORKSPACE_PATH/.config/opencode/AGENTS.md"
  echo "  [+] Installed domain guide as global rules (workspace/.config/opencode/AGENTS.md)"
else
  if [ -f "$WORKSPACE_PATH/.config/opencode/AGENTS.md" ]; then
    echo "  [+] workspace/.config/opencode/AGENTS.md already present"
  fi
fi

echo
echo "[3/7] Installing dependencies (pnpm 9.15.0 --frozen-lockfile, NODE_ENV=development)..."
export NODE_ENV=development
npx --yes pnpm@9.15.0 install --frozen-lockfile
if [ ! -f "frontend/node_modules/yjs/package.json" ]; then
  echo "  [x] install incomplete: frontend/node_modules/yjs is missing (dev run will fail to resolve yjs)."
  exit 1
fi
echo "  [+] dependencies installed (yjs present)"

echo
echo "[4/7] Installing Python conversion dependencies..."
"$PYTHON" -m pip install -r backend/requirements.txt

echo
echo "[5/7] Creating environment file if missing..."
if [ ! -f ".env" ]; then
  cp .env.example .env
  echo "  [+] Created .env from .env.example"
else
  echo "  [+] .env already exists — backfilling missing defaults"
  grep -q "^GOMEMLIMIT=" .env 2>/dev/null || { echo "GOMEMLIMIT=2GiB" >> .env; echo "  [+] Backfilled GOMEMLIMIT=2GiB"; }
fi

echo
echo "[6/7] Verifying bun..."
bun --version >/dev/null 2>&1

echo
echo "[7/7] Verifying Playwright MCP (npx @playwright/mcp)..."
if npx --yes @playwright/mcp --help >/dev/null 2>&1; then
  echo "  [+] Playwright MCP ready"
else
  echo "  [.] Playwright MCP not yet cached — first run will auto-install via npx"
fi

echo
echo "=========================================="
echo "  Dev environment ready!"
echo "=========================================="
echo
echo "Available commands:"
echo "  npm run dev              Start both backend and frontend"
echo "  npm run dev:backend      Start backend only"
echo "  npm run dev:frontend     Start frontend only"
echo