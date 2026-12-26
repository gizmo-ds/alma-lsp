#!/usr/bin/env bash
set -euo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${ALMA_PLUGINS_DIR:-$HOME/.config/alma/plugins}/alma-lsp"
ALMA_BASE="http://127.0.0.1:${ALMA_PORT:-23001}"

# Alma's plugin scanner uses dirent.isDirectory() and skips symlinks, so copy runtime files directly.
mkdir -p "$TARGET_DIR"

if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --include='manifest.json' \
    --include='*.ts' \
    --exclude='*' \
    "$REPO_DIR/" "$TARGET_DIR/"
else
  rm -f "$TARGET_DIR"/*.ts "$TARGET_DIR/manifest.json"
  cp "$REPO_DIR"/manifest.json "$REPO_DIR"/*.ts "$TARGET_DIR/"
fi

echo "Synced runtime files to $TARGET_DIR"

if curl -fsS -X POST "$ALMA_BASE/api/plugins/refresh" >/dev/null; then
  echo "Reloaded plugins via $ALMA_BASE/api/plugins/refresh"
  curl -fsS "$ALMA_BASE/api/plugins/alma-lsp" | python3 -c '
import json, sys
p = json.load(sys.stdin)
print("alma-lsp status=%s enabled=%s error=%s" % (p.get("status"), p.get("enabled"), p.get("error")))
'
else
  echo "Warning: Alma server not reachable at $ALMA_BASE (files were synced)" >&2
  exit 1
fi
