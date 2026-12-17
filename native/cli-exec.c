#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static void print_path(const char *path) {
    for (const unsigned char *p = (const unsigned char *)path; *p; p++) {
        fputc(*p < 32 || *p == 127 ? '?' : *p, stderr);
    }
}

static int exec_original(char **args) {
    execv(args[0], args);
    const int error = errno;
    fputs("SwapDesk: Cannot start CLI: ", stderr);
    print_path(args[0]);
    fprintf(stderr, " (%s).\n", strerror(error));
    if (error == ENOEXEC) {
        fputs("SwapDesk: Invalid executable format. Reinstall the official CLI or select its original executable "
              "in SwapDesk settings.\n",
              stderr);
    } else if (error == ENOENT) {
        fputs("SwapDesk: The CLI or its script interpreter is missing. Check the CLI installation and executable "
              "setting.\n",
              stderr);
    } else if (error == EACCES) {
        fputs("SwapDesk: The CLI cannot be executed with the current file permissions. Check the CLI "
              "installation.\n",
              stderr);
    }
    return error == ENOENT ? 127 : 126;
}

#include "statusline.h"
#include "cli-routing.h"

int main(int argc, char **argv) {
    if (argc >= 2 && strcmp(argv[1], "--swapdesk-statusline") == 0) {
        return run_statusline(argc > 2 ? argv[2] : "");
    }
    char executable[PATH_MAX], self[PATH_MAX];
    uint32_t len = sizeof(executable);
    if (_NSGetExecutablePath(executable, &len) == 0 && realpath(executable, self)) {
        const char *name = strrchr(self, '/');
        if (name && strcmp(name + 1, "swapdesk-native") == 0) {
            return run_native(argc, argv, self);
        }
    }
    if (argc < 2 || argv[1][0] != '/') {
        fputs("SwapDesk: Expected an absolute CLI executable path.\n", stderr);
        return 126;
    }
    return exec_original(&argv[1]);
}
