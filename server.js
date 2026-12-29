#!/usr/bin/env node
// dropdroid: an Android emulator you use from the browser. Drop an APK on the
// page and it is installed and launched. No npm dependencies.
'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { pipeline } = require('stream/promises');

const ws = require('./lib/ws');
const apk = require('./lib/apk');
const { Device } = require('./lib/device');

const argv = process.argv.slice(2);
const HOME = process.env.DROPDROID_HOME || path.join(os.homedir(), '.dropdroid');
const HOST = process.env.DROPDROID_HOST || '127.0.0.1';
const PORT = Number(process.env.DROPDROID_PORT || 7070);
const PUBLIC = path.join(__dirname, 'public');
const UPLOADS = path.join(HOME, 'uploads');
const MAX_UPLOAD = 4 * 1024 * 1024 * 1024;

const device = new Device({ home: HOME, accel: !argv.includes('--no-accel') });

if (!device.isInstalled()) {
  console.error('dropdroid is not set up yet. Run ./setup.sh first.');
  process.exit(1);
}

// ------------------------------------------------------------ clients -----

const controlClients = new Set();
const history = []; // recent log lines, replayed to a browser that connects late

function broadcast(msg) {
  const text = JSON.stringify(msg);
  for (const client of controlClients) client.send(text);
}

function log(text, level = 'info') {
  const entry = { t: 'log', text, level, time: Date.now() };
  history.push(entry);
  if (history.length > 200) history.shift();
  console.log(`[${level}] ${text}`);
  broadcast(entry);
}

device.on('state', () => broadcast({ t: 'state', ...device.info() }));
device.on('log', (text) => log(text));
device.on('emulator-output', (text) => console.log(`[emulator] ${text}`));

// ---------------------------------------------------------- installing ----

const FRIENDLY = [
  [/INSTALL_FAILED_NO_MATCHING_ABIS/, 'This app only ships native code for a CPU type the emulator cannot run.'],
  [/INSTALL_FAILED_UPDATE_INCOMPATIBLE|INSTALL_FAILED_VERSION_DOWNGRADE/, 'A different build of this app is already installed. Uninstall it from the app list and drop the file again.'],
  [/INSTALL_FAILED_INSUFFICIENT_STORAGE/, 'The emulator is out of storage. Uninstall some apps first.'],
  [/INSTALL_FAILED_OLDER_SDK/, 'This app needs a newer Android version than the emulator runs.'],
  [/INSTALL_PARSE_FAILED|INSTALL_FAILED_INVALID_APK/, 'Android could not read this APK. The file may be damaged or unsigned.'],
  [/INSTALL_FAILED_MISSING_SPLIT/, 'This is only one part of a split app. Drop the full .xapk / .apks bundle instead.'],
];

function explain(err) {
  const raw = String(err.message || err);
  const hit = FRIENDLY.find(([re]) => re.test(raw));
  const code = /INSTALL_[A-Z_]+/.exec(raw);
  if (hit) return `${hit[1]}${code ? ` (${code[0]})` : ''}`;
  return raw.split('\n').filter(Boolean).pop() || 'Unknown error';
}

async function launch(pkg) {
  const out = await device.shell(`monkey -p ${pkg} -c android.intent.category.LAUNCHER 1 2>&1`);
  if (/No activities found/i.test(out)) return false;
  return true;
}

// From a bundle of split APKs, drop native-code splits for CPUs the device
// does not have (when a matching one exists) so the right libraries get used.
async function pickSplits(names) {
  const abiOf = (n) => {
    const m = /(arm64[_-]v8a|armeabi[_-]v7a|armeabi|x86[_-]64|x86)(?=[._-]|$)/i.exec(path.basename(n, '.apk'));
    return m ? m[1].toLowerCase().replace(/-/g, '_') : null;
  };
  const withAbi = names.filter(abiOf);
  if (!withAbi.length) return names;
  let deviceAbis = ['x86_64', 'arm64_v8a'];
  try {
    const prop = await device.shell('getprop ro.product.cpu.abilist');
    deviceAbis = prop.trim().split(',').map((a) => a.replace(/-/g, '_'));
  } catch {
    // keep the default guess
  }
  const best = deviceAbis.find((abi) => withAbi.some((n) => abiOf(n) === abi));
  if (!best) return names;
  return names.filter((n) => !abiOf(n) || abiOf(n) === best);
}

