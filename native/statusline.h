/* Pure C11 statusline renderer and strict RFC 8259 JSON parser shared with cli-routing.h. */
#ifndef SWAPDESK_STATUSLINE_H
#define SWAPDESK_STATUSLINE_H

#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <math.h>
#include <pwd.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <time.h>
#include <unistd.h>

/* ---- Growable byte buffer ---- */
typedef struct {
    char *data;
    size_t len;
    size_t cap;
    bool oom;
} SlBuf;

static void sl_buf_free(SlBuf *b) {
    free(b->data);
    b->data = NULL;
    b->len = 0;
    b->cap = 0;
}

static bool sl_buf_reserve(SlBuf *b, size_t extra) {
    if (b->oom) {
        return false;
    }
    if (extra > SIZE_MAX - b->len - 1) {
        b->oom = true;
        return false;
    }
    size_t need = b->len + extra + 1;
    if (need <= b->cap) {
        return true;
    }
    size_t ncap = b->cap ? b->cap : 64;
    while (ncap < need) {
        if (ncap > SIZE_MAX / 2) {
            ncap = need;
            break;
        }
        ncap *= 2;
    }
    char *next = (char *)realloc(b->data, ncap);
    if (!next) {
        b->oom = true;
        return false;
    }
    b->data = next;
    b->cap = ncap;
    return true;
}

static bool sl_buf_push_mem(SlBuf *b, const void *src, size_t n) {
    if (!sl_buf_reserve(b, n)) {
        return false;
    }
    if (n > 0) {
        memcpy(b->data + b->len, src, n);
        b->len += n;
    }
    b->data[b->len] = '\0';
    return true;
}

static bool sl_buf_push_str(SlBuf *b, const char *s) {
    return sl_buf_push_mem(b, s, strlen(s));
}

static bool sl_buf_push_char(SlBuf *b, char c) {
    if (!sl_buf_reserve(b, 1)) {
        return false;
    }
    b->data[b->len++] = c;
    b->data[b->len] = '\0';
    return true;
}

