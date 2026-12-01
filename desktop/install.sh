#!/bin/bash
# Builds the WDMTG Mac app on this Mac and installs it in /Applications.
#
# Why build it here instead of downloading it: the app gets signed with YOUR
# Apple identity, the same one every time. macOS ties permissions (Screen
# Recording, Accessibility, Full Disk Access) to that signature, so they stay
# on when you update, and there is no "Apple could not verify" warning.
#
#   desktop/install.sh
set -uo pipefail
cd "$(dirname "$0")"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mStopped: %s\033[0m\n' "$1" >&2; shift; for line in "$@"; do printf '  %s\n' "$line" >&2; done; exit 1; }

[ "$(uname -s)" = "Darwin" ] || fail "This installer is for macOS."
BUNDLE_ID="app.wdmtg.desktop"
DEST_DIR="${WDMTG_INSTALL_DIR:-/Applications}"
DEST="$DEST_DIR/WDMTG.app"
STATE_DIR="$HOME/Library/Application Support/WDMTG"
IDENTITY_FILE="$STATE_DIR/signing-identity"
mkdir -p "$STATE_DIR"

# ---- 1. Signing identity --------------------------------------------------
say "1/4  Finding your signing identity"
IDENTITY="${SIGN_IDENTITY:-}"
[ -z "$IDENTITY" ] && [ -f "$IDENTITY_FILE" ] && IDENTITY="$(cat "$IDENTITY_FILE")"
VALID="$(security find-identity -v -p codesigning 2>/dev/null)"
if [ -n "$IDENTITY" ] && [ -z "${SIGN_IDENTITY:-}" ] && ! printf '%s' "$VALID" | grep -qF "\"$IDENTITY\""; then
  echo "  The identity used last time ($IDENTITY) is gone. Picking a new one; you will need to turn permissions on once more."
  IDENTITY=""
fi
if [ -z "$IDENTITY" ]; then
  # A Developer ID (paid account) is best, an Apple Development identity (any account) works too.
  for kind in "Developer ID Application" "Apple Development" "Mac Developer"; do
    IDENTITY="$(printf '%s\n' "$VALID" | sed -n "s/.*\"\($kind: [^\"]*\)\".*/\1/p" | head -1)"
    [ -n "$IDENTITY" ] && break
  done
fi
[ -n "$IDENTITY" ] || fail "No signing identity found in your keychain." \
  "Open Xcode > Settings > Accounts, select your Apple Account, click Manage Certificates," \
  "click + and choose Apple Development. Then run this again." \
  "(Installing the iPhone app with ios/install.sh also creates one.)"
echo "  $IDENTITY"

# ---- 2. Node.js (only needed to build) -------------------------------------
say "2/4  Checking build tools"
NODE_VERSION="22.23.5"
have_node() { command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=13)?0:1)' 2>/dev/null; }
if ! have_node; then
  case "$(uname -m)" in
    arm64)  ARCH=arm64; SUM=e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d ;;
    x86_64) ARCH=x64;   SUM=c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422 ;;
    *) fail "Unknown Mac type: $(uname -m)" ;;
  esac
  TOOLS="$(cd .. && pwd)/.tools"
  NODE_DIR="$TOOLS/node-v$NODE_VERSION-darwin-$ARCH"
  if [ ! -x "$NODE_DIR/bin/node" ]; then
    echo "  Downloading Node.js $NODE_VERSION into the project folder (nothing is installed system-wide)..."
    mkdir -p "$TOOLS"
    TARBALL="$TOOLS/node.tar.gz"
    curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-darwin-$ARCH.tar.gz" -o "$TARBALL" || fail "Could not download Node.js. Check your internet connection and run this again."
    [ "$(shasum -a 256 "$TARBALL" | cut -d' ' -f1)" = "$SUM" ] || { rm -f "$TARBALL"; fail "The Node.js download did not match its checksum. Run this again."; }
    tar -xzf "$TARBALL" -C "$TOOLS" && rm -f "$TARBALL"
  fi
  export PATH="$NODE_DIR/bin:$PATH"
  have_node || fail "Node.js did not start. Delete the .tools folder in the project and run this again."
fi
echo "  node $(node -v)"

# ---- 3. Build and sign ------------------------------------------------------
say "3/4  Building the app (the first time takes a few minutes)"
LOG="$(pwd)/dist/install.log"
mkdir -p dist
{
  npm ci --no-audit --no-fund &&
  rm -rf dist/mac dist/mac-arm64 &&
  CSC_IDENTITY_AUTO_DISCOVERY=false npx electron-builder --mac --dir -c.mac.identity=null --publish never
} >"$LOG" 2>&1 || { tail -25 "$LOG" | sed 's/^/    /'; fail "The build failed." "Full log: $LOG"; }
BUILT="$(ls -d dist/mac*/WDMTG.app 2>/dev/null | head -1)"
[ -d "$BUILT" ] || fail "The build finished but the app is missing." "Full log: $LOG"

echo "  Signing. If macOS asks to use a key from your keychain, enter your Mac password and choose Always Allow."
if ! codesign --force --deep --sign "$IDENTITY" "$BUILT" >>"$LOG" 2>&1; then
  tail -8 "$LOG" | sed 's/^/    /'
  fail "Signing failed." "Full log: $LOG"
fi
codesign --verify --deep --strict "$BUILT" >>"$LOG" 2>&1 || fail "The signed app did not verify." "Full log: $LOG"
REQ_NEW="$(codesign -d -r- "$BUILT" 2>/dev/null | sed -n 's/^designated => //p')"
REQ_OLD=""
[ -d "$DEST" ] && REQ_OLD="$(codesign -d -r- "$DEST" 2>/dev/null | sed -n 's/^designated => //p')"

# ---- 4. Install --------------------------------------------------------------
say "4/4  Installing"
if [ -z "${WDMTG_NO_LAUNCH:-}" ]; then
  osascript -e "tell application id \"$BUNDLE_ID\" to quit" >/dev/null 2>&1
  for _ in 1 2 3 4 5 6 7 8 9 10; do pgrep -f "$DEST/Contents/MacOS/WDMTG" >/dev/null 2>&1 || break; sleep 1; done
  pkill -f "$DEST/Contents/MacOS/WDMTG" >/dev/null 2>&1
fi
mkdir -p "$DEST_DIR"
rm -rf "$DEST" && ditto "$BUILT" "$DEST" || fail "Could not copy the app into $DEST_DIR."
printf '%s' "$IDENTITY" > "$IDENTITY_FILE"
echo "  Installed: $DEST"

SAME_SIGNER=0
[ -n "$REQ_OLD" ] && [ "$REQ_OLD" = "$REQ_NEW" ] && SAME_SIGNER=1
if [ "$SAME_SIGNER" = 1 ]; then
  echo "  Same signature as the version you had, so your permissions carry over."
else
  # The old copy was signed differently. Its switches in System Settings look
  # "on" but no longer apply, so clear them and start clean.
  if [ -z "${WDMTG_NO_LAUNCH:-}" ]; then tccutil reset All "$BUNDLE_ID" >/dev/null 2>&1; fi
  echo "  This copy is signed differently from the one you had, so macOS needs the permissions turned on one more time."
  echo "  After this, updates keep them."
fi
[ -z "${WDMTG_NO_LAUNCH:-}" ] && open "$DEST"

say "Done."
if [ "$SAME_SIGNER" != 1 ]; then
  echo "  In the app, open Setup and turn on each item. Use the Restart button there after changing a permission."
fi
echo "  Signature: $REQ_NEW"
