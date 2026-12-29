// Reads just enough of an APK to know what it is: a tiny ZIP reader plus a
// parser for Android's binary XML (AndroidManifest.xml).
'use strict';

const fs = require('fs');
const zlib = require('zlib');

// ---------------------------------------------------------------- ZIP -------

class Zip {
  constructor(file) {
    this.fd = fs.openSync(file, 'r');
    this.size = fs.fstatSync(this.fd).size;
    this.entries = this._readDirectory();
  }

  close() {
    fs.closeSync(this.fd);
  }

  _read(pos, len) {
    const buf = Buffer.alloc(len);
    let got = 0;
    while (got < len) {
      const n = fs.readSync(this.fd, buf, got, len - got, pos + got);
      if (n === 0) throw new Error('Unexpected end of file');
      got += n;
    }
    return buf;
  }

  _readDirectory() {
    // The end-of-central-directory record sits in the last 64 KB + 22 bytes.
    const tailLen = Math.min(this.size, 65557);
    if (tailLen < 22) throw new Error('Not a ZIP/APK file');
    const tail = this._read(this.size - tailLen, tailLen);
    let eocd = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error('Not a ZIP/APK file');
    const count = tail.readUInt16LE(eocd + 10);
    const dirSize = tail.readUInt32LE(eocd + 12);
    const dirOffset = tail.readUInt32LE(eocd + 16);
    if (dirOffset === 0xffffffff || count === 0xffff) throw new Error('ZIP64 archives are not supported');

    const dir = this._read(dirOffset, dirSize);
    const entries = new Map();
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > dir.length || dir.readUInt32LE(p) !== 0x02014b50) throw new Error('Corrupt ZIP directory');
      const nameLen = dir.readUInt16LE(p + 28);
      const extraLen = dir.readUInt16LE(p + 30);
      const commentLen = dir.readUInt16LE(p + 32);
      const name = dir.toString('utf8', p + 46, p + 46 + nameLen);
      entries.set(name, {
        name,
        method: dir.readUInt16LE(p + 10),
        compressedSize: dir.readUInt32LE(p + 20),
        size: dir.readUInt32LE(p + 24),
        headerOffset: dir.readUInt32LE(p + 42),
      });
      p += 46 + nameLen + extraLen + commentLen;
    }
    return entries;
  }

  _dataOffset(entry) {
    const local = this._read(entry.headerOffset, 30);
    if (local.readUInt32LE(0) !== 0x04034b50) throw new Error('Corrupt ZIP entry');
    return entry.headerOffset + 30 + local.readUInt16LE(26) + local.readUInt16LE(28);
  }

  // Small entries only (manifests); returns a Buffer.
  read(name) {
    const entry = this.entries.get(name);
    if (!entry) return null;
    const raw = this._read(this._dataOffset(entry), entry.compressedSize);
    if (entry.method === 0) return raw;
    if (entry.method === 8) return zlib.inflateRawSync(raw);
    throw new Error(`Unsupported ZIP compression method ${entry.method}`);
  }

  // Streams an entry of any size to a file on disk.
  extract(name, dest) {
    const entry = this.entries.get(name);
    if (!entry) return Promise.reject(new Error(`No such entry: ${name}`));
    if (entry.method !== 0 && entry.method !== 8) {
      return Promise.reject(new Error(`Unsupported ZIP compression method ${entry.method}`));
    }
    const start = this._dataOffset(entry);
    return new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      out.on('error', reject).on('finish', resolve);
      if (entry.compressedSize === 0) return out.end();
      const src = fs.createReadStream(null, {
        fd: this.fd,
        autoClose: false,
        start,
        end: start + entry.compressedSize - 1,
      });
      src.on('error', reject);
      if (entry.method === 0) src.pipe(out);
      else src.pipe(zlib.createInflateRaw().on('error', reject)).pipe(out);
    });
  }
}

// ---------------------------------------------------------- binary XML -----

const RES_STRING_POOL = 0x0001;
const RES_XML = 0x0003;
const RES_XML_START_ELEMENT = 0x0102;
const RES_XML_RESOURCE_MAP = 0x0180;
const TYPE_STRING = 0x03;
const ATTR_VERSION_CODE = 0x0101021b;
const ATTR_VERSION_NAME = 0x0101021c;

