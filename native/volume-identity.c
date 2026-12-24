#define _DARWIN_C_SOURCE
#define NAPI_VERSION 8
#include <CoreFoundation/CoreFoundation.h>
#include <Security/Security.h>
#include <libproc.h>
#include <node_api.h>
#include <sys/clonefile.h>
#include <sys/event.h>
#include <sys/ioccom.h>
#include <sys/mount.h>
#include <termios.h>
#include <time.h>
#include <xlocale.h>
#include "file-stamp.h"

static int string_argument(napi_env env, napi_value value, char *out, size_t capacity) {
  size_t bytes, written;
  return napi_get_value_string_utf8(env, value, NULL, 0, &bytes) == napi_ok &&
    bytes > 0 && bytes < capacity &&
    napi_get_value_string_utf8(env, value, out, capacity, &written) == napi_ok &&
    written == bytes && strlen(out) == bytes;
}

static napi_value directory_volume_identity(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t count = 4;
  char path[PATH_MAX], dev[32], ino[32], volume[37];
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3 ||
      !string_argument(env, args[0], path, sizeof path) || !string_argument(env, args[1], dev, sizeof dev) ||
      !string_argument(env, args[2], ino, sizeof ino)) {
    napi_throw_type_error(env, NULL, "Expected a directory path and decimal device and inode strings");
    return NULL;
  }
  if (read_directory_volume(path, dev, ino, volume) || napi_create_string_utf8(env, volume, NAPI_AUTO_LENGTH, &result) != napi_ok) {
    napi_throw_error(env, NULL, "Directory volume identity could not be verified");
    return NULL;
  }
  return result;
}

// Opening a folder can make macOS ask for access and hold the app until the user answers, so read only its attributes.
static napi_value volume_uuid(napi_env env, napi_callback_info info) {
  napi_value arg, result;
  size_t count = 1;
  char path[PATH_MAX], volume[37];
  struct attrlist attributes = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_INFO | ATTR_VOL_UUID };
  struct { uint32_t length; uuid_t uuid; } data;
  if (napi_get_cb_info(env, info, &count, &arg, NULL, NULL) != napi_ok || count != 1 || !string_argument(env, arg, path, sizeof path)) {
    napi_throw_type_error(env, NULL, "Expected a path");
    return NULL;
  }
  if (getattrlist(path, &attributes, &data, sizeof data, 0) || uuid_is_null(data.uuid))
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  uuid_unparse_lower(data.uuid, volume);
  return napi_create_string_utf8(env, volume, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
}

static napi_value file_stamp(napi_env env, napi_callback_info info) {
  napi_value args[5], result;
  size_t count = 5;
  char path[PATH_MAX], dev[32], ino[32], name[NAME_MAX + 1], current[640];
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 4 ||
      !string_argument(env, args[0], path, sizeof path) || !string_argument(env, args[1], dev, sizeof dev) ||
      !string_argument(env, args[2], ino, sizeof ino) || !string_argument(env, args[3], name, sizeof name) || !name_ok(name)) {
    napi_throw_type_error(env, NULL, "Expected a directory path, decimal device and inode strings and a file name");
    return NULL;
  }
  if (!inspect_file(path, dev, ino, name, current, sizeof current) || napi_create_string_utf8(env, current, NAPI_AUTO_LENGTH, &result) != napi_ok) {
    napi_throw_error(env, NULL, "File state could not be verified");
    return NULL;
  }
  return result;
}

typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  char path[PATH_MAX];
  uint64_t dev, ino;
  int used;
} FileUse;

static int identity_number(napi_env env, napi_value value, uint64_t *out) {
  char text[32];
  if (!string_argument(env, value, text, sizeof text) || !number(text)) return 0;
  errno = 0;
  *out = strtoull(text, NULL, 10);
  return errno == 0;
}

static int owned_file(const FileUse *query, const struct stat *entry) {
  return S_ISREG(entry->st_mode) && entry->st_uid == geteuid() &&
    entry->st_nlink == 1 && (uint64_t)entry->st_dev == query->dev && entry->st_ino == query->ino;
}

// XNU bsd/sys/fsctl.h. Some macOS SDKs declare ffsctl but omit the selector.
#ifndef FSIOC_FD_ONLY_OPEN_ONCE
#define FSIOC_FD_ONLY_OPEN_ONCE _IOWR('A', 21, uint32_t)
#endif

enum { USE_FALLBACK = -2, USE_UNKNOWN = -1, USE_IDLE = 0, USE_BUSY = 1, USE_USER_IDLE = 2 };

static int other_open(int fd) {
  uint32_t unused = 0;
  if (ffsctl(fd, FSIOC_FD_ONLY_OPEN_ONCE, &unused, 0) == 0) return USE_IDLE;
  if (errno == EBUSY) return USE_BUSY;
  if (errno == ENOTTY || errno == ENOTSUP || errno == EINVAL || errno == ENOSYS) return USE_FALLBACK;
  return USE_UNKNOWN;
}

