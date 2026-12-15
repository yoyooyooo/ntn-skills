#!/usr/bin/env bash
set -euo pipefail

REPO_URL="${NTN_SKILLS_REPO:-https://github.com/yoyooyooo/ntn-skills.git}"
REF="${NTN_SKILLS_REF:-}"
EXPLICIT_REF=0
[ -n "$REF" ] && EXPLICIT_REF=1
XDG_DATA="${XDG_DATA_HOME:-$HOME/.local/share}"
HOME_DIR="${NTN_SKILLS_HOME:-$XDG_DATA/ntn-skills}"
RELEASE_DIR="$HOME_DIR/release"
BIN_DIR="$HOME_DIR/bin"
USER_BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
WITH_PI=0
INSTALL_BUN=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --with-pi)
      WITH_PI=1
      ;;
    --install-bun)
      INSTALL_BUN=1
      ;;
    --ref)
      shift
      REF="${1:-main}"
      EXPLICIT_REF=1
      ;;
    --repo)
      shift
      REPO_URL="${1:-$REPO_URL}"
      ;;
    -h|--help)
      cat <<'USAGE'
Usage: install.sh [--with-pi] [--install-bun] [--ref <branch|tag>] [--repo <git-url>]

Installs or upgrades ntn-skills cleanly into ~/.local/share/ntn-skills/release
and links ~/.local/bin/ntn-skills.
USAGE
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
  shift
done

export PATH="$HOME/.bun/bin:$USER_BIN_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

if ! command -v git >/dev/null 2>&1; then
  echo "[ntn-skills] Error: git is required but not found in PATH." >&2
  exit 1
fi

if ! command -v bun >/dev/null 2>&1; then
  if [ "$INSTALL_BUN" = "1" ]; then
    echo "[ntn-skills] Installing Bun..."
    curl -fsSL https://bun.sh/install | bash
    export PATH="$HOME/.bun/bin:$PATH"
  else
    echo "[ntn-skills] Error: Bun (>= 1.2) is required but not found in PATH." >&2
    echo "Install Bun first (https://bun.sh) or re-run with --install-bun." >&2
    exit 1
  fi
fi

BUN_BIN="$(command -v bun)"
mkdir -p "$HOME_DIR" "$BIN_DIR" "$USER_BIN_DIR"

if [ "$EXPLICIT_REF" = "0" ]; then
  LATEST_TAG="$(GIT_TERMINAL_PROMPT=0 git ls-remote --tags --refs "$REPO_URL" 'v[0-9]*.[0-9]*.[0-9]*' 2>/dev/null \
    | awk '{sub("refs/tags/","",$2); if ($2 ~ /^v[0-9]+\.[0-9]+\.[0-9]+$/) print $2}' \
    | sort -t. -k1,1V -k2,2n -k3,3n \
    | tail -n 1 || true)"
  if [ -n "$LATEST_TAG" ]; then
    REF="$LATEST_TAG"
  else
    REF="main"
  fi
fi

if [ -d "$RELEASE_DIR/.git" ]; then
  echo "[ntn-skills] Updating existing installation in $RELEASE_DIR ($REF)..."
  git -C "$RELEASE_DIR" remote set-url origin "$REPO_URL" </dev/null
  git -C "$RELEASE_DIR" fetch -q --depth 1 origin "$REF" </dev/null
  git -C "$RELEASE_DIR" checkout -q -f FETCH_HEAD </dev/null
  git -C "$RELEASE_DIR" gc --quiet --prune=now </dev/null >/dev/null 2>&1 || true
elif [ -e "$RELEASE_DIR" ]; then
  echo "[ntn-skills] Error: $RELEASE_DIR exists but is not a git repository." >&2
  echo "Move it aside first (e.g., to Trash) and re-run install.sh." >&2
  exit 1
else
  echo "[ntn-skills] Installing $REPO_URL ($REF) into $RELEASE_DIR..."
  mkdir -p "$RELEASE_DIR"
  git -C "$RELEASE_DIR" init -q </dev/null
  git -C "$RELEASE_DIR" remote add origin "$REPO_URL" </dev/null
  git -C "$RELEASE_DIR" fetch -q --depth 1 origin "$REF" </dev/null
  git -C "$RELEASE_DIR" checkout -q FETCH_HEAD </dev/null
  git -C "$RELEASE_DIR" gc --quiet --prune=now </dev/null >/dev/null 2>&1 || true
fi

LOCK_FILE="$RELEASE_DIR/bun.lock"
LOCK_STAMP="$RELEASE_DIR/.bun-lock.sha256"
if command -v shasum >/dev/null 2>&1; then
  CUR_SHA="$(shasum -a 256 "$LOCK_FILE" | awk '{print $1}')"
