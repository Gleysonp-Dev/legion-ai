#!/usr/bin/env sh
# Legion one-line installer for macOS and Linux:
#   curl -fsSL https://raw.githubusercontent.com/Gleysonp-Dev/legion-ai/main/install.sh | sh
# Installs the pinned release tag below (override with LEGION_REF=main for the bleeding edge).
set -e
REPO_URL="${LEGION_REPO:-https://github.com/Gleysonp-Dev/legion-ai.git}"
DEST="${LEGION_DIR:-$HOME/.legion/repo}"
REF="${LEGION_REF:-v2.4.1}"

command -v git  >/dev/null 2>&1 || { echo "Legion needs git: https://git-scm.com/downloads"; exit 1; }
command -v node >/dev/null 2>&1 || { echo "Legion needs Node.js 18+: https://nodejs.org"; exit 1; }

if [ -d "$DEST/.git" ]; then
  echo "Updating Legion in $DEST to $REF"
  git -C "$DEST" fetch --depth 1 --quiet origin "tag" "$REF" 2>/dev/null || git -C "$DEST" fetch --depth 1 --quiet origin "$REF"
  git -C "$DEST" checkout --quiet FETCH_HEAD
else
  echo "Downloading Legion $REF to $DEST"
  mkdir -p "$(dirname "$DEST")"
  git -c advice.detachedHead=false clone --depth 1 --branch "$REF" --quiet "$REPO_URL" "$DEST"
fi
node "$DEST/install.js" "$@"
