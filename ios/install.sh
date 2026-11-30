#!/bin/bash
# Puts the WDMTG app on the iPhone that is plugged into this Mac.
#
#   ./install.sh               find your Apple team and phone automatically
#   ./install.sh ABCDE12345    use this Apple team id
#   ./install.sh --check       only report what it finds; build and install nothing
#
# Needs: Xcode installed and opened once, your Apple Account added under
# Xcode > Settings > Accounts, and the iPhone plugged in, unlocked and trusted.
set -uo pipefail
cd "$(dirname "$0")"

say()  { printf '\n\033[1m%s\033[0m\n' "$*"; }
fail() { printf '\n\033[1;31mStopped: %s\033[0m\n' "$1" >&2; shift; for line in "$@"; do printf '  %s\n' "$line" >&2; done; exit 1; }

CHECK_ONLY=0
TEAM="${TEAM:-}"
for arg in "$@"; do
  case "$arg" in
    --check) CHECK_ONLY=1 ;;
    *) TEAM="$arg" ;;
  esac
done

# ---- 1. Xcode -------------------------------------------------------------
say "1/4  Checking Xcode"
command -v xcodebuild >/dev/null 2>&1 || fail "Xcode is not installed." "Install Xcode from the Mac App Store, open it once, then run this again."
if ! xcodebuild -version >/dev/null 2>&1; then
  fail "Xcode is installed but not ready." \
       "Open Xcode once and let it finish installing its components." \
       "If it still fails, run:  sudo xcode-select -s /Applications/Xcode.app && sudo xcodebuild -license accept"
fi
xcodebuild -version | sed 's/^/  /'