static int file_use_snapshot(const FileUse *query) {
  const int flags = O_RDONLY | O_NONBLOCK | O_NOFOLLOW_ANY | O_CLOEXEC;
  int fd = open(query->path, flags);
  if (fd < 0) return USE_UNKNOWN;
  int used = USE_UNKNOWN;
  struct stat entry;
  struct statfs volume;
  if (!fstat(fd, &entry) && owned_file(query, &entry) && !fstatfs(fd, &volume)) {
    if (!(volume.f_flags & MNT_LOCAL) || strcmp(volume.f_fstypename, "apfs")) used = USE_FALLBACK;
    else {
      // A second, independent open must be visible on this exact file before
      // we can trust a report that our descriptor is the sole remaining open.
      int witness = open(query->path, flags);
      if (witness >= 0) {
        int control = !fstat(witness, &entry) && owned_file(query, &entry) ? other_open(fd) : USE_UNKNOWN;
        if (!close(witness)) {
          if (control == USE_BUSY) used = other_open(fd);
          else if (control == USE_FALLBACK) used = USE_FALLBACK;
        }
      }
    }
  }
  if (close(fd)) return USE_UNKNOWN;
  if (used != USE_FALLBACK) return used;
  // The same-user fallback must not count either of our own descriptors.
  int bytes = proc_listpidspath(PROC_UID_ONLY, geteuid(), query->path, 0, &(int){0}, sizeof(int));
  return bytes < 0 ? USE_UNKNOWN : bytes > 0 ? USE_BUSY : USE_USER_IDLE;
}

static void check_file_use(napi_env env, void *data) {
  (void)env;
  FileUse *query = data;
  query->used = USE_UNKNOWN;
  struct stat before, after;
  if (lstat(query->path, &before) || !owned_file(query, &before)) return;
  int used = file_use_snapshot(query);
  if (used < 0 || lstat(query->path, &after) || !owned_file(query, &after) ||
      before.st_mode != after.st_mode || before.st_size != after.st_size ||
      before.st_mtimespec.tv_sec != after.st_mtimespec.tv_sec ||
      before.st_mtimespec.tv_nsec != after.st_mtimespec.tv_nsec ||
      before.st_ctimespec.tv_sec != after.st_ctimespec.tv_sec ||
      before.st_ctimespec.tv_nsec != after.st_ctimespec.tv_nsec) return;
  query->used = used;
}

static void report_file_use(napi_env env, napi_deferred deferred, int used) {
  napi_value result;
  const char *state = used == USE_IDLE ? "idle" : used == USE_BUSY ? "active" : used == USE_USER_IDLE ? "user-idle" : NULL;
  if (!state || napi_create_string_utf8(env, state, NAPI_AUTO_LENGTH, &result) != napi_ok) {
    if (napi_get_null(env, &result) != napi_ok) return;
  }
  napi_resolve_deferred(env, deferred, result);
}

static void finish_file_use(napi_env env, napi_status status, void *data) {
  FileUse *query = data;
  report_file_use(env, query->deferred, status == napi_ok ? query->used : -1);
  if (query->work) napi_delete_async_work(env, query->work);
  free(query);
}

static napi_value file_in_use(napi_env env, napi_callback_info info) {
  napi_value args[4], promise, label;
  napi_deferred deferred;
  size_t count = 4;
  if (napi_create_promise(env, &deferred, &promise) != napi_ok) {
    napi_throw_error(env, NULL, "Cannot create file use check");
    return NULL;
  }
  FileUse *query = calloc(1, sizeof *query);
  if (!query) {
    report_file_use(env, deferred, -1);
    return promise;
  }
  query->deferred = deferred;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3 ||
      !string_argument(env, args[0], query->path, sizeof query->path) || query->path[0] != '/' ||
      !identity_number(env, args[1], &query->dev) || !identity_number(env, args[2], &query->ino) ||
      napi_create_string_utf8(env, "rolloutUse", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, check_file_use, finish_file_use, query, &query->work) != napi_ok ||
      napi_queue_async_work(env, query->work) != napi_ok) finish_file_use(env, napi_cancelled, query);
  return promise;
}

// Compare an immutable batch of NUL-terminated absolute path / identity
// pairs. Copy it before handing it to libuv so JavaScript cannot change the
// evidence while the filesystem is being checked.
typedef struct {
  napi_async_work work;
  napi_deferred deferred;
  size_t length;
  int same;
  char rows[];
} RolloutBatch;

static int rollout_unchanged(const char *path, const char *stamp) {
  struct stat st;
  if (path[0] != '/' || lstat(path, &st) || !S_ISREG(st.st_mode) || st.st_nlink != 1) return 0;
  const __int128 mt = (__int128)st.st_mtimespec.tv_sec * 1000000000 + st.st_mtimespec.tv_nsec;
  const __int128 ct = (__int128)st.st_ctimespec.tv_sec * 1000000000 + st.st_ctimespec.tv_nsec;
  if (mt < INT64_MIN || mt > INT64_MAX || ct < INT64_MIN || ct > INT64_MAX ||
      st.st_blocks < 0 || st.st_blocks > INT64_MAX / 512) return 0;
  char identity[192];
  const int n = snprintf(identity, sizeof identity, "%llu:%llu:%u:%lld:%lld:%lld:%lld:%lld",
      (unsigned long long)st.st_dev, (unsigned long long)st.st_ino, (unsigned)st.st_mode,
      (long long)mt, (long long)ct, (long long)st.st_size, (long long)st.st_blocks * 512,
      (long long)(mt / 1000000 + (mt % 1000000 > 0)));
  return n > 0 && (size_t)n < sizeof identity && !strcmp(identity, stamp);
}