async function installBundle(file, names) {
  const dir = fs.mkdtempSync(path.join(UPLOADS, 'bundle-'));
  const zip = new apk.Zip(file);
  try {
    const chosen = await pickSplits(names);
    const files = [];
    let pkg = null;
    for (const [i, name] of chosen.entries()) {
      const dest = path.join(dir, `${i}.apk`);
      await zip.extract(name, dest);
      files.push(dest);
      if (!pkg) {
        try {
          const manifest = apk.readManifest(dest);
          if (!manifest.split) pkg = manifest.package;
        } catch {
          // not the base APK, or unreadable; adb will complain if it matters
        }
      }
    }
    log(`Installing ${files.length} split APKs…`);
    await device.install(files);
    return pkg;
  } finally {
    zip.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function handleDrop(file, name) {
  if (device.state !== 'ready') throw new Error('The emulator is not ready yet.');
  const info = apk.inspect(file);

  if (info.kind === 'other') {
    const safe = name.replace(/[^\w.\- ()]/g, '_');
    log(`${name} is not an app, copying it to the Downloads folder…`);
    await device.adb(['push', file, `/sdcard/Download/${safe}`], { timeout: 10 * 60 * 1000 });
    await device
      .shell(`am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d 'file:///sdcard/Download/${safe}'`)
      .catch(() => {});
    log(`Copied to Downloads/${safe}`, 'ok');
    return { kind: 'file', path: `/sdcard/Download/${safe}` };
  }

  let pkg;
  if (info.kind === 'apk') {
    pkg = info.manifest && info.manifest.package;
    const version = info.manifest && info.manifest.versionName ? ` ${info.manifest.versionName}` : '';
    log(`Installing ${pkg || name}${version}…`);
    // adb refuses files whose name does not end in .apk
    const named = `${file}.apk`;
    fs.renameSync(file, named);
    try {
      await device.install([named]);
    } finally {
      fs.rmSync(named, { force: true });
    }
  } else {
    pkg = await installBundle(file, info.apks);
  }

  if (!pkg) {
    log(`Installed ${name}. Open it from the app drawer.`, 'ok');
    return { kind: 'app', launched: false };
  }
  const launched = await launch(pkg);
  log(launched ? `Installed and launched ${pkg}` : `Installed ${pkg} (it has no launcher icon to open)`, 'ok');
  broadcast({ t: 'apps' });
  return { kind: 'app', package: pkg, launched };
}

// Drops are handled one at a time so two installs never overlap.
let dropQueue = Promise.resolve();
function enqueueDrop(file, name) {
  const run = dropQueue.then(() => handleDrop(file, name));
  dropQueue = run.catch(() => {});
  return run;
}

// ---------------------------------------------------------------- http ----

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

// Only pages served by this server may talk to it. Without this any website
// open in the same browser could install apps into the emulator.
function isTrusted(req) {
  const host = String(req.headers.host || '');
  if (HOST === '127.0.0.1' && !/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host)) return false;
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === host;
  } catch {
    return false;
  }
}

const validPackage = (p) => typeof p === 'string' && /^[A-Za-z0-9_.]+$/.test(p);

