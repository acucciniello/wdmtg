#!/bin/bash
# One command to update everything:  ~/wdmtg/update.sh
# Gets the latest code, rebuilds the Mac app, and updates the iPhone app if a phone is plugged in.
set -uo pipefail
cd "$(dirname "$0")"

printf '\n\033[1mGetting the latest version\033[0m\n'
git pull --ff-only || { echo "Could not get the latest version. Check your internet connection and try again."; exit 1; }

desktop/install.sh || exit 1

if ios/install.sh --check >/dev/null 2>&1; then
  ios/install.sh
else
  printf '\n\033[1miPhone app not updated\033[0m\n  No iPhone is plugged in (or Xcode is not set up). Plug it in and run this again to update it too.\n'
fi
