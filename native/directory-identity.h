#ifndef SWAPDESK_DIRECTORY_IDENTITY_H
#define SWAPDESK_DIRECTORY_IDENTITY_H

#include <sys/attr.h>
#include <sys/stat.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <uuid/uuid.h>

static int number(const char *s) {
  if (!*s) return 0;
  for (; *s; s++) if (*s < '0' || *s > '9') return 0;
  return 1;
}

static int name_ok(const char *s) {
  return *s && strlen(s) <= NAME_MAX && strcmp(s, ".") && strcmp(s, "..") && !strchr(s, '/');
}

static int same(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static int volume_identity(int fd, char value[37]) {
  struct attrlist attributes = { .bitmapcount = ATTR_BIT_MAP_COUNT, .volattr = ATTR_VOL_INFO | ATTR_VOL_UUID };
  struct { uint32_t length; uuid_t uuid; } data;
  if (fgetattrlist(fd, &attributes, &data, sizeof data, 0) || uuid_is_null(data.uuid)) {
    errno = ENOTSUP;
    return -1;
  }
  uuid_unparse_lower(data.uuid, value);
  return 0;
}

static int directory(const char *path, const char *dev, const char *ino) {
  if (*path != '/' || !number(dev) || !number(ino) || strlen(path) >= PATH_MAX) {
    errno = EINVAL;
    return -1;
  }
  int fd = open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
  if (fd < 0) return -1;
  char copy[PATH_MAX], *save = NULL;
  strcpy(copy, path);
  for (char *part = strtok_r(copy, "/", &save); part; part = strtok_r(NULL, "/", &save)) {
    if (!name_ok(part)) {
      close(fd);
      errno = EINVAL;
      return -1;
    }
    int next = openat(fd, part, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_NONBLOCK);
    close(fd);
    if (next < 0) return -1;
    fd = next;
  }
  struct stat info;
  if (fstat(fd, &info) || (unsigned long long)info.st_dev != strtoull(dev, NULL, 10) ||
      (unsigned long long)info.st_ino != strtoull(ino, NULL, 10)) {
    close(fd);
    errno = ESTALE;
    return -1;
  }
  return fd;
}

static int directory_current(int fd, const char *path, const char *dev, const char *ino) {
  int current = directory(path, dev, ino);
  struct stat a, b;
  int ok = current >= 0 && !fstat(fd, &a) && !fstat(current, &b) && same(&a, &b);
  if (current >= 0) close(current);
  if (!ok) errno = ESTALE;
  return ok;
}

static int read_directory_volume(const char *path, const char *dev, const char *ino, char volume[37]) {
  int fd = directory(path, dev, ino);
  if (fd < 0) return -1;
  int ok = !volume_identity(fd, volume) && directory_current(fd, path, dev, ino);
  close(fd);
  return ok ? 0 : -1;
}

#endif
