#define _DARWIN_C_SOURCE
#include <sys/types.h>
#include <sys/stat.h>
#include <sys/attr.h>
#include <sys/mount.h>
#include <copyfile.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <uuid/uuid.h>

#include "file-stamp.h"

static int failure(const char *kind) { fprintf(stderr, "{\"error\":\"%s\",\"errno\":%d}\n", kind, errno); return 1; }
static int digest(const char *s) { if (strlen(s) != 64) return 0; for (; *s; s++) if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f'))) return 0; return 1; }
static int expected(int parent, const char *name, char **args, Stamp *actual) {
  if (!strcmp(args[0], "-")) { struct stat s; int absent = fstatat(parent, name, &s, AT_SYMLINK_NOFOLLOW) < 0 && errno == ENOENT; if (!absent) errno = ESTALE; return absent; }
  if (!number(args[0]) || !number(args[1]) || !digest(args[2]) || !digest(args[3]) || !number(args[4])) { errno = EINVAL; return 0; }
  int ok = !stamp(parent, name, actual) && (unsigned long long)actual->stat.st_dev == strtoull(args[0], NULL, 10) && (unsigned long long)actual->stat.st_ino == strtoull(args[1], NULL, 10) && !strcmp(actual->digest, args[2]) && !strcmp(actual->metadata, args[3]) && (actual->stat.st_mode & 07777) == strtoul(args[4], NULL, 10);
  if (!ok) errno = ESTALE; return ok;
}
static void print_stamp(const Stamp *s) { char text[640]; if (describe_stamp(s, text, sizeof text)) fputs(text, stdout); }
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
    close(parent); char current[640]; if (!inspect_file(argv[2], argv[3], argv[4], argv[5], current, sizeof current)) return failure("changed");
    printf("{\"ok\":true,\"file\":%s}\n", current); return 0;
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
