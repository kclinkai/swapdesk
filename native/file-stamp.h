#ifndef SWAPDESK_FILE_STAMP_H
#define SWAPDESK_FILE_STAMP_H

#include <sys/acl.h>
#include <sys/xattr.h>
#include <CommonCrypto/CommonDigest.h>
#include <stdio.h>
#include "directory-identity.h"

#define MAX_BYTES (2 * 1024 * 1024)
typedef struct { struct stat stat; char digest[65]; char metadata[65]; char copied_metadata[65]; char volume[37]; } Stamp;
static int stable(const struct stat *a, const struct stat *b) { return same(a, b) && a->st_size == b->st_size && a->st_nlink == b->st_nlink && a->st_mode == b->st_mode && a->st_uid == b->st_uid && a->st_gid == b->st_gid && a->st_flags == b->st_flags && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec && a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec; }
static void finish(CC_SHA256_CTX *context, char hash[65]) { unsigned char bytes[CC_SHA256_DIGEST_LENGTH]; CC_SHA256_Final(bytes, context); for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) snprintf(hash + i * 2, 3, "%02x", bytes[i]); }
static int compare_names(const void *a, const void *b) { return strcmp(*(char *const *)a, *(char *const *)b); }
static int metadata(int fd, const struct stat *s, char hash[65], int copying) {
  CC_SHA256_CTX context; CC_SHA256_Init(&context);
  char header[128]; int length = snprintf(header, sizeof header, "%u:%u:%u\n", s->st_uid, s->st_gid, s->st_flags); CC_SHA256_Update(&context, header, (CC_LONG)length);
  acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
  if (!acl && errno != ENOENT) return -1;
  if (acl) { ssize_t text_length = 0; char *text = acl_to_text(acl, &text_length); int saved = errno; acl_free(acl); if (!text) { errno = saved; return -1; } CC_SHA256_Update(&context, text, (CC_LONG)text_length); acl_free(text); }
  ssize_t size = flistxattr(fd, NULL, 0, 0); if (size < 0) return -1; if (size > MAX_BYTES) { errno = EFBIG; return -1; }
  char *names = malloc((size_t)size + 1); if (!names) return -1;
  if (size && flistxattr(fd, names, (size_t)size, 0) != size) { free(names); errno = ESTALE; return -1; }
  size_t count = 0; for (ssize_t i = 0; i < size;) { size_t n = strnlen(names + i, (size_t)(size - i)); if (n == (size_t)(size - i)) { free(names); errno = ESTALE; return -1; } count++; i += (ssize_t)n + 1; }
  char **sorted = malloc((count + 1) * sizeof *sorted); if (!sorted) { int saved = errno; free(names); errno = saved; return -1; }
  size_t index = 0; for (ssize_t i = 0; i < size;) { sorted[index++] = names + i; i += (ssize_t)strlen(names + i) + 1; }
  qsort(sorted, count, sizeof *sorted, compare_names);
  size_t total = 0;
  for (size_t i = 0; i < count; i++) {
    if (copying && !strcmp(sorted[i], "com.apple.provenance")) continue;
    ssize_t value_size = fgetxattr(fd, sorted[i], NULL, 0, 0, 0);
    if (value_size < 0) { int saved = errno; free(sorted); free(names); errno = saved; return -1; }
    if ((total += (size_t)value_size) > MAX_BYTES) { free(sorted); free(names); errno = EFBIG; return -1; }
    void *value = malloc((size_t)value_size + 1); if (!value) { int saved = errno; free(sorted); free(names); errno = saved; return -1; }
    if (value_size && fgetxattr(fd, sorted[i], value, (size_t)value_size, 0, 0) != value_size) { free(value); free(sorted); free(names); errno = ESTALE; return -1; }
    CC_SHA256_Update(&context, sorted[i], (CC_LONG)strlen(sorted[i]) + 1); CC_SHA256_Update(&context, &value_size, sizeof value_size); CC_SHA256_Update(&context, value, (CC_LONG)value_size); free(value);
  }
  free(sorted); free(names); finish(&context, hash); return 0;
}
static int stamp(int parent, const char *name, Stamp *out) {
  int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); if (fd < 0) return -1;
  struct stat before, after, path;
  if (fstat(fd, &before) || !S_ISREG(before.st_mode) || before.st_size < 0 || before.st_size > MAX_BYTES) { close(fd); errno = EINVAL; return -1; }
  CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n; size_t bytes = 0;
  while ((n = read(fd, chunk, sizeof chunk)) > 0) { if ((bytes += (size_t)n) > MAX_BYTES) { close(fd); errno = EFBIG; return -1; } CC_SHA256_Update(&context, chunk, (CC_LONG)n); }
  int bad = n < 0 || metadata(fd, &before, out->metadata, 0) || metadata(fd, &before, out->copied_metadata, 1) || volume_identity(fd, out->volume) || fstat(fd, &after) || fstatat(parent, name, &path, AT_SYMLINK_NOFOLLOW) || !S_ISREG(path.st_mode) || !stable(&before, &after) || !stable(&after, &path);
  close(fd); if (bad) { errno = ESTALE; return -1; } out->stat = after; finish(&context, out->digest); return 0;
}
static void format_ns(const struct timespec *ts, char out[48]) {
  __int128 ns = (__int128)ts->tv_sec * 1000000000 + ts->tv_nsec;
  char tmp[48];
  size_t i = 0;
  int neg = ns < 0;
  unsigned __int128 v = neg ? (unsigned __int128)(-(ns + 1)) + 1 : (unsigned __int128)ns;
  do { tmp[i++] = (char)('0' + (v % 10)); v /= 10; } while (v);
  size_t pos = 0;
  if (neg) out[pos++] = '-';
  while (i) out[pos++] = tmp[--i];
  out[pos] = '\0';
}
static int describe_stamp(const Stamp *s, char *out, size_t size) { char ctime_ns[48]; format_ns(&s->stat.st_ctimespec, ctime_ns); int length = snprintf(out, size, "{\"dev\":\"%llu\",\"ino\":\"%llu\",\"volume\":\"%s\",\"digest\":\"%s\",\"metadata\":\"%s\",\"mode\":%u,\"uid\":%u,\"gid\":%u,\"flags\":%u,\"nlink\":%u,\"size\":%lld,\"ctimeNs\":\"%s\"}", (unsigned long long)s->stat.st_dev, (unsigned long long)s->stat.st_ino, s->volume, s->digest, s->metadata, s->stat.st_mode & 07777, s->stat.st_uid, s->stat.st_gid, s->stat.st_flags, s->stat.st_nlink, (long long)s->stat.st_size, ctime_ns); return length > 0 && (size_t)length < size; }
// Writes the state of one regular file as JSON, or null when the name is absent.
static int inspect_file(const char *path, const char *dev, const char *ino, const char *name, char *out, size_t size) {
  int parent = directory(path, dev, ino);
  if (parent < 0) return 0;
  Stamp current;
  int absent = stamp(parent, name, &current), saved = errno;
  int unchanged = directory_current(parent, path, dev, ino);
  close(parent);
  if (!unchanged) return 0;
  if (!absent) return describe_stamp(&current, out, size);
  errno = saved;
  return saved == ENOENT && size > 4 && strcpy(out, "null");
}

#endif