static void check_rollouts(napi_env env, void *data) {
  (void)env;
  RolloutBatch *batch = data;
  const char *path = batch->rows, *end = path + batch->length;
  while (path < end) {
    const char *name_end = memchr(path, 0, end - path);
    if (!name_end || name_end == path || name_end + 1 >= end) return;
    const char *stamp = name_end + 1, *stamp_end = memchr(stamp, 0, end - stamp);
    if (!stamp_end || !rollout_unchanged(path, stamp)) return;
    path = stamp_end + 1;
  }
  batch->same = 1;
}

static void finish_rollouts(napi_env env, napi_status status, void *data) {
  RolloutBatch *batch = data;
  napi_value value;
  if (napi_get_boolean(env, status == napi_ok && batch->same, &value) == napi_ok)
    napi_resolve_deferred(env, batch->deferred, value);
  if (batch->work) napi_delete_async_work(env, batch->work);
  free(batch);
}

static napi_value same_rollouts(napi_env env, napi_callback_info info) {
  napi_value args[2], promise, label;
  size_t count = 2, length, written;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 1 ||
      napi_get_value_string_utf8(env, args[0], NULL, 0, &length) != napi_ok || !length || length > 1024 * 1024) {
    napi_throw_type_error(env, NULL, "Invalid rollout batch");
    return NULL;
  }
  RolloutBatch *batch = calloc(1, sizeof *batch + length + 1);
  if (!batch || napi_create_promise(env, &batch->deferred, &promise) != napi_ok) {
    free(batch);
    napi_throw_error(env, NULL, "Cannot verify rollout metadata");
    return NULL;
  }
  batch->length = length;
  if (napi_get_value_string_utf8(env, args[0], batch->rows, length + 1, &written) != napi_ok || written != length ||
      napi_create_string_utf8(env, "sameRollouts", NAPI_AUTO_LENGTH, &label) != napi_ok ||
      napi_create_async_work(env, NULL, label, check_rollouts, finish_rollouts, batch, &batch->work) != napi_ok ||
      napi_queue_async_work(env, batch->work) != napi_ok) finish_rollouts(env, napi_cancelled, batch);
  return promise;
}

static int clone_identity(int fd, uint64_t *id) {
  struct attrlist attrs = {
    .bitmapcount = ATTR_BIT_MAP_COUNT, .commonattr = ATTR_CMN_RETURNED_ATTRS, .forkattr = ATTR_CMNEXT_CLONEID
  };
  struct { uint32_t length; attribute_set_t returned; uint64_t id; } value = {0};
  if (fgetattrlist(fd, &attrs, &value, sizeof value, FSOPT_ATTR_CMN_EXTENDED) ||
      value.length != sizeof value || !(value.returned.forkattr & ATTR_CMNEXT_CLONEID) || !value.id) return 0;
  *id = value.id;
  return 1;
}

static int standard_attributes(int fd) {
  static const char provenance[] = "com.apple.provenance";
  char names[sizeof provenance];
  ssize_t length = flistxattr(fd, names, sizeof names, 0);
  return length == 0 || (length == (ssize_t)sizeof provenance && !memcmp(names, provenance, sizeof names));
}

static int state_temporary_name(const char *name) {
  static const char prefix[] = "state.json.", suffix[] = ".tmp";
  char id[sizeof "00000000-0000-0000-0000-000000000000"];
  uuid_t parsed;
  if (strlen(name) != sizeof prefix + sizeof id + sizeof suffix - 3 ||
      strncmp(name, prefix, sizeof prefix - 1)) return 0;
  const char *start = name + sizeof prefix - 1;
  if (strcmp(start + sizeof id - 1, suffix)) return 0;
  memcpy(id, start, sizeof id - 1);
  id[sizeof id - 1] = '\0';
  return uuid_parse(id, parsed) == 0;
}

// The caller owns the returned locked descriptor. A negative result means no
// file was created and the ordinary exclusive writer may be used instead.
static napi_value clone_state_temporary(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t count = 4;
  int32_t source = -1, parent = -1;
  char name[NAME_MAX + 1];
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 3 ||
      napi_get_value_int32(env, args[0], &source) != napi_ok || napi_get_value_int32(env, args[1], &parent) != napi_ok ||
      !string_argument(env, args[2], name, sizeof name) || !state_temporary_name(name)) {
    napi_throw_type_error(env, NULL, "Expected two descriptors and a temporary state filename");
    return NULL;
  }
  struct stat original, directory, entry, copy;
  uint64_t src_id = 0, dst_id = 0;
  if (fstat(parent, &directory) || !S_ISDIR(directory.st_mode) || fstat(source, &original) ||
      !S_ISREG(original.st_mode) || original.st_uid != geteuid() || original.st_nlink != 1 ||
      (original.st_mode & 07777) != 0600 || original.st_flags || !standard_attributes(source) ||
      fstatat(parent, "state.json", &entry, AT_SYMLINK_NOFOLLOW) || !same(&original, &entry) ||
      !clone_identity(source, &src_id) || fclonefileat(source, parent, name, CLONE_NOOWNERCOPY) != 0) {
    if (napi_create_int32(env, -1, &result) == napi_ok) return result;
    napi_throw_error(env, NULL, "Cannot report state clone availability");
    return NULL;
  }
  int fd = openat(parent, name, O_RDWR | O_CLOEXEC | O_NOFOLLOW | O_EXLOCK | O_NONBLOCK);
  if (fd < 0 || fstat(fd, &copy) || !S_ISREG(copy.st_mode) || copy.st_nlink != 1 || copy.st_uid != geteuid() ||
      copy.st_dev != original.st_dev || same(&copy, &original) || copy.st_size != original.st_size ||
      (copy.st_mode & 07777) != 0600 || !clone_identity(fd, &dst_id) || src_id != dst_id ||
      fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) || !same(&copy, &entry) ||
      napi_create_int32(env, fd, &result) != napi_ok) {
    // If the name no longer has a proven owner, never remove it by pathname.
    if (fd >= 0) close(fd);
    napi_throw_error(env, NULL, "Cannot confirm the new temporary state file");
    return NULL;
  }
  return result;
}

