/* Standalone native routing for the installed swapdesk-native entry point. */
#include <fcntl.h>
#include <libproc.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <poll.h>
#include <stdbool.h>
#include <stdlib.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/types.h>
#include <sys/un.h>
#include <time.h>
#include <wchar.h>
#include <xlocale.h>
#include "cli-option-values.h"

extern char **environ;

typedef struct {
    char mode[16], binary[PATH_MAX];
    bool discover, suspended, unassigned, exists;
    struct stat identity;
} Route;

static bool provider_name(const char *name) { return strcmp(name, "claude") == 0 || strcmp(name, "codex") == 0; }
static bool same_file(const struct stat *a, const struct stat *b) {
    return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}
static bool same_revision(const struct stat *a, const struct stat *b) {
    return same_file(a, b) && a->st_size == b->st_size && a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec &&
           a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
}
/* Reject nonregular and oversized records before reading. All paths are relative to the retained data directory.
 */
static int read_record(int root, const char *name, char *bytes, size_t cap, struct stat *st) {
    int fd = openat(root, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) {
        return errno == ENOENT ? 0 : -1;
    }
    int result = -1;
    if (fstat(fd, st) == 0 && S_ISREG(st->st_mode) && st->st_size >= 0 && st->st_size < (off_t)cap) {
        size_t size = (size_t)st->st_size, off = 0;
        while (off < size) {
            ssize_t n = read(fd, bytes + off, size - off);
            if (n <= 0) {
                break;
            }
            off += (size_t)n;
        }
        struct stat after;
        if (off == size && !memchr(bytes, 0, size) && fstatat(root, name, &after, AT_SYMLINK_NOFOLLOW) == 0 &&
            same_revision(st, &after)) {
            bytes[size] = 0;
            result = 1;
        }
    }
    close(fd);
    return result;
}
static bool valid_utf8_path(const char *path) {
    for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
        if (*p < 128) {
            continue;
        }
        locale_t utf8 = newlocale(LC_CTYPE_MASK, "en_US.UTF-8", NULL);
        if (!utf8) {
            return false;
        }
        mbstate_t state = {0};
        bool valid = mbsrtowcs_l(NULL, &path, 0, &state, utf8) != (size_t)-1;
        freelocale(utf8);
        return valid;
    }
    return true;
}
static bool read_route(int root, const char *provider, Route *r) {
    char name[64], bytes[16385];
    memset(r, 0, sizeof(*r));
    strcpy(r->mode, "automatic");
    snprintf(name, sizeof(name), "terminal-routing-%s", provider);
    int read = read_record(root, name, bytes, sizeof(bytes), &r->identity);
    if (read == 0) {
        return true;
    }
    if (read < 0 || strchr(bytes, '\r')) {
        return false;
    }
    char *p = bytes, *mode = strsep(&p, "\n"), *binary = strsep(&p, "\n");
    if (!binary || !p || (strcmp(mode, "managed") && strcmp(mode, "native") && strcmp(mode, "automatic")) ||
        (*binary && *binary != '/') || strlen(binary) >= sizeof(r->binary) || !valid_utf8_path(binary)) {
        return false;
    }
    while (*p) {
        char *flag = strsep(&p, "\n");
        if (!p) {
            return false;
        }
        if (!strcmp(flag, "automatic") && !r->discover) {
            r->discover = true;
        } else if (!strcmp(mode, "native") && !r->suspended && !r->unassigned && !strcmp(flag, "managed-on-restart")) {
            r->suspended = true;
        } else if (!strcmp(mode, "native") && !r->suspended && !r->unassigned &&
                   !strcmp(flag, "managed-on-first-account")) {
            r->unassigned = true;
        } else {
            return false;
        }
    }
    r->exists = true;
    strcpy(r->mode, mode);
    strcpy(r->binary, binary);
    return true;
}
typedef enum { OWNER_GONE, OWNER_ALIVE, OWNER_UNKNOWN } Owner;
static Owner terminal_owner(int root) {
    char bytes[1024], actual[64];
    struct stat st;
    int read = read_record(root, "terminal-owner", bytes, sizeof(bytes), &st);
    if (read == 0) {
        return OWNER_GONE;
    }
    char *end = NULL;
    long pid = read < 0 ? 0 : strtol(bytes, &end, 10);
    if (pid <= 0 || pid > INT_MAX || *end != '\n') {
        return OWNER_UNKNOWN;
    }
    struct proc_bsdinfo info;
    if (proc_pidinfo((int)pid, PROC_PIDTBSDINFO, 0, &info, sizeof(info)) != sizeof(info)) {
        if (errno == ESRCH) {
            return OWNER_GONE;
        }
        /* Another user's process refuses the full record but not the short one. A sandbox refuses both. */
        struct proc_bsdshortinfo other;
        return proc_pidinfo((int)pid, PROC_PIDT_SHORTBSDINFO, 0, &other, sizeof(other)) == sizeof(other) &&
                       other.pbsi_uid != geteuid()
                   ? OWNER_GONE
                   : OWNER_UNKNOWN;
    }
    if (info.pbi_uid != geteuid()) {
        return OWNER_GONE;
    }
    time_t start = (time_t)info.pbi_start_tvsec;
    struct tm utc;
    if (!gmtime_r(&start, &utc) || !strftime(actual, sizeof(actual), "%a %b %e %H:%M:%S %Y\n", &utc)) {
        return OWNER_UNKNOWN;
    }
    return strcmp(end + 1, actual) ? OWNER_GONE : OWNER_ALIVE;
}
/* The app keeps this file only while the selected account is the one the original CLI uses. Without it, that is not known
 * to be true, and nothing may be resumed. */
