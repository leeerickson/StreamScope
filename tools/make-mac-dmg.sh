#!/usr/bin/env bash
# Turns each StreamScope-<ver>-mac-<arch>.zip made by make-mac-app.sh into a disk image with the usual
# "drag StreamScope to Applications" layout: StreamScope.app, a link to /Applications, the guide and READ ME FIRST.
#   tools/make-mac-dmg.sh [dist dir]      (macOS only: needs hdiutil)
# With MAC_SIGN_IDENTITY set, the .dmg is signed too, and with APPLE_ID / APPLE_APP_PASSWORD / APPLE_TEAM_ID also set
# it is notarized and stapled, so it opens without a warning even when the Mac is offline.
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=${1:-dist}
shopt -s nullglob
zips=("$OUT"/StreamScope-*-mac-*.zip)
[ ${#zips[@]} -gt 0 ] || { echo "no StreamScope-*-mac-*.zip in $OUT"; exit 1; }
for ZIP in "${zips[@]}"; do
  DMG="${ZIP%.zip}.dmg"
  NAME=$(basename "${ZIP%.zip}")              # StreamScope-1.17.9-mac-Apple-Silicon
  VOL="SI StreamScope ${NAME#StreamScope-}"   # SI StreamScope 1.17.9-mac-Apple-Silicon
  VOL=${VOL/-mac-/ }                          # SI StreamScope 1.17.9 Apple-Silicon
  STAGE=$(mktemp -d)
  ditto -x -k "$ZIP" "$STAGE"                 # ditto keeps the app's signature and stapled ticket intact
  ln -s /Applications "$STAGE/Applications"
  rm -f "$DMG"
  hdiutil create -volname "$VOL" -srcfolder "$STAGE" -fs HFS+ -format UDZO -imagekey zlib-level=9 -ov "$DMG" >/dev/null
  rm -rf "$STAGE"
  if [ -n "${MAC_SIGN_IDENTITY:-}" ]; then
    codesign --force --timestamp -s "$MAC_SIGN_IDENTITY" "$DMG"
    codesign --verify --verbose=2 "$DMG"
    if [ -n "${APPLE_ID:-}" ] && [ -n "${APPLE_APP_PASSWORD:-}" ] && [ -n "${APPLE_TEAM_ID:-}" ]; then
      xcrun notarytool submit "$DMG" --apple-id "$APPLE_ID" --password "$APPLE_APP_PASSWORD" --team-id "$APPLE_TEAM_ID" \
        --wait --timeout 30m --output-format json | tee "$DMG.notary.json"
      grep -q '"status" *: *"Accepted"' "$DMG.notary.json" || { echo "NOTARIZATION FAILED for $DMG"; exit 1; }
      rm -f "$DMG.notary.json"
      xcrun stapler staple "$DMG" && xcrun stapler validate "$DMG"
      spctl --assess --type open --context context:primary-signature --verbose=2 "$DMG" || true
    fi
  fi
  # check: it mounts and holds a valid app
  MNT=$(mktemp -d)
  hdiutil attach -nobrowse -readonly -mountpoint "$MNT" "$DMG" >/dev/null
  test -d "$MNT/StreamScope.app" && test -L "$MNT/Applications"
  codesign --verify --deep --strict "$MNT/StreamScope.app"
  hdiutil detach "$MNT" >/dev/null
  echo "Built $DMG ($(du -h "$DMG" | cut -f1))"
done