static int descriptor_argument(napi_env env, napi_value value, int *fd) {
  double number;
  if (napi_get_value_double(env, value, &number) != napi_ok ||
      !(number > 2 && number <= INT_MAX) || number != (int)number) return 0;
  *fd = (int)number;
  return 1;
}

// Match codex-disk's UUID and optional timestamp, never an arbitrary relative path.
static int rollout_name(const char *name) {
  static const char prefix[] = "rollout-", stamp[] = "0000-00-00T00-00-00", suffix[] = ".jsonl";
  char uuid[37];
  uuid_t parsed;
  size_t length = strlen(name);
  if (!name_ok(name) || length < sizeof prefix + sizeof uuid + sizeof suffix - 3 ||
      strncmp(name, prefix, sizeof prefix - 1)) return 0;
  const char *id = name + length - (sizeof suffix - 1) - (sizeof uuid - 1);
  if (strcmp(id + sizeof uuid - 1, suffix)) return 0;
  memcpy(uuid, id, sizeof uuid - 1);
  uuid[sizeof uuid - 1] = '\0';
  if (uuid_parse(uuid, parsed)) return 0;
  const char *p = name + sizeof prefix - 1;
  if (p == id) return 1;
  if ((size_t)(id - p) < sizeof stamp) return 0;
  for (const char *s = stamp; *s; s++, p++) {
    if (*s == '0' ? (*p < '0' || *p > '9') : *p != *s) return 0;
  }
  if (*p == '.') {
    p++;
    if (*p < '0' || *p > '9') return 0;
    while (p < id && *p >= '0' && *p <= '9') p++;
  }
  if (*p == 'Z') p++;
  return p == id - 1 && *p == '-';
}

// Only compare the kernel's descriptor names. Never reopen either path.
static int rollout_location(int fd, int parent, const char *name) {
  char file[PATH_MAX], directory[PATH_MAX];
  if (fcntl(fd, F_GETPATH, file) || fcntl(parent, F_GETPATH, directory)) return 0;
  char *base = strrchr(file, '/');
  if (!base || strcmp(base + 1, name)) return 0;
  *base = '\0';
  return !strcmp(file, directory);
}

// APFS can keep mtime and omit NOTE_WRITE for an unsynced shared mapping.
// Its write generation can be zero while mapped and advance on unmap,
// including when a writable mapping was never actually edited.
static int rollout_generation(int source, uint32_t *value) {
  struct attrlist attrs = {
    .bitmapcount = ATTR_BIT_MAP_COUNT, .commonattr = ATTR_CMN_RETURNED_ATTRS | ATTR_CMN_GEN_COUNT
  };
  struct { uint32_t length; attribute_set_t returned; uint32_t generation; } data = {0};
  if (fgetattrlist(source, &attrs, &data, sizeof data, FSOPT_ATTR_CMN_EXTENDED) ||
      data.length != sizeof data || !(data.returned.commonattr & ATTR_CMN_GEN_COUNT)) return 0;
  *value = data.generation;
  return 1;
}