async function receiveUpload(req) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > MAX_UPLOAD) throw new Error('File is too large');
  fs.mkdirSync(UPLOADS, { recursive: true });
  const file = path.join(UPLOADS, `drop-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  let size = 0;
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_UPLOAD) req.destroy(new Error('File is too large'));
  });
  try {
    await pipeline(req, fs.createWriteStream(file));
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
  return file;
}

async function handleApi(req, res, url) {
  const route = `${req.method} ${url.pathname}`;

  if (route === 'GET /api/state') return sendJson(res, 200, device.info());

  if (route === 'POST /api/drop') {
    const name = path.basename(url.searchParams.get('name') || 'file').slice(0, 200) || 'file';
    const file = await receiveUpload(req);
    try {
      return sendJson(res, 200, { ok: true, ...(await enqueueDrop(file, name)) });
    } catch (err) {
      const message = explain(err);
      log(`${name}: ${message}`, 'error');
      return sendJson(res, 200, { ok: false, error: message });
    } finally {
      fs.rmSync(file, { force: true });
    }
  }

  if (route === 'GET /api/apps') {
    const out = await device.shell('pm list packages -3');
    const apps = out.split('\n').map((l) => l.trim().replace(/^package:/, '')).filter(Boolean).sort();
    return sendJson(res, 200, { apps });
  }

  if (route === 'POST /api/apps/launch' || route === 'POST /api/apps/uninstall') {
    const pkg = url.searchParams.get('pkg');
    if (!validPackage(pkg)) return sendJson(res, 400, { ok: false, error: 'Bad package name' });
    if (route.endsWith('launch')) {
      const launched = await launch(pkg);
      if (!launched) log(`${pkg} has no launcher icon to open`, 'error');
      return sendJson(res, 200, { ok: launched });
    }
    await device.adb(['uninstall', pkg]);
    log(`Uninstalled ${pkg}`, 'ok');
    broadcast({ t: 'apps' });
    return sendJson(res, 200, { ok: true });
  }

  if (route === 'GET /api/screenshot') {
    const png = await device.screenshot();
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Disposition': `attachment; filename="dropdroid-${Date.now()}.png"`,
      'Cache-Control': 'no-store',
    });
    return res.end(png);
  }

  sendJson(res, 404, { ok: false, error: 'Not found' });
}

function serveStatic(req, res, url) {
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const file = path.join(PUBLIC, rel);
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    return res.end('Not found');
  }
  res.writeHead(200, {
    'Content-Type': MIME[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-store',
  });
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (!isTrusted(req)) {
    res.writeHead(403, { 'Content-Type': 'text/plain' });
    return res.end('Forbidden');
  }
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, res, url).catch((err) => {
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: explain(err) });
      else res.end();
    });
    return;
  }
  if (req.method !== 'GET') {
    res.writeHead(405);
    return res.end();
  }
  serveStatic(req, res, url);
});

// ----------------------------------------------------------- websockets ---

function controlSocket(client) {
  controlClients.add(client);
  client.send(JSON.stringify({ t: 'state', ...device.info() }));
  for (const entry of history) client.send(JSON.stringify(entry));
  client.on('close', () => controlClients.delete(client));
  client.on('message', (raw) => {
    if (device.state !== 'ready') return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.t === 'touch') device.touch(Number(msg.x), Number(msg.y), Boolean(msg.down));
    else if (msg.t === 'scroll') device.scroll(Number(msg.x), Number(msg.y), Number(msg.dy));
    else if (msg.t === 'key') device.key(msg.code);
    else if (msg.t === 'text') device.text(msg.text);
  });
}

// mode=h264: every message is one NAL unit. mode=png: every message is a PNG.
function videoSocket(client, mode) {
  if (device.state !== 'ready') return client.close();

  if (mode === 'png') {
    let alive = true;
    client.on('close', () => { alive = false; });
    (async () => {
      while (alive && device.state === 'ready') {
        try {
          const png = await device.screenshot();
          if (alive) client.send(png);
        } catch {
          await new Promise((r) => setTimeout(r, 500));
        }
        while (alive && client.bufferedAmount > 0) await new Promise((r) => setTimeout(r, 10));
      }
      client.close();
    })();
    return;
  }

  const stop = device.streamVideo(
    (nal) => {
      // A browser that cannot keep up is cut off; it reconnects and starts clean.
      if (client.bufferedAmount > 16 * 1024 * 1024) return client.close();
      client.send(nal);
    },
    () => client.close()
  );
  client.on('close', stop);
}

server.on('upgrade', (req, socket) => {
  const url = new URL(req.url, 'http://localhost');
  if (!isTrusted(req)) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  if (url.pathname !== '/ws' && url.pathname !== '/video') return socket.end('HTTP/1.1 404 Not Found\r\n\r\n');
  const client = ws.accept(req, socket);
  if (!client) return;
  if (url.pathname === '/ws') controlSocket(client);
  else videoSocket(client, url.searchParams.get('mode') === 'png' ? 'png' : 'h264');
});

// ------------------------------------------------------------- startup ----

function openBrowser(url) {
  let command = 'xdg-open';
  let args = [url];
  try {
    if (/microsoft/i.test(fs.readFileSync('/proc/version', 'utf8'))) {
      command = 'cmd.exe';
      args = ['/c', 'start', '', url];
    }
  } catch {
    // not Linux, fall through to xdg-open
  }
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, cwd: fs.existsSync('/mnt/c') ? '/mnt/c' : undefined });
    child.on('error', () => {});
    child.unref();
  } catch {
    // opening the browser is a convenience only
  }
}

server.on('error', (err) => {
  console.error(err.code === 'EADDRINUSE' ? `Port ${PORT} is already in use. Is dropdroid already running?` : err.message);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  dropdroid is running at ${url}\n`);
  fs.rmSync(UPLOADS, { recursive: true, force: true });
  if (!argv.includes('--no-open')) openBrowser(url);
  device.start();
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('\nShutting down the emulator…');
  server.close();
  for (const client of controlClients) client.close();
  await device.stop();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGHUP', shutdown); // the terminal window was closed
