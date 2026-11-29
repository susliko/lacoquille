#include <stdio.h>
#define _GNU_SOURCE
#include <dlfcn.h>
#include <string.h>
#include <unistd.h>
#include <stdlib.h>
#include <stdarg.h>
#include <sys/types.h>

#ifndef O_CREAT
#define O_CREAT 0100
#endif
#ifndef O_TMPFILE
#define O_TMPFILE 020200000
#endif

static const char *real_exe(void) {
  static const char *r;
  if (!r) r = getenv("REAL_EXE");
  return r;
}

static int is_self_exe(const char *p) {
  return p && (strcmp(p, "/proc/self/exe") == 0 || strcmp(p, "/proc/thread-self/exe") == 0);
}

ssize_t readlink(const char *path, char *buf, size_t sz) {
  static ssize_t (*real)(const char *, char *, size_t);
  if (!real) real = dlsym(RTLD_NEXT, "readlink");
  if (is_self_exe(path)) {
    const char *r = real_exe();
    if (r) {
      ssize_t n = (ssize_t)strlen(r);
      if ((size_t)n > sz) n = (ssize_t)sz;
      memcpy(buf, r, n);
      return n;
    }
  }
  return real(path, buf, sz);
}

ssize_t readlinkat(int dirfd, const char *path, char *buf, size_t sz) {
  static ssize_t (*real)(int, const char *, char *, size_t);
  if (!real) real = dlsym(RTLD_NEXT, "readlinkat");
  if (is_self_exe(path)) {
    const char *r = real_exe();
    if (r) {
      ssize_t n = (ssize_t)strlen(r);
      if ((size_t)n > sz) n = (ssize_t)sz;
      memcpy(buf, r, n);
      return n;
    }
  }
  return real(dirfd, path, buf, sz);
}

/* _FORTIFY_SOURCE variants — hardened binaries call these instead. */
ssize_t __readlink_chk(const char *path, char *buf, size_t sz, size_t bos) {
  (void)bos;
  return readlink(path, buf, sz);
}
ssize_t __readlinkat_chk(int dirfd, const char *path, char *buf, size_t sz, size_t bos) {
  (void)bos;
  return readlinkat(dirfd, path, buf, sz);
}

/* Child processes: chromium re-execs "/proc/self/exe --type=..." —
   redirect to the real binary. */
static const char *fix_exe_path(const char *path) {
  if (is_self_exe(path)) {
    const char *r = real_exe();
    if (r) return r;
  }
  return path;
}

int execve(const char *path, char *const argv[], char *const envp[]) {
  static int (*real)(const char *, char *const[], char *const[]);
  if (!real) real = dlsym(RTLD_NEXT, "execve");
  return real(fix_exe_path(path), argv, envp);
}
int execv(const char *path, char *const argv[]) {
  static int (*real)(const char *, char *const[]);
  if (!real) real = dlsym(RTLD_NEXT, "execv");
  return real(fix_exe_path(path), argv);
}
int execvp(const char *file, char *const argv[]) {
  static int (*real)(const char *, char *const[]);
  if (!real) real = dlsym(RTLD_NEXT, "execvp");
  return real(fix_exe_path(file), argv);
}
int execveat(int dirfd, const char *path, char *const argv[], char *const envp[], int flags) {
  static int (*real)(int, const char *, char *const[], char *const[], int);
  if (!real) real = dlsym(RTLD_NEXT, "execveat");
  return real(dirfd, fix_exe_path(path), argv, envp, flags);
}

int open(const char *path, int flags, ...) {
  static int (*real)(const char *, int, ...);
  if (!real) real = dlsym(RTLD_NEXT, "open");
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap; va_start(ap, flags); int mode = va_arg(ap, int); va_end(ap);
    if (is_self_exe(path)) {
      const char *r = real_exe();
      if (r) return real(r, flags, mode);
    }
    return real(path, flags, mode);
  }
  if (is_self_exe(path)) {
    const char *r = real_exe();
    if (r) return real(r, flags);
  }
  return real(path, flags);
}

int openat(int dirfd, const char *path, int flags, ...) {
  static int (*real)(int, const char *, int, ...);
  if (!real) real = dlsym(RTLD_NEXT, "openat");
  if (flags & (O_CREAT | O_TMPFILE)) {
    va_list ap; va_start(ap, flags); int mode = va_arg(ap, int); va_end(ap);
    if (is_self_exe(path)) {
      const char *r = real_exe();
      if (r) return real(dirfd, r, flags, mode);
    }
    return real(dirfd, path, flags, mode);
  }
  if (is_self_exe(path)) {
    const char *r = real_exe();
    if (r) return real(dirfd, r, flags);
  }
  return real(dirfd, path, flags);
}

__attribute__((constructor)) static void shim_marker(void) {
  FILE *f = fopen("/data/data/in.opensec.pibolt/files/home/toolchains/chrome-root/shim-loaded.txt", "w");
  if (f) { fputs(getenv("REAL_EXE") ? "loaded-with-realexE" : "loaded-no-realexE", f); fclose(f); }
}