// A per-removal queue, never a background reader. Keep the registration
// distinct even if both descriptor numbers are recycled before inspection.
#define ROLLOUT_NOTES (NOTE_DELETE | NOTE_WRITE | NOTE_EXTEND | NOTE_REVOKE)
static napi_value watch_rollout_writes(napi_env env, napi_callback_info info) {
  napi_value args[2], result, fd, token;
  size_t count = 2;
  int source, queue = -1;
  struct stat entry;
  struct statfs volume;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok && count == 1 &&
      descriptor_argument(env, args[0], &source) && !fstat(source, &entry) && S_ISREG(entry.st_mode) &&
      entry.st_nlink == 1 && entry.st_uid == geteuid() && !fstatfs(source, &volume) &&
      (volume.f_flags & MNT_LOCAL) && !strcmp(volume.f_fstypename, "apfs")) {
    uint32_t before;
    napi_value generation;
    if (rollout_generation(source, &before)) {
      if (!before) return napi_create_string_utf8(env, "hold", NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
      if (napi_create_uint32(env, before, &generation) != napi_ok) return NULL;
    } else if (napi_get_null(env, &generation) != napi_ok) return NULL;
    queue = kqueue();
    int flags = queue > 2 ? fcntl(queue, F_GETFD) : -1;
    if (flags >= 0 && (flags & FD_CLOEXEC)) {
      uint64_t id;
      arc4random_buf(&id, sizeof id);
      struct kevent64_s change;
      EV_SET64(&change, source, EVFILT_VNODE, EV_ADD | EV_CLEAR | EV_UDATA_SPECIFIC, ROLLOUT_NOTES, 0, id, 0, 0);
      if (!kevent64(queue, &change, 1, NULL, 0, 0, NULL) &&
          napi_create_object(env, &result) == napi_ok &&
          napi_create_int32(env, queue, &fd) == napi_ok &&
          napi_create_bigint_uint64(env, id, &token) == napi_ok &&
          napi_set_named_property(env, result, "fd", fd) == napi_ok &&
          napi_set_named_property(env, result, "token", token) == napi_ok &&
          napi_set_named_property(env, result, "generation", generation) == napi_ok) return result;
    }
  }
  if (queue >= 0) close(queue);
  return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

static napi_value rollout_may_have_changed(napi_env env, napi_callback_info info) {
  napi_value args[3], result, fd, token, generation;
  size_t count = 3;
  int source, queue;
  uint64_t id;
  bool exact;
  napi_valuetype type;
  struct stat entry;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok && count == 2 &&
      descriptor_argument(env, args[0], &source) &&
      napi_typeof(env, args[1], &type) == napi_ok && type == napi_object &&
      napi_get_named_property(env, args[1], "fd", &fd) == napi_ok && descriptor_argument(env, fd, &queue) &&
      napi_get_named_property(env, args[1], "token", &token) == napi_ok &&
      napi_get_value_bigint_uint64(env, token, &id, &exact) == napi_ok && exact &&
      !fstat(source, &entry) && S_ISREG(entry.st_mode) && !entry.st_nlink && entry.st_uid == geteuid()) {
    // EV_ENABLE without EV_ADD requires the original registration. A mismatch
    // returns EV_ERROR instead of draining another removal's pending event.
    struct kevent64_s change, event;
    struct timespec now = {0};
    EV_SET64(&change, source, EVFILT_VNODE, EV_ENABLE | EV_UDATA_SPECIFIC, ROLLOUT_NOTES, 0, id, 0, 0);
    if (kevent64(queue, &change, 1, &event, 1, 0, &now) == 1 &&
        event.ident == (uint64_t)source && event.filter == EVFILT_VNODE && event.udata == id &&
        !(event.flags & (EV_ERROR | EV_EOF)) && !(event.fflags & NOTE_REVOKE) && (event.fflags & NOTE_DELETE)) {
      if (event.fflags & (NOTE_WRITE | NOTE_EXTEND))
        return napi_get_boolean(env, true, &result) == napi_ok ? result : NULL;
      if (napi_get_named_property(env, args[1], "generation", &generation) == napi_ok &&
          napi_typeof(env, generation, &type) == napi_ok) {
        double before;
        uint32_t after;
        if (type == napi_null) return napi_get_boolean(env, false, &result) == napi_ok ? result : NULL;
        if (napi_get_value_double(env, generation, &before) == napi_ok && before > 0 && before <= UINT32_MAX &&
            (uint32_t)before == before && rollout_generation(source, &after))
          return napi_get_boolean(env, after != before, &result) == napi_ok ? result : NULL;
      }
    }
  }
  return napi_get_null(env, &result) == napi_ok ? result : NULL;
}

static int rollout_snapshot(const struct stat *original, const struct stat *item) {
  return item->st_uid == original->st_uid && item->st_mode == original->st_mode &&
    item->st_dev == original->st_dev && item->st_size == original->st_size &&
    item->st_mtimespec.tv_sec == original->st_mtimespec.tv_sec &&
    item->st_mtimespec.tv_nsec == original->st_mtimespec.tv_nsec;
}

static int restore_rollout(int source, int parent, const char *name) {
  struct stat original, directory, copy, current, entry;
  struct statfs volume;
  uint64_t source_id, copy_id;
  if (!rollout_name(name) || fstat(source, &original) || !S_ISREG(original.st_mode) ||
      original.st_nlink || original.st_uid != geteuid() ||
      fstat(parent, &directory) || !S_ISDIR(directory.st_mode) || directory.st_uid != geteuid() ||
      !directory.st_nlink || directory.st_dev != original.st_dev || fstatfs(parent, &volume) ||
      !(volume.f_flags & MNT_LOCAL) || strcmp(volume.f_fstypename, "apfs") ||
      !rollout_location(source, parent, name) || !clone_identity(source, &source_id) ||
      fclonefileat(source, parent, name, CLONE_NOOWNERCOPY)) return 0;

  // Creation is exclusive. Even if verification fails, never unlink a name
  // that could already belong to another writer.
  int fd = openat(parent, name, O_RDONLY | O_CLOEXEC | O_NOFOLLOW | O_NONBLOCK);
  if (fd < 0) return 0;
  int ok = !fstat(fd, &copy) && copy.st_nlink == 1 && !same(&copy, &original) &&
    rollout_snapshot(&original, &copy) &&
    clone_identity(fd, &copy_id) && copy_id == source_id && !fsync(fd) && !fsync(parent) &&
    !fstat(source, &current) && same(&current, &original) && !current.st_nlink &&
    rollout_snapshot(&original, &current) &&
    current.st_ctimespec.tv_sec == original.st_ctimespec.tv_sec &&
    current.st_ctimespec.tv_nsec == original.st_ctimespec.tv_nsec &&
    !fstat(parent, &current) && same(&current, &directory) && current.st_uid == geteuid() &&
    current.st_nlink && rollout_location(fd, parent, name) &&
    !fstatat(parent, name, &entry, AT_SYMLINK_NOFOLLOW) && same(&copy, &entry) &&
    entry.st_nlink == 1 && rollout_snapshot(&original, &entry);
  return close(fd) == 0 && ok;
}

static napi_value restore_removed_rollout(napi_env env, napi_callback_info info) {
  napi_value args[4], result;
  size_t count = 4;
  int source, parent;
  char name[NAME_MAX + 1];
  int ok = napi_get_cb_info(env, info, &count, args, NULL, NULL) == napi_ok && count == 3 &&
    descriptor_argument(env, args[0], &source) && descriptor_argument(env, args[1], &parent) &&
    string_argument(env, args[2], name, sizeof name) && restore_rollout(source, parent, name);
  return napi_get_boolean(env, ok, &result) == napi_ok ? result : NULL;
}