static bool other_account_selected(int root, const char *provider) {
    char name[64];
    snprintf(name, sizeof(name), "terminal-original-account-%s", provider);
    return faccessat(root, name, F_OK, AT_SYMLINK_NOFOLLOW) != 0;
}
/* Why an automatic launch cannot use the selected account, or NULL when the default CLI is the expected result. */
static const char *unconfirmed_selection(int root, bool valid, const Route *route) {
    if (!valid) {
        return "its routing record is damaged or unreadable";
    }
    if (route->suspended || strcmp(route->mode, "managed")) {
        return NULL;
    }
    switch (terminal_owner(root)) {
    case OWNER_GONE:
        return NULL;
    case OWNER_UNKNOWN:
        return "the running SwapDesk app could not be verified";
    default:
        return "the SwapDesk launcher is unavailable";
    }
}
/* Returns NULL, or the step that failed. errno is 0 when no system call explains it. */
static const char *disable_provider(int root, const char *provider) {
    Route route;
    char name[64], temp[128];
    errno = 0;
    if (!read_route(root, provider, &route)) {
        return "could not read the routing record";
    }
    if (route.exists && (route.identity.st_uid != geteuid() || route.identity.st_nlink != 1)) {
        errno = 0;
        return "the routing record belongs to another user or has another link";
    }
    snprintf(name, sizeof(name), "terminal-routing-%s", provider);
    snprintf(temp, sizeof(temp), ".%s.%08x%08x.tmp", name, arc4random(), arc4random());
    int fd = openat(root, temp, O_CREAT | O_EXCL | O_NOFOLLOW | O_WRONLY, 0600);
    if (fd < 0) {
        return "could not create a new routing record";
    }
    const char *failed = NULL;
    FILE *stream = fdopen(fd, "w");
    if (!stream || fprintf(stream, "native\n%s\n%s", route.binary, route.discover ? "automatic\n" : "") <= 0 ||
        fflush(stream) || fchmod(fd, 0600) || fsync(fd)) {
        failed = "could not write a new routing record";
    }
    int code = errno;
    if ((stream ? fclose(stream) : close(fd)) && !failed) {
        code = errno;
        failed = "could not write a new routing record";
    }
    // Match StateFileWriter's commit lock. An absent route serializes on its parent.
    int lock = -1;
    if (!failed) {
        lock = openat(root, route.exists ? name : ".",
                      O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_EXLOCK | (route.exists ? 0 : O_DIRECTORY));
        if (lock < 0) {
            code = errno;
            failed = "could not lock the routing record";
        }
    }
    struct stat target;
    if (!failed && !(route.exists ? fstat(lock, &target) == 0 && same_revision(&route.identity, &target) &&
                                        fstatat(root, name, &target, AT_SYMLINK_NOFOLLOW) == 0 &&
                                        same_revision(&route.identity, &target)
                                  : fstatat(root, name, &target, AT_SYMLINK_NOFOLLOW) < 0 && errno == ENOENT)) {
        code = 0;
        failed = "the routing record changed";
    }
    if (!failed && (renameat(root, temp, root, name) || fsync(root))) {
        code = errno;
        failed = "could not save the routing record";
    }
    if (lock >= 0) {
        close(lock);
    }
    if (failed) {
        unlinkat(root, temp, 0);
    }
    errno = code;
    return failed;
}
static bool contains(const char *const *table, const char *arg) {
    while (*table) {
        if (!strcmp(*table++, arg)) {
            return true;
        }
    }
    return false;
}
/* Finds one of the wanted letters in "-abc". The letters after an option that takes a value are that value. */
static bool short_option(bool codex, const char *arg, const char *wanted) {
    const char *without_value = codex ? "hV" : "chpv";
    if (*arg != '-') {
        return false;
    }
    while (*++arg && *arg != '-') {
        if (strchr(wanted, *arg)) {
            return true;
        }
        if (!strchr(without_value, *arg)) {
            return false;
        }
    }
    return false;
}
/* Prints and exits, or is meant for a script. */
static bool prints_only(bool codex, const char *arg) {
    return !strcmp(arg, "--help") || !strcmp(arg, "--version") || (!codex && !strcmp(arg, "--print")) ||
           short_option(codex, arg, codex ? "hV" : "hpv");
}
/* conversation stays set when a person starts one. A single plain word counts as one of the CLI's own commands.
 * other_account means that the original CLI account is not the selected one, so it must not continue a conversation
 * that nobody asked it to. */
