#!/usr/bin/env python3
"""Helpers for setup.sh: look up packages in Google's SDK catalog and unpack them.

  sdktool.py resolve CATALOG.xml PACKAGE_PATH   -> prints "<file name> <sha1> <size>"
  sdktool.py verify FILE SHA1                   -> exit status 0 if the checksum matches
  sdktool.py extract FILE.zip DEST_DIR          -> unzip, keeping modes and symlinks
"""
import hashlib
import os
import stat
import sys
import xml.etree.ElementTree as ET
import zipfile


def resolve(catalog, package):
    root = ET.parse(catalog).getroot()
    stable = {c.get("id") for c in root.findall("channel") if (c.text or "").strip() == "stable"}
    best = None
    for pkg in root.findall("remotePackage"):
        if pkg.get("path") != package:
            continue
        channel = pkg.find("channelRef")
        if channel is not None and stable and channel.get("ref") not in stable:
            continue
        revision = tuple(int(e.text) for e in pkg.find("revision") if (e.text or "").strip().isdigit())
        for archive in pkg.find("archives"):
            host = archive.findtext("host-os")
            arch = archive.findtext("host-arch")
            if host not in (None, "linux") or arch not in (None, "x64"):
                continue
            entry = (revision, archive.findtext("complete/url"), archive.findtext("complete/checksum"),
                     archive.findtext("complete/size"))
            if best is None or entry[0] > best[0]:
                best = entry
    if best is None:
        sys.exit(f"Package not found in the SDK catalog: {package}")
    print(best[1], best[2], best[3])


def verify(path, expected):
    digest = hashlib.sha1()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            digest.update(block)
    if digest.hexdigest() != expected.lower():
        sys.exit(1)


def extract(archive, dest):
    dest = os.path.realpath(dest)
    with zipfile.ZipFile(archive) as z:
        for info in z.infolist():
            target = os.path.realpath(os.path.join(dest, info.filename))
            if target != dest and not target.startswith(dest + os.sep):
                sys.exit(f"Refusing to unpack outside the destination: {info.filename}")
            mode = info.external_attr >> 16
            if info.is_dir():
                os.makedirs(target, exist_ok=True)
                continue
            os.makedirs(os.path.dirname(target), exist_ok=True)
            if stat.S_ISLNK(mode):
                if os.path.lexists(target):
                    os.remove(target)
                os.symlink(z.read(info).decode(), target)
                continue
            with z.open(info) as src, open(target, "wb") as out:
                while True:
                    block = src.read(1 << 20)
                    if not block:
                        break
                    out.write(block)
            if mode:
                os.chmod(target, stat.S_IMODE(mode) | 0o600)


if __name__ == "__main__":
    commands = {"resolve": resolve, "verify": verify, "extract": extract}
    if len(sys.argv) != 4 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]](sys.argv[2], sys.argv[3])