static int input_number(napi_env env, napi_value mode, const char *name, int number) {
  napi_value value;
  return napi_create_int32(env, number, &value) == napi_ok && napi_set_named_property(env, mode, name, value) == napi_ok;
}

static int input_flag(napi_env env, napi_value mode, const char *name, int flag) {
  napi_value value;
  return napi_get_boolean(env, flag != 0, &value) == napi_ok && napi_set_named_property(env, mode, name, value) == napi_ok;
}

// Only treat unambiguous single-byte control keys as edits. In particular
// disabled or conflicting assignments cannot release space in a full line.
static int edit_key(const struct termios *tty, int slot) {
  int key = tty->c_cc[slot];
  if (key == _POSIX_VDISABLE || key > 0x7f || (tty->c_lflag & EXTPROC)) return -1;
  // Darwin recognizes literal-next before erase or signal processing.
  if (slot == VLNEXT) return key;
  if (key == '\r' || key == '\n' || (key >= ' ' && key != 0x7f)) return -1;
  for (int i = 0; i < NCCS; i++) {
    if (i != slot && i != VMIN && i != VTIME && tty->c_cc[i] == key) return -1;
  }
  return key;
}

// Read the live PTY without changing its mode. Only a verified noncanonical
// terminal returns zero. Unknown descriptors or limits never mean unlimited.
static napi_value terminal_input_mode(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t count = 2;
  int fd, status;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 1 ||
      !descriptor_argument(env, args[0], &fd)) {
    napi_throw_type_error(env, NULL, "Expected a terminal descriptor");
    return NULL;
  }
  struct termios tty;
  do { status = tcgetattr(fd, &tty); } while (status < 0 && errno == EINTR);
  if (status == 0) {
    if (!(tty.c_lflag & ICANON)) {
      if (napi_create_int32(env, 0, &result) == napi_ok) return result;
    } else {
      long line = fpathconf(fd, _PC_MAX_CANON), input = fpathconf(fd, _PC_MAX_INPUT);
      long limit = line < input ? line : input;
      if (limit > 1 && limit <= INT_MAX &&
          napi_create_object(env, &result) == napi_ok &&
          input_number(env, result, "limit", (int)limit) &&
          input_flag(env, result, "cr", (tty.c_iflag & (IGNCR | ICRNL)) == ICRNL) &&
          input_flag(env, result, "lf", !(tty.c_iflag & INLCR)) &&
          input_flag(env, result, "utf8", (tty.c_iflag & (IUTF8 | ISTRIP)) == IUTF8) &&
          input_number(env, result, "erase", edit_key(&tty, VERASE)) &&
          input_number(env, result, "kill", edit_key(&tty, VKILL)) &&
          input_number(env, result, "interrupt", tty.c_lflag & ISIG ? edit_key(&tty, VINTR) : -1) &&
          input_flag(env, result, "flush", !(tty.c_lflag & NOFLSH)) &&
          input_number(env, result, "literal", tty.c_lflag & IEXTEN ? edit_key(&tty, VLNEXT) : -1)) return result;
    }
  }
  if (napi_get_null(env, &result) == napi_ok) return result;
  napi_throw_error(env, NULL, "Cannot report terminal input mode");
  return NULL;
}

static int pid_argument(napi_env env, napi_value value, int *pid) {
  double number;
  if (napi_get_value_double(env, value, &number) != napi_ok ||
      !(number >= 1 && number <= INT_MAX) || number != (int)number) return 0;
  *pid = (int)number;
  return 1;
}

static napi_value process_birth(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t count = 2;
  int pid;
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 1 ||
      !pid_argument(env, args[0], &pid)) {
    napi_throw_type_error(env, NULL, "Expected a positive process ID");
    return NULL;
  }
  struct proc_bsdinfo proc;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &proc, sizeof proc) == sizeof proc) {
    time_t start = (time_t)proc.pbi_start_tvsec;
    struct tm utc;
    char birth[64];
    if (gmtime_r(&start, &utc) && strftime_l(birth, sizeof birth, "%a %b %e %H:%M:%S %Y", &utc, NULL)) {
      if (napi_create_string_utf8(env, birth, NAPI_AUTO_LENGTH, &result) == napi_ok) return result;
      return NULL;
    }
  }
  if (napi_get_null(env, &result) == napi_ok) return result;
  napi_throw_error(env, NULL, "Cannot report process start time");
  return NULL;
}

static void hash_cf_date(CC_SHA256_CTX *ctx, const char *tag, CFDictionaryRef item, CFStringRef key) {
  CC_SHA256_Update(ctx, tag, (CC_LONG)strlen(tag) + 1);
  CFTypeRef value = CFDictionaryGetValue(item, key);
  if (value && CFGetTypeID(value) == CFDateGetTypeID()) {
    double seconds = CFDateGetAbsoluteTime((CFDateRef)value);
    uint64_t bits = 0;
    memcpy(&bits, &seconds, sizeof bits);
    unsigned char present = 1;
    CC_SHA256_Update(ctx, &present, 1);
    CC_SHA256_Update(ctx, &bits, sizeof bits);
  } else {
    unsigned char present = 0;
    CC_SHA256_Update(ctx, &present, 1);
  }
}