static bool sl_buf_push_utf8(SlBuf *b, uint32_t cp) {
    unsigned char out[4];
    size_t n = 0;
    if (cp <= 0x7F) {
        out[0] = (unsigned char)cp;
        n = 1;
    } else if (cp <= 0x7FF) {
        out[0] = (unsigned char)(0xC0 | (cp >> 6));
        out[1] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 2;
    } else if (cp <= 0xFFFF) {
        out[0] = (unsigned char)(0xE0 | (cp >> 12));
        out[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 3;
    } else if (cp <= 0x10FFFF) {
        out[0] = (unsigned char)(0xF0 | (cp >> 18));
        out[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
        out[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        out[3] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 4;
    } else {
        out[0] = 0xEF;
        out[1] = 0xBF;
        out[2] = 0xBD;
        n = 3;
    }
    return sl_buf_push_mem(b, out, n);
}

/* ---- Minimal strict RFC 8259 JSON DOM ---- */
typedef enum {
    SL_JSON_NULL = 0,
    SL_JSON_BOOL,
    SL_JSON_NUMBER,
    SL_JSON_STRING,
    SL_JSON_ARRAY,
    SL_JSON_OBJECT,
} SlJsonType;

typedef struct SlJson SlJson;

typedef struct {
    char *key;
    SlJson *value;
} SlJsonEntry;

struct SlJson {
    SlJsonType type;
    union {
        bool boolean;
        double number;
        struct {
            char *ptr;
            size_t len;
        } string;
        struct {
            SlJson **items;
            size_t count;
            size_t cap;
        } array;
        struct {
            SlJsonEntry *entries;
            size_t count;
            size_t cap;
        } object;
    } u;
};

static void sl_json_free(SlJson *v) {
    if (!v) {
        return;
    }
    if (v->type == SL_JSON_STRING) {
        free(v->u.string.ptr);
    } else if (v->type == SL_JSON_ARRAY) {
        for (size_t i = 0; i < v->u.array.count; i++) {
            sl_json_free(v->u.array.items[i]);
        }
        free(v->u.array.items);
    } else if (v->type == SL_JSON_OBJECT) {
        for (size_t i = 0; i < v->u.object.count; i++) {
            free(v->u.object.entries[i].key);
            sl_json_free(v->u.object.entries[i].value);
        }
        free(v->u.object.entries);
    }
    free(v);
}

static const SlJson *sl_json_get(const SlJson *obj, const char *key) {
    if (!obj || obj->type != SL_JSON_OBJECT || !key) {
        return NULL;
    }
    /* Iterate backwards so duplicate keys resolve to the last value (matching JS JSON.parse). */
    for (size_t i = obj->u.object.count; i > 0; i--) {
        if (strcmp(obj->u.object.entries[i - 1].key, key) == 0) {
            return obj->u.object.entries[i - 1].value;
        }
    }
    return NULL;
}

typedef struct {
    const char *src;
    size_t len;
    size_t pos;
    int depth;
} SlJsonParser;

static void sl_jp_ws(SlJsonParser *p) {
    while (p->pos < p->len) {
        char c = p->src[p->pos];
        if (c == ' ' || c == '\t' || c == '\r' || c == '\n') {
            p->pos++;
        } else {
            break;
        }
    }
}

static int sl_hex_val(char c) {
    if (c >= '0' && c <= '9') {
        return c - '0';
    }
    if (c >= 'a' && c <= 'f') {
        return c - 'a' + 10;
    }
    if (c >= 'A' && c <= 'F') {
        return c - 'A' + 10;
    }
    return -1;
}

static bool sl_jp_hex4(SlJsonParser *p, uint32_t *out) {
    if (p->pos + 4 > p->len) {
        return false;
    }
    uint32_t v = 0;
    for (int i = 0; i < 4; i++) {
        int h = sl_hex_val(p->src[p->pos + (size_t)i]);
        if (h < 0) {
            return false;
        }
        v = (v << 4) | (uint32_t)h;
    }
    p->pos += 4;
    *out = v;
    return true;
}

static bool sl_jp_parse_raw_string(SlJsonParser *p, char **out_ptr, size_t *out_len) {
    if (p->pos >= p->len || p->src[p->pos] != '"') {
        return false;
    }
    p->pos++;
    SlBuf buf = {0};
    while (p->pos < p->len) {
        size_t run_start = p->pos;
        while (p->pos < p->len) {
            unsigned char rc = (unsigned char)p->src[p->pos];
            if (rc < 0x20 || rc == '"' || rc == '\\') {
                break;
            }
            p->pos++;
        }
        if (p->pos > run_start) {
            if (!sl_buf_push_mem(&buf, p->src + run_start, p->pos - run_start)) {
                sl_buf_free(&buf);
                return false;
            }
        }
        if (p->pos >= p->len) {
            break;
        }
        unsigned char c = (unsigned char)p->src[p->pos++];
        if (c == '"') {
            if (!buf.data && !sl_buf_reserve(&buf, 0)) {
                return false;
            }
            if (!buf.data) {
                buf.data = (char *)calloc(1, 1);
                if (!buf.data) {
                    return false;
                }
            }
            buf.data[buf.len] = '\0';
            *out_ptr = buf.data;
            if (out_len) {
                *out_len = buf.len;
            }
            return true;
        }
        if (c < 0x20) {
            sl_buf_free(&buf);
            return false;
        }
        if (c == '\\') {
            if (p->pos >= p->len) {
                sl_buf_free(&buf);
                return false;
            }
            char esc = p->src[p->pos++];
            switch (esc) {
                case '"':
                case '\\':
                case '/':
                    if (!sl_buf_push_char(&buf, esc)) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 'b':
                    if (!sl_buf_push_char(&buf, '\b')) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 'f':
                    if (!sl_buf_push_char(&buf, '\f')) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 'n':
                    if (!sl_buf_push_char(&buf, '\n')) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 'r':
                    if (!sl_buf_push_char(&buf, '\r')) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 't':
                    if (!sl_buf_push_char(&buf, '\t')) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                case 'u': {
                    uint32_t u1 = 0;
                    if (!sl_jp_hex4(p, &u1)) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    uint32_t cp = u1;
                    if (u1 >= 0xD800 && u1 <= 0xDBFF) {
                        if (p->pos + 6 <= p->len && p->src[p->pos] == '\\' && p->src[p->pos + 1] == 'u') {
                            size_t save = p->pos;
                            p->pos += 2;
                            uint32_t u2 = 0;
                            if (sl_jp_hex4(p, &u2) && u2 >= 0xDC00 && u2 <= 0xDFFF) {
                                cp = 0x10000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
                            } else {
                                p->pos = save;
                                cp = 0xFFFD;
                            }
                        } else {
                            cp = 0xFFFD;
                        }
                    } else if (u1 >= 0xDC00 && u1 <= 0xDFFF) {
                        cp = 0xFFFD;
                    }
                    if (!sl_buf_push_utf8(&buf, cp)) {
                        sl_buf_free(&buf);
                        return false;
                    }
                    break;
                }
                default:
                    sl_buf_free(&buf);
                    return false;
            }
        }
    }
    sl_buf_free(&buf);
    return false;
}

static SlJson *sl_jp_value(SlJsonParser *p);

static SlJson *sl_jp_number(SlJsonParser *p) {
    size_t start = p->pos;
    if (p->pos < p->len && p->src[p->pos] == '-') {
        p->pos++;
    }
    if (p->pos >= p->len) {
        return NULL;
    }
    if (p->src[p->pos] == '0') {
        p->pos++;
    } else if (p->src[p->pos] >= '1' && p->src[p->pos] <= '9') {
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    } else {
        return NULL;
    }
    if (p->pos < p->len && p->src[p->pos] == '.') {
        p->pos++;
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            return NULL;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    }
    if (p->pos < p->len && (p->src[p->pos] == 'e' || p->src[p->pos] == 'E')) {
        p->pos++;
        if (p->pos < p->len && (p->src[p->pos] == '+' || p->src[p->pos] == '-')) {
            p->pos++;
        }
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            return NULL;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    }
    size_t nlen = p->pos - start;
    char stack_buf[128];
    char *tmp = stack_buf;
    if (nlen >= sizeof(stack_buf)) {
        tmp = (char *)malloc(nlen + 1);
        if (!tmp) {
            return NULL;
        }
    }
    memcpy(tmp, p->src + start, nlen);
    tmp[nlen] = '\0';
    char *end = NULL;
    errno = 0;
    double val = strtod(tmp, &end);
    bool ok = (end == tmp + nlen);
    if (tmp != stack_buf) {
        free(tmp);
    }
    if (!ok) {
        return NULL;
    }
    SlJson *node = (SlJson *)calloc(1, sizeof(SlJson));
    if (!node) {
        return NULL;
    }
    node->type = SL_JSON_NUMBER;
    node->u.number = val;
    return node;
}

static SlJson *sl_jp_array(SlJsonParser *p) {
    if (p->depth >= 64) {
        return NULL;
    }
    p->depth++;
    p->pos++; /* '[' */
    SlJson *arr = (SlJson *)calloc(1, sizeof(SlJson));
    if (!arr) {
        p->depth--;
        return NULL;
    }
    arr->type = SL_JSON_ARRAY;
    sl_jp_ws(p);
    if (p->pos < p->len && p->src[p->pos] == ']') {
        p->pos++;
        p->depth--;
        return arr;
    }
    while (true) {
        sl_jp_ws(p);
        SlJson *item = sl_jp_value(p);
        if (!item) {
            sl_json_free(arr);
            p->depth--;
            return NULL;
        }
        if (arr->u.array.count == arr->u.array.cap) {
            size_t ncap = arr->u.array.cap ? arr->u.array.cap * 2 : 8;
            SlJson **items = (SlJson **)realloc(arr->u.array.items, ncap * sizeof(SlJson *));
            if (!items) {
                sl_json_free(item);
                sl_json_free(arr);
                p->depth--;
                return NULL;
            }
            arr->u.array.items = items;
            arr->u.array.cap = ncap;
        }
        arr->u.array.items[arr->u.array.count++] = item;
        sl_jp_ws(p);
        if (p->pos < p->len && p->src[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->pos < p->len && p->src[p->pos] == ']') {
            p->pos++;
            p->depth--;
            return arr;
        }
        sl_json_free(arr);
        p->depth--;
        return NULL;
    }
}

static SlJson *sl_jp_object(SlJsonParser *p) {
    if (p->depth >= 64) {
        return NULL;
    }
    p->depth++;
    p->pos++; /* '{' */
    SlJson *obj = (SlJson *)calloc(1, sizeof(SlJson));
    if (!obj) {
        p->depth--;
        return NULL;
    }
    obj->type = SL_JSON_OBJECT;
    sl_jp_ws(p);
    if (p->pos < p->len && p->src[p->pos] == '}') {
        p->pos++;
        p->depth--;
        return obj;
    }
    while (true) {
        sl_jp_ws(p);
        char *key = NULL;
        if (!sl_jp_parse_raw_string(p, &key, NULL)) {
            sl_json_free(obj);
            p->depth--;
            return NULL;
        }
        sl_jp_ws(p);
        if (p->pos >= p->len || p->src[p->pos] != ':') {
            free(key);
            sl_json_free(obj);
            p->depth--;
            return NULL;
        }
        p->pos++;
        sl_jp_ws(p);
        SlJson *val = sl_jp_value(p);
        if (!val) {
            free(key);
            sl_json_free(obj);
            p->depth--;
            return NULL;
        }
        if (obj->u.object.count == obj->u.object.cap) {
            size_t ncap = obj->u.object.cap ? obj->u.object.cap * 2 : 8;
            SlJsonEntry *entries = (SlJsonEntry *)realloc(obj->u.object.entries, ncap * sizeof(SlJsonEntry));
            if (!entries) {
                free(key);
                sl_json_free(val);
                sl_json_free(obj);
                p->depth--;
                return NULL;
            }
            obj->u.object.entries = entries;
            obj->u.object.cap = ncap;
        }
        obj->u.object.entries[obj->u.object.count].key = key;
        obj->u.object.entries[obj->u.object.count].value = val;
        obj->u.object.count++;
        sl_jp_ws(p);
        if (p->pos < p->len && p->src[p->pos] == ',') {
            p->pos++;
            continue;
        }
        if (p->pos < p->len && p->src[p->pos] == '}') {
            p->pos++;
            p->depth--;
            return obj;
        }
        sl_json_free(obj);
        p->depth--;
        return NULL;
    }
}

static SlJson *sl_jp_value(SlJsonParser *p) {
    sl_jp_ws(p);
    if (p->pos >= p->len) {
        return NULL;
    }
    char c = p->src[p->pos];
    if (c == '{') {
        return sl_jp_object(p);
    }
    if (c == '[') {
        return sl_jp_array(p);
    }
    if (c == '"') {
        char *str = NULL;
        size_t slen = 0;
        if (!sl_jp_parse_raw_string(p, &str, &slen)) {
            return NULL;
        }
        SlJson *node = (SlJson *)calloc(1, sizeof(SlJson));
        if (!node) {
            free(str);
            return NULL;
        }
        node->type = SL_JSON_STRING;
        node->u.string.ptr = str;
        node->u.string.len = slen;
        return node;
    }
    if (c == 't' && p->pos + 4 <= p->len && memcmp(p->src + p->pos, "true", 4) == 0) {
        p->pos += 4;
        SlJson *node = (SlJson *)calloc(1, sizeof(SlJson));
        if (!node) {
            return NULL;
        }
        node->type = SL_JSON_BOOL;
        node->u.boolean = true;
        return node;
    }
    if (c == 'f' && p->pos + 5 <= p->len && memcmp(p->src + p->pos, "false", 5) == 0) {
        p->pos += 5;
        SlJson *node = (SlJson *)calloc(1, sizeof(SlJson));
        if (!node) {
            return NULL;
        }
        node->type = SL_JSON_BOOL;
        node->u.boolean = false;
        return node;
    }
    if (c == 'n' && p->pos + 4 <= p->len && memcmp(p->src + p->pos, "null", 4) == 0) {
        p->pos += 4;
        SlJson *node = (SlJson *)calloc(1, sizeof(SlJson));
        if (!node) {
            return NULL;
        }
        node->type = SL_JSON_NULL;
        return node;
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
        return sl_jp_number(p);
    }
    return NULL;
}

static SlJson *sl_json_parse(const char *src, size_t len) {
    /* Strip UTF-8 BOM if present? JS JSON.parse rejects BOM, so match JS strictly. */
    SlJsonParser p = {src, len, 0, 0};
    SlJson *v = sl_jp_value(&p);
    if (!v) {
        return NULL;
    }
    sl_jp_ws(&p);
    if (p.pos != p.len) {
        sl_json_free(v);
        return NULL;
    }
    return v;
}

static bool sl_json_escape_append(SlBuf *out, const char *s, size_t len) {
    if (!sl_buf_push_char(out, '"')) {
        return false;
    }
    size_t i = 0;
    while (i < len) {
        size_t run_start = i;
        while (i < len) {
            unsigned char rc = (unsigned char)s[i];
            if (rc < 0x20 || rc == '"' || rc == '\\') {
                break;
            }
            i++;
        }
        if (i > run_start) {
            if (!sl_buf_push_mem(out, s + run_start, i - run_start)) {
                return false;
            }
        }
        if (i >= len) {
            break;
        }
        unsigned char c = (unsigned char)s[i++];
        switch (c) {
            case '"':
                if (!sl_buf_push_str(out, "\\\"")) {
                    return false;
                }
                break;
            case '\\':
                if (!sl_buf_push_str(out, "\\\\")) {
                    return false;
                }
                break;
            case '\b':
                if (!sl_buf_push_str(out, "\\b")) {
                    return false;
                }
                break;
            case '\f':
                if (!sl_buf_push_str(out, "\\f")) {
                    return false;
                }
                break;
            case '\n':
                if (!sl_buf_push_str(out, "\\n")) {
                    return false;
                }
                break;
            case '\r':
                if (!sl_buf_push_str(out, "\\r")) {
                    return false;
                }
                break;
            case '\t':
                if (!sl_buf_push_str(out, "\\t")) {
                    return false;
                }
                break;
            default: {
                char esc[7];
                snprintf(esc, sizeof(esc), "\\u%04x", (unsigned)c);
                if (!sl_buf_push_str(out, esc)) {
                    return false;
                }
                break;
            }
        }
    }
    return sl_buf_push_char(out, '"');
}

/* ---- Statusline theme & colors (exact parity with electron/terminal-colors.ts) ---- */
typedef enum {
    SL_THEME_DARK = 0,
    SL_THEME_LIGHT = 1,
    SL_THEME_ANSI = 2,
    SL_THEME_PLAIN = 3,
} SlTheme;

typedef enum {
    SL_ROLE_MODEL = 0,
    SL_ROLE_CONTEXT = 1,
    SL_ROLE_LIMIT = 2,
    SL_ROLE_PATH = 3,
    SL_ROLE_ACCOUNT = 4,
    SL_ROLE_MUTED = 5,
} SlRole;

/* Precomputed WCAG >= 4.5:1 softened Catppuccin Mocha/Latte 24-bit colors and ANSI codes. */
static const char *const sl_theme_colors[3][6] = {
    /* dark */
    {
        "38;2;246;226;183",
        "38;2;242;181;144",
        "38;2;233;144;169",
        "38;2;171;223;167",
        "38;2;148;153;174",
        "38;2;148;153;174",
    },
    /* light */
    {
        "38;2;148;100;33",
        "38;2;180;80;23",
        "38;2;190;24;60",
        "38;2;58;124;44",
        "38;2;107;109;124",
        "38;2;107;109;124",
    },
    /* ansi */
    {
        "36",
        "32",
        "35",
        "32",
        "36",
        "39",
    },
};

static bool sl_colorfgbg_is_light(const char *val) {
    if (!val || !*val) {
        return false;
    }
    const char *last = strrchr(val, ';');
    const char *bg = last ? last + 1 : val;
    return strcmp(bg, "7") == 0 || strcmp(bg, "15") == 0;
}

static char *sl_read_file_bounded(const char *path, size_t max_bytes, size_t *out_len) {
    int fd = open(path, O_RDONLY | O_NONBLOCK);
    if (fd < 0) {
        return NULL;
    }
    struct stat st;
    if (fstat(fd, &st) != 0 || !S_ISREG(st.st_mode) || st.st_size < 0 || (size_t)st.st_size > max_bytes) {
        close(fd);
        return NULL;
    }
    size_t cap = (size_t)st.st_size;
    char *buf = (char *)malloc(cap + 1);
    if (!buf) {
        close(fd);
        return NULL;
    }
    size_t off = 0;
    while (off < cap) {
        ssize_t n = read(fd, buf + off, cap - off);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            free(buf);
            close(fd);
            return NULL;
        }
        if (n == 0) {
            break;
        }
        off += (size_t)n;
    }
    close(fd);
    buf[off] = '\0';
    *out_len = off;
    return buf;
}

/* Zero-allocation strict RFC 8259 streaming scanner for top-level "theme" in .claude.json. */
typedef struct {
    char prefix[5];
    size_t prefix_len;
    char suffix[5];
    size_t suffix_len;
    size_t total_len;
    bool has_nul;
} SlThemeMatch;

static void sl_theme_feed_mem(SlThemeMatch *m, const char *data, size_t n) {
    if (!m || n == 0) {
        return;
    }
    if (!m->has_nul && memchr(data, '\0', n) != NULL) {
        m->has_nul = true;
    }
    if (m->prefix_len < sizeof(m->prefix)) {
        size_t take = sizeof(m->prefix) - m->prefix_len;
        if (take > n) {
            take = n;
        }
        memcpy(m->prefix + m->prefix_len, data, take);
        m->prefix_len += take;
    }
    if (n >= sizeof(m->suffix)) {
        memcpy(m->suffix, data + n - sizeof(m->suffix), sizeof(m->suffix));
        m->suffix_len = sizeof(m->suffix);
    } else if (m->suffix_len + n <= sizeof(m->suffix)) {
        memcpy(m->suffix + m->suffix_len, data, n);
        m->suffix_len += n;
    } else {
        size_t drop = (m->suffix_len + n) - sizeof(m->suffix);
        size_t keep = m->suffix_len - drop;
        memmove(m->suffix, m->suffix + drop, keep);
        memcpy(m->suffix + keep, data, n);
        m->suffix_len = sizeof(m->suffix);
    }
    m->total_len += n;
}

static void sl_theme_feed_utf8(SlThemeMatch *m, uint32_t cp) {
    if (!m) {
        return;
    }
    unsigned char out[4];
    size_t n = 0;
    if (cp <= 0x7F) {
        out[0] = (unsigned char)cp;
        n = 1;
    } else if (cp <= 0x7FF) {
        out[0] = (unsigned char)(0xC0 | (cp >> 6));
        out[1] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 2;
    } else if (cp <= 0xFFFF) {
        out[0] = (unsigned char)(0xE0 | (cp >> 12));
        out[1] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        out[2] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 3;
    } else if (cp <= 0x10FFFF) {
        out[0] = (unsigned char)(0xF0 | (cp >> 18));
        out[1] = (unsigned char)(0x80 | ((cp >> 12) & 0x3F));
        out[2] = (unsigned char)(0x80 | ((cp >> 6) & 0x3F));
        out[3] = (unsigned char)(0x80 | (cp & 0x3F));
        n = 4;
    } else {
        out[0] = 0xEF;
        out[1] = 0xBF;
        out[2] = 0xBD;
        n = 3;
    }
    sl_theme_feed_mem(m, (const char *)out, n);
}

static bool sl_js_scan_string(SlJsonParser *p, SlThemeMatch *capture) {
    if (p->pos >= p->len || p->src[p->pos] != '"') {
        return false;
    }
    p->pos++;
    while (p->pos < p->len) {
        size_t run_start = p->pos;
        while (p->pos < p->len) {
            unsigned char rc = (unsigned char)p->src[p->pos];
            if (rc < 0x20 || rc == '"' || rc == '\\') {
                break;
            }
            p->pos++;
        }
        if (capture && p->pos > run_start) {
            sl_theme_feed_mem(capture, p->src + run_start, p->pos - run_start);
        }
        if (p->pos >= p->len) {
            return false;
        }
        unsigned char c = (unsigned char)p->src[p->pos++];
        if (c == '"') {
            return true;
        }
        if (c < 0x20) {
            return false;
        }
        if (p->pos >= p->len) {
            return false;
        }
        char esc = p->src[p->pos++];
        switch (esc) {
            case '"':
            case '\\':
            case '/':
                if (capture) {
                    sl_theme_feed_mem(capture, &esc, 1);
                }
                break;
            case 'b': {
                char v = '\b';
                sl_theme_feed_mem(capture, &v, 1);
                break;
            }
            case 'f': {
                char v = '\f';
                sl_theme_feed_mem(capture, &v, 1);
                break;
            }
            case 'n': {
                char v = '\n';
                sl_theme_feed_mem(capture, &v, 1);
                break;
            }
            case 'r': {
                char v = '\r';
                sl_theme_feed_mem(capture, &v, 1);
                break;
            }
            case 't': {
                char v = '\t';
                sl_theme_feed_mem(capture, &v, 1);
                break;
            }
            case 'u': {
                uint32_t u1 = 0;
                if (!sl_jp_hex4(p, &u1)) {
                    return false;
                }
                uint32_t cp = u1;
                if (u1 >= 0xD800 && u1 <= 0xDBFF) {
                    if (p->pos + 6 <= p->len && p->src[p->pos] == '\\' && p->src[p->pos + 1] == 'u') {
                        size_t save = p->pos;
                        p->pos += 2;
                        uint32_t u2 = 0;
                        if (sl_jp_hex4(p, &u2) && u2 >= 0xDC00 && u2 <= 0xDFFF) {
                            cp = 0x10000 + (((u1 - 0xD800) << 10) | (u2 - 0xDC00));
                        } else {
                            p->pos = save;
                            cp = 0xFFFD;
                        }
                    } else {
                        cp = 0xFFFD;
                    }
                } else if (u1 >= 0xDC00 && u1 <= 0xDFFF) {
                    cp = 0xFFFD;
                }
                sl_theme_feed_utf8(capture, cp);
                break;
            }
            default:
                return false;
        }
    }
    return false;
}

static bool sl_js_skip_number(SlJsonParser *p) {
    if (p->pos < p->len && p->src[p->pos] == '-') {
        p->pos++;
    }
    if (p->pos >= p->len) {
        return false;
    }
    if (p->src[p->pos] == '0') {
        p->pos++;
    } else if (p->src[p->pos] >= '1' && p->src[p->pos] <= '9') {
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    } else {
        return false;
    }
    if (p->pos < p->len && p->src[p->pos] == '.') {
        p->pos++;
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            return false;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    }
    if (p->pos < p->len && (p->src[p->pos] == 'e' || p->src[p->pos] == 'E')) {
        p->pos++;
        if (p->pos < p->len && (p->src[p->pos] == '+' || p->src[p->pos] == '-')) {
            p->pos++;
        }
        if (p->pos >= p->len || p->src[p->pos] < '0' || p->src[p->pos] > '9') {
            return false;
        }
        while (p->pos < p->len && p->src[p->pos] >= '0' && p->src[p->pos] <= '9') {
            p->pos++;
        }
    }
    return true;
}

static bool sl_js_skip_value(SlJsonParser *p) {
    sl_jp_ws(p);
    if (p->pos >= p->len) {
        return false;
    }
    char c = p->src[p->pos];
    if (c == '"') {
        return sl_js_scan_string(p, NULL);
    }
    if (c == '{') {
        if (p->depth >= 64) {
            return false;
        }
        p->depth++;
        p->pos++;
        sl_jp_ws(p);
        if (p->pos < p->len && p->src[p->pos] == '}') {
            p->pos++;
            p->depth--;
            return true;
        }
        while (true) {
            sl_jp_ws(p);
            if (!sl_js_scan_string(p, NULL)) {
                p->depth--;
                return false;
            }
            sl_jp_ws(p);
            if (p->pos >= p->len || p->src[p->pos] != ':') {
                p->depth--;
                return false;
            }
            p->pos++;
            if (!sl_js_skip_value(p)) {
                p->depth--;
                return false;
            }
            sl_jp_ws(p);
            if (p->pos < p->len && p->src[p->pos] == ',') {
                p->pos++;
                continue;
            }
            if (p->pos < p->len && p->src[p->pos] == '}') {
                p->pos++;
                p->depth--;
                return true;
            }
            p->depth--;
            return false;
        }
    }
    if (c == '[') {
        if (p->depth >= 64) {
            return false;
        }
        p->depth++;
        p->pos++;
        sl_jp_ws(p);
        if (p->pos < p->len && p->src[p->pos] == ']') {
            p->pos++;
            p->depth--;
            return true;
        }
        while (true) {
            if (!sl_js_skip_value(p)) {
                p->depth--;
                return false;
            }
            sl_jp_ws(p);
            if (p->pos < p->len && p->src[p->pos] == ',') {
                p->pos++;
                continue;
            }
            if (p->pos < p->len && p->src[p->pos] == ']') {
                p->pos++;
                p->depth--;
                return true;
            }
            p->depth--;
            return false;
        }
    }
    if (c == 't' && p->pos + 4 <= p->len && memcmp(p->src + p->pos, "true", 4) == 0) {
        p->pos += 4;
        return true;
    }
    if (c == 'f' && p->pos + 5 <= p->len && memcmp(p->src + p->pos, "false", 5) == 0) {
        p->pos += 5;
        return true;
    }
    if (c == 'n' && p->pos + 4 <= p->len && memcmp(p->src + p->pos, "null", 4) == 0) {
        p->pos += 4;
        return true;
    }
    if (c == '-' || (c >= '0' && c <= '9')) {
        return sl_js_skip_number(p);
    }
    return false;
}

static bool sl_scan_top_level_theme(const char *src, size_t len, SlTheme *out_theme) {
    SlJsonParser p = {src, len, 0, 0};
    sl_jp_ws(&p);
    if (p.pos >= p.len || p.src[p.pos] != '{') {
        return false;
    }
    p.pos++;
    p.depth = 1;
    sl_jp_ws(&p);
    bool has_theme = false;
    SlThemeMatch matched = {0};
    if (p.pos < p.len && p.src[p.pos] == '}') {
        p.pos++;
    } else {
        while (true) {
            sl_jp_ws(&p);
            bool is_theme = false;
            if (p.pos + 7 <= p.len && memcmp(p.src + p.pos, "\"theme\"", 7) == 0) {
                p.pos += 7;
                is_theme = true;
            } else {
                SlThemeMatch key_match = {0};
                if (!sl_js_scan_string(&p, &key_match)) {
                    return false;
                }
                is_theme = (key_match.total_len == 5 && !key_match.has_nul && memcmp(key_match.prefix, "theme", 5) == 0);
            }
            sl_jp_ws(&p);
            if (p.pos >= p.len || p.src[p.pos] != ':') {
                return false;
            }
            p.pos++;
            sl_jp_ws(&p);
            if (is_theme && p.pos < p.len && p.src[p.pos] == '"') {
                SlThemeMatch val_match = {0};
                if (!sl_js_scan_string(&p, &val_match)) {
                    return false;
                }
                matched = val_match;
                has_theme = true;
            } else {
                if (is_theme) {
                    has_theme = false;
                }
                if (!sl_js_skip_value(&p)) {
                    return false;
                }
            }
            sl_jp_ws(&p);
            if (p.pos < p.len && p.src[p.pos] == ',') {
                p.pos++;
                continue;
            }
            if (p.pos < p.len && p.src[p.pos] == '}') {
                p.pos++;
                break;
            }
            return false;
        }
    }
    sl_jp_ws(&p);
    if (p.pos != p.len || !has_theme || matched.has_nul) {
        return false;
    }
    if (matched.total_len >= 5 && memcmp(matched.suffix, "-ansi", 5) == 0) {
        *out_theme = SL_THEME_ANSI;
        return true;
    }
    if (matched.total_len >= 5 && memcmp(matched.prefix, "light", 5) == 0) {
        *out_theme = SL_THEME_LIGHT;
        return true;
    }
    if (matched.total_len >= 4 && memcmp(matched.prefix, "dark", 4) == 0) {
        *out_theme = SL_THEME_DARK;
        return true;
    }
    return false;
}

static SlTheme sl_resolve_theme(void) {
    const char *no_color = getenv("NO_COLOR");
    const char *force_color = getenv("FORCE_COLOR");
    const char *term = getenv("TERM");
    if ((no_color && no_color[0] != '\0') || (force_color && strcmp(force_color, "0") == 0) ||
        (term && strcmp(term, "dumb") == 0)) {
        return SL_THEME_PLAIN;
    }
    const char *config_dir = getenv("CLAUDE_CONFIG_DIR");
    const char *base = (config_dir && config_dir[0] != '\0') ? config_dir : getenv("HOME");
    if (!base || !base[0]) {
        struct passwd *pw = getpwuid(getuid());
        if (pw && pw->pw_dir) {
            base = pw->pw_dir;
        }
    }
    if (base && base[0]) {
        char path[PATH_MAX];
        if (snprintf(path, sizeof(path), "%s/.claude.json", base) < (int)sizeof(path)) {
            size_t len = 0;
            char *raw = sl_read_file_bounded(path, 8 * 1024 * 1024, &len);
            if (raw) {
                SlTheme resolved = SL_THEME_PLAIN;
                bool matched = sl_scan_top_level_theme(raw, len, &resolved);
                free(raw);
                if (matched) {
                    return resolved;
                }
            }
        }
    }
    return sl_colorfgbg_is_light(getenv("COLORFGBG")) ? SL_THEME_LIGHT : SL_THEME_DARK;
}

static bool sl_append_colored(SlBuf *out, const char *text, SlRole role, SlTheme theme) {
    if (!text || !*text) {
        return true;
    }
    if (theme == SL_THEME_PLAIN) {
        return sl_buf_push_str(out, text);
    }
    return sl_buf_push_str(out, "\x1b[0;") && sl_buf_push_str(out, sl_theme_colors[theme][role]) &&
           sl_buf_push_char(out, 'm') && sl_buf_push_str(out, text) && sl_buf_push_str(out, "\x1b[0m");
}

/* ---- Base64 decoding (matching Node Buffer.from(str, 'base64')) ---- */
static int sl_b64_val(unsigned char c) {
    if (c >= 'A' && c <= 'Z') {
        return c - 'A';
    }
    if (c >= 'a' && c <= 'z') {
        return c - 'a' + 26;
    }
    if (c >= '0' && c <= '9') {
        return c - '0' + 52;
    }
    if (c == '+' || c == '-') {
        return 62;
    }
    if (c == '/' || c == '_') {
        return 63;
    }
    return -1;
}

static bool sl_base64_decode(const char *in, SlBuf *out) {
    uint32_t acc = 0;
    int bits = 0;
    for (const unsigned char *p = (const unsigned char *)in; *p; p++) {
        if (*p == '=') {
            break;
        }
        int v = sl_b64_val(*p);
        if (v < 0) {
            continue;
        }
        acc = (acc << 6) | (uint32_t)v;
        bits += 6;
        if (bits >= 8) {
            bits -= 8;
            if (!sl_buf_push_char(out, (char)((acc >> bits) & 0xFF))) {
                return false;
            }
        }
    }
    if (!out->data) {
        return sl_buf_reserve(out, 0);
    }
    return true;
}

/* ---- VT stripping + control replacement + trim + UTF-16 limit (matches terminalText) ---- */
static bool sl_is_vt_final(unsigned char c) {
    if ((c >= '0' && c <= '9') || (c >= 'A' && c <= 'P') || (c >= 'R' && c <= 'T') || c == 'Z' || c == 'c' ||
        (c >= 'f' && c <= 'n') || (c >= 'q' && c <= 'u') || c == 'y' || c == '=' || c == '>' || c == '<' ||
        c == '~') {
        return true;
    }
    return false;
}

static bool sl_strip_vt(const char *src, size_t len, SlBuf *out) {
    if (len == 0) {
        return out->data ? true : sl_buf_reserve(out, 0);
    }
    if (memchr(src, 0x1B, len) == NULL && memchr(src, 0xC2, len) == NULL) {
        return sl_buf_push_mem(out, src, len);
    }
    size_t i = 0;
    while (i < len) {
        size_t run_start = i;
        while (i < len) {
            unsigned char rc = (unsigned char)src[i];
            if (rc == 0x1B || rc == 0xC2) {
                break;
            }
            i++;
        }
        if (i > run_start) {
            if (!sl_buf_push_mem(out, src + run_start, i - run_start)) {
                return false;
            }
        }
        if (i >= len) {
            break;
        }
        unsigned char c = (unsigned char)src[i];
        /* Branch 1: OSC ESC ] ... (BEL | ESC \ | U+009C) */
        if (c == 0x1B && i + 1 < len && src[i + 1] == ']') {
            size_t q = i + 2;
            bool closed = false;
            while (q < len) {
                unsigned char qc = (unsigned char)src[q];
                if (qc == 0x07) {
                    q++;
                    closed = true;
                    break;
                }
                if (qc == 0x1B) {
                    if (q + 1 < len && src[q + 1] == '\\') {
                        q += 2;
                        closed = true;
                    }
                    break;
                }
                if (qc == 0xC2 && q + 1 < len && (unsigned char)src[q + 1] == 0x9C) {
                    q += 2;
                    closed = true;
                    break;
                }
                q++;
            }
            if (closed) {
                i = q;
                continue;
            }
        }
        /* Branch 2: ESC or U+009B CSI/short escape */
        size_t after_esc = 0;
        if (c == 0x1B) {
            after_esc = i + 1;
        } else if (c == 0xC2 && i + 1 < len && (unsigned char)src[i + 1] == 0x9B) {
            after_esc = i + 2;
        }
        if (after_esc > 0) {
            size_t q = after_esc;
            while (q < len) {
                char ch = src[q];
                if (ch == '[' || ch == ']' || ch == '(' || ch == ')' || ch == '#' || ch == ';' || ch == '?') {
                    q++;
                } else {
                    break;
                }
            }
            size_t num_start = q;
            int d = 0;
            while (d < 4 && q < len && src[q] >= '0' && src[q] <= '9') {
                q++;
                d++;
            }
            if (d > 0) {
                while (q < len && src[q] == ';') {
                    q++;
                    int d2 = 0;
                    while (d2 < 4 && q < len && src[q] >= '0' && src[q] <= '9') {
                        q++;
                        d2++;
                    }
                }
            }
            if (q < len && sl_is_vt_final((unsigned char)src[q])) {
                i = q + 1;
                continue;
            }
            if (q > num_start && src[q - 1] >= '0' && src[q - 1] <= '9') {
                i = q;
                continue;
            }
        }
        if (!sl_buf_push_char(out, (char)c)) {
            return false;
        }
        i++;
    }
    if (!out->data) {
        return sl_buf_reserve(out, 0);
    }
    return true;
}

static size_t sl_utf8_decode_one(const unsigned char *s, size_t avail, uint32_t *cp) {
    if (avail == 0) {
        *cp = 0;
        return 0;
    }
    unsigned char b0 = s[0];
    if (b0 < 0x80) {
        *cp = b0;
        return 1;
    }
    if ((b0 & 0xE0) == 0xC0 && avail >= 2 && (s[1] & 0xC0) == 0x80) {
        uint32_t v = ((uint32_t)(b0 & 0x1F) << 6) | (uint32_t)(s[1] & 0x3F);
        if (v >= 0x80) {
            *cp = v;
            return 2;
        }
    } else if ((b0 & 0xF0) == 0xE0 && avail >= 3 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80) {
        uint32_t v = ((uint32_t)(b0 & 0x0F) << 12) | ((uint32_t)(s[1] & 0x3F) << 6) | (uint32_t)(s[2] & 0x3F);
        if (v >= 0x800 && !(v >= 0xD800 && v <= 0xDFFF)) {
            *cp = v;
            return 3;
        }
    } else if ((b0 & 0xF8) == 0xF0 && avail >= 4 && (s[1] & 0xC0) == 0x80 && (s[2] & 0xC0) == 0x80 &&
               (s[3] & 0xC0) == 0x80) {
        uint32_t v = ((uint32_t)(b0 & 0x07) << 18) | ((uint32_t)(s[1] & 0x3F) << 12) |
                     ((uint32_t)(s[2] & 0x3F) << 6) | (uint32_t)(s[3] & 0x3F);
        if (v >= 0x10000 && v <= 0x10FFFF) {
            *cp = v;
            return 4;
        }
    }
    *cp = 0xFFFD;
    return 1;
}

static bool sl_is_js_whitespace(uint32_t cp) {
    if (cp == ' ' || cp == '\t' || cp == '\n' || cp == '\v' || cp == '\f' || cp == '\r' || cp == 0x00A0 ||
        cp == 0x1680 || cp == 0x2028 || cp == 0x2029 || cp == 0x202F || cp == 0x205F || cp == 0x3000 ||
        cp == 0xFEFF) {
        return true;
    }
    return cp >= 0x2000 && cp <= 0x200A;
}

static bool sl_is_replaced_control(uint32_t cp) {
    return cp <= 0x1F || (cp >= 0x7F && cp <= 0x9F) || (cp >= 0x2028 && cp <= 0x202E) ||
           (cp >= 0x2066 && cp <= 0x2069);
}

static bool sl_terminal_text(const char *src, size_t len, size_t limit, SlBuf *out) {
    out->len = 0;
    if (out->data) {
        out->data[0] = '\0';
    }
    if (!src || len == 0) {
        return sl_buf_reserve(out, 0);
    }
    SlBuf stripped = {0};
    if (!sl_strip_vt(src, len, &stripped)) {
        sl_buf_free(&stripped);
        return false;
    }
    /* Replace control / bidi chars with ASCII space, collect codepoints. */
    SlBuf cleaned = {0};
    size_t pos = 0;
    while (pos < stripped.len) {
        size_t run_start = pos;
        while (pos < stripped.len) {
            unsigned char b = (unsigned char)stripped.data[pos];
            if (b < 0x20 || b >= 0x7F) {
                break;
            }
            pos++;
        }
        if (pos > run_start) {
            if (!sl_buf_push_mem(&cleaned, stripped.data + run_start, pos - run_start)) {
                sl_buf_free(&stripped);
                sl_buf_free(&cleaned);
                return false;
            }
        }
        if (pos >= stripped.len) {
            break;
        }
        uint32_t cp = 0;
        size_t adv = sl_utf8_decode_one((const unsigned char *)stripped.data + pos, stripped.len - pos, &cp);
        pos += adv;
        if (sl_is_replaced_control(cp)) {
            if (!sl_buf_push_char(&cleaned, ' ')) {
                sl_buf_free(&stripped);
                sl_buf_free(&cleaned);
                return false;
            }
        } else {
            if (!sl_buf_push_utf8(&cleaned, cp)) {
                sl_buf_free(&stripped);
                sl_buf_free(&cleaned);
                return false;
            }
        }
    }
    sl_buf_free(&stripped);
    if (!cleaned.data || cleaned.len == 0) {
        sl_buf_free(&cleaned);
        return sl_buf_reserve(out, 0);
    }
    /* Trim leading JS whitespace. */
    size_t start = 0;
    while (start < cleaned.len) {
        uint32_t cp = 0;
        size_t adv = sl_utf8_decode_one((const unsigned char *)cleaned.data + start, cleaned.len - start, &cp);
        if (!sl_is_js_whitespace(cp)) {
            break;
        }
        start += adv;
    }
    /* Find last non-whitespace byte offset. */
    size_t end = start;
    size_t cur = start;
    while (cur < cleaned.len) {
        uint32_t cp = 0;
        size_t adv = sl_utf8_decode_one((const unsigned char *)cleaned.data + cur, cleaned.len - cur, &cp);
        cur += adv;
        if (!sl_is_js_whitespace(cp)) {
            end = cur;
        }
    }
    /* Copy up to `limit` UTF-16 code units. */
    size_t units = 0;
    cur = start;
    while (cur < end) {
        uint32_t cp = 0;
        size_t adv = sl_utf8_decode_one((const unsigned char *)cleaned.data + cur, end - cur, &cp);
        size_t u = cp > 0xFFFF ? 2 : 1;
        if (units + u > limit) {
            break;
        }
        if (!sl_buf_push_mem(out, cleaned.data + cur, adv)) {
            sl_buf_free(&cleaned);
            return false;
        }
        units += u;
        cur += adv;
    }
    sl_buf_free(&cleaned);
    return sl_buf_reserve(out, 0);
}

/* ---- Statusline formatting (exact parity with electron/statusline-format.ts) ---- */
static bool sl_percent(const SlJson *v, double *out) {
    if (!v || v->type != SL_JSON_NUMBER || !isfinite(v->u.number)) {
        return false;
    }
    double val = v->u.number;
    if (val < 0.0) {
        val = 0.0;
    } else if (val > 100.0) {
        val = 100.0;
    }
    *out = val;
    return true;
}

static bool sl_reset_timestamp(const SlJson *v, double *out_ms) {
    if (!v || v->type != SL_JSON_NUMBER || !isfinite(v->u.number)) {
        return false;
    }
    double ts = v->u.number * 1000.0;
    if (!isfinite(ts) || fabs(ts) > 8.64e15) {
        return false;
    }
    *out_ms = ts;
    return true;
}

static bool sl_format_reset_date(double ts_ms, char *buf, size_t cap) {
    static bool tz_initialized = false;
    if (!tz_initialized) {
        tzset();
        tz_initialized = true;
    }
    double truncated_ms = trunc(ts_ms);
    double sec_d = floor(truncated_ms / 1000.0);
    time_t sec = (time_t)sec_d;
    struct tm local_tm;
    if (!localtime_r(&sec, &local_tm)) {
        return false;
    }
    snprintf(buf, cap, "%d-%02d-%02d %02d:%02d", local_tm.tm_year + 1900, local_tm.tm_mon + 1, local_tm.tm_mday,
             local_tm.tm_hour, local_tm.tm_min);
    return true;
}

/* Keep in step with quotaReading in shared/usage-windows.ts, which the app uses for the same numbers. */
static void sl_format_left(bool has_val, double used, char *buf, size_t cap) {
    if (!has_val) {
        strlcpy(buf, "\xe2\x80\x94", cap);
        return;
    }
    double remaining = 100.0 - used;
    if (remaining > 0.0 && remaining < 1.0) {
        strlcpy(buf, "<1% left", cap);
        return;
    }
    /* toFixed rounds an exact half up, and only quarters can be one in binary. printf rounds it to even. */
    char digits[32];
    snprintf(digits, sizeof(digits), "%.1f", fmod(remaining * 4.0, 2.0) == 1.0 ? remaining + 0.01 : remaining);
    size_t len = strlen(digits);
    if (len > 2 && strcmp(digits + len - 2, ".0") == 0) {
        digits[len - 2] = '\0';
    }
    const char *near = remaining > 20.0 && strcmp(digits, "20") == 0 ? ">" : remaining < 100.0 && strcmp(digits, "100") == 0 ? "<" : "";
    snprintf(buf, cap, "%s%s%% left", near, digits);
}

static bool sl_append_quota(SlBuf *out, const SlJson *rate_limits, const char *key, const char *title, double now_ms,
                            SlTheme theme) {
    const SlJson *win = sl_json_get(rate_limits, key);
    double used = 0.0, reset_ms = 0.0;
    bool has_used = win && win->type == SL_JSON_OBJECT && sl_percent(sl_json_get(win, "used_percentage"), &used);
    bool has_reset = win && win->type == SL_JSON_OBJECT && sl_reset_timestamp(sl_json_get(win, "resets_at"), &reset_ms);
    bool expired = has_reset && reset_ms <= now_ms;
    bool has_remaining = !expired && has_used;
    char left_buf[32];
    sl_format_left(has_remaining, used, left_buf, sizeof(left_buf));
    char date_buf[64];
    if (expired || !has_reset || !sl_format_reset_date(reset_ms, date_buf, sizeof(date_buf))) {
        strlcpy(date_buf, "\xe2\x80\x94", sizeof(date_buf));
    }
    char segment[128];
    snprintf(segment, sizeof(segment), "%s %s (%s)", title, left_buf, date_buf);
    return sl_append_colored(out, segment, has_remaining ? SL_ROLE_LIMIT : SL_ROLE_MUTED, theme);
}

static bool sl_is_truthy(const SlJson *v) {
    if (!v) {
        return false;
    }
    switch (v->type) {
        case SL_JSON_NULL:
            return false;
        case SL_JSON_BOOL:
            return v->u.boolean;
        case SL_JSON_NUMBER:
            return v->u.number != 0.0 && !isnan(v->u.number);
        case SL_JSON_STRING:
            return v->u.string.len > 0;
        case SL_JSON_ARRAY:
        case SL_JSON_OBJECT:
            return true;
    }
    return false;
}

/* Leave the limits of this response for the app. Claude also redraws the line with the values it already
 * showed, so the same values keep the file and its time. */
static void sl_save_limits(const SlJson *rate_limits, const char *path) {
    static const char *const names[] = {"five_hour", "seven_day"};
    char text[256] = "{", saved[sizeof(text)], temporary[PATH_MAX];
    size_t len = 1;
    for (size_t i = 0; i < sizeof(names) / sizeof(names[0]); i++) {
        const SlJson *win = sl_json_get(rate_limits, names[i]);
        double used = 0.0, reset_ms = 0.0;
        if (!sl_percent(sl_json_get(win, "used_percentage"), &used) ||
            !sl_reset_timestamp(sl_json_get(win, "resets_at"), &reset_ms)) {
            continue;
        }
        len += (size_t)snprintf(text + len, sizeof(text) - len, "%s\"%s\":{\"used\":%.6g,\"resetsAt\":%.0f}",
                                len > 1 ? "," : "", names[i], used, reset_ms);
    }
    if (len == 1) {
        return;
    }
    text[len++] = '}';
    int fd = open(path, O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
    if (fd >= 0) {
        ssize_t n = read(fd, saved, sizeof(saved));
        close(fd);
        if (n == (ssize_t)len && memcmp(saved, text, len) == 0) {
            return;
        }
    }
    int size = snprintf(temporary, sizeof(temporary), "%s.%d", path, (int)getpid());
    if (size < 0 || (size_t)size >= sizeof(temporary)) {
        fprintf(stderr, "SwapDesk: limits file path is too long\n");
        return;
    }
    fd = open(temporary, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW | O_CLOEXEC, 0600);
    bool written = fd >= 0 && write(fd, text, len) == (ssize_t)len;
    if (!written || rename(temporary, path) != 0) {
        perror("SwapDesk: could not save limits");
        if (fd >= 0) {
            unlink(temporary);
        }
    }
    if (fd >= 0) {
        close(fd);
    }
}

static int run_statusline(const char *encoded_label, const char *limits_path) {
    /* Read up to 2 MiB from stdin. */
    const size_t max_stdin = 2 * 1024 * 1024;
    SlBuf stdin_buf = {0};
    char chunk[16384];
    while (stdin_buf.len < max_stdin) {
        size_t want = max_stdin - stdin_buf.len;
        if (want > sizeof(chunk)) {
            want = sizeof(chunk);
        }
        ssize_t n = read(STDIN_FILENO, chunk, want);
        if (n < 0) {
            if (errno == EINTR) {
                continue;
            }
            break;
        }
        if (n == 0) {
            break;
        }
        if (!sl_buf_push_mem(&stdin_buf, chunk, (size_t)n)) {
            break;
        }
    }
    /* Drain any remaining stdin beyond 2 MiB cleanly without blocking/storing. */
    SlJson *doc = NULL;
    if (stdin_buf.data && stdin_buf.len > 0) {
        doc = sl_json_parse(stdin_buf.data, stdin_buf.len);
        if (doc && doc->type != SL_JSON_OBJECT) {
            sl_json_free(doc);
            doc = NULL;
        }
    }
    sl_buf_free(&stdin_buf);

    SlBuf decoded_label = {0};
    if (encoded_label && encoded_label[0]) {
        sl_base64_decode(encoded_label, &decoded_label);
    }
    SlTheme theme = sl_resolve_theme();

    struct timespec ts;
    clock_gettime(CLOCK_REALTIME, &ts);
    double now_ms = (double)ts.tv_sec * 1000.0 + (double)(ts.tv_nsec / 1000000);

    /* Model & effort */
    SlBuf model = {0};
    const SlJson *model_obj = sl_json_get(doc, "model");
    const SlJson *display_name = sl_json_get(model_obj, "display_name");
    if (display_name && display_name->type == SL_JSON_STRING) {
        sl_terminal_text(display_name->u.string.ptr, display_name->u.string.len, 160, &model);
    }
    if (!model.len) {
        const SlJson *model_id = sl_json_get(model_obj, "id");
        if (model_id && model_id->type == SL_JSON_STRING) {
            sl_terminal_text(model_id->u.string.ptr, model_id->u.string.len, 160, &model);
        }
    }
    if (!model.len) {
        sl_buf_push_str(&model, "Claude");
    }

    SlBuf effort = {0};
    const SlJson *effort_obj = sl_json_get(doc, "effort");
    const SlJson *effort_level = sl_json_get(effort_obj, "level");
    if (effort_level && effort_level->type == SL_JSON_STRING) {
        sl_terminal_text(effort_level->u.string.ptr, effort_level->u.string.len, 12, &effort);
    }

    /* Context window */
    const SlJson *ctx_obj = sl_json_get(doc, "context_window");
    double used_ctx = 0.0, rem_ctx = 0.0;
    bool has_used_ctx = sl_percent(sl_json_get(ctx_obj, "used_percentage"), &used_ctx);
    bool has_rem_ctx = sl_percent(sl_json_get(ctx_obj, "remaining_percentage"), &rem_ctx);
    bool has_ctx = has_rem_ctx || has_used_ctx;
    double ctx_used = has_rem_ctx ? (100.0 - rem_ctx) : used_ctx;

    /* CWD: data.workspace?.current_dir ?? data.cwd */
    SlBuf cwd = {0};
    const SlJson *ws_obj = sl_json_get(doc, "workspace");
    const SlJson *cwd_val = sl_json_get(ws_obj, "current_dir");
    if (!cwd_val || cwd_val->type == SL_JSON_NULL) {
        cwd_val = sl_json_get(doc, "cwd");
    }
    if (cwd_val && cwd_val->type == SL_JSON_STRING) {
        sl_terminal_text(cwd_val->u.string.ptr, cwd_val->u.string.len, 160, &cwd);
    }

    /* Label */
    SlBuf label = {0};
    if (decoded_label.len > 0) {
        sl_terminal_text(decoded_label.data, decoded_label.len, 160, &label);
    }
    sl_buf_free(&decoded_label);

    /* Build output */
    SlBuf out = {0};
    SlBuf model_line = {0};
    sl_buf_push_mem(&model_line, model.data, model.len);
    if (effort.len > 0) {
        sl_buf_push_char(&model_line, ' ');
        sl_buf_push_mem(&model_line, effort.data, effort.len);
    }
    sl_append_colored(&out, model_line.data ? model_line.data : "", SL_ROLE_MODEL, theme);

    sl_append_colored(&out, " \xc2\xb7 ", SL_ROLE_MUTED, theme);
    char ctx_left[32], ctx_seg[64];
    sl_format_left(has_ctx, ctx_used, ctx_left, sizeof(ctx_left));
    snprintf(ctx_seg, sizeof(ctx_seg), "Context %s", ctx_left);
    sl_append_colored(&out, ctx_seg, has_ctx ? SL_ROLE_CONTEXT : SL_ROLE_MUTED, theme);

    if (cwd.len > 0) {
        sl_append_colored(&out, " \xc2\xb7 ", SL_ROLE_MUTED, theme);
        sl_append_colored(&out, cwd.data, SL_ROLE_PATH, theme);
    }
    if (label.len > 0) {
        sl_append_colored(&out, " \xc2\xb7 ", SL_ROLE_MUTED, theme);
        sl_append_colored(&out, label.data, SL_ROLE_ACCOUNT, theme);
    }

    sl_buf_push_char(&out, '\n');

    const SlJson *rate_limits = sl_json_get(doc, "rate_limits");
    sl_append_quota(&out, rate_limits, "five_hour", "5hr", now_ms, theme);
    sl_append_colored(&out, ", ", SL_ROLE_MUTED, theme);
    sl_append_quota(&out, rate_limits, "seven_day", "Weekly", now_ms, theme);
    if (sl_is_truthy(sl_json_get(rate_limits, "spend_limit"))) {
        sl_append_colored(&out, ", ", SL_ROLE_MUTED, theme);
        sl_append_quota(&out, rate_limits, "spend_limit", "Spend", now_ms, theme);
    }
    sl_buf_push_char(&out, '\n');

    if (out.data && out.len > 0) {
        size_t off = 0;
        while (off < out.len) {
            ssize_t w = write(STDOUT_FILENO, out.data + off, out.len - off);
            if (w <= 0) {
                if (w < 0 && errno == EINTR) {
                    continue;
                }
                break;
            }
            off += (size_t)w;
        }
    }
    if (limits_path) {
        sl_save_limits(rate_limits, limits_path);
    }

    sl_buf_free(&out);
    sl_buf_free(&model_line);
    sl_buf_free(&model);
    sl_buf_free(&effort);
    sl_buf_free(&cwd);
    sl_buf_free(&label);
    sl_json_free(doc);
    return 0;
}

#endif /* SWAPDESK_STATUSLINE_H */
