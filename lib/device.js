// Owns the Android emulator process and everything that talks to it:
// adb commands, the emulator console (fast touch input) and screen capture.
'use strict';

const { spawn, execFile } = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const AVD_NAME = 'dropdroid';
const START_CODE = Buffer.from([0, 0, 1]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Splits an H.264 Annex B byte stream into NAL units. A NAL unit is only known
// to be complete when the next start code shows up, but screenrecord sends
// nothing while the screen is still, so the tail is flushed after a short
// pause instead of being held back until the next frame.
function createNalSplitter(emit, idleMs = 25) {
  let buf = Buffer.alloc(0);
  let timer = null;

  function drain(final) {
    const starts = [];
    for (let i = buf.indexOf(START_CODE); i !== -1; i = buf.indexOf(START_CODE, i + 3)) starts.push(i);
    if (!starts.length) {
      if (final) buf = Buffer.alloc(0);
      return;
    }
    for (let k = 0; k < starts.length; k++) {
      const begin = starts[k] + 3;
      let end;
      if (k + 1 < starts.length) end = starts[k + 1];
      else if (final) end = buf.length;
      else {
        buf = buf.subarray(starts[k]);
        return;
      }
      while (end > begin && buf[end - 1] === 0) end--;
      if (end > begin) emit(Buffer.from(buf.subarray(begin, end)));
    }
    buf = Buffer.alloc(0);
  }

  return {
    push(chunk) {
      clearTimeout(timer);
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      drain(false);
      if (buf.length) timer = setTimeout(() => drain(true), idleMs);
    },
    stop() {
      clearTimeout(timer);
    },
  };
}

class Device extends EventEmitter {
  constructor({ home, port = 5554, accel = true }) {
    super();
    this.home = home;
    this.sdk = path.join(home, 'sdk');
    this.adbPath = path.join(this.sdk, 'platform-tools', 'adb');
    this.emulatorPath = path.join(this.sdk, 'emulator', 'emulator');
    this.port = port;
    this.serial = `emulator-${port}`;
    this.accel = accel;
    this.env = {
      ...process.env,
      ANDROID_HOME: this.sdk,
      ANDROID_SDK_ROOT: this.sdk,
      ANDROID_AVD_HOME: path.join(home, 'avd'),
    };
    this.state = 'stopped'; // stopped | booting | ready | error
    this.message = '';
    this.width = 720;
    this.height = 1600;
    this.proc = null;
    this.console = null;
    this.consoleReady = false;
    this.inputQueue = Promise.resolve();
  }

  isInstalled() {
    return (
      fs.existsSync(this.adbPath) &&
      fs.existsSync(this.emulatorPath) &&
      fs.existsSync(path.join(this.home, 'avd', `${AVD_NAME}.avd`, 'config.ini'))
    );
  }

  _setState(state, message = '') {
    this.state = state;
    this.message = message;
    this.emit('state');
  }

  info() {
    return { state: this.state, message: this.message, width: this.width, height: this.height };
  }

  // ------------------------------------------------------------- adb ------

  adb(args, { timeout = 60000, encoding = 'utf8', device = true } = {}) {
    const full = device ? ['-s', this.serial, ...args] : args;
    return new Promise((resolve, reject) => {
      execFile(
        this.adbPath,
        full,
        { env: this.env, timeout, encoding, maxBuffer: 64 * 1024 * 1024 },
        (err, stdout, stderr) => {
          if (err) {
            // stderr goes last: callers show the final line, and that is where adb puts the reason.
            const text = `${encoding === 'utf8' ? stdout || '' : ''}\n${stderr || ''}`.trim();
            err.message = text || err.message;
            return reject(err);
          }
          resolve(stdout);
        }
      );
    });
  }

  shell(command, opts) {
    return this.adb(['shell', command], opts);
  }

  // adb install / install-multiple. Right after boot the package service can
  // still drop connections, so that kind of failure gets a second chance.
  async install(files) {
    const args = files.length > 1 ? ['install-multiple'] : ['install'];
    args.push('-r', '-t', '-g', ...files);
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.adb(args, { timeout: 10 * 60 * 1000 });
      } catch (err) {
        const transient = /Broken pipe|Can't find service|closed|device offline|Failure calling service/i.test(err.message);
        if (!transient || /INSTALL_/.test(err.message) || attempt >= 3) throw err;
        await sleep(4000);
      }
    }
  }

  // ------------------------------------------------------- lifecycle ------

  async start() {
    if (this.state === 'booting' || this.state === 'ready') return;
    this._setState('booting', 'Starting emulator…');
    try {
      await this.adb(['start-server'], { device: false });
      const devices = await this.adb(['devices'], { device: false });
      const alreadyRunning = new RegExp(`^${this.serial}\\s`, 'm').test(devices);
      if (alreadyRunning) {
        this.emit('log', 'Found an emulator that is already running, attaching to it.');
      } else {
        this._spawnEmulator();
      }
      await this._waitForBoot();
      await this._prepare();
      this._setState('ready');
    } catch (err) {
      this._setState('error', err.message);
    }
  }

  _spawnEmulator() {
    const args = [
      '-avd', AVD_NAME,
      '-port', String(this.port),
      '-no-window',
      '-no-audio',
      '-no-boot-anim',
      '-no-metrics',
      '-gpu', 'swiftshader_indirect',
    ];
    const env = { ...this.env };
    if (!this.accel) {
      // Pure software CPU emulation: works without KVM but is very slow.
      args.push('-accel', 'off');
      env.ANDROID_I_WANT_MY_TCG = 'yes';
    }
    this.emit('log', `emulator ${args.join(' ')}`);
    const proc = spawn(this.emulatorPath, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
    this.proc = proc;
    let lastLine = '';
    const onOutput = (data) => {
      for (const line of data.toString().split('\n')) {
        const text = line.trim();
        if (!text) continue;
        lastLine = text;
        this.emit('emulator-output', text);
      }
    };
    proc.stdout.on('data', onOutput);
    proc.stderr.on('data', onOutput);
    proc.on('error', (err) => {
      this.proc = null;
      this.bootError = new Error(`Could not start the emulator: ${err.message}`);
    });
    proc.on('exit', (code) => {
      this.proc = null;
      this.bootError = new Error(`Emulator exited (code ${code}). ${lastLine}`);
      if (this.state === 'ready') this._setState('error', this.bootError.message);
    });
    this.bootError = null;
  }

  async _waitForBoot() {
    const deadline = Date.now() + (this.accel ? 10 : 60) * 60 * 1000;
    const began = Date.now();
    while (Date.now() < deadline) {
      if (this.bootError) throw this.bootError;
      if (!this.proc) {
        // We attached to an emulator someone else started. If it has gone away
        // (for example it was just shutting down), start our own instead.
        const devices = await this.adb(['devices'], { device: false }).catch(() => '');
        if (!new RegExp(`^${this.serial}\\s`, 'm').test(devices)) {
          this.emit('log', 'That emulator went away, starting a new one.');
          this._spawnEmulator();
        }
      }
      try {
        const done = await this.shell('getprop sys.boot_completed', { timeout: 10000 });
        if (done.trim() === '1') return;
      } catch {
        // device not up yet
      }
      const secs = Math.round((Date.now() - began) / 1000);
      this._setState('booting', `Booting Android… ${secs}s`);
      await sleep(2000);
    }
    throw new Error('Android did not finish booting in time');
  }

  async _prepare() {
    // Keep the screen on, otherwise the video stream goes black after a while.
    await this.shell('svc power stayon true; settings put system screen_off_timeout 2147483647; input keyevent KEYCODE_WAKEUP; wm dismiss-keyguard').catch(() => {});
    try {
      const out = await this.shell('wm size');
      const m = /(?:Override|Physical) size: (\d+)x(\d+)/g;
      let match;
      let last = null;
      while ((match = m.exec(out))) last = match;
      if (last) {
        this.width = Number(last[1]);
        this.height = Number(last[2]);
      }
    } catch {
      // keep defaults
    }
    this._connectConsole();
  }

  // Shuts down the emulator if we were the ones who started it.
  async stop() {
    this._closeConsole();
    if (!this.proc) return;
    const proc = this.proc;
    const exited = new Promise((resolve) => proc.once('exit', resolve));
    await this.adb(['emu', 'kill'], { timeout: 5000 }).catch(() => proc.kill('SIGTERM'));
    await Promise.race([exited, sleep(20000).then(() => proc.kill('SIGKILL'))]);
  }

  // --------------------------------------------- console (touch input) ----

  _connectConsole() {
    this._closeConsole();
    const sock = net.connect(this.port, '127.0.0.1');
    this.console = sock;
    let banner = '';
    let authed = false;
    sock.setNoDelay(true);
    sock.on('data', (data) => {
      if (this.consoleReady) return;
      banner += data.toString();
      if (!/OK\r?\n$/.test(banner)) return;
      if (!authed && /Authentication required/i.test(banner)) {
        authed = true;
        banner = '';
        let token = '';
        try {
          token = fs.readFileSync(path.join(os.homedir(), '.emulator_console_auth_token'), 'utf8').trim();
        } catch {
          // an empty token file means "no auth"
        }
        sock.write(`auth ${token}\r\n`);
        return;
      }
      this.consoleReady = true;
    });
    const gone = () => {
      if (this.console !== sock) return;
      this.console = null;
      this.consoleReady = false;
      if (this.state === 'ready') setTimeout(() => this.state === 'ready' && !this.console && this._connectConsole(), 1000);
    };
    sock.on('close', gone);
    sock.on('error', gone);
  }

  _closeConsole() {
    if (this.console) this.console.destroy();
    this.console = null;
    this.consoleReady = false;
  }

  touch(x, y, down) {
    if (!this.consoleReady) return;
    const cx = Math.max(0, Math.min(this.width - 1, Math.round(x)));
    const cy = Math.max(0, Math.min(this.height - 1, Math.round(y)));
    this.console.write(`event mouse ${cx} ${cy} 0 ${down ? 1 : 0}\r\n`);
  }

  // Mouse wheel: a short finger drag. dy > 0 scrolls the content down.
  async scroll(x, y, dy) {
    if (this.scrolling) return;
    this.scrolling = true;
    try {
      const distance = Math.max(-400, Math.min(400, -dy * 1.5));
      const steps = 6;
      this.touch(x, y, true);
      for (let i = 1; i <= steps; i++) {
        await sleep(12);
        this.touch(x, y + (distance * i) / steps, true);
      }
      await sleep(40);
      this.touch(x, y + distance, false);
    } finally {
      this.scrolling = false;
    }
  }

  // ------------------------------------------------- keys and text --------

  _queueInput(command) {
    this.inputQueue = this.inputQueue.then(() => this.shell(command, { timeout: 15000 }).catch(() => {}));
    return this.inputQueue;
  }

  key(code) {
    if (!/^[A-Z0-9_]+$/.test(String(code))) return;
    return this._queueInput(`input keyevent ${code}`);
  }

  text(str) {
    // `input text` only understands printable ASCII; %s stands for a space.
    const clean = String(str).replace(/[^\x20-\x7e]/g, '');
    if (!clean) return;
    const escaped = clean.replace(/%/g, '%%').replace(/ /g, '%s').replace(/'/g, `'\\''`);
    return this._queueInput(`input text '${escaped}'`);
  }

  // -------------------------------------------------------- screen --------

  screenshot() {
    return this.adb(['exec-out', 'screencap', '-p'], { encoding: 'buffer', timeout: 20000 });
  }

  // Streams the screen as H.264 NAL units. Returns a function that stops it.
  // screenrecord quits after 3 minutes at most, so it is restarted in a loop;
  // every restart begins with fresh SPS/PPS and a keyframe.
  streamVideo(onNal, onFail) {
    let stopped = false;
    let proc = null;
    let quickFailures = 0;

    const run = () => {
      if (stopped) return;
      const started = Date.now();
      let gotData = false;
      const splitter = createNalSplitter(onNal);
      proc = spawn(
        this.adbPath,
        ['-s', this.serial, 'exec-out', 'screenrecord', '--output-format=h264', '--bit-rate', '8000000', '--time-limit', '180', '-'],
        { env: this.env, stdio: ['ignore', 'pipe', 'ignore'] }
      );
      proc.stdout.on('data', (chunk) => {
        gotData = true;
        splitter.push(chunk);
      });
      proc.on('error', () => {});
      proc.on('exit', () => {
        splitter.stop();
        if (stopped) return;
        if (!gotData || Date.now() - started < 3000) quickFailures++;
        else quickFailures = 0;
        if (quickFailures >= 3) return onFail();
        setTimeout(run, 200);
      });
    };
    run();

    return () => {
      stopped = true;
      if (proc) proc.kill('SIGKILL');
    };
  }
}

module.exports = { Device, createNalSplitter };