static int check_args(const char *provider, char **args, bool automatic, bool other_account, bool *conversation) {
    bool codex = !strcmp(provider, "codex"), first = true, exec_subcommand = false;
    *conversation = true;
    for (size_t i = 0; args[i]; i++) {
        const char *arg = args[i];
        if (!strcmp(arg, "--")) {
            break;
        }
        if (!strncmp(arg, "--swapdesk-", sizeof "--swapdesk-" - 1)) {
            fputs("SwapDesk: account-specific options cannot use native routing. Select the account explicitly "
                  "in SwapDesk.\n",
                  stderr);
            return 2;
        }
        if (!automatic) {
            continue;
        }
        if (prints_only(codex, arg) || (first && !arg[strspn(arg, "abcdefghijklmnopqrstuvwxyz-")] && *arg != '-')) {
            *conversation = false;
        }
        if (other_account &&
            ((codex && ((first && (!strcmp(arg, "resume") || !strcmp(arg, "fork"))) ||
                        (exec_subcommand && !strcmp(arg, "resume")))) ||
             (!codex && (short_option(false, arg, "cr") || !strcmp(arg, "--resume") ||
                         !strncmp(arg, "--resume=", 9) || !strcmp(arg, "--continue") ||
                         !strcmp(arg, "--session-id") || !strncmp(arg, "--session-id=", 13) ||
                         !strcmp(arg, "--fork-session"))))) {
            fprintf(stderr,
                    "SwapDesk: nothing was resumed, because the original CLI account is not the one selected in "
                    "SwapDesk. Open SwapDesk to use the selected account, or run \"swapdesk-native %s\" with the same "
                    "arguments to use the original CLI account.\n",
                    provider);
            return 2;
        }
        if (contains(codex ? codexOptions : claudeOptions, arg) ||
            (codex && exec_subcommand && (contains(codexExecOptions, arg) || contains(codexExecOnlyOptions, arg)))) {
            if (args[i + 1]) {
                i++;
            }
        } else if (!codex && contains(claudeOptionalOptions, arg)) {
            if (args[i + 1] && args[i + 1][0] != '-') {
                i++;
            }
        } else if (!codex && contains(claudeMultipleOptions, arg)) {
            while (args[i + 1] && args[i + 1][0] != '-') {
                i++;
            }
        } else if (*arg != '-') {
            exec_subcommand = first && (!strcmp(arg, "exec") || !strcmp(arg, "e"));
            first = false;
        }
    }
    return 0;
}
static ssize_t own_header(const char **out) {
    static bool loaded = false;
    static ssize_t count = -1;
    static char header[4096];
    if (!loaded) {
        loaded = true;
        char own[PATH_MAX];
        uint32_t len = sizeof(own);
        if (!_NSGetExecutablePath(own, &len)) {
            int self = open(own, O_RDONLY);
            if (self >= 0) {
                count = read(self, header, sizeof(header));
                close(self);
            }
        }
    }
    *out = header;
    return count;
}
static bool usable(const char *path, const char *bin) {
    char canonical[PATH_MAX], prefix[PATH_MAX + 2], bytes[4097];
    struct stat st;
    if (*path != '/' || !realpath(path, canonical) || stat(canonical, &st) || !S_ISREG(st.st_mode) ||
        access(canonical, X_OK)) {
        return false;
    }
    const char *basename = strrchr(canonical, '/') + 1;
    snprintf(prefix, sizeof(prefix), "%s/", bin);
    if (!strncmp(canonical, prefix, strlen(prefix)) || strstr(path, "/cmux-cli-shims/") ||
        strstr(canonical, "/cmux-cli-shims/") || !strcmp(basename, "cmux-claude-wrapper") ||
        !strcmp(basename, "cmux-codex-wrapper")) {
        return false;
    }
    int fd = open(canonical, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        return false;
    }
    ssize_t n = read(fd, bytes, sizeof(bytes) - 1);
    close(fd);
    if (n < 0) {
        return false;
    }
    bytes[n] = 0;
    if (n >= 2 && bytes[0] == '#' && bytes[1] == '!') {
        char *next = bytes;
        while (next) {
            const char *line = strsep(&next, "\n");
            if (!strncmp(line, "# SwapDesk managed CLI launcher", strlen("# SwapDesk managed CLI launcher")) ||
                !strncmp(line, "# cmux claude wrapper", strlen("# cmux claude wrapper")) ||
                !strncmp(line, "# cmux codex wrapper", strlen("# cmux codex wrapper"))) {
                return false;
            }
        }
    }
    /* The first page of a Mach-O holds its LC_UUID, which survives a copied or renamed helper. */
    if (n > 0 && (unsigned char)bytes[0] == 0xcf) {
        const char *header = NULL;
        ssize_t count = own_header(&header);
        if (count == n && !memcmp(header, bytes, (size_t)n)) {
            return false;
        }
    }
    return true;
}
static bool from_path(const char *provider, const char *bin, char *found) {
    char *paths = strdup(getenv("PATH") ? getenv("PATH") : ""), *cursor = paths;
    bool ok = false;
    if (!paths) {
        return false;
    }
    while (cursor) {
        char *dir = strsep(&cursor, ":");
        if (*dir == '/' && snprintf(found, PATH_MAX, "%s/%s", dir, provider) < PATH_MAX && usable(found, bin)) {
            ok = true;
            break;
        }
    }
    free(paths);
    return ok;
}
static bool managed_path_needed(int root, const char *bin) {
    const char *all[] = {"claude", "codex"};
    char found[PATH_MAX];
    for (unsigned i = 0; i < 2; i++) {
        Route r;
        if (!read_route(root, all[i], &r) || r.suspended || strcmp(r.mode, "native")) {
            return true;
        }
        if (*r.binary && (!from_path(all[i], bin, found) || (!r.discover && strcmp(r.binary, found)))) {
            return true;
        }
    }
    return false;
}
static void sibling_node(const char *binary) {
    char dir[PATH_MAX], node[PATH_MAX], header[256];
    strlcpy(dir, binary, sizeof(dir));
    char *last = strrchr(dir, '/');
    if (!last) {
        return;
    }
    *last = 0;
    if (snprintf(node, sizeof(node), "%s/node", dir) >= (int)sizeof(node) || access(node, X_OK)) {
        return;
    }
    FILE *f = fopen(binary, "r");
    if (!f) {
        return;
    }
    bool needs = fgets(header, sizeof(header), f) &&
                 (!strcmp(header, "#!/usr/bin/env node\n") || !strcmp(header, "#!/usr/bin/env node\r\n"));
    fclose(f);
    if (needs) {
        char *path = NULL;
        if (asprintf(&path, "%s:%s", dir, getenv("PATH") ? getenv("PATH") : "") >= 0) {
            setenv("PATH", path, 1);
            free(path);
        }
    }
}
static int64_t monotonic_ms(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (int64_t)ts.tv_sec * 1000 + (int64_t)(ts.tv_nsec / 1000000);
}

