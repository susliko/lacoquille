# Android local setup (Pi-Bolt sandbox)

No system cargo exists here and none can be installed normally — the sandbox is
Android/Bionic with a bundled glibc-2.44 port. A Debian-based toolchain lives in
`~/toolchains/` (rust 1.100 + gcc 14 + glibc headers). **Do not rebuild it; just use it.**

## Cold start

```sh
# frontend dev server (hot reload) — http://localhost:4321
npm install   # first time only
npm run dev

# backend — http://localhost:8080 (serves dist/ + /api)
. ~/toolchains/env.sh
cd lacq && $CARGO build --release && cd ..
npm run build            # frontend → dist/ (backend serves it)
ln -sfn ~/projects/lacoquille/dist lacq/dist
~/toolchains/bin/lacq-server
```

4321 proxies `/api` → 8080; 8080 serves everything by itself. Verify: `curl localhost:8080/health`.

## Rules (each one caused a real failure)

- **`LD_LIBRARY_PATH` order is critical**: toolbox `$U/lib` (custom glibc) must come
  **before** `debian-root/...`. Debian's `libc.so.6` shadowing it = instant SIGBUS.
  This is already correct in `~/toolchains/env.sh` and `~/toolchains/bin/lacq-server` —
  don't reorder, don't prepend Debian paths in ad-hoc commands.
- **Never run downloaded/static or musl binaries** — only glibc-dynamic ELF binaries
  work (the toolbox exec supervisor rewrites interp paths; static ones get EACCES).
- **`reqwest` must keep `default-features = false`** (Cargo.toml) — default-tls pulls
  OpenSSL, which doesn't exist here. Compile-time fix already applied; keep it.
- Crates with `build.rs` are fine (build scripts run like any binary). No `pkg-config`
  available; nothing currently needs it.
- The exec supervisor + loader quirks mean errors can look cryptic (`Bus error`,
  EACCES, "cannot execute") — first check `LD_LIBRARY_PATH`, then whether the binary
  is glibc-dynamic.

## Chromium + agent-browser (installed 2026-11-29)

`~/toolchains/chrome-root/` holds Debian trixie arm64 **chromium 156** plus its
dependency closure (nss3, atk, cups, X11, pango/cairo, glib, dejavu fonts …),
unpacked by `tools/fetch-chromium.py` from the trixie arm64 index (debs cached
in `~/debs/`). glibc-core packages (libc6, libgcc-s1, libstdc++6, …) are
deliberately skipped — the toolbox glibc must win (SIGBUS rule above).

Two sandbox-specific patches, both required:

1. **PT_INTERP rewrite** (python, see git history): chromium's interp
   `/lib/ld-linux-aarch64.so.1` doesn't exist on-device; patched in place to
   `/data/data/in.opensec.pibolt/files/usr/lib/ld-linux-aarch64.so.1` (fits as
   an appended string at EOF — no data clobbered). With a *kernel-level* interp
   the exec stays direct, so `/proc/self/exe` reports the real binary.
2. **`exefix.so` LD_PRELOAD shim** (`tools/exefix.c`): the exec supervisor fakes
   `/proc/self/exe` for every process anyway (node reports libnode_exe.so, etc.),
   which breaks chromium's ICU/pak lookup (resolved via DIR_EXE) and its child
   re-exec (`/proc/self/exe --type=utility`). The shim intercepts
   readlink/readlinkat (incl. `_FORTIFY_SOURCE` `__readlink_chk` variants),
   open/openat on `/proc/self/exe`, and the execve family, pointing them at
   `REAL_EXE`.

Run flags: `--no-sandbox` (no user namespaces on Android), `--disable-gpu`,
`--disable-dev-shm-usage` (no /dev/shm), `FONTCONFIG_FILE` pointing at a
chrome-root fonts.conf (dejapu fonts unpacked under
`chrome-root/usr/share/fonts`).

agent-browser (npm -g) drives this chromium over CDP, but its daemon
self-spawn via `/proc/self/exe` breaks under the same supervisor fake — so the
daemon must be started manually: `tools/agent-browser-daemon` (sets LD paths,
shim, REAL_EXE, browser args, writes `~/.agent-browser/default.config`, and
must run detached with stdin from /dev/null — it exits when stdin closes).
Verified working: snapshots, screenshots, clicks, keys, wheel, eval against the
SolidJS app served on :8080.
