'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const apk = require('../lib/apk');

// --- builders for synthetic test data ---------------------------------------

function stringPool(strings, utf8) {
  const blobs = strings.map((s) => {
    if (utf8) {
      const bytes = Buffer.from(s, 'utf8');
      return Buffer.concat([Buffer.from([s.length, bytes.length]), bytes, Buffer.from([0])]);
    }
    const head = Buffer.alloc(2);
    head.writeUInt16LE(s.length);
    return Buffer.concat([head, Buffer.from(s, 'utf16le'), Buffer.alloc(2)]);
  });
  const offsets = Buffer.alloc(strings.length * 4);
  let at = 0;
  blobs.forEach((b, i) => { offsets.writeUInt32LE(at, i * 4); at += b.length; });
  let data = Buffer.concat(blobs);
  if (data.length % 4) data = Buffer.concat([data, Buffer.alloc(4 - (data.length % 4))]);
  const header = Buffer.alloc(28);
  header.writeUInt16LE(0x0001, 0);
  header.writeUInt16LE(28, 2);
  header.writeUInt32LE(28 + offsets.length + data.length, 4);
  header.writeUInt32LE(strings.length, 8);
  header.writeUInt32LE(utf8 ? 0x100 : 0, 16);
  header.writeUInt32LE(28 + offsets.length, 20);
  return Buffer.concat([header, offsets, data]);
}

// attrs: [nameIndex, rawStringIndex or -1, dataType, data]
function startElement(nameIndex, attrs) {
  const buf = Buffer.alloc(36 + attrs.length * 20);
  buf.writeUInt16LE(0x0102, 0);
  buf.writeUInt16LE(16, 2);
  buf.writeUInt32LE(buf.length, 4);
  buf.writeInt32LE(-1, 16); // namespace
  buf.writeUInt32LE(nameIndex, 20);
  buf.writeUInt16LE(20, 24); // attributeStart
  buf.writeUInt16LE(20, 26); // attributeSize
  buf.writeUInt16LE(attrs.length, 28);
  attrs.forEach(([name, raw, type, data], i) => {
    const a = 36 + i * 20;
    buf.writeInt32LE(-1, a);
    buf.writeUInt32LE(name, a + 4);
    buf.writeInt32LE(raw, a + 8);
    buf.writeUInt16LE(8, a + 12);
    buf[a + 15] = type;
    buf.writeUInt32LE(data >>> 0, a + 16);
  });
  return buf;
}

function manifest({ utf8 = false } = {}) {
  // Index 0 and 1 carry resource ids (versionCode, versionName), like aapt emits.
  const strings = ['versionCode', 'versionName', 'package', 'manifest', 'com.example.app', '1.2.3'];
  const pool = stringPool(strings, utf8);
  const resMap = Buffer.alloc(16);
  resMap.writeUInt16LE(0x0180, 0);
  resMap.writeUInt16LE(8, 2);
  resMap.writeUInt32LE(16, 4);
  resMap.writeUInt32LE(0x0101021b, 8);
  resMap.writeUInt32LE(0x0101021c, 12);
  const element = startElement(3, [
    [0, -1, 0x10, 42],
    [1, 5, 0x03, 5],
    [2, 4, 0x03, 4],
  ]);
  const header = Buffer.alloc(8);
  header.writeUInt16LE(0x0003, 0);
  header.writeUInt16LE(8, 2);
  header.writeUInt32LE(8 + pool.length + resMap.length + element.length, 4);
  return Buffer.concat([header, pool, resMap, element]);
}

function zip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const [name, content, deflate] of files) {
    const data = deflate ? zlib.deflateRawSync(content) : content;
    const nameBuf = Buffer.from(name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(deflate ? 8 : 0, 8);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(deflate ? 8 : 0, 10);
    entry.writeUInt32LE(data.length, 20);
    entry.writeUInt32LE(content.length, 24);
    entry.writeUInt16LE(nameBuf.length, 28);
    entry.writeUInt32LE(offset, 42);
    locals.push(local, nameBuf, data);
    central.push(entry, nameBuf);
    offset += 30 + nameBuf.length + data.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, dir, end]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dropdroid-test-'));
test.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
const write = (name, data) => {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, data);
  return file;
};

// --- tests -------------------------------------------------------------------

for (const utf8 of [false, true]) {
  test(`parseManifest reads package and version (${utf8 ? 'UTF-8' : 'UTF-16'} strings)`, () => {
    assert.deepStrictEqual(apk.parseManifest(manifest({ utf8 })), {
      package: 'com.example.app',
      versionName: '1.2.3',
      versionCode: 42,
      split: null,
    });
  });
}

test('parseManifest rejects plain-text XML', () => {
  assert.throws(() => apk.parseManifest(Buffer.from('<manifest package="x"/>')));
});

test('inspect recognises an APK, deflated or stored', () => {
  for (const deflate of [true, false]) {
    const file = write(`app-${deflate}.apk`, zip([['classes.dex', Buffer.from('dex'), false], ['AndroidManifest.xml', manifest(), deflate]]));
    const info = apk.inspect(file);
    assert.strictEqual(info.kind, 'apk');
    assert.strictEqual(info.manifest.package, 'com.example.app');
  }
});

test('inspect recognises a bundle of split APKs and can extract them', async () => {
  const base = zip([['AndroidManifest.xml', manifest(), true]]);
  const file = write('app.xapk', zip([['base.apk', base, true], ['config.x86_64.apk', base, false], ['manifest.json', Buffer.from('{}'), true]]));
  const info = apk.inspect(file);
  assert.strictEqual(info.kind, 'bundle');
  assert.deepStrictEqual(info.apks, ['base.apk', 'config.x86_64.apk']);

  const archive = new apk.Zip(file);
  for (const name of info.apks) {
    const dest = path.join(tmp, `out-${name}`);
    await archive.extract(name, dest);
    assert.ok(fs.readFileSync(dest).equals(base));
    assert.strictEqual(apk.readManifest(dest).package, 'com.example.app');
  }
  archive.close();
});

test('inspect treats everything else as a plain file', () => {
  assert.strictEqual(apk.inspect(write('photo.jpg', Buffer.from('not a zip at all, just some bytes'))).kind, 'other');
  assert.strictEqual(apk.inspect(write('docs.zip', zip([['readme.txt', Buffer.from('hi'), true]]))).kind, 'other');
  assert.strictEqual(apk.inspect(write('empty.bin', Buffer.alloc(0))).kind, 'other');
});