static bool launcher_files_available(const char *runtime, const char *entry) {
    if (!runtime || runtime[0] != '/' || access(runtime, X_OK) != 0) {
        return false;
    }
    if (!entry || entry[0] != '/') {
        return false;
    }
    char physical[PATH_MAX];
    const char *asar = strstr(entry, "/app.asar/");
    const char *check = entry;
    if (asar) {
        size_t prefix_len = (size_t)(asar - entry) + strlen("/app.asar");
        if (prefix_len >= sizeof(physical)) {
            return false;
        }
        memcpy(physical, entry, prefix_len);
        physical[prefix_len] = '\0';
        check = physical;
    }
    struct stat st;
    return stat(check, &st) == 0 && S_ISREG(st.st_mode);
}

static bool is_scrubbed_env_name(const char *name, size_t len) {
    static const char *const prefixes[] = {
        "ANTHROPIC_", "CLAUDE_", "CODEX_", "OPENAI_", "ELECTRON_", "VITE_", "SWAPDESK_", NULL,
    };
    if (len == 10 && memcmp(name, "CLAUDECODE", 10) == 0) {
        return true;
    }
    for (size_t i = 0; prefixes[i]; i++) {
        size_t pl = strlen(prefixes[i]);
        if (len >= pl && memcmp(name, prefixes[i], pl) == 0) {
            return true;
        }
    }
    return false;
}

static bool valid_env_key(const char *key, size_t len) {
    if (!key || len == 0 || memchr(key, '\0', len) != NULL || memchr(key, '=', len) != NULL) {
        return false;
    }
    return true;
}

static bool read_launcher_token(int root, char out[65]) {
    int fd = openat(root, "launcher.token", O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (fd < 0) {
        return false;
    }
    struct stat st;
    bool ok = false;
    if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode) && st.st_nlink == 1 && st.st_uid == geteuid() &&
        (st.st_mode & 0077) == 0 && st.st_size == 64) {
        size_t off = 0;
        while (off < 64) {
            ssize_t n = read(fd, out + off, 64 - off);
            if (n < 0) {
                if (errno == EINTR) {
                    continue;
                }
                break;
            }
            if (n == 0) {
                break;
            }
            off += (size_t)n;
        }
        if (off == 64) {
            ok = true;
            for (size_t i = 0; i < 64; i++) {
                if (sl_hex_val(out[i]) < 0) {
                    ok = false;
                    break;
                }
            }
            out[64] = '\0';
        }
    }
    close(fd);
    return ok;
}

static int connect_uds_fastpath(int root, const char *data_dir) {
    struct stat root_st, sock_st;
    if (fstat(root, &root_st) != 0 || !S_ISDIR(root_st.st_mode) || root_st.st_uid != geteuid() ||
        (root_st.st_mode & 0022) != 0) {
        return -1;
    }
    if (fstatat(root, "launcher.sock", &sock_st, AT_SYMLINK_NOFOLLOW) != 0 || !S_ISSOCK(sock_st.st_mode) ||
        sock_st.st_uid != geteuid() || (sock_st.st_mode & 0077) != 0) {
        return -1;
    }
    int fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd < 0) {
        return -1;
    }
    int one = 1;
    (void)setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) != 0 || fcntl(fd, F_SETFL, O_NONBLOCK) != 0) {
        close(fd);
        return -1;
    }
    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    char full_sock[PATH_MAX];
    int slen = snprintf(full_sock, sizeof(full_sock), "%s/launcher.sock", data_dir);
    int rc = -1;
    if (slen > 0 && (size_t)slen < sizeof(addr.sun_path)) {
        strlcpy(addr.sun_path, full_sock, sizeof(addr.sun_path));
        rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
    } else {
        int saved_cwd = open(".", O_RDONLY | O_DIRECTORY | O_CLOEXEC);
        if (saved_cwd >= 0) {
            if (fchdir(root) == 0) {
                strlcpy(addr.sun_path, "launcher.sock", sizeof(addr.sun_path));
                rc = connect(fd, (struct sockaddr *)&addr, sizeof(addr));
                int saved_err = errno;
                if (fchdir(saved_cwd) != 0) {
                    close(saved_cwd);
                    close(fd);
                    return -1;
                }
                errno = saved_err;
            }
            close(saved_cwd);
        }
    }
    if (rc < 0) {
        if (errno != EINPROGRESS) {
            close(fd);
            return -1;
        }
        struct pollfd pfd = {.fd = fd, .events = POLLOUT, .revents = 0};
        int ready = poll(&pfd, 1, 150);
        int so_err = 0;
        socklen_t so_len = sizeof(so_err);
        if (ready != 1 || !(pfd.revents & POLLOUT) ||
            getsockopt(fd, SOL_SOCKET, SO_ERROR, &so_err, &so_len) != 0 || so_err != 0) {
            close(fd);
            return -1;
        }
    }
    uid_t peuid = (uid_t)-1;
    gid_t pegid = (gid_t)-1;
    if (getpeereid(fd, &peuid, &pegid) != 0 || peuid != geteuid()) {
        close(fd);
        return -1;
    }
    return fd;
}

