'use strict';

const $ = (id) => document.getElementById(id);
const canvas = $('display');
const ctx = canvas.getContext('2d');
const veil = $('veil');
const veilText = $('veil-text');
const statusEl = $('status');
const statusText = $('status-text');
const logEl = $('log');
const appsEl = $('apps');
const appsEmpty = $('apps-empty');
const overlay = $('drop-overlay');

const wsBase = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`;
let device = { state: 'connecting', width: 720, height: 1600, message: '' };
let control = null;

// ------------------------------------------------------------ control -----

function send(msg) {
  if (control && control.readyState === WebSocket.OPEN) control.send(JSON.stringify(msg));
}

function connectControl() {
  control = new WebSocket(`${wsBase}/ws`);
  let seenLogs = false;
  control.onmessage = (event) => {
    const msg = JSON.parse(event.data);
    if (msg.t === 'state') applyState(msg);
    else if (msg.t === 'log') {
      if (!seenLogs) { logEl.textContent = ''; seenLogs = true; }
      addLog(msg);
    } else if (msg.t === 'apps') refreshApps();
  };
  control.onclose = () => {
    applyState({ state: 'offline', message: 'Lost connection to dropdroid. Is it still running?', width: device.width, height: device.height });
    setTimeout(connectControl, 1500);
  };
}

function applyState(next) {
  const wasReady = device.state === 'ready';
  device = next;
  const labels = { ready: 'Running', booting: 'Booting', error: 'Error', offline: 'Offline', stopped: 'Stopped' };
  statusText.textContent = labels[device.state] || device.state;
  statusEl.className = `status ${device.state === 'ready' ? 'ready' : device.state === 'error' || device.state === 'offline' ? 'error' : ''}`;

  if (device.state === 'ready') {
    canvas.style.aspectRatio = `${device.width} / ${device.height}`;
    if (!wasReady) {
      veilText.textContent = 'Connecting to the screen…';
      startVideo();
      refreshApps();
    }
  } else {
    stopVideo();
    veil.hidden = false;
    veil.classList.toggle('error', device.state === 'error' || device.state === 'offline');
    veilText.textContent = device.message || 'Starting…';
  }
}

function addLog(entry) {
  const li = document.createElement('li');
  if (entry.level === 'ok' || entry.level === 'error') li.className = entry.level;
  const time = document.createElement('time');
  time.textContent = new Date(entry.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const text = document.createElement('span');
  text.textContent = entry.text;
  li.append(time, text);
  logEl.append(li);
  logEl.scrollTop = logEl.scrollHeight;
}

// -------------------------------------------------------------- video -----

const START_CODE = new Uint8Array([0, 0, 0, 1]);
let video = null; // { socket, decoder }
let videoMode = 'VideoDecoder' in window ? 'h264' : 'png';
let decodeErrors = 0;
let retryTimer = null;

function annexB(...nals) {
  const out = new Uint8Array(nals.reduce((n, nal) => n + 4 + nal.length, 0));
  let p = 0;
  for (const nal of nals) {
    out.set(START_CODE, p);
    out.set(nal, p + 4);
    p += 4 + nal.length;
  }
  return out;
}

const sameBytes = (a, b) => a && b && a.length === b.length && a.every((v, i) => v === b[i]);
const hex = (n) => n.toString(16).padStart(2, '0');

function showFrame(source, width, height) {
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  ctx.drawImage(source, 0, 0);
  veil.hidden = true;
}

function stopVideo() {
  clearTimeout(retryTimer);
  if (!video) return;
  const old = video;
  video = null;
  old.socket.onclose = null;
  old.socket.close();
  if (old.decoder && old.decoder.state !== 'closed') old.decoder.close();
}

function restartVideo(delay = 800) {
  stopVideo();
  retryTimer = setTimeout(() => device.state === 'ready' && startVideo(), delay);
}

function startVideo() {
  stopVideo();
  const socket = new WebSocket(`${wsBase}/video?mode=${videoMode}`);
  socket.binaryType = 'arraybuffer';
  const session = { socket, decoder: null };
  video = session;
  socket.onclose = () => video === session && restartVideo();

  if (videoMode === 'png') {
    socket.onmessage = async (event) => {
      const bitmap = await createImageBitmap(new Blob([event.data], { type: 'image/png' }));
      if (video === session) showFrame(bitmap, bitmap.width, bitmap.height);
      bitmap.close();
    };
    return;
  }

  let sps = null;
  let pps = null;
  let configured = null; // the SPS the decoder is currently set up for
  let gotKey = false;

  const fail = (err) => {
    if (video !== session) return;
    console.warn('Video decoder error:', err);
    // After repeated trouble give up on H.264 and fall back to screenshots.
    if (++decodeErrors >= 3) videoMode = 'png';
    restartVideo(300);
  };

  const makeDecoder = () =>
    new VideoDecoder({
      output: (frame) => {
        if (video === session) showFrame(frame, frame.displayWidth, frame.displayHeight);
        frame.close();
        decodeErrors = 0;
      },
      error: fail,
    });

  socket.onmessage = (event) => {
    const nal = new Uint8Array(event.data);
    const type = nal[0] & 0x1f;
    try {
      if (type === 7) sps = nal;
      else if (type === 8) pps = nal;
      else if (type === 5) {
        if (!sps || !pps) return;
        if (!sameBytes(configured, sps)) {
          if (session.decoder && session.decoder.state !== 'closed') session.decoder.close();
          session.decoder = makeDecoder();
          session.decoder.configure({
            codec: `avc1.${hex(sps[1])}${hex(sps[2])}${hex(sps[3])}`,
            optimizeForLatency: true,
          });
          configured = sps;
        }
        gotKey = true;
        session.decoder.decode(
          new EncodedVideoChunk({ type: 'key', timestamp: performance.now() * 1000, data: annexB(sps, pps, nal) })
        );
      } else if (type === 1 && gotKey) {
        session.decoder.decode(
          new EncodedVideoChunk({ type: 'delta', timestamp: performance.now() * 1000, data: annexB(nal) })
        );
      }
    } catch (err) {
      fail(err);
    }
  };
}

// -------------------------------------------------------------- input -----

function toDevice(event) {
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) / rect.width) * device.width,
    y: ((event.clientY - rect.top) / rect.height) * device.height,
  };
}

let pressed = false;
let pendingMove = null;

canvas.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || device.state !== 'ready') return;
  canvas.focus();
  canvas.setPointerCapture(event.pointerId);
  pressed = true;
  send({ t: 'touch', ...toDevice(event), down: true });
  event.preventDefault();
});

canvas.addEventListener('pointermove', (event) => {
  if (!pressed) return;
  const first = !pendingMove;
  pendingMove = toDevice(event);
  if (first) {
    requestAnimationFrame(() => {
      if (pressed && pendingMove) send({ t: 'touch', ...pendingMove, down: true });
      pendingMove = null;
    });
  }
});

function release(event) {
  if (!pressed) return;
  pressed = false;
  pendingMove = null;
  send({ t: 'touch', ...toDevice(event), down: false });
}
canvas.addEventListener('pointerup', release);
canvas.addEventListener('pointercancel', release);
canvas.addEventListener('contextmenu', (event) => {
  event.preventDefault();
  send({ t: 'key', code: 'KEYCODE_BACK' });
});

let lastWheel = 0;
canvas.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault();
    const now = performance.now();
    if (now - lastWheel < 120 || device.state !== 'ready') return;
    lastWheel = now;
    const dy = event.deltaMode === 1 ? event.deltaY * 40 : event.deltaY;
    send({ t: 'scroll', ...toDevice(event), dy });
  },
  { passive: false }
);

const KEYS = {
  Enter: 'KEYCODE_ENTER',
  Backspace: 'KEYCODE_DEL',
  Delete: 'KEYCODE_FORWARD_DEL',
  Tab: 'KEYCODE_TAB',
  Escape: 'KEYCODE_BACK',
  ArrowUp: 'KEYCODE_DPAD_UP',
  ArrowDown: 'KEYCODE_DPAD_DOWN',
  ArrowLeft: 'KEYCODE_DPAD_LEFT',
  ArrowRight: 'KEYCODE_DPAD_RIGHT',
  Home: 'KEYCODE_MOVE_HOME',
  End: 'KEYCODE_MOVE_END',
  PageUp: 'KEYCODE_PAGE_UP',
  PageDown: 'KEYCODE_PAGE_DOWN',
};

// Typed characters are batched so fast typing becomes one command.
let typed = '';
let typedTimer = null;
function flushTyped() {
  clearTimeout(typedTimer);
  if (typed) send({ t: 'text', text: typed });
  typed = '';
}

canvas.addEventListener('keydown', (event) => {
  if (event.ctrlKey || event.metaKey || event.altKey) return; // leaves Ctrl+V to the paste handler
  if (KEYS[event.key]) {
    flushTyped();
    send({ t: 'key', code: KEYS[event.key] });
  } else if (event.key.length === 1) {
    typed += event.key;
    clearTimeout(typedTimer);
    typedTimer = setTimeout(flushTyped, 150);
  } else {
    return;
  }
  event.preventDefault();
});

document.addEventListener('paste', (event) => {
  if (document.activeElement !== canvas) return;
  const text = event.clipboardData.getData('text');
  if (text) send({ t: 'text', text });
  event.preventDefault();
});

for (const button of document.querySelectorAll('button[data-key]')) {
  button.addEventListener('click', () => send({ t: 'key', code: button.dataset.key }));
}

// --------------------------------------------------------------- apps -----

const ICON_OPEN = '<svg viewBox="0 0 24 24"><path d="M8 5.500v13l10-6.500z"/></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12h8l1-12"/></svg>';

async function refreshApps() {
  if (device.state !== 'ready') return;
  let apps = [];
  try {
    apps = (await (await fetch('/api/apps')).json()).apps || [];
  } catch {
    return;
  }
  appsEl.textContent = '';
  appsEmpty.hidden = apps.length > 0;
  for (const pkg of apps) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    name.textContent = pkg;
    name.title = pkg;

    const open = document.createElement('button');
    open.innerHTML = ICON_OPEN;
    open.title = `Open ${pkg}`;
    open.onclick = () => fetch(`/api/apps/launch?pkg=${encodeURIComponent(pkg)}`, { method: 'POST' });

    const remove = document.createElement('button');
    remove.innerHTML = ICON_REMOVE;
    remove.className = 'danger';
    remove.title = `Uninstall ${pkg}`;
    remove.onclick = async () => {
      if (!confirm(`Uninstall ${pkg} and delete its data?`)) return;
      await fetch(`/api/apps/uninstall?pkg=${encodeURIComponent(pkg)}`, { method: 'POST' });
    };

    li.append(name, open, remove);
    appsEl.append(li);
  }
}

// --------------------------------------------------------------- drop -----

async function upload(files) {
  for (const file of files) {
    if (device.state !== 'ready') {
      addLog({ level: 'error', time: Date.now(), text: `${file.name}: the emulator is not ready yet.` });
      continue;
    }
    addLog({ level: 'info', time: Date.now(), text: `Uploading ${file.name} (${(file.size / 1048576).toFixed(1)} MB)…` });
    try {
      // Results and errors come back through the activity log.
      await fetch(`/api/drop?name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
    } catch (err) {
      addLog({ level: 'error', time: Date.now(), text: `${file.name}: upload failed (${err.message})` });
    }
  }
}

const hasFiles = (event) => event.dataTransfer && [...event.dataTransfer.types].includes('Files');
let dragDepth = 0;

window.addEventListener('dragenter', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth++;
  overlay.classList.add('active');
});
window.addEventListener('dragover', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', (event) => {
  if (!hasFiles(event)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) overlay.classList.remove('active');
});
window.addEventListener('drop', (event) => {
  if (!hasFiles(event)) return;
  event.preventDefault();
  dragDepth = 0;
  overlay.classList.remove('active');
  upload([...event.dataTransfer.files]);
});

$('picker').addEventListener('change', (event) => {
  upload([...event.target.files]);
  event.target.value = '';
});

connectControl();
