// Minimal WebSocket server (RFC 6455) on top of Node's http 'upgrade' event.
// Just enough for dropdroid: text + binary messages, ping/pong, close.
'use strict';

const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_MESSAGE = 1 << 20; // clients only ever send small JSON messages

class WebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.open = true;
    this.buf = Buffer.alloc(0);
    this.fragments = [];
    this.fragOpcode = 0;
    socket.setNoDelay(true);
    socket.on('data', (d) => this._onData(d));
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }

  get bufferedAmount() {
    return this.socket.writableLength;
  }

  send(data) {
    if (!this.open) return;
    const binary = Buffer.isBuffer(data);
    this._frame(binary ? 2 : 1, binary ? data : Buffer.from(String(data)));
  }

  close() {
    if (!this.open) return;
    this._frame(8, Buffer.alloc(0));
    this.socket.end();
    this._closed();
  }

  _frame(opcode, payload) {
    const len = payload.length;
    let head;
    if (len < 126) {
      head = Buffer.from([0x80 | opcode, len]);
    } else if (len < 65536) {
      head = Buffer.alloc(4);
      head[0] = 0x80 | opcode;
      head[1] = 126;
      head.writeUInt16BE(len, 2);
    } else {
      head = Buffer.alloc(10);
      head[0] = 0x80 | opcode;
      head[1] = 127;
      head.writeBigUInt64BE(BigInt(len), 2);
    }
    this.socket.write(head);
    this.socket.write(payload);
  }

  _closed() {
    if (!this.open) return;
    this.open = false;
    this.socket.destroy();
    this.emit('close');
  }

  _onData(chunk) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    for (;;) {
      const b = this.buf;
      if (b.length < 2) return;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) return;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) return;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(MAX_MESSAGE)) return this.close();
        len = Number(big);
        off = 10;
      }
      if (!masked || len > MAX_MESSAGE) return this.close();
      if (b.length < off + 4 + len) return;
      const mask = b.subarray(off, off + 4);
      const payload = Buffer.from(b.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) payload[i] ^= mask[i & 3];
      this.buf = b.subarray(off + 4 + len);

      if (opcode === 8) return this.close();
      if (opcode === 9) { this._frame(10, payload); continue; }
      if (opcode === 10) continue;

      if (opcode !== 0) { this.fragments = []; this.fragOpcode = opcode; }
      this.fragments.push(payload);
      if (!fin) continue;
      const whole = this.fragments.length === 1 ? this.fragments[0] : Buffer.concat(this.fragments);
      this.fragments = [];
      this.emit('message', this.fragOpcode === 1 ? whole.toString('utf8') : whole);
    }
  }
}

// Completes the handshake for an http 'upgrade' request and returns a WebSocket.
function accept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') {
    socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    return null;
  }
  const hash = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
      'Upgrade: websocket\r\n' +
      'Connection: Upgrade\r\n' +
      `Sec-WebSocket-Accept: ${hash}\r\n\r\n`
  );
  return new WebSocket(socket);
}

module.exports = { accept, WebSocket };