static int try_uds_fastpath(int root, const char *data_dir, const char *provider, int user_argc, char **user_args) {
    char token[65];
    if (!read_launcher_token(root, token)) {
        return -1;
    }
    int fd = connect_uds_fastpath(root, data_dir);
    if (fd < 0) {
        return -1;
    }

    char cwd_buf[PATH_MAX];
    if (!getcwd(cwd_buf, sizeof(cwd_buf))) {
        close(fd);
        return -1;
    }

    SlBuf req = {0};
    bool ok = sl_buf_push_str(&req, "{\"v\":1,\"token\":") && sl_json_escape_append(&req, token, 64) &&
              sl_buf_push_str(&req, ",\"provider\":") && sl_json_escape_append(&req, provider, strlen(provider)) &&
              sl_buf_push_str(&req, ",\"cwd\":") && sl_json_escape_append(&req, cwd_buf, strlen(cwd_buf)) &&
              sl_buf_push_str(&req, ",\"argv\":[");
    for (int j = 0; ok && j < user_argc; j++) {
        if (j > 0) {
            ok = sl_buf_push_char(&req, ',');
        }
        if (ok) {
            ok = sl_json_escape_append(&req, user_args[j], strlen(user_args[j]));
        }
    }
    bool stdin_tty = isatty(STDIN_FILENO) != 0;
    bool stdout_tty = isatty(STDOUT_FILENO) != 0;
    bool stderr_tty = isatty(STDERR_FILENO) != 0;
    // A busy app may read this after the deadline below; by then the launcher has taken over.
    struct timespec sent_at;
    clock_gettime(CLOCK_REALTIME, &sent_at);
    char meta[224];
    snprintf(meta, sizeof(meta),
             "],\"sentAt\":%lld,\"tty\":%s,\"stdinTty\":%s,\"stdoutTty\":%s,\"stderrTty\":%s,\"pid\":%ld,\"env\":{",
             (long long)sent_at.tv_sec * 1000 + sent_at.tv_nsec / 1000000, (stdin_tty && stdout_tty) ? "true" : "false",
             stdin_tty ? "true" : "false", stdout_tty ? "true" : "false", stderr_tty ? "true" : "false",
             (long)getpid());
    ok = ok && sl_buf_push_str(&req, meta);

    static const char *const allowed_env[] = {
        "PATH",         "TERM",          "COLORFGBG",       "NO_COLOR",      "FORCE_COLOR",
        "CLAUDE_CONFIG_DIR", "CODEX_HOME", "CLAUDE_CODE_PROCESS_WRAPPER", "CMUX_CLAUDE_PID", "CMUX_CODEX_PID",
        "NVM_DIR",      "NVM_BIN",       "FNM_DIR",         "VOLTA_HOME",    "ASDF_DATA_DIR",
        "MISE_DATA_DIR", "SWAPDESK_LANGUAGE", "SWAPDESK_LAUNCH_PID", "SWAPDESK_NATIVE_PID", NULL,
    };
    bool first_env = true;
    for (size_t j = 0; ok && allowed_env[j]; j++) {
        const char *val = getenv(allowed_env[j]);
        if (!val) {
            continue;
        }
        if (!first_env) {
            ok = sl_buf_push_char(&req, ',');
        }
        first_env = false;
        ok = ok && sl_json_escape_append(&req, allowed_env[j], strlen(allowed_env[j])) && sl_buf_push_char(&req, ':') &&
             sl_json_escape_append(&req, val, strlen(val));
    }
    ok = ok && sl_buf_push_str(&req, "},\"envKeys\":[");
    bool first_key = true;
    if (environ) {
        for (char **ep = environ; ok && *ep; ep++) {
            const char *eq = strchr(*ep, '=');
            if (!eq || eq == *ep) {
                continue;
            }
            size_t klen = (size_t)(eq - *ep);
            if (!is_scrubbed_env_name(*ep, klen)) {
                continue;
            }
            if (!first_key) {
                ok = sl_buf_push_char(&req, ',');
            }
            first_key = false;
            ok = sl_json_escape_append(&req, *ep, klen);
        }
    }
    ok = ok && sl_buf_push_str(&req, "]}\n");
    if (!ok || req.len > 256 * 1024) {
        sl_buf_free(&req);
        close(fd);
        return -1;
    }

    /* Write request with 150ms deadline. */
    int64_t write_deadline = monotonic_ms() + 150;
    size_t sent = 0;
    while (sent < req.len) {
        ssize_t w = write(fd, req.data + sent, req.len - sent);
        if (w > 0) {
            sent += (size_t)w;
            continue;
        }
        if (w < 0 && errno == EINTR) {
            continue;
        }
        if (w < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            int64_t rem = write_deadline - monotonic_ms();
            if (rem <= 0) {
                ok = false;
                break;
            }
            struct pollfd pfd = {.fd = fd, .events = POLLOUT, .revents = 0};
            if (poll(&pfd, 1, (int)rem) != 1 || !(pfd.revents & POLLOUT)) {
                ok = false;
                break;
            }
            continue;
        }
        ok = false;
        break;
    }
    sl_buf_free(&req);
    if (!ok) {
        close(fd);
        return -1;
    }

    /* Read newline-delimited JSON response with 1500ms deadline, max 512 KiB. */
    const size_t max_reply = 512 * 1024;
    SlBuf reply = {0};
    int64_t read_deadline = monotonic_ms() + 1500;
    bool got_line = false;
    char rchunk[4096];
    while (reply.len < max_reply) {
        ssize_t n = read(fd, rchunk, sizeof(rchunk));
        if (n > 0) {
            if (reply.len + (size_t)n > max_reply || !sl_buf_push_mem(&reply, rchunk, (size_t)n)) {
                break;
            }
            char *nl = (char *)memchr(reply.data, '\n', reply.len);
            if (nl) {
                reply.len = (size_t)(nl - reply.data);
                reply.data[reply.len] = '\0';
                got_line = true;
                break;
            }
            continue;
        }
        if (n == 0) {
            if (reply.len > 0) {
                got_line = true;
            }
            break;
        }
        if (errno == EINTR) {
            continue;
        }
        if (errno == EAGAIN || errno == EWOULDBLOCK) {
            int64_t rem = read_deadline - monotonic_ms();
            if (rem <= 0) {
                break;
            }
            struct pollfd pfd = {.fd = fd, .events = POLLIN, .revents = 0};
            int pr = poll(&pfd, 1, (int)rem);
            if (pr != 1 || (pfd.revents & (POLLERR | POLLNVAL))) {
                break;
            }
            continue;
        }
        break;
    }
    close(fd);
    if (!got_line || !reply.data || reply.len == 0) {
        sl_buf_free(&reply);
        return -1;
    }

    SlJson *doc = sl_json_parse(reply.data, reply.len);
    sl_buf_free(&reply);
    if (!doc || doc->type != SL_JSON_OBJECT) {
        sl_json_free(doc);
        return -1;
    }
    const SlJson *fallback = sl_json_get(doc, "fallback");
    if (fallback && fallback->type == SL_JSON_BOOL && fallback->u.boolean) {
        sl_json_free(doc);
        return -1;
    }

    /* Strictly validate every field before touching stderr or environ. */
    const SlJson *exec_node = sl_json_get(doc, "executable");
    const SlJson *args_node = sl_json_get(doc, "args");
    const SlJson *env_node = sl_json_get(doc, "env");
    const SlJson *unset_node = sl_json_get(doc, "unsetEnv");
    const SlJson *banner_node = sl_json_get(doc, "banner");
    const SlJson *notice_node = sl_json_get(doc, "notice");

    if (!exec_node || exec_node->type != SL_JSON_STRING || exec_node->u.string.len == 0 ||
        exec_node->u.string.len >= PATH_MAX || exec_node->u.string.ptr[0] != '/' ||
        memchr(exec_node->u.string.ptr, '\0', exec_node->u.string.len) != NULL) {
        sl_json_free(doc);
        return -1;
    }
    if (!args_node || args_node->type != SL_JSON_ARRAY) {
        sl_json_free(doc);
        return -1;
    }
    for (size_t j = 0; j < args_node->u.array.count; j++) {
        const SlJson *item = args_node->u.array.items[j];
        if (!item || item->type != SL_JSON_STRING ||
            memchr(item->u.string.ptr, '\0', item->u.string.len) != NULL) {
            sl_json_free(doc);
            return -1;
        }
    }
    if (env_node) {
        if (env_node->type != SL_JSON_OBJECT) {
            sl_json_free(doc);
            return -1;
        }
        for (size_t j = 0; j < env_node->u.object.count; j++) {
            const char *k = env_node->u.object.entries[j].key;
            const SlJson *v = env_node->u.object.entries[j].value;
            if (!valid_env_key(k, strlen(k)) || !v || v->type != SL_JSON_STRING ||
                memchr(v->u.string.ptr, '\0', v->u.string.len) != NULL) {
                sl_json_free(doc);
                return -1;
            }
        }
    }
    if (unset_node) {
        if (unset_node->type != SL_JSON_ARRAY) {
            sl_json_free(doc);
            return -1;
        }
        for (size_t j = 0; j < unset_node->u.array.count; j++) {
            const SlJson *item = unset_node->u.array.items[j];
            if (!item || item->type != SL_JSON_STRING || !valid_env_key(item->u.string.ptr, item->u.string.len)) {
                sl_json_free(doc);
                return -1;
            }
        }
    }
    const SlJson *texts[] = {banner_node, notice_node};
    for (size_t j = 0; j < 2; j++) {
        if (texts[j] && (texts[j]->type != SL_JSON_STRING ||
                         memchr(texts[j]->u.string.ptr, '\0', texts[j]->u.string.len) != NULL)) {
            sl_json_free(doc);
            return -1;
        }
    }

    size_t ac = args_node->u.array.count;
    char **exec_argv = (char **)calloc(ac + 2, sizeof(char *));
    if (!exec_argv) {
        sl_json_free(doc);
        return -1;
    }
    exec_argv[0] = exec_node->u.string.ptr;
    for (size_t j = 0; j < ac; j++) {
        exec_argv[j + 1] = args_node->u.array.items[j]->u.string.ptr;
    }
    exec_argv[ac + 1] = NULL;

    if (notice_node) {
        fputs(notice_node->u.string.ptr, stderr);
    }
    if (banner_node && banner_node->u.string.len > 0) {
        size_t boff = 0;
        while (boff < banner_node->u.string.len) {
            ssize_t w = write(STDOUT_FILENO, banner_node->u.string.ptr + boff, banner_node->u.string.len - boff);
            if (w <= 0) {
                if (w < 0 && errno == EINTR) {
                    continue;
                }
                break;
            }
            boff += (size_t)w;
        }
    }
    bool environment = true;
    if (unset_node) {
        for (size_t j = 0; environment && j < unset_node->u.array.count; j++) {
            environment = unsetenv(unset_node->u.array.items[j]->u.string.ptr) == 0;
        }
    }
    if (env_node) {
        for (size_t j = 0; environment && j < env_node->u.object.count; j++) {
            environment = setenv(env_node->u.object.entries[j].key, env_node->u.object.entries[j].value->u.string.ptr, 1) == 0;
        }
    }
    if (!environment) {
        fprintf(stderr, "SwapDesk: could not prepare the selected account environment: %s. Nothing was started.\n",
                strerror(errno));
        free(exec_argv);
        sl_json_free(doc);
        return 126;
    }

    int result = exec_original(exec_argv);
    free(exec_argv);
    sl_json_free(doc);
    return result;
}