# ---- 2. Apple team --------------------------------------------------------
say "2/4  Finding your Apple team"
if [ -z "$TEAM" ]; then
  # Teams of the accounts signed in to Xcode. A paid team is preferred over a free personal one.
  TEAMS=$(plutil -extract IDEProvisioningTeamByIdentifier json -o - "$HOME/Library/Preferences/com.apple.dt.Xcode.plist" 2>/dev/null | python3 -c '
import json, sys
try:
    data = json.load(sys.stdin)
except Exception:
    sys.exit(0)
seen = {}
for teams in data.values():
    for t in teams or []:
        tid = t.get("teamID")
        if tid and tid not in seen:
            seen[tid] = (1 if t.get("isFreeProvisioningTeam") else 0, t.get("teamName", ""))
for tid, (free, name) in sorted(seen.items(), key=lambda kv: kv[1][0]):
    print("%s\t%s\t%s" % (tid, "free" if free else "paid", name))
' 2>/dev/null)
  if [ -n "$TEAMS" ]; then
    printf '%s\n' "$TEAMS" | sed 's/^/  found: /'
    TEAM=$(printf '%s\n' "$TEAMS" | head -1 | cut -f1)
  fi
fi
if [ -z "$TEAM" ]; then
  # Fall back to a signing certificate already in the keychain.
  TEAM=$(security find-certificate -a -c "Apple Development" -p 2>/dev/null | openssl x509 -noout -subject 2>/dev/null | sed -n 's/.*OU *= *\([A-Z0-9]\{10\}\).*/\1/p' | head -1)
fi
[ -n "$TEAM" ] || fail "Could not find an Apple team on this Mac." \
  "Open Xcode > Settings > Accounts, click +, and sign in with your Apple Account." \
  "Then run this again. If you know your Team ID (developer.apple.com/account, under Membership details)," \
  "you can pass it directly:  ./install.sh ABCDE12345"
echo "  using team $TEAM"
BUNDLE="app.wdmtg.ios.$(printf '%s' "$TEAM" | tr '[:upper:]' '[:lower:]')"

# ---- 3. iPhone ------------------------------------------------------------
say "3/4  Looking for your iPhone"
DEVICES="${DEVICE:-}"
if [ -z "$DEVICES" ]; then
  JSON=$(mktemp -t wdmtg-devices)
  xcrun devicectl list devices --json-output "$JSON" >/dev/null 2>&1
  DEVICES=$(python3 - "$JSON" <<'PY'
import json, sys
try:
    devices = json.load(open(sys.argv[1]))["result"]["devices"]
except Exception:
    sys.exit(0)
phones = []
for d in devices:
    hw = d.get("hardwareProperties", {})
    conn = d.get("connectionProperties", {})
    kind = (hw.get("deviceType") or "") + " " + (hw.get("marketingName") or "")
    if hw.get("platform") != "iOS" or "iPhone" not in kind or not hw.get("udid"):
        continue
    wired = conn.get("transportType") == "wired"
    live = conn.get("tunnelState") in ("connected", "available")
    phones.append((0 if wired else 1 if live else 2, hw["udid"], d.get("deviceProperties", {}).get("name", "iPhone")))
if not phones:
    sys.exit(0)
best = min(p[0] for p in phones)
if best == 2:
    sys.exit(0)  # known phones, but none reachable right now
for rank, udid, name in phones:
    if rank == best:
        print("%s\t%s" % (udid, name))
PY
)
  rm -f "$JSON"
fi
[ -n "$DEVICES" ] || fail "No iPhone found." \
  "Plug the iPhone into this Mac with a cable and unlock it." \
  "If the phone asks \"Trust This Computer?\", tap Trust and enter your passcode." \
  "Then run this again."
printf '%s\n' "$DEVICES" | sed 's/^/  found: /'

if [ "$CHECK_ONLY" = 1 ]; then
  say "Check only: everything needed was found. Run ./install.sh to build and install."
  exit 0
fi

# ---- 4. Build and install -------------------------------------------------
STATUS=0
while IFS=$'\t' read -r UDID NAME; do
  [ -n "$UDID" ] || continue
  NAME="${NAME:-iPhone}"
  say "4/4  Building for $NAME (first time takes a few minutes)"
  LOG="build/install-$UDID.log"
  mkdir -p build
  if ! xcodebuild -project WDMTG.xcodeproj -scheme WDMTG -configuration Debug \
        -destination "id=$UDID" -derivedDataPath build/dd \
        -allowProvisioningUpdates -allowProvisioningDeviceRegistration \
        DEVELOPMENT_TEAM="$TEAM" PRODUCT_BUNDLE_IDENTIFIER="$BUNDLE" build >"$LOG" 2>&1; then
    echo "  The build failed. The important lines:"
    grep -E "error:|Developer Mode|not been explicitly trusted|is locked|Unable to|No profiles|requires a provisioning|No Account|maximum number" "$LOG" | sort -u | head -12 | sed 's/^/    /'
    echo "  Full log: $(pwd)/$LOG"
    if grep -q "Developer Mode" "$LOG"; then
      echo "  Fix: on the iPhone go to Settings > Privacy & Security > Developer Mode, turn it on, restart, then run this again."
    fi
    STATUS=1
    continue
  fi
  APP="build/dd/Build/Products/Debug-iphoneos/WDMTG.app"
  echo "  Built. Installing on $NAME..."
  if ! xcrun devicectl device install app --device "$UDID" "$APP" >>"$LOG" 2>&1; then
    echo "  Installing failed. The important lines:"
    grep -iE "error|Developer Mode|locked|trust" "$LOG" | tail -8 | sed 's/^/    /'
    echo "  Full log: $(pwd)/$LOG"
    STATUS=1
    continue
  fi
  echo "  Installed on $NAME."
  if ! xcrun devicectl device process launch --device "$UDID" "$BUNDLE" >>"$LOG" 2>&1; then
    echo "  Could not open it for you. Open WDMTG from the home screen."
    echo "  If the phone says the developer is not trusted: Settings > General > VPN & Device Management > tap your Apple Account > Trust."
  fi
done <<< "$DEVICES"

if [ "$STATUS" = 0 ]; then
  say "Done. WDMTG is on your iPhone."
  echo "  Next: in the Mac app go to Setup > Your phone, scan the code with the iPhone camera,"
  echo "  then on the page that opens tap Setup > Connect the iPhone app."
fi
exit "$STATUS"
