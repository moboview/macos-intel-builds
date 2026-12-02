#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE="$SCRIPT_DIR/com.local.dsh-intel-update.plist.template"
UPDATER_SRC="$SCRIPT_DIR/dsh-intel-update"

RENDER_ONLY=0
RENDER_OUT=""

while [ $# -gt 0 ]; do
  case "$1" in
    --render-only)
      RENDER_ONLY=1
      if [ $# -ge 2 ] && [ "${2#-}" = "$2" ]; then
        RENDER_OUT="$2"
        shift 2
      else
        shift
      fi
      ;;
    -h|--help)
      echo "Usage: $0 [--render-only [output_plist]]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 2
      ;;
  esac
done

render_plist() {
  local dest="$1"
  /usr/bin/python3 - "$TEMPLATE" "$dest" "$HOME" <<'PY'
import sys
from pathlib import Path

tpl = Path(sys.argv[1]).read_text(encoding="utf-8")
out = Path(sys.argv[2])
home = sys.argv[3]
out.parent.mkdir(parents=True, exist_ok=True)
out.write_text(tpl.replace("__HOME__", home), encoding="utf-8")
PY
}

if [ "$RENDER_ONLY" -eq 1 ]; then
  if [ -n "$RENDER_OUT" ]; then
    render_plist "$RENDER_OUT"
    /usr/bin/plutil -lint "$RENDER_OUT"
  else
    tmp_plist="$(mktemp "${TMPDIR:-/tmp}/com.local.dsh-intel-update.XXXXXX.plist")"
    trap 'rm -f "$tmp_plist"' EXIT
    render_plist "$tmp_plist"
    /usr/bin/plutil -lint "$tmp_plist"
    cat "$tmp_plist"
  fi
  exit 0
fi

BIN_DIR="$HOME/.local/bin"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
ARCHIVE_DIR="$HOME/.local/share/dsh-intel-update"
UPDATER_DEST="$BIN_DIR/dsh-intel-update"
PLIST_DEST="$LAUNCH_DIR/com.local.dsh-intel-update.plist"
LABEL="com.local.dsh-intel-update"
LEGACY_LABEL="com.local.dsh-official-update"
LEGACY_PLIST="$LAUNCH_DIR/${LEGACY_LABEL}.plist"
DOMAIN="gui/$(id -u)"

mkdir -p "$BIN_DIR" "$LAUNCH_DIR"
cp "$UPDATER_SRC" "$UPDATER_DEST"
chmod 755 "$UPDATER_DEST"

render_plist "$PLIST_DEST"
/usr/bin/plutil -lint "$PLIST_DEST"

# Disable legacy official-feed LaunchAgent cleanly while archiving its plist.
/bin/launchctl bootout "$DOMAIN/$LEGACY_LABEL" >/dev/null 2>&1 || true
if [ -f "$LEGACY_PLIST" ]; then
  mkdir -p "$ARCHIVE_DIR"
  mv "$LEGACY_PLIST" "$ARCHIVE_DIR/${LEGACY_LABEL}.plist.disabled"
  echo "Archived legacy LaunchAgent: $ARCHIVE_DIR/${LEGACY_LABEL}.plist.disabled"
fi

/bin/launchctl bootout "$DOMAIN/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl bootstrap "$DOMAIN" "$PLIST_DEST"

echo "Installed updater: $UPDATER_DEST"
echo "Loaded LaunchAgent: $PLIST_DEST ($DOMAIN/$LABEL)"