static int exec_native_provider(int root, const char *bin, const char *provider, bool automatic, bool inspect_target,
                                char **provider_argv) {
    char pid[32];
    snprintf(pid, sizeof(pid), "%ld", (long)getpid());
    if (getenv("SWAPDESK_NATIVE_PID") && !strcmp(getenv("SWAPDESK_NATIVE_PID"), pid)) {
        fputs("SwapDesk: recursive CLI shim refused.\n", stderr);
        return 126;
    }
    bool conversation, other_account = other_account_selected(root, provider);
    int check = check_args(provider, &provider_argv[1], automatic, other_account, &conversation);
    if (check) {
        return check;
    }
    Route route;
    bool valid = read_route(root, provider, &route);
    char found[PATH_MAX];
    const char *target = NULL;
    if (valid && *route.binary && !route.discover) {
        if (!usable(route.binary, bin)) {
            fprintf(stderr, "SwapDesk: original %s CLI is unavailable at the configured path: ", provider);
            print_path(route.binary);
            fputc('\n', stderr);
            return 127;
        }
        target = route.binary;
        sibling_node(target);
    } else if (from_path(provider, bin, found)) {
        target = found;
    } else if (valid && route.discover && usable(route.binary, bin)) {
        target = route.binary;
        sibling_node(target);
    }
    if (!target) {
        fprintf(stderr,
                "SwapDesk: original %s CLI is unavailable or resolves to a recursive shim. Check its executable "
                "path.\n",
                provider);
        return 127;
    }
    if (inspect_target) {
        if (!valid || strchr(target, '\n') || strchr(target, '\r')) {
            return 1;
        }
        puts(target);
        return 0;
    }
    const char *reason = automatic ? unconfirmed_selection(root, valid, &route) : NULL;
    if (reason) {
        fprintf(stderr,
                "SwapDesk: could not use the selected %s account because %s. Running with the default %s CLI "
                "account. Check terminal integration in SwapDesk.\n",
                provider, reason, provider);
    } else if (automatic && conversation && (route.suspended || !strcmp(route.mode, "managed")) &&
               isatty(STDIN_FILENO) && isatty(STDOUT_FILENO) && isatty(STDERR_FILENO) &&
               other_account) {
        fprintf(stderr,
                "SwapDesk: the app is closed, so %s is using the original CLI account, not the one selected in "
                "SwapDesk.\n",
                provider);
    }
    setenv("SWAPDESK_NATIVE_PID", pid, 1);
    provider_argv[0] = (char *)target;
    return exec_original(provider_argv);
}

