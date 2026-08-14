#!/usr/bin/env bash
# Build Milo.app — a real macOS bundle, using tooling already on this machine.
#
#   ./app/build.sh          build into app/build/Milo.app
#   ./app/build.sh install  build, then copy to /Applications
#
# No Rust, no Electron, no npm shell. swiftc + a plist is genuinely all a .app is.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
REPO="$(cd "$HERE/.." && pwd)"
OUT="$HERE/build"
APP="$OUT/Milo.app"
RES="$APP/Contents/Resources"

echo "==> cleaning"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$RES"

echo "==> compiling the shell"
swiftc -O "$HERE/Sources/main.swift" -o "$APP/Contents/MacOS/Milo" \
  -framework AppKit -framework WebKit -framework UserNotifications 2>&1 | grep -v "^$" || true
[ -x "$APP/Contents/MacOS/Milo" ] || { echo "compile failed"; exit 1; }

echo "==> drawing the icon"
# Generated at build time rather than checked in, so it cannot drift from the
# app's palette and anyone can change it by editing thirty lines of Swift.
if swift "$HERE/make-icon.swift" "$OUT/Milo.iconset" >/dev/null 2>&1 \
   && iconutil -c icns "$OUT/Milo.iconset" -o "$RES/Milo.icns" 2>/dev/null; then
  rm -rf "$OUT/Milo.iconset"
  ICON_KEY='<key>CFBundleIconFile</key><string>Milo</string>'
else
  # A missing icon is cosmetic. It must never fail the build — an app that will
  # not compile because it could not draw a picture is a bad trade.
  echo "   (icon generation failed — building without one)"
  ICON_KEY=''
fi

echo "==> bundling the backend"
# Copied rather than symlinked so the .app is self-contained and can be moved.
# node_modules comes along because node-pty is a native module we cannot rebuild
# at launch.
mkdir -p "$RES/agency"
for item in server.js package.json public src node_modules; do
  cp -R "$REPO/$item" "$RES/agency/" 2>/dev/null || true
done

echo "==> Info.plist"
cat > "$APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>CFBundleName</key><string>Milo</string>
  <key>CFBundleDisplayName</key><string>Milo</string>
  <key>CFBundleIdentifier</key><string>com.mitchandmilo.agency</string>
  <key>CFBundleVersion</key><string>1.0</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleExecutable</key><string>Milo</string>
  ${ICON_KEY}
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
  <!-- The backend is on 127.0.0.1, which ATS blocks by default; without this the
       window loads nothing and reports no reason. -->
  <key>NSAppTransportSecurity</key><dict>
    <key>NSAllowsLocalNetworking</key><true/>
  </dict>
</dict></plist>
PLIST

echo "==> signing (ad-hoc, so Gatekeeper lets it run locally)"
codesign --force --deep --sign - "$APP" 2>/dev/null || echo "   (unsigned — it will still run)"

echo
echo "Built: $APP"
if [ "${1:-}" = "install" ]; then
  rm -rf /Applications/Milo.app
  cp -R "$APP" /Applications/
  echo "Installed: /Applications/Milo.app"
  echo "Open it from Finder or Spotlight."
else
  echo "Try it:      open '$APP'"
  echo "Install it:  ./app/build.sh install"
fi
