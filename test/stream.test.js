'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const { createNalSplitter } = require('../lib/device');
const ws = require('../lib/ws');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('NAL splitter handles 3 and 4 byte start codes across chunk boundaries', async () => {
  const nals = [];
  const splitter = createNalSplitter((nal) => nals.push([...nal]), 10);
  const stream = Buffer.from([0, 0, 0, 1, 0x67, 1, 2, 0, 0, 0, 1, 0x68, 3, 0, 0, 1, 0x65, 4, 5, 6]);
  for (const byte of stream) splitter.push(Buffer.from([byte])); // worst case: one byte at a time
  assert.deepStrictEqual(nals, [[0x67, 1, 2], [0x68, 3]]);
  await sleep(40); // the last unit is released once the stream pauses
  assert.deepStrictEqual(nals, [[0x67, 1, 2], [0x68, 3], [0x65, 4, 5, 6]]);
  splitter.push(Buffer.from([0, 0, 1, 0x41, 9]));
  await sleep(40);
  assert.deepStrictEqual(nals[3], [0x41, 9]);
});

test('WebSocket server echoes text and large binary messages', async () => {
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const client = ws.accept(req, socket);
    client.on('message', (data) => client.send(data));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/`);
  socket.binaryType = 'arraybuffer';
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  const next = () => new Promise((resolve) => { socket.onmessage = (e) => resolve(e.data); });

  let reply = next();
  socket.send('zdravo ✓');
  assert.strictEqual(await reply, 'zdravo ✓');

  for (const size of [10, 300, 70000]) {
    const payload = new Uint8Array(size).map((_, i) => i % 251);
    reply = next();
    socket.send(payload);
    assert.deepStrictEqual(new Uint8Array(await reply), payload);
  }
  socket.close();
  await new Promise((r) => server.close(r));
});