/* NODE_OPTIONS is meant for the user's CLI, and the app runtime refuses to start with some values the CLI
 * accepts. It travels under another name until the runtime is up, then goes back before any script loads. */
#define NODE_SCRIPT                                                                                                    \
    "{const{env}=process;if(env.SWAPDESK_NODE_OPTIONS!==undefined)env.NODE_OPTIONS=env.SWAPDESK_NODE_OPTIONS;"         \
    "delete env.SWAPDESK_NODE_OPTIONS;require(process.argv[1])}"
/* Arguments are the launcher, its configuration, the provider and the user's own. A launcher that cannot load
 * has started nothing, so the original CLI takes over as it does when the launcher is missing. */
#define LAUNCHER_SCRIPT                                                                                                \
    "try" NODE_SCRIPT "catch(error){const cause=String(error?.message).split('\\n')[0];"                               \
    "require('fs').writeSync(2,`SwapDesk: Cannot start the SwapDesk launcher: ${cause}\\n`);"                          \
    "delete process.env.ELECTRON_RUN_AS_NODE;"                                                                         \
    "const native=require('path').join(process.argv[2],'../bin/swapdesk-native');"                                     \
    "process.execve(native,[native,'--swapdesk-automatic',...process.argv.slice(3)])}"

/* Returns only when the runtime cannot start, with the user's environment restored. */
static int exec_node(char *runtime, char *script, char **args) {
    size_t count = 0;
    while (args[count]) {
        count++;
    }
    char **node_argv = (char **)calloc(count + 4, sizeof(char *));
    if (!node_argv) {
        return 126;
    }
    node_argv[0] = runtime;
    node_argv[1] = "-e";
    node_argv[2] = script;
    memcpy(&node_argv[3], args, count * sizeof(char *));
    const char *options = getenv("NODE_OPTIONS");
    if (options ? setenv("SWAPDESK_NODE_OPTIONS", options, 1) : unsetenv("SWAPDESK_NODE_OPTIONS")) {
        free(node_argv);
        return 126;
    }
    unsetenv("NODE_OPTIONS");
    setenv("ELECTRON_RUN_AS_NODE", "1", 1);
    execv(runtime, node_argv);
    fprintf(stderr, "SwapDesk: Cannot start the SwapDesk launcher: %s\n", strerror(errno));
    free(node_argv);
    options = getenv("SWAPDESK_NODE_OPTIONS");
    if (options) {
        setenv("NODE_OPTIONS", options, 1);
    }
    unsetenv("SWAPDESK_NODE_OPTIONS");
    unsetenv("ELECTRON_RUN_AS_NODE");
    return 126;
}