static void hash_cf_string_or_data(CC_SHA256_CTX *ctx, const char *tag, CFDictionaryRef item, CFStringRef key) {
  CC_SHA256_Update(ctx, tag, (CC_LONG)strlen(tag) + 1);
  CFTypeRef value = CFDictionaryGetValue(item, key);
  if (value && CFGetTypeID(value) == CFStringGetTypeID()) {
    CFStringRef str = (CFStringRef)value;
    CFIndex len = CFStringGetLength(str);
    if (len >= 0 && len <= 4096) {
      CFIndex max_size = CFStringGetMaximumSizeForEncoding(len, kCFStringEncodingUTF8) + 1;
      if (max_size > 0 && max_size <= 16384) {
        char *buf = malloc((size_t)max_size);
        if (buf) {
          if (CFStringGetCString(str, buf, max_size, kCFStringEncodingUTF8)) {
            uint32_t bytes = (uint32_t)strlen(buf);
            unsigned char kind = 1;
            CC_SHA256_Update(ctx, &kind, 1);
            CC_SHA256_Update(ctx, &bytes, sizeof bytes);
            CC_SHA256_Update(ctx, buf, bytes);
            free(buf);
            return;
          }
          free(buf);
        }
      }
    }
  } else if (value && CFGetTypeID(value) == CFDataGetTypeID()) {
    CFDataRef data = (CFDataRef)value;
    CFIndex len = CFDataGetLength(data);
    if (len >= 0 && len <= 16384) {
      uint32_t bytes = (uint32_t)len;
      unsigned char kind = 2;
      CC_SHA256_Update(ctx, &kind, 1);
      CC_SHA256_Update(ctx, &bytes, sizeof bytes);
      if (bytes > 0) CC_SHA256_Update(ctx, CFDataGetBytePtr(data), bytes);
      return;
    }
  }
  unsigned char kind = 0;
  CC_SHA256_Update(ctx, &kind, 1);
}

static void hash_cf_bool(CC_SHA256_CTX *ctx, const char *tag, CFDictionaryRef item, CFStringRef key) {
  CC_SHA256_Update(ctx, tag, (CC_LONG)strlen(tag) + 1);
  CFTypeRef value = CFDictionaryGetValue(item, key);
  unsigned char code = 0;
  if (value && CFGetTypeID(value) == CFBooleanGetTypeID()) {
    code = CFBooleanGetValue((CFBooleanRef)value) ? 2 : 1;
  } else if (value && CFGetTypeID(value) == CFNumberGetTypeID()) {
    int n = 0;
    if (CFNumberGetValue((CFNumberRef)value, kCFNumberIntType, &n)) code = n ? 2 : 1;
  }
  CC_SHA256_Update(ctx, &code, 1);
}

static int hash_keychain_item(CFTypeRef entry, unsigned char out[CC_SHA256_DIGEST_LENGTH]) {
  if (!entry || CFGetTypeID(entry) != CFDictionaryGetTypeID()) return 0;
  CFDictionaryRef item = (CFDictionaryRef)entry;
  CC_SHA256_CTX ctx;
  CC_SHA256_Init(&ctx);
  hash_cf_date(&ctx, "cdat", item, kSecAttrCreationDate);
  hash_cf_date(&ctx, "mdat", item, kSecAttrModificationDate);
  hash_cf_string_or_data(&ctx, "acct", item, kSecAttrAccount);
  hash_cf_string_or_data(&ctx, "svce", item, kSecAttrService);
  hash_cf_string_or_data(&ctx, "labl", item, kSecAttrLabel);
  hash_cf_string_or_data(&ctx, "agrp", item, kSecAttrAccessGroup);
  hash_cf_bool(&ctx, "sync", item, kSecAttrSynchronizable);
  hash_cf_bool(&ctx, "invi", item, kSecAttrIsInvisible);
  hash_cf_bool(&ctx, "nega", item, kSecAttrIsNegative);
  CC_SHA256_Final(out, &ctx);
  return 1;
}

static int compare_digests(const void *a, const void *b) {
  return memcmp(a, b, CC_SHA256_DIGEST_LENGTH);
}

