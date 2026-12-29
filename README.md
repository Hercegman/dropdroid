<p align="center"><img src="assets/logo.png" width="96" alt="dropdroid logo"></p>

# dropdroid

An Android emulator you use from your browser. Drag an APK onto the page and it
gets installed and opened.

- **Drop to run.** `.apk` files are installed and launched. `.xapk` / `.apks` /
  `.apkm` bundles work too. Any other file is copied to the phone's Downloads folder.
- **Live screen in the browser** with mouse (tap, drag, wheel to scroll), keyboard
  typing, paste, and Back / Home / Recents / Power / Volume buttons.
- **App list** with one-click open and uninstall, plus screenshots.
- **Self-contained.** Everything lives in `~/.dropdroid`; nothing is installed
  system-wide, no sudo for setup, and the server has no npm dependencies.

## Requirements

- Linux x86_64 (including **WSL2 on Windows 11**) with KVM available
- Node.js 18+, `curl`, `python3`
- About 8 GB of free disk space
- A Chromium-based browser (Chrome, Edge) or a recent Firefox/Safari

## Quick start

```bash
git clone https://github.com/Hercegman/dropdroid.git
cd dropdroid
./dropdroid
```

The first run downloads adb, the Android emulator and an Android 14 system
image (about 2 GB) straight from Google and creates the virtual phone. No Java
or Android Studio is needed. By running it you agree to the
[Android SDK license](https://developer.android.com/studio/terms).

After that, `./dropdroid` boots the emulator and opens <http://localhost:7070>.
On WSL2 the page opens in your Windows browser, so you can drag APKs straight
from Explorer. Press `Ctrl+C` in the terminal to shut the emulator down.

### Desktop shortcut (WSL2)

```bash
./scripts/install-shortcut.sh
```

puts a **dropdroid** icon on the Windows desktop. Double-click it to start the
emulator and open the page; close its terminal window (or press `Ctrl+C`) to
shut the emulator down.

### KVM permission

The emulator needs access to `/dev/kvm`. If dropdroid says your user is not
allowed to use it, run this once:

```bash
sudo usermod -aG kvm $USER
```

`./dropdroid` also offers to run it for you. No logout is needed; the new
group is picked up right away.

## Options

| | |
|---|---|
| `./dropdroid --no-open` | Do not open the browser automatically |
| `./dropdroid --no-accel` | Run without KVM (very slow, last resort) |
| `DROPDROID_PORT=8080` | Serve on another port (default `7070`) |
| `DROPDROID_HOME=/path` | Where the SDK and the virtual phone live (default `~/.dropdroid`) |
| `DROPDROID_WINDOWS_CURL=1` | WSL2 only: let `setup.sh` download with Windows' `curl.exe`. Use it when downloads inside WSL crawl while Windows itself is fast |
| `DROPDROID_IMAGE=...` | System image used by `setup.sh` (default `system-images;android-34;google_apis;x86_64`) |

To reset the phone to factory state, delete `~/.dropdroid/avd` and run
`./setup.sh` again. To remove everything, delete `~/.dropdroid`.

## How it works

```
 browser  ──HTTP upload──▶  server.js  ──adb install + launch──▶  Android emulator
          ◀──H.264 over WebSocket──    ◀──adb screenrecord──       (headless, KVM)
          ──touch/keys over WebSocket▶ ──emulator console / adb──▶
```

- `lib/device.js` starts the stock Android emulator headless, waits for boot,
  and talks to it over adb and the emulator console.
- The screen is captured with `screenrecord` as raw H.264, split into NAL units
  and sent over a WebSocket; the browser decodes it with WebCodecs onto a canvas.
  Browsers without WebCodecs fall back to PNG screenshots (slower).
- `lib/apk.js` is a small ZIP reader and Android binary-XML parser, used to find
  the package name inside a dropped APK so it can be launched after install.
- `lib/ws.js` is a minimal WebSocket server.
- `setup.sh` reads Google's SDK package catalog, downloads the archives,
  checks their SHA-1 and writes the virtual phone's config by hand, which is
  why no JDK or `sdkmanager` is involved.

The emulator image is x86_64 with Google's ARM translation layer, so most
ARM-only apps run as well.

## Limits

- No sound, camera or Google Play Store (the image has Google APIs, not the Store).
- Typing is limited to ASCII characters; one finger only (no pinch zoom).
- Apps that refuse to run on emulators or need hardware DRM will not work.
- The server only listens on `127.0.0.1` and rejects requests from other web
  pages. It has no login, so do not expose it to a network you do not trust.

## Development

```bash
npm test
```

## License

MIT
