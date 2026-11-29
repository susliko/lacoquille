#!/usr/bin/env python3
"""Fetch Debian trixie arm64 debs for chromium + dependency closure into chrome-root.

Skips glibc-core/toolchain packages (libc6, libgcc-s1, libstdc++6, ...) —
the sandbox provides its own glibc and shadowing it = SIGBUS (docs/android-local.md).
"""
import gzip, os, re, sys, tarfile, io, lzma, urllib.request, collections

HOME = os.path.expanduser("~")
ROOT = os.path.join(HOME, "toolchains", "chrome-root")
MIRROR = "https://deb.debian.org/debian/"
SKIP = {"libc6", "libgcc-s1", "libstdc++6", "libcrypt1", "libidn2-0", "libunistring5",
        "gcc-14-base", "libselinux1", "libpcre2-8-0"}  # libc-family & selinux: provided/avoid

# parse Packages.gz
pkgs = {}   # name -> dict(filename, depends, provides set)
provides = collections.defaultdict(set)  # virtual name -> set(real names)
print("parsing Packages.gz ...")
data = gzip.open(os.path.join(HOME, "Packages.gz"), "rt", encoding="utf-8", errors="replace")
cur = {}
for line in data:
    line = line.rstrip("\n")
    if not line:
        if cur.get("Package"):
            pkgs[cur["Package"]] = cur
            for p in re.split(r",", cur.get("Provides", "")):
                p = p.split("(")[0].strip()
                if p: provides[p].add(cur["Package"])
        cur = {}
        continue
    if line[0] in " \t" and cur:
        k = list(cur)[-1]
        cur[k] += " " + line.strip()
        continue
    if ":" in line:
        k, v = line.split(":", 1)
        cur[k] = v.strip()
if cur.get("Package"):
    pkgs[cur["Package"]] = cur

print(f"packages: {len(pkgs)}")

def first_alt(dep_str):
    """'a (>= 1) | b, c' -> ['a','b','c'] alternatives flattened per dep group"""
    groups = []
    for grp in dep_str.split(","):
        grp = grp.strip()
        if not grp: continue
        alts = [a.split("(")[0].strip().split(":")[0] for a in grp.split("|")]
        groups.append([a for a in alts if a and not a.startswith("(")])
    return groups

need = collections.deque(["chromium"])
seen = set()
missing = []
while need:
    name = need.popleft()
    if name in seen or name in SKIP: continue
    seen.add(name)
    cands = provides.get(name, set())
    if name in pkgs: cands = {name} | (cands & set(pkgs))
    cands = {c for c in cands if c in pkgs and c not in SKIP}
    if not cands:
        missing.append(name); continue
    # pick candidate with shortest filename (stable choice) — or first sorted
    pick = sorted(cands)[0]
    p = pkgs[pick]
    yield_deps = first_alt(p.get("Depends", ""))
    print(f"+ {pick}  ({p.get('Filename','')})")
    for grp in yield_deps:
        for alt in grp:
            if alt in SKIP: continue
            need.append(alt)
            break  # first workable alternative

print("\nMISSING (virtual/unavailable):", sorted(set(missing)))

# download & unpack
os.makedirs(ROOT, exist_ok=True)
failed = []
for pick in sorted(seen - SKIP):
    p = pkgs.get(pick)
    if not p: continue
    url = MIRROR + p["Filename"]
    dest = os.path.join(HOME, "debs", os.path.basename(p["Filename"]))
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    if not os.path.exists(dest) or os.path.getsize(dest) == 0:
        try:
            urllib.request.urlretrieve(url, dest)
        except Exception as e:
            print(f"DOWNLOAD FAIL {pick}: {e}"); failed.append(pick); continue
    try:
        with open(dest, "rb") as f: blob = f.read()
        # tiny ar parser
        assert blob[:8] == b"!<arch>\n", "not an ar"
        off = 8
        members = {}
        while off < len(blob):
            hdr = blob[off:off+60]
            if len(hdr) < 60: break
            name = hdr[0:16].decode().strip()
            size = int(hdr[48:58].decode().strip())
            body = blob[off+60:off+60+size]
            off += 60 + size
            if off % 2: off += 1
            members[name.rstrip("/")] = body
        tarblob = None
        for n in ("data.tar.zst", "data.tar.xz", "data.tar.gz", "data.tar"):
            if n in members:
                tarblob = members[n]
                break
        if tarblob is None: continue
        if tarblob.startswith(b"\x28\xb5\x2f\xfd"):
            from compression import zstd
            raw = zstd.decompress(tarblob)
            tf = tarfile.open(fileobj=io.BytesIO(raw), mode="r:")
        elif tarblob.startswith(b"\xfd7zXZ"):
            tf = tarfile.open(fileobj=io.BytesIO(tarblob), mode="r:xz")
        elif tarblob.startswith(b"\x1f\x8b"):
            tf = tarfile.open(fileobj=io.BytesIO(tarblob), mode="r:gz")
        else:
            tf = tarfile.open(fileobj=io.BytesIO(tarblob), mode="r:")
        for m in tf.getmembers():
            if not (m.isfile() or m.isdir() or m.issym() or m.islnk()): continue
            tf.extract(m, ROOT, set_attrs=False)
        print(f"unpacked {pick}")
    except Exception as e:
        print(f"UNPACK FAIL {pick}: {e}"); failed.append(pick)

print("\nFAILED:", sorted(set(failed)))
print("ROOT:", ROOT)
