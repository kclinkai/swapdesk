#include <copyfile.h>
#include <sys/xattr.h>
#include <errno.h>
#include <stdlib.h>
#include <string.h>

static const char alias[] = "com.local.provenance";
static const char provenance[] = "com.apple.provenance";
_Static_assert(sizeof alias == sizeof provenance, "Attribute aliases must have equal lengths");

static int assigned_copy(int source, int target, copyfile_state_t state, copyfile_flags_t flags) {
  int result = fcopyfile(source, target, state, flags);
  const char *selected = getenv("SWAPDESK_TEST_COPY_XATTR");
  if (!result && selected) result = fsetxattr(target, !strcmp(selected, "provenance") ? alias : "com.swapdesk.unexpected", "assigned", 8, 0, 0);
  return result;
}
static ssize_t assigned_list(int fd, char *output, size_t capacity, int flags) {
  if (fgetxattr(fd, alias, NULL, 0, 0, 0) < 0) return flistxattr(fd, output, capacity, flags);
  ssize_t length = flistxattr(fd, NULL, 0, flags);
  if (length < 0) return -1;
  char *names = malloc((size_t)length + 1);
  if (!names) return -1;
  if (flistxattr(fd, names, (size_t)length, flags) != length) { free(names); errno = ESTALE; return -1; }
  size_t written = 0;
  for (ssize_t offset = 0; offset < length;) {
    const char *name = names + offset; size_t size = strlen(name) + 1; offset += (ssize_t)size;
    if (!strcmp(name, provenance)) continue;
    if (!strcmp(name, alias)) name = provenance;
    if (output && written + size > capacity) { free(names); errno = ERANGE; return -1; }
    if (output) memcpy(output + written, name, size);
    written += size;
  }
  free(names); return (ssize_t)written;
}
static ssize_t assigned_get(int fd, const char *name, void *value, size_t size, u_int32_t position, int flags) {
  if (!strcmp(name, provenance) && fgetxattr(fd, alias, NULL, 0, 0, 0) >= 0) name = alias;
  return fgetxattr(fd, name, value, size, position, flags);
}
#define fcopyfile assigned_copy
#define flistxattr assigned_list
#define fgetxattr assigned_get
#include "../../native/terminal-files.c"