else
  CUR_SHA="$(sha256sum "$LOCK_FILE" | awk '{print $1}')"
fi
PREV_SHA=""
if [ -f "$LOCK_STAMP" ]; then
  PREV_SHA="$(cat "$LOCK_STAMP" 2>/dev/null || true)"
fi

NEED_INSTALL=0
if [ ! -d "$RELEASE_DIR/node_modules" ] || [ "$CUR_SHA" != "$PREV_SHA" ]; then
  NEED_INSTALL=1
elif [ -e "$RELEASE_DIR/node_modules/typescript" ] || [ -e "$RELEASE_DIR/node_modules/@biomejs" ]; then
  NEED_INSTALL=1
elif [ -d "$RELEASE_DIR/packages/core" ] && [ ! -e "$RELEASE_DIR/node_modules/@ntn-skills/core" ]; then
  NEED_INSTALL=1
fi

if [ "$NEED_INSTALL" = "1" ]; then
  echo "[ntn-skills] Installing minimal production runtime dependencies with Bun..."
  rm -rf "$RELEASE_DIR/node_modules" "$RELEASE_DIR/packages/cli/node_modules" "$RELEASE_DIR/packages/core/node_modules" "$RELEASE_DIR/packages/pi-extension/node_modules"
  (cd "$RELEASE_DIR" && "$BUN_BIN" install --frozen-lockfile --production </dev/null)
  if [ -d "$RELEASE_DIR/packages/core" ] && [ -d "$RELEASE_DIR/node_modules" ]; then
    mkdir -p "$RELEASE_DIR/node_modules/@ntn-skills"
    ln -sfn ../../packages/core "$RELEASE_DIR/node_modules/@ntn-skills/core"
  fi
  rm -rf "$RELEASE_DIR/node_modules/typebox" "$RELEASE_DIR/packages/pi-extension/node_modules/typebox" "$RELEASE_DIR/node_modules/.bun"/typebox@*
  if [ -d "$RELEASE_DIR/node_modules/.bun" ]; then
    find "$RELEASE_DIR/node_modules/.bun" -type d \( -name "src" -o -name "ai-docs" \) -path "*/node_modules/*effect*/*" -exec rm -rf {} + 2>/dev/null || true
    find "$RELEASE_DIR/node_modules/.bun" -type f \( -name "*.d.ts" -o -name "*.d.ts.map" -o -name "*.js.map" -o -name "*.ts.map" \) -delete 2>/dev/null || true
  fi
  printf '%s\n' "$CUR_SHA" > "$LOCK_STAMP"
else
  echo "[ntn-skills] Dependencies up to date (bun.lock unchanged)."
fi

WRAPPER_PATH="$BIN_DIR/ntn-skills"
cat > "$WRAPPER_PATH" <<EOF
#!/usr/bin/env bash
set -euo pipefail
export PATH="\$HOME/.bun/bin:\$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:\${PATH:-}"
exec "$BUN_BIN" "$RELEASE_DIR/packages/cli/src/bin.ts" "\$@"
EOF
chmod 755 "$WRAPPER_PATH"
ln -sfn "$WRAPPER_PATH" "$USER_BIN_DIR/ntn-skills"

if [ "$WITH_PI" = "1" ]; then
  PI_EXT_DIR="$HOME/.pi/agent/extensions"
  PI_EXT_LINK="$PI_EXT_DIR/ntn-skills"
  PI_EXT_TARGET="$RELEASE_DIR/packages/pi-extension"
  mkdir -p "$PI_EXT_DIR"
  if [ -L "$PI_EXT_LINK" ] || [ ! -e "$PI_EXT_LINK" ]; then
    ln -sfn "$PI_EXT_TARGET" "$PI_EXT_LINK"
    echo "[ntn-skills] Linked Pi extension -> $PI_EXT_LINK"
  else
    echo "[ntn-skills] Warning: $PI_EXT_LINK exists and is not a symlink; skipped Pi extension link." >&2
  fi
fi

# Link built-in self-contained ntn-skills guide into ~/.agents/skills if not already managed
"$WRAPPER_PATH" skill --install >/dev/null 2>&1 || true

VERSION="$("$WRAPPER_PATH" --version </dev/null)"
echo "[ntn-skills] Installed successfully: $VERSION"
echo "  binary:  $USER_BIN_DIR/ntn-skills"
echo "  release: $RELEASE_DIR"
if ! command -v ntn-skills >/dev/null 2>&1; then
  echo "  note:    Add \$HOME/.local/bin to your PATH to run 'ntn-skills' directly."
fi
