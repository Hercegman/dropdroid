#!/usr/bin/env bash
# WSL2 only: puts a "dropdroid" shortcut with the app icon on the Windows desktop.
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
[ -n "${WSL_DISTRO_NAME:-}" ] || { echo "This script is for WSL2. On plain Linux just run ./dropdroid."; exit 1; }
command -v powershell.exe >/dev/null || { echo "powershell.exe is not reachable from WSL."; exit 1; }

ps() { (cd /mnt/c && powershell.exe -NoProfile -ExecutionPolicy Bypass "$@") | tr -d '\r'; }

DESKTOP="$(ps -Command "[Environment]::GetFolderPath('Desktop')")"
APPDIR="$(ps -Command '$env:LOCALAPPDATA')\\dropdroid"

# The icon is copied to Windows so it shows even while WSL is not running.
mkdir -p "$(wslpath -u "$APPDIR")"
cp "$HERE/../assets/dropdroid.ico" "$(wslpath -u "$APPDIR")/dropdroid.ico"

SCRIPT="$(wslpath -u "$APPDIR")/make-shortcut.ps1"
cat >"$SCRIPT" <<PS1
\$shortcut = (New-Object -ComObject WScript.Shell).CreateShortcut('$DESKTOP\\dropdroid.lnk')
\$shortcut.TargetPath = "\$env:SystemRoot\\System32\\wsl.exe"
\$shortcut.Arguments = '-d $WSL_DISTRO_NAME --cd ~ -e $HERE/desktop-launch.sh'
\$shortcut.IconLocation = '$APPDIR\\dropdroid.ico'
\$shortcut.Description = 'dropdroid: Android emulator, drop an APK to run it'
\$shortcut.Save()
PS1
ps -File "$APPDIR\\make-shortcut.ps1"
rm -f "$SCRIPT"

echo "Created $DESKTOP\\dropdroid.lnk"
