#!/bin/bash
# 构建 dist/AgentChat.app 和 dist/AgentChat-mac.dmg（Apple 芯片和 Intel 通用）。需要 Xcode 命令行工具。
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
app="$root/dist/AgentChat.app"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# 版本号只写在 Launcher.cs 里，两个平台共用
version=$(sed -nE 's/.*AssemblyVersion\("([0-9]+\.[0-9]+\.[0-9]+)\..*/\1/p' "$root/packaging/Launcher.cs")
[ -n "$version" ]

rm -rf "$app" "$root/dist/AgentChat-mac.dmg"
mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
for arch in arm64 x86_64; do
  xcrun swiftc -O -swift-version 5 -target "$arch-apple-macos13.5" -o "$work/$arch" "$here/main.swift"
done
lipo -create "$work/arm64" "$work/x86_64" -output "$app/Contents/MacOS/AgentChat"
cp "$root"/{app.mjs,app.html,server.mjs,connect.mjs,index.html,ui.css,ui.js} "$app/Contents/Resources/"
swift "$here/icon.swift" "$work/AgentChat.iconset"
iconutil -c icns "$work/AgentChat.iconset" -o "$app/Contents/Resources/AgentChat.icns"
sed "s/__VERSION__/$version/g" "$here/Info.plist" > "$app/Contents/Info.plist"
plutil -lint "$app/Contents/Info.plist"
# 没有 Apple 开发者证书，用临时签名；Apple 芯片要求程序至少有这种签名才能运行
codesign --force --sign - "$app"
codesign --verify --strict "$app"

mkdir "$work/dmg"
cp -R "$app" "$work/dmg/"
ln -s /Applications "$work/dmg/Applications"
hdiutil create -quiet -volname AgentChat -srcfolder "$work/dmg" -format UDZO "$root/dist/AgentChat-mac.dmg"
ls -l "$root/dist"