// Read-only Keychain metadata stamp. Queries kSecReturnAttributes only;
// never sets kSecReturnData, never reads secret values, and fails closed
// (returns null) on any unexpected Security error.
static napi_value keychain_metadata_stamp(napi_env env, napi_callback_info info) {
  napi_value args[2], result;
  size_t count = 2;
  char service[512];
  if (napi_get_cb_info(env, info, &count, args, NULL, NULL) != napi_ok || count != 1 ||
      !string_argument(env, args[0], service, sizeof service)) {
    napi_throw_type_error(env, NULL, "Expected a non-empty Keychain service string");
    return NULL;
  }
  CFStringRef cf_service = CFStringCreateWithBytes(
      kCFAllocatorDefault, (const UInt8 *)service, (CFIndex)strlen(service), kCFStringEncodingUTF8, false);
  if (!cf_service) {
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }
  const void *keys[] = {
    kSecClass,
    kSecAttrService,
    kSecReturnAttributes,
    kSecMatchLimit,
    kSecUseAuthenticationUI,
  };
  const void *values[] = {
    kSecClassGenericPassword,
    cf_service,
    kCFBooleanTrue,
    kSecMatchLimitAll,
    kSecUseAuthenticationUIFail,
  };
  CFDictionaryRef query = CFDictionaryCreate(
      kCFAllocatorDefault, keys, values, (CFIndex)(sizeof keys / sizeof keys[0]),
      &kCFTypeDictionaryKeyCallBacks, &kCFTypeDictionaryValueCallBacks);
  CFRelease(cf_service);
  if (!query) {
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }
  CFTypeRef found = NULL;
  OSStatus status = SecItemCopyMatching(query, &found);
  CFRelease(query);

  if (status == errSecItemNotFound) {
    if (found) CFRelease(found);
    return napi_create_string_utf8(env, "missing", NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
  }
  if (status != errSecSuccess || !found) {
    if (found) CFRelease(found);
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }

  CFIndex item_count = 0;
  int single = 0;
  if (CFGetTypeID(found) == CFArrayGetTypeID()) {
    item_count = CFArrayGetCount((CFArrayRef)found);
  } else if (CFGetTypeID(found) == CFDictionaryGetTypeID()) {
    item_count = 1;
    single = 1;
  } else {
    CFRelease(found);
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }
  if (item_count <= 0) {
    CFRelease(found);
    return napi_create_string_utf8(env, "missing", NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
  }
  if (item_count > 256) {
    CFRelease(found);
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }

  unsigned char (*digests)[CC_SHA256_DIGEST_LENGTH] = calloc((size_t)item_count, CC_SHA256_DIGEST_LENGTH);
  if (!digests) {
    CFRelease(found);
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }
  int ok = 1;
  if (single) {
    ok = hash_keychain_item(found, digests[0]);
  } else {
    CFArrayRef arr = (CFArrayRef)found;
    for (CFIndex i = 0; i < item_count; i++) {
      if (!hash_keychain_item(CFArrayGetValueAtIndex(arr, i), digests[i])) {
        ok = 0;
        break;
      }
    }
  }
  CFRelease(found);
  if (!ok) {
    free(digests);
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }

  qsort(digests, (size_t)item_count, CC_SHA256_DIGEST_LENGTH, compare_digests);
  CC_SHA256_CTX final_ctx;
  CC_SHA256_Init(&final_ctx);
  uint64_t count_u64 = (uint64_t)item_count;
  CC_SHA256_Update(&final_ctx, &count_u64, sizeof count_u64);
  CC_SHA256_Update(&final_ctx, digests, (CC_LONG)((size_t)item_count * CC_SHA256_DIGEST_LENGTH));
  free(digests);

  unsigned char summary[CC_SHA256_DIGEST_LENGTH];
  CC_SHA256_Final(summary, &final_ctx);
  char stamp[96];
  int prefix = snprintf(stamp, sizeof stamp, "present:%llu:", (unsigned long long)count_u64);
  if (prefix <= 0 || (size_t)prefix + CC_SHA256_DIGEST_LENGTH * 2 >= sizeof stamp) {
    return napi_get_null(env, &result) == napi_ok ? result : NULL;
  }
  for (int i = 0; i < CC_SHA256_DIGEST_LENGTH; i++) {
    snprintf(stamp + prefix + i * 2, 3, "%02x", summary[i]);
  }
  return napi_create_string_utf8(env, stamp, NAPI_AUTO_LENGTH, &result) == napi_ok ? result : NULL;
}

NAPI_MODULE_INIT() {
  napi_value fn;
  if (napi_create_function(env, "directoryVolumeIdentity", NAPI_AUTO_LENGTH, directory_volume_identity, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "directoryVolumeIdentity", fn) != napi_ok ||
      napi_create_function(env, "volumeUuid", NAPI_AUTO_LENGTH, volume_uuid, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "volumeUuid", fn) != napi_ok ||
      napi_create_function(env, "fileStamp", NAPI_AUTO_LENGTH, file_stamp, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "fileStamp", fn) != napi_ok ||
      napi_create_function(env, "rolloutUse", NAPI_AUTO_LENGTH, file_in_use, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "rolloutUse", fn) != napi_ok ||
      napi_create_function(env, "sameRollouts", NAPI_AUTO_LENGTH, same_rollouts, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "sameRollouts", fn) != napi_ok ||
      napi_create_function(env, "cloneStateTemporary", NAPI_AUTO_LENGTH, clone_state_temporary, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "cloneStateTemporary", fn) != napi_ok ||
      napi_create_function(env, "watchRolloutWrites", NAPI_AUTO_LENGTH, watch_rollout_writes, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "watchRolloutWrites", fn) != napi_ok ||
      napi_create_function(env, "rolloutMayHaveChanged", NAPI_AUTO_LENGTH, rollout_may_have_changed, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "rolloutMayHaveChanged", fn) != napi_ok ||
      napi_create_function(env, "restoreRemovedRollout", NAPI_AUTO_LENGTH, restore_removed_rollout, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "restoreRemovedRollout", fn) != napi_ok ||
      napi_create_function(env, "terminalInputMode", NAPI_AUTO_LENGTH, terminal_input_mode, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "terminalInputMode", fn) != napi_ok ||
      napi_create_function(env, "processBirth", NAPI_AUTO_LENGTH, process_birth, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "processBirth", fn) != napi_ok ||
      napi_create_function(env, "keychainMetadataStamp", NAPI_AUTO_LENGTH, keychain_metadata_stamp, NULL, &fn) != napi_ok ||
      napi_set_named_property(env, exports, "keychainMetadataStamp", fn) != napi_ok) {
    napi_throw_error(env, NULL, "Directory volume identity module could not be initialized");
    return NULL;
  }
  return exports;
}