function readStringPool(buf, start) {
  const headerSize = buf.readUInt16LE(start + 2);
  const count = buf.readUInt32LE(start + 8);
  const utf8 = (buf.readUInt32LE(start + 16) & 0x100) !== 0;
  const stringsStart = start + buf.readUInt32LE(start + 20);
  const strings = new Array(count);
  for (let i = 0; i < count; i++) {
    let p = stringsStart + buf.readUInt32LE(start + headerSize + i * 4);
    if (utf8) {
      if (buf[p] & 0x80) p += 2; else p += 1; // length in UTF-16 units, unused
      let len = buf[p++];
      if (len & 0x80) len = ((len & 0x7f) << 8) | buf[p++];
      strings[i] = buf.toString('utf8', p, p + len);
    } else {
      let len = buf.readUInt16LE(p);
      p += 2;
      if (len & 0x8000) { len = ((len & 0x7fff) << 16) | buf.readUInt16LE(p); p += 2; }
      strings[i] = buf.toString('utf16le', p, p + len * 2);
    }
  }
  return strings;
}

// Returns { package, versionName, versionCode, split } from a binary manifest.
function parseManifest(buf) {
  if (buf.length < 8 || buf.readUInt16LE(0) !== RES_XML) throw new Error('AndroidManifest.xml is not binary XML');
  let strings = [];
  let resourceIds = [];
  let p = buf.readUInt16LE(2);
  while (p + 8 <= buf.length) {
    const type = buf.readUInt16LE(p);
    const headerSize = buf.readUInt16LE(p + 2);
    const size = buf.readUInt32LE(p + 4);
    if (size < 8) break;
    if (type === RES_STRING_POOL) {
      strings = readStringPool(buf, p);
    } else if (type === RES_XML_RESOURCE_MAP) {
      for (let q = p + headerSize; q + 4 <= p + size; q += 4) resourceIds.push(buf.readUInt32LE(q));
    } else if (type === RES_XML_START_ELEMENT) {
      const ext = p + headerSize;
      if (strings[buf.readUInt32LE(ext + 4)] === 'manifest') {
        const attrStart = ext + buf.readUInt16LE(ext + 8);
        const attrSize = buf.readUInt16LE(ext + 10);
        const attrCount = buf.readUInt16LE(ext + 12);
        const info = { package: null, versionName: null, versionCode: null, split: null };
        for (let i = 0; i < attrCount; i++) {
          const a = attrStart + i * attrSize;
          const nameIdx = buf.readUInt32LE(a + 4);
          const rawIdx = buf.readInt32LE(a + 8);
          const dataType = buf[a + 15];
          const data = buf.readUInt32LE(a + 16);
          const text = rawIdx >= 0 ? strings[rawIdx] : dataType === TYPE_STRING ? strings[data] : null;
          const resId = resourceIds[nameIdx];
          const name = strings[nameIdx];
          if (resId === ATTR_VERSION_CODE || (!resId && name === 'versionCode')) info.versionCode = data;
          else if (resId === ATTR_VERSION_NAME || (!resId && name === 'versionName')) info.versionName = text;
          else if (!resId && name === 'package') info.package = text;
          else if (!resId && name === 'split') info.split = text;
        }
        if (!info.package) throw new Error('Manifest has no package name');
        return info;
      }
    }
    p += size;
  }
  throw new Error('No <manifest> element found');
}

// ------------------------------------------------------------- public ------

// Looks at a dropped file and says what it is:
//   { kind: 'apk', manifest }                 a plain APK
//   { kind: 'bundle', apks: [names] }         XAPK / APKS / APKM (zip of split APKs)
//   { kind: 'other' }                         anything else
function inspect(file) {
  let zip;
  try {
    zip = new Zip(file);
  } catch {
    return { kind: 'other' };
  }
  try {
    const manifest = zip.read('AndroidManifest.xml');
    if (manifest) {
      // An unreadable manifest is not fatal: adb can still install the file,
      // we just will not know which package to launch afterwards.
      try {
        return { kind: 'apk', manifest: parseManifest(manifest) };
      } catch {
        return { kind: 'apk', manifest: null };
      }
    }
    const apks = [...zip.entries.keys()].filter((n) => /\.apk$/i.test(n) && !n.endsWith('/'));
    if (apks.length) return { kind: 'bundle', apks };
    return { kind: 'other' };
  } finally {
    zip.close();
  }
}

function readManifest(file) {
  const zip = new Zip(file);
  try {
    const manifest = zip.read('AndroidManifest.xml');
    if (!manifest) throw new Error('No AndroidManifest.xml inside');
    return parseManifest(manifest);
  } finally {
    zip.close();
  }
}

module.exports = { Zip, parseManifest, inspect, readManifest };
