#define _DARWIN_C_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <sys/acl.h>
#include <sys/xattr.h>
#include <CommonCrypto/CommonDigest.h>
#include <copyfile.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <uuid/uuid.h>

#include "directory-identity.h"

#define MAX_BYTES (2 * 1024 * 1024)
typedef struct { struct stat stat; char digest[65]; char metadata[65]; char copied_metadata[65]; char volume[37]; } Stamp;
static int failure(const char *kind) { fprintf(stderr, "{\"error\":\"%s\",\"errno\":%d}\n", kind, errno); return 1; }
static int digest(const char *s) { if (strlen(s) != 64) return 0; for (; *s; s++) if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f'))) return 0; return 1; }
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
static int expected(int parent, const char *name, char **args, Stamp *actual) {
  if (!strcmp(args[0], "-")) { struct stat s; int absent = fstatat(parent, name, &s, AT_SYMLINK_NOFOLLOW) < 0 && errno == ENOENT; if (!absent) errno = ESTALE; return absent; }
  if (!number(args[0]) || !number(args[1]) || !digest(args[2]) || !digest(args[3]) || !number(args[4])) { errno = EINVAL; return 0; }
  int ok = !stamp(parent, name, actual) && (unsigned long long)actual->stat.st_dev == strtoull(args[0], NULL, 10) && (unsigned long long)actual->stat.st_ino == strtoull(args[1], NULL, 10) && !strcmp(actual->digest, args[2]) && !strcmp(actual->metadata, args[3]) && (actual->stat.st_mode & 07777) == strtoul(args[4], NULL, 10);
  if (!ok) errno = ESTALE; return ok;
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
static void print_stamp(const Stamp *s) { char ctime_ns[48]; format_ns(&s->stat.st_ctimespec, ctime_ns); printf("{\"dev\":\"%llu\",\"ino\":\"%llu\",\"volume\":\"%s\",\"digest\":\"%s\",\"metadata\":\"%s\",\"mode\":%u,\"uid\":%u,\"gid\":%u,\"flags\":%u,\"nlink\":%u,\"size\":%lld,\"ctimeNs\":\"%s\"}", (unsigned long long)s->stat.st_dev, (unsigned long long)s->stat.st_ino, s->volume, s->digest, s->metadata, s->stat.st_mode & 07777, s->stat.st_uid, s->stat.st_gid, s->stat.st_flags, s->stat.st_nlink, (long long)s->stat.st_size, ctime_ns); }
static int supports(int fd) { struct attrlist a = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_CAPABILITIES }; struct { uint32_t length; vol_capabilities_attr_t caps; } data; if (fgetattrlist(fd, &a, &data, sizeof data, 0)) return 0; uint32_t required = VOL_CAP_INT_RENAME_SWAP | VOL_CAP_INT_RENAME_EXCL; if ((data.caps.valid[VOL_CAPABILITIES_INTERFACES] & data.caps.capabilities[VOL_CAPABILITIES_INTERFACES] & required) != required) { errno = ENOTSUP; return 0; } return 1; }
static int write_all(int fd, const void *bytes, size_t size) { const char *p = bytes; while (size) { ssize_t n = write(fd, p, size); if (n < 0 && errno == EINTR) continue; if (n <= 0) return -1; p += n; size -= (size_t)n; } return 0; }
#ifdef SWAPDESK_TEST_FAULTS
static const char *test_name;
static int test_parent;
#endif
static void fault(const char *point) {
#ifdef SWAPDESK_TEST_FAULTS
  const char *selected = getenv("SWAPDESK_TERMINAL_TEST_FAULT"), *name = getenv("SWAPDESK_TERMINAL_TEST_NAME");
  if (name && (!test_name || strcmp(name, test_name))) return;
  if (selected && !strcmp(selected, "append-before-swap") && !strcmp(point, "before-swap")) {
    const char *once = getenv("SWAPDESK_TERMINAL_TEST_ONCE"); int proof = once ? open(once, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600) : -1;
    if (proof >= 0) { close(proof); int file = openat(test_parent, test_name, O_WRONLY | O_APPEND | O_NOFOLLOW); if (file >= 0) { const char *addition = "# EXTERNAL_LATE_APPEND\n"; write_all(file, addition, strlen(addition)); fsync(file); close(file); } }
    return;
  }
  if (selected && !strcmp(selected, point)) _exit(91);
#else
  (void)point;
#endif
}
int main(int argc, char **argv) {
  if (argc < 5) { errno = EINVAL; return failure("invalid"); }
  if (!strcmp(argv[1], "identity") && argc == 5) {
    char volume[37];
    if (read_directory_volume(argv[2], argv[3], argv[4], volume)) return failure("changed");
    printf("{\"ok\":true,\"volume\":\"%s\"}\n", volume); return 0;
  }
  int parent = directory(argv[2], argv[3], argv[4]); if (parent < 0) return failure("changed");
#ifdef SWAPDESK_TEST_FAULTS
  test_parent = parent; test_name = argc > 5 ? argv[5] : NULL;
#endif
  if (!strcmp(argv[1], "probe") && (argc == 5 || argc == 11)) {
    int ok = supports(parent); if (!ok) { close(parent); return failure("unsupported"); }
    if (argc == 11) { Stamp previous; if (!name_ok(argv[5]) || !expected(parent, argv[5], argv + 6, &previous)) { close(parent); return failure("changed"); } if (strcmp(argv[6], "-") && (previous.stat.st_uid != geteuid() || previous.stat.st_flags & (UF_IMMUTABLE | UF_APPEND | SF_IMMUTABLE | SF_APPEND))) { close(parent); errno = EPERM; return failure("metadata"); } }
    close(parent); puts("{\"ok\":true}"); return 0;
  }
  if (!strcmp(argv[1], "inspect") && argc == 6 && name_ok(argv[5])) {
    Stamp current; int ok = stamp(parent, argv[5], &current), saved = errno;
    if (!directory_current(parent, argv[2], argv[3], argv[4])) { close(parent); return failure("changed"); } close(parent);
    if (ok && saved != ENOENT) { errno = saved; return failure("changed"); }
    printf("{\"ok\":true,\"file\":"); if (ok) printf("null"); else print_stamp(&current); puts("}"); return 0;
  }
  if (argc < 10 || !name_ok(argv[5]) || !name_ok(argv[9])) { close(parent); errno = EINVAL; return failure("invalid"); }
  int staging = directory(argv[6], argv[7], argv[8]); if (staging < 0) { close(parent); return failure("changed"); }
  struct stat stage_dir; if (fstat(staging, &stage_dir) || stage_dir.st_uid != geteuid() || (stage_dir.st_mode & 0777) != 0700) { close(staging); close(parent); errno = EPERM; return failure("changed"); }
  if (!supports(parent)) { close(staging); close(parent); return failure("unsupported"); }
  if (!strcmp(argv[1], "stage") && (argc == 18 || argc == 27) && digest(argv[15]) && number(argv[16]) && number(argv[17])) {
    Stamp old = {0}; if (!expected(parent, argv[5], argv + 10, &old)) { close(staging); close(parent); return failure("changed"); }
    int replacing = strcmp(argv[10], "-") != 0;
    if (replacing && (old.stat.st_uid != geteuid() || old.stat.st_nlink != strtoul(argv[17], NULL, 10) || old.stat.st_flags & (UF_IMMUTABLE | UF_APPEND | SF_IMMUTABLE | SF_APPEND))) { close(staging); close(parent); errno = EPERM; return failure("metadata"); }
    int metadata_parent = parent; const char *metadata_name = argv[5]; Stamp source_stamp = old;
    if (argc == 27) {
      metadata_parent = directory(argv[18], argv[19], argv[20]); metadata_name = argv[21];
      if (metadata_parent < 0 || !name_ok(metadata_name) || !expected(metadata_parent, metadata_name, argv + 22, &source_stamp) || source_stamp.stat.st_uid != geteuid() || source_stamp.stat.st_flags & (UF_IMMUTABLE | UF_APPEND | SF_IMMUTABLE | SF_APPEND)) { if (metadata_parent >= 0) close(metadata_parent); close(staging); close(parent); return failure("metadata"); }
    }
    int fd = openat(staging, argv[9], O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0600); if (fd < 0) { if (argc == 27) close(metadata_parent); close(staging); close(parent); return failure("storage"); }
    CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n; size_t bytes = 0; int bad = 0;
    while ((n = read(STDIN_FILENO, chunk, sizeof chunk)) > 0) { bytes += (size_t)n; if (bytes > MAX_BYTES || write_all(fd, chunk, (size_t)n)) { bad = 1; break; } CC_SHA256_Update(&context, chunk, (CC_LONG)n); }
    char incoming[65]; finish(&context, incoming); fault("stage-written");
    bad |= n < 0 || strcmp(incoming, argv[15]);
    if (!bad && (replacing || argc == 27)) {
      int source = openat(metadata_parent, metadata_name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); struct stat check;
      if (source < 0 || fstat(source, &check) || !same(&source_stamp.stat, &check) || fcopyfile(source, fd, NULL, COPYFILE_METADATA)) bad = 1;
      if (source >= 0) close(source);
    }
    bad |= fchmod(fd, (mode_t)strtoul(argv[16], NULL, 10)) || fsync(fd); close(fd); fault("stage-fsynced");
    /* macOS assigns provenance to new files; full stamps still track it for publication and recovery. */
    Stamp fresh; bad |= stamp(staging, argv[9], &fresh) || strcmp(fresh.digest, argv[15]) || (fresh.stat.st_mode & 07777) != strtoul(argv[16], NULL, 10) || ((replacing || argc == 27) && strcmp(fresh.copied_metadata, source_stamp.copied_metadata));
    if (strtoul(argv[16], NULL, 10) == 0700) bad |= faccessat(staging, argv[9], X_OK, AT_EACCESS);
    bad |= !expected(parent, argv[5], argv + 10, &old) || !directory_current(parent, argv[2], argv[3], argv[4]) || !directory_current(staging, argv[6], argv[7], argv[8]) || fsync(staging) || fsync(parent);
    if (argc == 27) { Stamp checked; bad |= !expected(metadata_parent, metadata_name, argv + 22, &checked) || !directory_current(metadata_parent, argv[18], argv[19], argv[20]); close(metadata_parent); }
    close(staging); close(parent); if (bad) return failure("metadata"); printf("{\"ok\":true,\"file\":"); print_stamp(&fresh); puts("}"); return 0;
  }
  if (!strcmp(argv[1], "link") && argc == 15) {
    Stamp source; struct stat absent; int ok = expected(parent, argv[5], argv + 10, &source) && fstatat(staging, argv[9], &absent, AT_SYMLINK_NOFOLLOW) < 0 && errno == ENOENT && directory_current(parent, argv[2], argv[3], argv[4]) && directory_current(staging, argv[6], argv[7], argv[8]);
    if (ok) ok = !linkat(parent, argv[5], staging, argv[9], 0) && !fsync(staging); close(staging); close(parent); if (!ok) return failure("changed"); puts("{\"ok\":true}"); return 0;
  }
  if ((!strcmp(argv[1], "swap") && argc == 20) || (!strcmp(argv[1], "retain") && argc == 15)) {
    Stamp old, incoming; int retain = !strcmp(argv[1], "retain"), replacing = strcmp(argv[10], "-") != 0;
    int ok = expected(parent, argv[5], argv + 10, &old) && (retain ? expected(staging, argv[9], (char *[]){"-", "-", "-", "-", "0"}, &incoming) : expected(staging, argv[9], argv + 15, &incoming)) && directory_current(parent, argv[2], argv[3], argv[4]) && directory_current(staging, argv[6], argv[7], argv[8]);
    fault("before-swap");
    if (ok) ok = retain ? !renameatx_np(parent, argv[5], staging, argv[9], RENAME_EXCL) : !renameatx_np(staging, argv[9], parent, argv[5], replacing ? RENAME_SWAP : RENAME_EXCL);
    if (retain && strlen(argv[9]) > 12 && !strcmp(argv[9] + strlen(argv[9]) - 12, ".intent.json")) fault("intent-published");
    if (retain && !strcmp(argv[9], "prepared.json")) fault("prepared-published");
    fault("after-swap");
    if (ok) ok = !fsync(staging) && !fsync(parent); fault("swap-fsynced");
    if (ok) ok = directory_current(parent, argv[2], argv[3], argv[4]) && directory_current(staging, argv[6], argv[7], argv[8]);
    close(staging); close(parent); if (!ok) return failure("changed"); puts("{\"ok\":true}"); return 0;
  }
  close(staging); close(parent); errno = EINVAL; return failure("invalid");
}