static int run_native(int argc, char **argv, char *self) {
    char *name = strrchr(self, '/');
    if (!name) {
        return 126;
    }
    *name = 0;
    char bin[PATH_MAX];
    strlcpy(bin, self, sizeof(bin));
    name = strrchr(self, '/');
    if (!name) {
        return 126;
    }
    *name = 0;
    int root = open(self, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
    if (root < 0) {
        return 126;
    }
    if (argc > 1 && !strcmp(argv[1], "--dispatch")) {
        if (argc < 6 || !provider_name(argv[2])) {
            return 2;
        }
        const char *provider = argv[2];
        const char *runtime = argv[3];
        const char *entry = argv[4];
        const char *config = argv[5];
        int user_argc = argc - 6;
        char **user_args = &argv[6];

        char pid[32];
        snprintf(pid, sizeof(pid), "%ld", (long)getpid());
        if (getenv("SWAPDESK_NATIVE_PID") && !strcmp(getenv("SWAPDESK_NATIVE_PID"), pid)) {
            fputs("SwapDesk: recursive CLI shim refused.\n", stderr);
            return 126;
        }

        bool is_once = user_argc > 0 && !strcmp(user_args[0], "--swapdesk-once");
        Route r;
        bool valid = read_route(root, provider, &r);
        const char *mode = (!valid || r.suspended || (!strcmp(r.mode, "managed") && terminal_owner(root) != OWNER_ALIVE))
                               ? "automatic"
                               : r.mode;
        bool launcher_ok = launcher_files_available(runtime, entry);
        char **launch = (char **)calloc((size_t)user_argc + 4, sizeof(char *));
        if (!launch) {
            return 126;
        }
        launch[0] = (char *)entry;
        launch[1] = (char *)config;
        launch[2] = (char *)provider;
        memcpy(&launch[3], user_args, (size_t)user_argc * sizeof(char *));
        char **native_argv = &launch[2];
        if (!is_once && (!strcmp(mode, "native") || strcmp(mode, "managed") != 0 || !launcher_ok)) {
            int rc = exec_native_provider(root, bin, provider, strcmp(mode, "native") != 0, false, native_argv);
            free(launch);
            return rc;
        }

        if (launcher_ok) {
            int fast_rc = try_uds_fastpath(root, self, provider, user_argc, user_args);
            if (fast_rc >= 0) {
                free(launch);
                return fast_rc;
            }
        }

        exec_node(argv[3], LAUNCHER_SCRIPT, launch);
        int rc = exec_native_provider(root, bin, provider, true, false, native_argv);
        free(launch);
        return rc;
    }
    bool automatic = argc > 1 && !strcmp(argv[1], "--swapdesk-automatic");
    if (argc > 1 && !strcmp(argv[1], "--disable")) {
        struct stat owner;
        if (fstat(root, &owner) || owner.st_uid != geteuid() || getuid() != geteuid()) {
            fputs("SwapDesk: run terminal recovery as the owner of the SwapDesk data directory.\n", stderr);
            return 1;
        }
        if (argc > 3 || (argc == 3 && !provider_name(argv[2]))) {
            return 2;
        }
        const char *all[] = {"claude", "codex"};
        int failed = 0;
        for (unsigned i = 0; i < 2; i++) {
            if (argc == 2 || !strcmp(argv[2], all[i])) {
                const char *reason = disable_provider(root, all[i]);
                int code = errno;
                if (reason) {
                    failed = 1;
                    fprintf(stderr, "SwapDesk: %s: %s%s%s. Preserve the record and inspect terminal integration.\n",
                            all[i], reason, code ? ": " : "", code ? strerror(code) : "");
                } else {
                    printf("SwapDesk: %s terminal routing is now native.\n", all[i]);
                }
            }
        }
        return failed;
    }
    // Keep the two legacy commands for shells installed by an earlier version.
    bool activation = argc == 3 && !strcmp(argv[1], "--activation-path");
    if (activation || (argc == 3 && !strcmp(argv[1], "--clean-path"))) {
        const char *original = getenv("PATH");
        char *paths = strdup(original ? original : "");
        if (!paths) {
            return 1;
        }
        char *cursor = paths;
        bool first = true;
        if (activation && managed_path_needed(root, bin)) {
            fputs(argv[2], stdout);
            first = false;
        }
        while (cursor) {
            char *dir = strsep(&cursor, ":");
            if (!strcmp(dir, argv[2]) || !strcmp(dir, bin)) {
                continue;
            }
            if (!first) {
                putchar(':');
            }
            fputs(dir, stdout);
            first = false;
        }
        free(paths);
        return 0;
    }
    if (argc == 2 && !strcmp(argv[1], "--path-needed")) {
        return managed_path_needed(root, bin) ? 0 : 1;
    }
    if (argc == 3 && !strcmp(argv[1], "--routing-mode") && provider_name(argv[2])) {
        Route r;
        bool valid = read_route(root, argv[2], &r);
        puts(!valid || r.suspended || (!strcmp(r.mode, "managed") && terminal_owner(root) != OWNER_ALIVE) ? "automatic" : r.mode);
        return 0;
    }
    const bool inspect_target = argc == 3 && !strcmp(argv[1], "--routing-target");
    int i = (automatic || inspect_target) ? 2 : 1;
    if (argc <= i || !provider_name(argv[i])) {
        return 2;
    }
    return exec_native_provider(root, bin, argv[i], automatic, inspect_target, &argv[i]);
}
