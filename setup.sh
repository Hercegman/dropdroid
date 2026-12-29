#!/usr/bin/env bash
# One-time setup: downloads the Android emulator, adb and a system image into
# ~/.dropdroid and creates the virtual phone. No sudo and no Java needed;
# nothing is installed system-wide. Safe to re-run: finished steps are skipped
# and interrupted downloads resume.
#
# By running this you agree to the Android SDK license:
# https://developer.android.com/studio/terms
set -euo pipefail

HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
DD_HOME="${DROPDROID_HOME:-$HOME/.dropdroid}"
SDK="$DD_HOME/sdk"
AVD_DIR="$DD_HOME/avd"
CACHE="$DD_HOME/downloads"
IMAGE="${DROPDROID_IMAGE:-system-images;android-34;google_apis;x86_64}"
REPO="https://dl.google.com/android/repository"
SDKTOOL="$HERE/scripts/sdktool.py"

say() { printf '\n\033[1;32m==>\033[0m %s\n' "$*"; }
warn() { printf '\n\033[1;33m!!\033[0m %s\n' "$*"; }
die() { printf '\n\033[1;31mError:\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(uname -m)" = "x86_64" ] || die "dropdroid only supports x86_64 Linux hosts."
command -v curl >/dev/null || die "curl is required."
command -v python3 >/dev/null || die "python3 is required."

IFS=';' read -r _ IMG_API IMG_TAG IMG_ABI <<<"$IMAGE"
[ -n "${IMG_ABI:-}" ] || die "DROPDROID_IMAGE must look like 'system-images;android-34;google_apis;x86_64'."

mkdir -p "$SDK" "$AVD_DIR" "$CACHE"

# fetch URL FILE: resumable download. On WSL2, where Linux-side networking is
# sometimes far slower than Windows itself, DROPDROID_WINDOWS_CURL=1 downloads
# with Windows' own curl.exe instead.
fetch() {
  if [ "${DROPDROID_WINDOWS_CURL:-0}" = "1" ]; then
    (cd /mnt/c && curl.exe -fL --retry 5 -C - -o "$(wslpath -w "$2")" "$1")
  else
    curl -fL --retry 5 -C - -o "$2" "$1"
  fi
}

# install_package NAME URL SHA1 DEST_DIR MARKER: download, verify, unpack.
install_package() {
  local name="$1" url="$2" sha1="$3" dest="$4" marker="$5"
  local file="$CACHE/$(basename "$url")"
  if [ -e "$marker" ] && [ "$(cat "$marker.dropdroid" 2>/dev/null)" = "$sha1" ]; then
    echo "$name is already installed."
    return
  fi
  say "Downloading $name"
  if ! { [ -f "$file" ] && python3 "$SDKTOOL" verify "$file" "$sha1"; }; then
    fetch "$url" "$file" || { rm -f "$file"; fetch "$url" "$file"; }
    python3 "$SDKTOOL" verify "$file" "$sha1" || { rm -f "$file"; die "Checksum mismatch for $name. Run setup again."; }
  fi
  say "Unpacking $name"
  mkdir -p "$dest"
  python3 "$SDKTOOL" extract "$file" "$dest"
  [ -e "$marker" ] || die "$name did not unpack as expected."
  echo "$sha1" >"$marker.dropdroid"
  rm -f "$file"
}

say "Reading the Android SDK catalog"
rm -f "$CACHE/repository.xml" "$CACHE/sys-img.xml"
fetch "$REPO/repository2-3.xml" "$CACHE/repository.xml"
fetch "$REPO/sys-img/$IMG_TAG/sys-img2-3.xml" "$CACHE/sys-img.xml"

read -r file sha1 _ < <(python3 "$SDKTOOL" resolve "$CACHE/repository.xml" "platform-tools")
install_package "adb (platform-tools)" "$REPO/$file" "$sha1" "$SDK" "$SDK/platform-tools/adb"

read -r file sha1 _ < <(python3 "$SDKTOOL" resolve "$CACHE/repository.xml" "emulator")
install_package "the Android emulator (about 350 MB)" "$REPO/$file" "$sha1" "$SDK" "$SDK/emulator/emulator"

read -r file sha1 size < <(python3 "$SDKTOOL" resolve "$CACHE/sys-img.xml" "$IMAGE")
IMG_DIR="$SDK/system-images/$IMG_API/$IMG_TAG"
install_package "the Android system image ($((size / 1048576)) MB)" "$REPO/sys-img/$IMG_TAG/$file" "$sha1" \
  "$IMG_DIR" "$IMG_DIR/$IMG_ABI/system.img"

rm -f "$CACHE/repository.xml" "$CACHE/sys-img.xml"

# --- Virtual phone ------------------------------------------------------------
AVD="$AVD_DIR/dropdroid.avd"
if [ ! -f "$AVD/config.ini" ]; then
  say "Creating the virtual phone"
  mkdir -p "$AVD"
  cat >"$AVD_DIR/dropdroid.ini" <<INI
avd.ini.encoding=UTF-8
path=$AVD
path.rel=avd/dropdroid.avd
target=$IMG_API
INI
  # A 720x1600 screen keeps software rendering and video encoding fast.
  cat >"$AVD/config.ini" <<INI
AvdId=dropdroid
PlayStore.enabled=false
abi.type=$IMG_ABI
avd.ini.displayname=dropdroid
avd.ini.encoding=UTF-8
disk.dataPartition.size=8G
fastboot.forceColdBoot=no
hw.accelerometer=yes
hw.audioInput=no
hw.battery=yes
hw.cpu.arch=$IMG_ABI
hw.cpu.ncore=4
hw.dPad=no
hw.gps=yes
hw.gpu.enabled=yes
hw.gpu.mode=auto
hw.keyboard=yes
hw.lcd.density=320
hw.lcd.height=1600
hw.lcd.width=720
hw.mainKeys=no
hw.ramSize=4096
hw.sdCard=yes
hw.sensors.orientation=yes
hw.sensors.proximity=yes
hw.trackBall=no
image.sysdir.1=system-images/$IMG_API/$IMG_TAG/$IMG_ABI/
runtime.network.latency=none
runtime.network.speed=full
sdcard.size=512M
showDeviceFrame=no
tag.display=Google APIs
tag.id=$IMG_TAG
vm.heapSize=256
INI
fi

say "Setup finished."

if [ ! -e /dev/kvm ]; then
  warn "/dev/kvm does not exist. Enable virtualization, or the emulator will be unusably slow."
elif [ ! -r /dev/kvm ] || [ ! -w /dev/kvm ]; then
  if id -nG "$USER" | tr ' ' '\n' | grep -qx kvm; then
    echo "KVM: you are in the kvm group; ./dropdroid will pick it up automatically."
  else
    warn "Your user cannot access /dev/kvm yet. Run this once:"
    echo "    sudo usermod -aG kvm $USER"
  fi
fi

echo
echo "Start it with:  ./dropdroid"
