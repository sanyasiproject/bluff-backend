#!/usr/bin/env bash
# Copies src/cups/engine/ byte-identical into both apps' src/cups/engine/: pure rules only (imports ./*.js and ../../types.js, no Node, no clocks or randomness of its own).
set -euo pipefail
here="$(cd "$(dirname "$0")/.." && pwd)"
src="$here/src/cups/engine/"
bad=0
for f in "$src"*.ts; do
  name="$(basename "$f")"
  # every import and re-export: only the engine's own files and the shared types
  while IFS= read -r spec; do
    case "$spec" in
      ../../types.js) ;;
      ./*.js) [ -f "$src$(basename "$spec" .js).ts" ] || { echo "$name: $spec isn't in the engine folder"; bad=1; } ;;
      *) echo "$name: imports $spec (only ./*.js and ../../types.js)"; bad=1 ;;
    esac
  done < <(grep -oE "(from|import) '[^']+'" "$f" | sed -E "s/^(from|import) '([^']+)'$/\2/")
  if grep -nE "process\.|require\(|import\(|from 'node:|Buffer\.|Date\.now\(|Math\.random\(" "$f"; then
    echo "$name: uses Node, the clock or Math.random (callers pass rand and times)"
    bad=1
  fi
done
[ "$bad" = 0 ] || { echo "refused: fix the engine first"; exit 1; }
for app in bluff-frontend bluff-frontend-portrait; do
  dest="$here/../$app/src/cups/engine/"
  if [ ! -d "$here/../$app/src" ]; then
    echo "skip $app (no src/)"
    continue
  fi
  mkdir -p "$dest"
  rsync -a --delete --checksum "$src" "$dest"
  diff -r "$src" "$dest" >/dev/null && echo "synced $app/src/cups/engine"
done
