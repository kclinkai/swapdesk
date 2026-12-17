#include <sys/stdio.h>
#include <sys/attr.h>
#include <fcntl.h>
#include <unistd.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <stdio.h>
#include <stdarg.h>
static int intercepted;
static int receipt_writes;
static int receipt_renames;
static int old_fd = -1;
static void append_later(void) { if (old_fd >= 0) { write(old_fd, "late\n", 5); close(old_fd); } }
static int test_dprintf(int fd, const char *format, ...) {
  va_list args; va_start(args, format); int result = vdprintf(fd, format, args); va_end(args);
  const char *mode = getenv("RELAY_PUBLICATION_TEST_ACTION");
  if (strstr(format, "\"phase\"") && ++receipt_writes == 2 && mode && !strcmp(mode, "receipt-partial")) _exit(99);
  return result;
}
static ssize_t test_write(int fd, const void *bytes, size_t count) {
  char path[1024]; const char *mode = getenv("RELAY_PUBLICATION_TEST_ACTION");
  if (mode && !strcmp(mode, "draft-partial") && count > 1 && !fcntl(fd, F_GETPATH, path) && strstr(path, ".swapdesk-draft-")) { write(fd, bytes, count / 2); _exit(99); }
  if (mode && !strcmp(mode, "record-partial") && count > 32 && !fcntl(fd, F_GETPATH, path) && strstr(path, ".swapdesk-receipt-")) { write(fd, bytes, count / 2); _exit(99); }
  return write(fd, bytes, count);
}
static int test_rename(int from, const char *stage, int to, const char *name, unsigned flags) {
  const char *mode = getenv("RELAY_PUBLICATION_TEST_ACTION");
  if (!strncmp(stage, ".swapdesk-receipt-", sizeof ".swapdesk-receipt-" - 1)) {
    receipt_renames++;
    if (mode && !strncmp(mode, "receipt-before-", 15) && receipt_renames == atoi(mode + 15)) _exit(99);
    int result = renameatx_np(from, stage, to, name, flags);
    if (mode && !strncmp(mode, "receipt-after-", 14) && receipt_renames == atoi(mode + 14)) _exit(99);
    return result;
  }
  if (intercepted++ || !mode) return renameatx_np(from, stage, to, name, flags);
  if (!strcmp(mode, "workspace-replace-before")) { renameat(from, stage, from, "external-original"); int fd = openat(from, stage, O_WRONLY | O_CREAT | O_EXCL, 0600); write(fd, "replacement\n", 12); close(fd); }
  if (!strcmp(mode, "workspace-appear-before")) { int fd = openat(to, name, O_WRONLY | O_CREAT | O_EXCL, 0600); write(fd, "appeared\n", 9); close(fd); }
  if (!strcmp(mode, "workspace-parent-before")) {
    char path[1024], moved[1056]; const char *outside = getenv("RELAY_PUBLICATION_TEST_OUTSIDE");
    if (outside && !fcntl(to, F_GETPATH, path)) { snprintf(moved, sizeof moved, "%s-external", path); rename(path, moved); symlink(outside, path); }
  }
  if (!strcmp(mode, "pin-exit-before")) _exit(99);
  if (!strcmp(mode, "append-before")) { int fd = openat(to, name, O_WRONLY | O_APPEND); write(fd, "race\n", 5); close(fd); }
  if (!strcmp(mode, "replace-before")) { renameat(to, name, to, "external-original"); int fd = openat(to, name, O_WRONLY | O_CREAT | O_EXCL, 0600); write(fd, "replacement\n", 12); close(fd); }
  if (!strcmp(mode, "appear-before")) { int fd = openat(to, name, O_WRONLY | O_CREAT | O_EXCL, 0600); write(fd, "appeared\n", 9); close(fd); }
  if (!strcmp(mode, "append-after") || !strcmp(mode, "append-exit")) old_fd = openat(to, name, O_WRONLY | O_APPEND);
  int result = renameatx_np(from, stage, to, name, flags);
  if (!strcmp(mode, "workspace-exit-after") && !result) _exit(99);
  if (!strcmp(mode, "append-after")) append_later();
  if (!strcmp(mode, "append-exit")) atexit(append_later);
  if (!strcmp(mode, "exit-after") && !result) _exit(99);
  return result;
}
static int test_capabilities(int fd, struct attrlist *attrs, void *data, size_t size, unsigned long options) {
  const char *mode = getenv("RELAY_PUBLICATION_TEST_ACTION");
  if (mode && !strcmp(mode, "unsupported")) { errno = ENOTSUP; return -1; }
  return fgetattrlist(fd, attrs, data, size, options);
}
#define renameatx_np test_rename
#define fgetattrlist test_capabilities
#define dprintf test_dprintf
#define write test_write
#include "../../native/file-publication.c"
