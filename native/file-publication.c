#include <CommonCrypto/CommonDigest.h>
#include <sys/attr.h>
#include <sys/clonefile.h>
#include <sys/stat.h>
#include <sys/stdio.h>
#include <fcntl.h>
#include <unistd.h>
#include <errno.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <uuid/uuid.h>

static int error(const char *kind) {
  fprintf(stderr, "{\"error\":\"%s\",\"errno\":%d}\n", kind, errno);
  return 1;
}
static int same(const struct stat *a, const struct stat *b) { return a->st_dev == b->st_dev && a->st_ino == b->st_ino; }
static int identity(const struct stat *s, const char *dev, const char *ino) {
  char d[32], i[32]; snprintf(d, sizeof d, "%llu", (unsigned long long)s->st_dev); snprintf(i, sizeof i, "%llu", (unsigned long long)s->st_ino);
  return !strcmp(d, dev) && !strcmp(i, ino);
}
static int stable(const struct stat *a, const struct stat *b) {
  return same(a, b) && a->st_size == b->st_size && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec;
}
static int root_fd(const char *path, const char *dev, const char *ino) {
  int fd = open(path, O_RDONLY | O_DIRECTORY | O_NOFOLLOW); struct stat s;
  if (fd < 0) return -1;
  if (fstat(fd, &s) || !identity(&s, dev, ino)) { close(fd); errno = ESTALE; return -1; }
  return fd;
}
static int directory_current(int fd, const char *path, const char *dev, const char *ino) {
  struct stat held, current;
  return !fstat(fd, &held) && !lstat(path, &current) && S_ISDIR(current.st_mode) && same(&held, &current) && identity(&held, dev, ino);
}
static int volume_identity(int fd, char value[37]) {
  struct attrlist attributes = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_INFO | ATTR_VOL_UUID };
  struct { uint32_t length; uuid_t uuid; } data;
  if (fgetattrlist(fd, &attributes, &data, sizeof data, 0) || uuid_is_null(data.uuid)) { errno = ENOTSUP; return -1; }
  uuid_unparse_lower(data.uuid, value); return 0;
}
static int valid_relative(const char *path) {
  if (!*path || *path == '/' || strlen(path) >= PATH_MAX) return 0;
  const char *start = path;
  for (const char *p = path;; p++) if (*p == '/' || !*p) {
    size_t n = (size_t)(p - start);
    if (!n || n > NAME_MAX || (n == 1 && *start == '.') || (n == 2 && !strncmp(start, "..", 2))) return 0;
    if (!*p) return 1;
    start = p + 1;
  }
}
static int parent_fd(int root, const char *path, char *name, int create, int nearest) {
  if (!valid_relative(path)) { errno = EINVAL; return -1; }
  char copy[PATH_MAX]; strcpy(copy, path); char *save, *part = strtok_r(copy, "/", &save);
  int current = dup(root);
  if (current < 0) return -1;
  while (part) {
    char *next = strtok_r(NULL, "/", &save);
    if (!next) { strcpy(name, part); return current; }
    int child = openat(current, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    if (child < 0 && errno == ENOENT && create) {
      if ((mkdirat(current, part, 0700) && errno != EEXIST) || fsync(current)) { close(current); return -1; }
      child = openat(current, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    }
    if (child < 0) { if (nearest && errno == ENOENT) { *name = 0; return current; } close(current); return -1; }
    close(current); current = child; part = next;
  }
  close(current); errno = EINVAL; return -1;
}
static int parent_current(int root, const char *path, int held) {
  char name[NAME_MAX + 1]; struct stat before, after;
  int current = parent_fd(root, path, name, 0, 0);
  if (current < 0) return 0;
  int ok = !fstat(held, &before) && !fstat(current, &after) && same(&before, &after); close(current); return ok;
}
static int records_current(int root, int records) {
  struct stat before, after;
  return !fstat(records, &before) && !fstatat(root, ".swapdesk-publications", &after, AT_SYMLINK_NOFOLLOW) && S_ISDIR(after.st_mode) && same(&before, &after);
}
static void hex_digest(CC_SHA256_CTX *context, char hash[65]) {
  unsigned char digest[CC_SHA256_DIGEST_LENGTH]; CC_SHA256_Final(digest, context);
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) snprintf(hash + i * 2, 3, "%02x", digest[i]);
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
static int stamp(int parent, const char *name, struct stat *out, char hash[65]) {
  int fd = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); struct stat before, after, path;
  if (fd < 0) return -1;
  if (fstat(fd, &before) || !S_ISREG(before.st_mode)) { close(fd); errno = EINVAL; return -1; }
  CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n;
  while ((n = read(fd, chunk, sizeof chunk)) > 0) CC_SHA256_Update(&context, chunk, (CC_LONG)n);
  int bad = n < 0 || fstat(fd, &after) || fstatat(parent, name, &path, AT_SYMLINK_NOFOLLOW) || !S_ISREG(path.st_mode) || !stable(&before, &after) || !stable(&after, &path);
  close(fd);
  if (bad) { errno = ESTALE; return -1; }
  *out = after; hex_digest(&context, hash); return 0;
}
static int expected(int parent, const char *name, const char *dev, const char *ino, const char *digest) {
  struct stat s; char hash[65];
  if (!strcmp(dev, "-")) { if (fstatat(parent, name, &s, AT_SYMLINK_NOFOLLOW) < 0 && errno == ENOENT) return 1; errno = ESTALE; return 0; }
  return !stamp(parent, name, &s, hash) && identity(&s, dev, ino) && !strcmp(hash, digest);
}
static int guards(int argc, char **argv) {
  for (int i = 12; i < argc; i += 7) {
    int root = root_fd(argv[i], argv[i + 1], argv[i + 2]); char name[NAME_MAX + 1];
    if (root < 0) return 0;
    int parent = parent_fd(root, argv[i + 3], name, 0, 0);
    if (parent < 0) { close(root); return 0; }
    int ok = expected(parent, name, argv[i + 4], argv[i + 5], argv[i + 6]) && parent_current(root, argv[i + 3], parent) && directory_current(root, argv[i], argv[i + 1], argv[i + 2]); close(parent); close(root);
    if (!ok) return 0;
  }
  return 1;
}
static int supports_swap(int fd) {
  struct attrlist attributes = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_CAPABILITIES };
  struct { uint32_t length; vol_capabilities_attr_t caps; } data;
  if (fgetattrlist(fd, &attributes, &data, sizeof data, 0)) return 0;
  uint32_t required = VOL_CAP_INT_RENAME_SWAP | VOL_CAP_INT_RENAME_EXCL;
  if ((data.caps.valid[VOL_CAPABILITIES_INTERFACES] & data.caps.capabilities[VOL_CAPABILITIES_INTERFACES] & required) != required) { errno = ENOTSUP; return 0; }
  return 1;
}
static int write_all(int fd, const void *bytes, size_t size) {
  const char *p = bytes;
  while (size) { ssize_t n = write(fd, p, size); if (n < 0 && errno == EINTR) continue; if (n <= 0) return -1; p += n; size -= (size_t)n; }
  return 0;
}
static void json_string(FILE *out, const char *s) {
  fputc('"', out);
  for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
    if (*p == '"' || *p == '\\') fprintf(out, "\\%c", *p);
    else if (*p < 32) fprintf(out, "\\u%04x", *p);
    else fputc(*p, out);
  }
  fputc('"', out);
}
static int receipt_bytes(int fd, const char *phase, const char *destination, const char *retained, const char *old_dev, const char *old_ino, const char *old_hash, const struct stat *fresh, const char *new_hash, const char *volume) {
  // Every write call can wait for other disk users, so the receipt goes out in one.
  char *bytes = NULL; size_t size = 0; FILE *out = open_memstream(&bytes, &size);
  if (!out) return -1;
  fprintf(out, "{\"version\":2,\"phase\":\"%s\",\"destination\":", phase); json_string(out, destination);
  fprintf(out, ",\"retained\":"); json_string(out, retained);
  if (!strcmp(old_dev, "-")) fprintf(out, ",\"previous\":null");
  else fprintf(out, ",\"previous\":{\"dev\":\"%s\",\"ino\":\"%s\",\"digest\":\"%s\",\"volume\":\"%s\"}", old_dev, old_ino, old_hash, volume);
  fprintf(out, ",\"incoming\":{\"dev\":\"%llu\",\"ino\":\"%llu\",\"digest\":\"%s\",\"volume\":\"%s\"}}\n", (unsigned long long)fresh->st_dev, (unsigned long long)fresh->st_ino, new_hash, volume);
  int bad = ferror(out); bad |= fclose(out) != 0;
  bad = bad || write_all(fd, bytes, size) || fsync(fd); free(bytes);
  return bad ? -1 : 0;
}
static int stage_record(int root, char stage[80]) {
  uuid_t id; char value[37]; uuid_generate_random(id); uuid_unparse_lower(id, value);
  snprintf(stage, 80, ".swapdesk-receipt-%s", value);
  return openat(root, stage, O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
}
static int publish_record(int root, int records, const char *name, int previous, int staged, const char *stage) {
  struct stat before, current, fresh, displaced;
  if (fstat(staged, &fresh) || !records_current(root, records)) return -1;
  if (previous >= 0 && (fstat(previous, &before) || fstatat(records, name, &current, AT_SYMLINK_NOFOLLOW) || !S_ISREG(current.st_mode) || !stable(&before, &current))) { errno = ESTALE; return -1; }
  if (renameatx_np(root, stage, records, name, previous >= 0 ? RENAME_SWAP : RENAME_EXCL)) return -1;
  // Displaced records remain outside the active history, including an unexpected concurrent replacement.
  if (fsync(records) || fsync(root) || !records_current(root, records)
    || fstatat(records, name, &current, AT_SYMLINK_NOFOLLOW) || !stable(&fresh, &current)
    || (previous >= 0 && (fstatat(root, stage, &displaced, AT_SYMLINK_NOFOLLOW) || !stable(&before, &displaced)))) { errno = ESTALE; return -1; }
  return 0;
}
static int receipt(int root, int records, const char *name, int *previous, const char *phase, const char *destination, const char *retained, const char *old_dev, const char *old_ino, const char *old_hash, const struct stat *fresh, const char *new_hash, const char *volume) {
  char stage[80]; int fd = stage_record(root, stage);
  if (fd < 0) return -1;
  struct stat staged_stat;
  // Held until this save ends, so another process cannot settle its record in the meantime.
  if (fstat(fd, &staged_stat) || flock(fd, LOCK_EX)
    || receipt_bytes(fd, phase, destination, retained, old_dev, old_ino, old_hash, fresh, new_hash, volume)
    || publish_record(root, records, name, *previous, fd, stage)) {
    struct stat cur;
    if (!fstatat(root, stage, &cur, AT_SYMLINK_NOFOLLOW) && same(&cur, &staged_stat)) unlinkat(root, stage, 0);
    close(fd);
    return -1;
  }
  if (*previous >= 0) close(*previous);
  *previous = fd;
  return 0;
}
static int safe_id(const char *s) {
  if (strlen(s) != 36) return 0;
  for (const char *p = s; *p; p++) if (!((*p >= '0' && *p <= '9') || (*p >= 'a' && *p <= 'f') || *p == '-')) return 0;
  return 1;
}
static int digest_arg(const char *s) { if (strlen(s) != 64) return 0; for (; *s; s++) if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f'))) return 0; return 1; }
static int pin_history(int root, int argc, char **argv) {
  char record_name[48], pin_name[64], stage[96], expected_guard[PATH_MAX], attempt[37]; uuid_t attempt_id;
  snprintf(record_name, sizeof record_name, "%s.json", argv[10]);
  snprintf(pin_name, sizeof pin_name, "%s.rebind.json", argv[10]);
  uuid_generate_random(attempt_id); uuid_unparse_lower(attempt_id, attempt);
  snprintf(stage, sizeof stage, ".swapdesk-pin-%s-%s", argv[10], attempt);
  snprintf(expected_guard, sizeof expected_guard, ".swapdesk-publications/%s", record_name);
  int configuration = !strcmp(argv[11], "config") && (!strcmp(argv[5], "profile-roots.json") || !strcmp(argv[5], "settings.json") || !strcmp(argv[5], "config.toml"));
  int transcript = !strcmp(argv[11], "transcript") && strlen(argv[5]) > 6 && !strcmp(argv[5] + strlen(argv[5]) - 6, ".jsonl");
  if ((!configuration && !transcript) || !strcmp(argv[6], "-") || argc < 19
    || strcmp(argv[12], argv[2]) || strcmp(argv[13], argv[3]) || strcmp(argv[14], argv[4]) || strcmp(argv[15], expected_guard)) { errno = EINVAL; return error("invalid"); }
  if (!expected(root, argv[5], argv[6], argv[7], argv[8]) || !guards(argc, argv)) return error("changed");
  int records = openat(root, ".swapdesk-publications", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (records < 0) return error("changed");
  if (!supports_swap(records)) { close(records); return error("unsupported"); }
  int staged = openat(root, stage, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (staged < 0) { close(records); return error("storage"); }
  struct stat fresh;
  if (fstat(staged, &fresh)) { close(staged); close(records); return error("storage"); }
  int bad = 0;
  CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n;
  while ((n = read(STDIN_FILENO, chunk, sizeof chunk)) > 0) { if (write_all(staged, chunk, (size_t)n)) { bad = 1; break; } CC_SHA256_Update(&context, chunk, (CC_LONG)n); }
  char hash[65]; hex_digest(&context, hash); bad |= n < 0 || strcmp(hash, argv[9]) || fsync(staged); close(staged);
  if (!bad && (!expected(root, argv[5], argv[6], argv[7], argv[8]) || !guards(argc, argv) || !records_current(root, records) || !directory_current(root, argv[2], argv[3], argv[4]))) bad = 1;
  if (!bad && renameatx_np(root, stage, records, pin_name, RENAME_EXCL)) bad = 1;
  if (!bad && (fsync(records) || fsync(root) || !expected(root, argv[5], argv[6], argv[7], argv[8]) || !guards(argc, argv) || !records_current(root, records) || !directory_current(root, argv[2], argv[3], argv[4]))) bad = 1;
  if (bad) {
    struct stat current;
    if (!fstatat(root, stage, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(root, stage, 0);
    if (!fstatat(records, pin_name, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(records, pin_name, 0);
    fsync(records); fsync(root); close(records); return error("changed");
  }
  close(records); puts("{\"ok\":true}"); return 0;
}
static int workspace_move(int argc, char **argv) {
  if (argc != 14 || !valid_relative(argv[5]) || !valid_relative(argv[13])) { errno = EINVAL; return error("invalid"); }
  int detach = !strcmp(argv[1], "workspace-detach");
  int source = root_fd(argv[2], argv[3], argv[4]), target = root_fd(argv[10], argv[11], argv[12]);
  int from = -1, to = -1, held = -1, bad = 1; char name[NAME_MAX + 1], target_name[NAME_MAX + 1];
  struct stat before, current, after; char size[32], modified[48];
  if (source < 0 || target < 0) goto done;
  from = parent_fd(source, argv[5], name, 0, 0);
  if (from < 0) goto done;
  held = openat(from, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  if (held < 0 || fstat(held, &before) || (!S_ISREG(before.st_mode) && !S_ISDIR(before.st_mode))) goto done;
  snprintf(size, sizeof size, "%lld", (long long)before.st_size);
  format_ns(&before.st_mtimespec, modified);
  if (!identity(&before, argv[6], argv[7]) || strcmp(size, argv[8]) || strcmp(modified, argv[9])
    || fstatat(from, name, &current, AT_SYMLINK_NOFOLLOW) || !stable(&before, &current)) goto done;
  if (detach) {
    to = parent_fd(target, argv[5], target_name, 0, 0);
    if (S_ISDIR(before.st_mode) || to < 0 || fstatat(to, target_name, &current, AT_SYMLINK_NOFOLLOW) || !S_ISREG(current.st_mode) || !same(&before, &current)) goto done;
  } else {
    to = parent_fd(target, argv[13], target_name, 1, 0);
    if (to < 0) goto done;
  }
  if (!parent_current(source, argv[5], from) || !parent_current(target, detach ? argv[5] : argv[13], to)
    || !directory_current(source, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
  // Exclusive rename captures the actual leaf; a concurrent replacement is preserved and reported after the move.
  if (renameatx_np(from, name, detach ? source : to, detach ? argv[13] : target_name, RENAME_EXCL)) goto done;
  if (fsync(from) || fsync(detach ? source : to) || fstat(held, &after) || !stable(&before, &after)
    || fstatat(detach ? source : to, detach ? argv[13] : target_name, &current, AT_SYMLINK_NOFOLLOW) || !stable(&before, &current)
    || !parent_current(source, argv[5], from) || !parent_current(target, detach ? argv[5] : argv[13], to)
    || !directory_current(source, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
  if (detach && (fstatat(to, target_name, &current, AT_SYMLINK_NOFOLLOW) || !same(&before, &current))) goto done;
  bad = 0;
done:
  if (held >= 0) close(held);
  if (from >= 0) close(from);
  if (to >= 0) close(to);
  if (source >= 0) close(source);
  if (target >= 0) close(target);
  if (bad) { errno = ESTALE; return error("changed"); }
  puts("{\"ok\":true}"); return 0;
}
static int link_target(int parent, const char *name, const char *target, const struct stat *identity) {
  struct stat current; char value[PATH_MAX];
  ssize_t size = readlinkat(parent, name, value, sizeof value - 1);
  if (size < 0 || (size_t)size >= sizeof value - 1 || fstatat(parent, name, &current, AT_SYMLINK_NOFOLLOW)) return 0;
  value[size] = 0;
  return S_ISLNK(current.st_mode) && same(&current, identity) && !strcmp(value, target);
}
static int workspace_relink(int argc, char **argv) {
  if (argc != 14 || !valid_relative(argv[5]) || strchr(argv[5], '/') || !safe_id(argv[13])) { errno = EINVAL; return error("invalid"); }
  int root = root_fd(argv[2], argv[3], argv[4]), target = root_fd(argv[10], argv[11], argv[12]), bad = 1;
  char stage[80], destination[PATH_MAX]; struct stat previous, incoming, current;
  snprintf(stage, sizeof stage, ".swapdesk-workspace-link-%s", argv[13]);
  if (root < 0 || target < 0) goto done;
  if (snprintf(destination, sizeof destination, "%s/%s", argv[10], argv[5]) >= (int)sizeof destination || strcmp(destination, argv[9])) goto done;
  if (!strcmp(argv[6], "-") && !strcmp(argv[7], "-") && !*argv[8]) {
    if (fstatat(target, argv[5], &current, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(current.st_mode)
      || !directory_current(root, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
    if (symlinkat(argv[9], root, argv[5]) || fsync(root) || fstatat(root, argv[5], &incoming, AT_SYMLINK_NOFOLLOW)
      || !link_target(root, argv[5], argv[9], &incoming) || !directory_current(root, argv[2], argv[3], argv[4])
      || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
    bad = 0; goto done;
  }
  if (fstatat(root, argv[5], &previous, AT_SYMLINK_NOFOLLOW) || !S_ISLNK(previous.st_mode) || !identity(&previous, argv[6], argv[7])
    || !link_target(root, argv[5], argv[8], &previous) || fstatat(target, argv[5], &current, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(current.st_mode)) goto done;
  if (symlinkat(argv[9], root, stage) || fstatat(root, stage, &incoming, AT_SYMLINK_NOFOLLOW) || fsync(root)) goto done;
  if (!link_target(root, argv[5], argv[8], &previous) || !link_target(root, stage, argv[9], &incoming)
    || !directory_current(root, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
  if (renameatx_np(root, stage, root, argv[5], RENAME_SWAP)) goto done;
  if (fsync(root) || !link_target(root, stage, argv[8], &previous) || !link_target(root, argv[5], argv[9], &incoming)
    || !directory_current(root, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
  if (unlinkat(root, stage, 0) || fsync(root)) goto done;
  if (!link_target(root, argv[5], argv[9], &incoming) || !directory_current(root, argv[2], argv[3], argv[4]) || !directory_current(target, argv[10], argv[11], argv[12])) goto done;
  bad = 0;
done:
  if (root >= 0) close(root);
  if (target >= 0) close(target);
  if (bad) { errno = ESTALE; return error("changed"); }
  puts("{\"ok\":true}"); return 0;
}
// Clones share their blocks with the originals until either side changes.
static int workspace_clone(int argc, char **argv) {
  if (argc < 9) { errno = EINVAL; return error("invalid"); }
  int source = root_fd(argv[2], argv[3], argv[4]), target = root_fd(argv[5], argv[6], argv[7]), failed = 0;
  if (source < 0 || target < 0) { if (source >= 0) close(source); if (target >= 0) close(target); return error("changed"); }
  for (int i = 8; i < argc && !failed; i++) {
    char name[NAME_MAX + 1];
    int from = parent_fd(source, argv[i], name, 0, 0), to = parent_fd(target, argv[i], name, 1, 0);
    if (from < 0 || to < 0 || clonefileat(from, name, to, name, CLONE_NOFOLLOW) || fsync(to)) failed = errno;
    if (from >= 0) close(from);
    if (to >= 0) close(to);
  }
  close(source); close(target);
  if (failed) { errno = failed; return error("storage"); }
  puts("{\"ok\":true}"); return 0;
}
// Puts a prepared folder in place of a link, or of nothing. The name never disappears in between.
static int workspace_adopt(int argc, char **argv) {
  if (argc != 10 || !valid_relative(argv[5]) || strchr(argv[5], '/') || !valid_relative(argv[9]) || strchr(argv[9], '/')) { errno = EINVAL; return error("invalid"); }
  int root = root_fd(argv[2], argv[3], argv[4]), bad = 1, absent = !strcmp(argv[6], "-");
  struct stat previous, incoming, current;
  if (root < 0) goto done;
  if (fstatat(root, argv[9], &incoming, AT_SYMLINK_NOFOLLOW) || !S_ISDIR(incoming.st_mode)) goto done;
  if (!absent && (fstatat(root, argv[5], &previous, AT_SYMLINK_NOFOLLOW) || !identity(&previous, argv[6], argv[7]) || !link_target(root, argv[5], argv[8], &previous))) goto done;
  if (!directory_current(root, argv[2], argv[3], argv[4]) || renameatx_np(root, argv[9], root, argv[5], absent ? RENAME_EXCL : RENAME_SWAP)) goto done;
  if (!absent && !link_target(root, argv[9], argv[8], &previous)) { renameatx_np(root, argv[9], root, argv[5], RENAME_SWAP); goto done; }
  if (fsync(root) || fstatat(root, argv[5], &current, AT_SYMLINK_NOFOLLOW) || !same(&incoming, &current) || !directory_current(root, argv[2], argv[3], argv[4])) goto done;
  if (!absent && (unlinkat(root, argv[9], 0) || fsync(root))) goto done;
  bad = 0;
done:
  if (root >= 0) close(root);
  if (bad) { errno = ESTALE; return error("changed"); }
  puts("{\"ok\":true}"); return 0;
}
int main(int argc, char **argv) {
  if (argc > 1 && !strcmp(argv[1], "workspace-clone")) return workspace_clone(argc, argv);
  if (argc > 1 && !strcmp(argv[1], "workspace-adopt")) return workspace_adopt(argc, argv);
  if (argc > 1 && !strcmp(argv[1], "workspace-relink")) return workspace_relink(argc, argv);
  if (argc > 1 && (!strcmp(argv[1], "workspace-move") || !strcmp(argv[1], "workspace-detach"))) return workspace_move(argc, argv);
  if (argc == 5 && !strcmp(argv[1], "identity")) {
    int root = root_fd(argv[2], argv[3], argv[4]); char volume[37];
    if (root < 0) return error("changed");
    int ok = !volume_identity(root, volume) && directory_current(root, argv[2], argv[3], argv[4]); close(root);
    if (!ok) return error("changed"); printf("{\"ok\":true,\"volume\":\"%s\"}\n", volume); return 0;
  }
  const int executable_skill = argc >= 19 && !strcmp(argv[11], "skill-executable") && !strncmp(argv[5], "skills/", 7) && !strcmp(argv[6], "-");
  if (argc < 12 || (argc - 12) % 7 || !valid_relative(argv[5]) || !safe_id(argv[10]) || !digest_arg(argv[9]) || (strcmp(argv[6], "-") && !digest_arg(argv[8])) || (strcmp(argv[11], "transcript") && strcmp(argv[11], "config") && !executable_skill)) { errno = EINVAL; return error("invalid"); }
  int publish = !strcmp(argv[1], "publish");
  if (!publish && strcmp(argv[1], "probe") && strcmp(argv[1], "record") && strcmp(argv[1], "pin")) { errno = EINVAL; return error("invalid"); }
  int root = root_fd(argv[2], argv[3], argv[4]); if (root < 0) return error("changed");
  if (!strcmp(argv[1], "pin")) { int result = pin_history(root, argc, argv); close(root); return result; }
  if (!strcmp(argv[1], "record")) {
    int records = openat(root, ".swapdesk-publications", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
    char name[48]; snprintf(name, sizeof name, "%s.json", argv[10]);
    if (records < 0 || !expected(records, name, argv[6], argv[7], argv[8]) || !guards(argc, argv)) { if (records >= 0) close(records); close(root); return error("changed"); }
    int previous = openat(records, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK); struct stat current;
    if (previous < 0 || fstat(previous, &current) || !S_ISREG(current.st_mode) || !identity(&current, argv[6], argv[7]) || flock(previous, LOCK_EX | LOCK_NB)) { if (previous >= 0) close(previous); close(records); close(root); return error("changed"); }
    char stage[80]; int fd = stage_record(root, stage);
    if (fd < 0) { close(previous); close(records); close(root); return error("storage"); }
    struct stat staged_stat;
    int bad = fstat(fd, &staged_stat) != 0;
    CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n = 0;
    while (!bad && (n = read(STDIN_FILENO, chunk, sizeof chunk)) > 0) { if (write_all(fd, chunk, (size_t)n)) { bad = 1; break; } CC_SHA256_Update(&context, chunk, (CC_LONG)n); }
    char hash[65]; hex_digest(&context, hash); bad |= n < 0 || strcmp(hash, argv[9]) || fsync(fd);
    bad |= !guards(argc, argv) || !expected(records, name, argv[6], argv[7], argv[8]);
    if (!bad && publish_record(root, records, name, previous, fd, stage)) bad = 1;
    bad |= !guards(argc, argv) || !directory_current(root, argv[2], argv[3], argv[4]);
    if (bad) {
      struct stat cur;
      if (!fstatat(root, stage, &cur, AT_SYMLINK_NOFOLLOW) && same(&cur, &staged_stat)) unlinkat(root, stage, 0);
    }
    close(previous); close(fd); close(records); close(root); if (bad) return error("storage"); puts("{\"ok\":true}"); return 0;
  }
  char name[NAME_MAX + 1]; int parent = parent_fd(root, argv[5], name, 0, 1);
  if (parent < 0) { close(root); return error("changed"); }
  if (!supports_swap(parent)) { close(parent); close(root); return error("unsupported"); }
  close(parent);
  if (!publish) { close(root); puts("{\"ok\":true}"); return 0; }
  if (!guards(argc, argv)) { close(root); return error("changed"); }
  parent = parent_fd(root, argv[5], name, 1, 0);
  if (parent < 0 || !expected(parent, name, argv[6], argv[7], argv[8])) { if (parent >= 0) close(parent); close(root); return error("changed"); }
  char volume[37];
  if (volume_identity(parent, volume)) { close(parent); close(root); return error("unsupported"); }
  if (mkdirat(root, ".swapdesk-publications", 0700) && errno != EEXIST) { close(parent); close(root); return error("storage"); }
  int records = openat(root, ".swapdesk-publications", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (records < 0) { close(parent); close(root); return error("changed"); }
  char stage[NAME_MAX + 1], record_name[48], retained[PATH_MAX];
  int length = strcmp(argv[11], "transcript") ? snprintf(stage, sizeof stage, "%s.swapdesk-backup-%s", name, argv[10]) : snprintf(stage, sizeof stage, ".swapdesk-preserved-%s", argv[10]);
  if (length < 0 || (size_t)length >= sizeof stage) { close(records); close(parent); close(root); errno = ENAMETOOLONG; return error("invalid"); }
  snprintf(record_name, sizeof record_name, "%s.json", argv[10]);
  const char *slash = strrchr(argv[5], '/');
  if (slash) {
    int retained_length = snprintf(retained, sizeof retained, "%.*s/%s", (int)(slash - argv[5]), argv[5], stage);
    if (retained_length < 0 || (size_t)retained_length >= sizeof retained) { close(records); close(parent); close(root); errno = ENAMETOOLONG; return error("invalid"); }
  } else strcpy(retained, stage);
  const int transcript = !strcmp(argv[11], "transcript");
  char draft[80], owner[112];
  snprintf(draft, sizeof draft, ".swapdesk-draft-%s", argv[10]);
  const char *writing = transcript ? draft : stage;
  int staged = openat(parent, writing, (transcript ? O_SHLOCK : 0) | O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0600);
  if (staged < 0) { close(records); close(parent); close(root); return error("storage"); }
  struct stat fresh;
  if (fstat(staged, &fresh)) { close(staged); close(records); close(parent); close(root); return error("storage"); }
  snprintf(owner, sizeof owner, "%s.%llu.owned", draft, (unsigned long long)fresh.st_ino);
  if (transcript) {
    struct stat pin;
    if (linkat(parent, draft, parent, owner, 0) || fstatat(parent, owner, &pin, AT_SYMLINK_NOFOLLOW)
      || !same(&fresh, &pin) || fsync(parent)) {
      struct stat current;
      if (!fstatat(parent, draft, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(parent, draft, 0);
      if (!fstatat(parent, owner, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(parent, owner, 0);
      close(staged); close(records); close(parent); close(root); return error("storage");
    }
  }
  CC_SHA256_CTX context; CC_SHA256_Init(&context); unsigned char chunk[65536]; ssize_t n;
  int failed = 0;
  while ((n = read(STDIN_FILENO, chunk, sizeof chunk)) > 0) { if (write_all(staged, chunk, (size_t)n)) { failed = 1; break; } CC_SHA256_Update(&context, chunk, (CC_LONG)n); }
  char incoming[65]; hex_digest(&context, incoming);
  if (executable_skill && fchmod(staged, 0700)) failed = 1;
  failed |= n < 0 || fsync(staged) || fstat(staged, &fresh) || strcmp(incoming, argv[9]);
  int record = -1;
  if (!failed) failed = receipt(root, records, record_name, &record, "prepared", argv[5], retained, argv[6], argv[7], argv[8], &fresh, incoming, volume);
  if (!failed && transcript) {
    struct stat linked;
    failed = linkat(parent, draft, parent, stage, 0) || fstatat(parent, stage, &linked, AT_SYMLINK_NOFOLLOW) || !same(&linked, &fresh);
  }
  if (failed || transcript) {
    struct stat current;
    if (!fstatat(parent, writing, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(parent, writing, 0);
    if (transcript && !fstatat(parent, owner, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(parent, owner, 0);
  }
  close(staged);
  if (failed || fsync(parent)) { if (record >= 0) close(record); close(records); close(parent); close(root); return error("storage"); }
  int replacing = strcmp(argv[6], "-") != 0;
  int flags = replacing ? RENAME_SWAP : RENAME_EXCL;
  if (!guards(argc, argv) || !expected(parent, name, argv[6], argv[7], argv[8]) || renameatx_np(parent, stage, parent, name, flags)) {
    int saved = errno;
    receipt(root, records, record_name, &record, "aborted", argv[5], retained, argv[6], argv[7], argv[8], &fresh, incoming, volume);
    struct stat current; if (!fstatat(parent, stage, &current, AT_SYMLINK_NOFOLLOW) && same(&current, &fresh)) unlinkat(parent, stage, 0);
    close(record); close(records); close(parent); close(root); errno = saved; return error("changed");
  }
  if (fsync(parent) || receipt(root, records, record_name, &record, "swapped", argv[5], retained, argv[6], argv[7], argv[8], &fresh, incoming, volume)) { close(record); close(records); close(parent); close(root); return error("storage"); }
  char d[32], i[32]; snprintf(d, sizeof d, "%llu", (unsigned long long)fresh.st_dev); snprintf(i, sizeof i, "%llu", (unsigned long long)fresh.st_ino);
  int ok = expected(parent, name, d, i, incoming) && (!replacing || expected(parent, stage, argv[6], argv[7], argv[8])) && guards(argc, argv);
  if (!ok && replacing && expected(parent, name, d, i, incoming)) {
    // Swapping back preserves either version, including writes through an already-open FD.
    renameatx_np(parent, stage, parent, name, RENAME_SWAP); fsync(parent);
  }
  if (receipt(root, records, record_name, &record, ok ? "verified" : "conflict", argv[5], retained, argv[6], argv[7], argv[8], &fresh, incoming, volume)) ok = 0;
  close(record); close(records); close(parent); close(root);
  if (!ok) { errno = ESTALE; return error("changed"); }
  printf("{\"ok\":true,\"receipt\":\"%s\"}\n", record_name); return 0;
}
