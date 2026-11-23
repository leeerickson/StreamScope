#!/usr/bin/env bash
# Builds StreamScope.app for macOS and zips it.
#   tools/make-mac-app.sh <osx-arm64|osx-x64> <path to a macOS ffmpeg binary for that architecture> [out dir]
# The app is ad-hoc signed when rcodesign (Linux) or codesign (macOS) is available; it is not notarized.
set -euo pipefail
cd "$(dirname "$0")/.."
RID=$1; FFMPEG=$2; OUT=${3:-dist}
VER=$(grep -o '<Version>[^<]*' mac/StreamScope.Mac.csproj | cut -d'>' -f2)
ARCH=$([ "$RID" = osx-arm64 ] && echo "Apple-Silicon" || echo "Intel")
WORK=$(mktemp -d)
dotnet publish mac/StreamScope.Mac.csproj -c Release -r "$RID" -o "$WORK/pub" >/dev/null
APP="$WORK/StreamScope.app"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources"
cp "$WORK/pub/StreamScope" "$APP/Contents/MacOS/StreamScope"
# native libraries the single-file bundle could not include, if any
find "$WORK/pub" -maxdepth 1 -name "*.dylib" -exec cp {} "$APP/Contents/MacOS/" \;
cp "$FFMPEG" "$APP/Contents/Resources/ffmpeg"
chmod +x "$APP/Contents/MacOS/StreamScope" "$APP/Contents/Resources/ffmpeg"
python3 - "$APP/Contents/Resources/StreamScope.icns" <<'PY'
import sys
from PIL import Image
im = Image.open('assets/StreamScope.ico'); im.size = (256, 256); im = im.convert('RGBA')
im.resize((512, 512), Image.LANCZOS).save(sys.argv[1], sizes=[(16,16),(32,32),(64,64),(128,128),(256,256),(512,512)])
PY
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>StreamScope</string>
  <key>CFBundleDisplayName</key><string>StreamScope</string>
  <key>CFBundleIdentifier</key><string>com.streamscope.app</string>
  <key>CFBundleExecutable</key><string>StreamScope</string>
  <key>CFBundleIconFile</key><string>StreamScope</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>$VER</string>
  <key>CFBundleVersion</key><string>$VER</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.video</string>
  <key>NSHighResolutionCapable</key><true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key><true/>
  <key>NSLocalNetworkUsageDescription</key><string>StreamScope connects to cameras and encoders on your network and can serve a status page to phones on it.</string>
  <key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/><key>NSAllowsArbitraryLoadsInWebContent</key><true/><key>NSAllowsLocalNetworking</key><true/></dict>
</dict>
</plist>
PLIST
RCS=${RCODESIGN:-$(command -v rcodesign || true)}
if [ -n "$RCS" ]; then
  "$RCS" sign "$APP/Contents/Resources/ffmpeg" >/dev/null
  "$RCS" sign "$APP" >/dev/null && echo "ad-hoc signed (rcodesign)"
elif command -v codesign >/dev/null; then
  codesign --force --deep -s - "$APP" && echo "ad-hoc signed (codesign)"
else
  echo "WARNING: not signed; Apple Silicon Macs will refuse to run it"
fi
mkdir -p "$OUT"
ZIP="$OUT/StreamScope-$VER-mac-$ARCH.zip"
rm -f "$ZIP"
cp "web/guide.html" "$WORK/StreamScope Guide.html"
cat > "$WORK/READ ME FIRST.txt" <<TXT
StreamScope $VER for Mac ($ARCH)

1. Drag StreamScope.app into your Applications folder.
2. The first time, right-click StreamScope.app and choose Open, then Open again.
   (StreamScope isn't signed with an Apple Developer ID, so macOS asks once.)
   On macOS 15 or newer, if there's no Open button: System Settings > Privacy & Security,
   scroll down and click "Open Anyway" next to StreamScope.
   Or in Terminal:  xattr -dr com.apple.quarantine /Applications/StreamScope.app

Needs macOS 12 Monterey or newer. Settings and logs are in ~/Library/Application Support/StreamScope;
snapshots, reports, clips and recordings go to ~/Documents/StreamScope unless you choose another folder.
TXT
(cd "$WORK" && zip -qry "$OLDPWD/$ZIP" StreamScope.app "StreamScope Guide.html" "READ ME FIRST.txt")
rm -rf "$WORK"
echo "Built $ZIP"
