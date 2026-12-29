#define _POSIX_C_SOURCE 200809L
#include <assert.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

typedef int gboolean;
typedef int gint;
typedef int gint32;
typedef unsigned guint32;
typedef unsigned guint;
typedef int64_t gint64;
typedef char gchar;
typedef void *gpointer;
typedef long gssize;
typedef size_t gsize;

#define TRUE 1
#define FALSE 0

typedef struct {
  int unused;
} GDBusConnection;

typedef struct {
  char *message;
} GError;

typedef struct {
  int fd;
} GUnixFDList;

typedef struct {
  unsigned char *data;
  guint len;
} GByteArray;

typedef struct GVariant GVariant;
struct GVariant {
  char type[24];
  char *s[4];
  double n[4];
  GVariant *v[4];
  int nv;
  const char *k[8];
  GVariant *kv[8];
  int nk;
  char **list;
};

typedef struct {
  GVariant *v;
} GVariantBuilder;

typedef const char GVariantType;

#define G_VARIANT_TYPE(x) (x)
#define G_VARIANT_TYPE_VARDICT "a{sv}"
#define G_VARIANT_TYPE_STRING "s"
#define G_VARIANT_TYPE_UINT32 "u"
#define G_VARIANT_TYPE_STRING_ARRAY "as"
#define G_N_ELEMENTS(a) (sizeof(a) / sizeof((a)[0]))
#define G_DBUS_CALL_FLAGS_NONE 0
#define G_DBUS_SIGNAL_FLAGS_NONE 0
#define G_BUS_TYPE_SESSION 0

static gint64 fake_now_us;

static int fake_nanosleep(const struct timespec *req, struct timespec *rem) {
  (void)rem;
  fake_now_us += (gint64)req->tv_sec * 1000000 + req->tv_nsec / 1000;
  return 0;
}

#define nanosleep fake_nanosleep

static GVariant *vnew(const char *t) {
  GVariant *v = calloc(1, sizeof *v);
  snprintf(v->type, sizeof v->type, "%s", t);
  return v;
}

static char *g_strdup(const char *s) {
  if (!s)
    return NULL;
  size_t len = strlen(s) + 1;
  char *copy = malloc(len);
  memcpy(copy, s, len);
  return copy;
}

static void g_free(void *p) { free(p); }
static void g_error_free(GError *e) { free(e); }
static void g_variant_unref(GVariant *v) { (void)v; }
static void g_object_unref(void *p) { (void)p; }

static char **g_strdupv(char **l) {
  if (!l)
    return NULL;
  int n = 0;
  while (l[n])
    n++;
  char **o = calloc((size_t)n + 1, sizeof *o);
  for (int i = 0; i < n; i++)
    o[i] = g_strdup(l[i]);
  return o;
}

static void g_strfreev(char **l) {
  if (!l)
    return;
  for (int i = 0; l[i]; i++)
    free(l[i]);
  free(l);
}

static GVariant *g_variant_new(const char *f, ...) {
  GVariant *v = vnew(f);
  va_list a;
  va_start(a, f);
  int i = 0;
  if (!strcmp(f, "(a{sv})")) {
    v->v[0] = va_arg(a, GVariantBuilder *)->v;
    va_end(a);
    return v;
  }
  for (const char *p = f; *p; p++) {
    if (*p == 's' || *p == 'o')
      v->s[i++] = g_strdup(va_arg(a, char *));
    else if (*p == 'u' || *p == 'i' || *p == 'b' || *p == 'h')
      v->n[i++] = va_arg(a, int);
    else if (*p == 'd')
      v->n[i++] = va_arg(a, double);
    else if (*p == 'a') {
      v->v[i++] = va_arg(a, GVariantBuilder *)->v;
      while (*p && *p != '}')
        p++;
    }
  }
  va_end(a);
  return v;
}

static GVariant *g_variant_new_uint32(guint32 u) {
  GVariant *v = vnew("u");
  v->n[0] = u;
  return v;
}

static guint32 g_variant_get_uint32(GVariant *v) { return (guint32)v->n[0]; }

static GVariant *g_variant_new_strv(const gchar *const *s, gssize n) {
  GVariant *v = vnew("as");
  v->list = calloc((size_t)n + 1, sizeof(char *));
  for (gssize i = 0; i < n; i++)
    v->list[i] = g_strdup(s[i]);
  return v;
}

static char **g_variant_dup_strv(GVariant *v, gsize *n) {
  (void)n;
  return g_strdupv(v->list);
}

static gboolean g_variant_is_of_type(GVariant *v, const char *t) {
  return !strcmp(v->type, t);
}

static GVariant *g_variant_get_child_value(GVariant *v, gsize i) {
  return v->v[i];
}

static void g_variant_builder_init(GVariantBuilder *b, const char *t) {
  b->v = vnew(t);
}

static void g_variant_builder_add(GVariantBuilder *b, const char *f,
                                  const char *k, GVariant *v) {
  (void)f;
  b->v->k[b->v->nk] = k;
  b->v->kv[b->v->nk++] = v;
}

static GVariant *g_variant_lookup_value(GVariant *d, const char *k,
                                        const char *t) {
  (void)t;
  for (int i = 0; i < d->nk; i++)
    if (!strcmp(d->k[i], k))
      return d->kv[i];
  return NULL;
}

static gboolean g_variant_lookup(GVariant *d, const char *k, const char *f,
                                 ...) {
  GVariant *v = g_variant_lookup_value(d, k, NULL);
  if (!v)
    return FALSE;
  va_list a;
  va_start(a, f);
  if (*f == 'b')
    *va_arg(a, int *) = (int)v->n[0];
  va_end(a);
  return TRUE;
}

static void g_variant_get(GVariant *v, const char *f, ...) {
  va_list a;
  va_start(a, f);
  int i = 0;
  for (const char *p = f; *p; p++) {
    if (*p == '@' || *p == 'v') {
      *va_arg(a, GVariant **) = v->v[i++];
      break;
    }
    if (*p == 's' || *p == 'o')
      *va_arg(a, const char **) = v->s[i++];
    if (*p == 'u' || *p == 'h' || *p == 'i')
      *va_arg(a, int *) = (int)v->n[i++];
  }
  va_end(a);
}

static gint64 g_get_monotonic_time(void) { return fake_now_us; }

static GByteArray *g_byte_array_new(void) { return calloc(1, sizeof(GByteArray)); }

static void g_byte_array_append(GByteArray *b, const unsigned char *d, guint n) {
  b->data = realloc(b->data, (size_t)b->len + n);
  memcpy(b->data + b->len, d, n);
  b->len += n;
}

static unsigned char *g_byte_array_free(GByteArray *b, gboolean f) {
  unsigned char *d = b->data;
  free(b);
  if (f) {
    free(d);
    return NULL;
  }
  return d;
}

static int g_unix_fd_list_get(GUnixFDList *l, gint i, GError **e) {
  (void)i;
  (void)e;
  return l->fd;
}

static gboolean g_ascii_isalnum(gchar c) { return isalnum((unsigned char)c); }

static gboolean g_main_context_iteration(void *c, gboolean block);
static GDBusConnection *g_bus_get_sync(int t, void *c, GError **e);
static GVariant *g_dbus_connection_call_sync(GDBusConnection *b, const char *n,
                                             const char *p, const char *i,
                                             const char *m, GVariant *a,
                                             const char *t, int f, int ms,
                                             void *c, GError **e);
static GVariant *g_dbus_connection_call_with_unix_fd_list_sync(
    GDBusConnection *b, const char *n, const char *p, const char *i,
    const char *m, GVariant *a, const char *t, int f, int ms, void *c,
    GUnixFDList **l, void *o, GError **e);
static guint g_dbus_connection_signal_subscribe(GDBusConnection *b,
                                                const char *s, const char *i,
                                                const char *m, const char *o,
                                                const char *a, int f, void *cb,
                                                void *d, void *df);

static volatile sig_atomic_t stopping;

static uint32_t codepoint(const unsigned char **cursor) {
  const unsigned char *p = *cursor;
  uint32_t c = *p++;
  int rest = c < 0x80 ? 0 : c < 0xe0 ? 1 : c < 0xf0 ? 2 : 3;
  if (rest)
    c &= (1u << (6 - rest)) - 1;
  while (rest--)
    c = (c << 6) | (*p++ & 63);
  *cursor = p;
  return c;
}

#include "gnome.h"

enum target_mode {
  TARGET_TERMINAL,
  TARGET_TEXTBOX,
  TARGET_UNRESPONSIVE,
  TARGET_BAD_MIME_THEN_TEXTBOX,
  TARGET_OWNER_TAKEN_MID_PASTE
};

static enum target_mode mode;
static bool ctrl_held, shift_held, insert_held;
static int ctrl_shift_insert_count, shift_insert_count;
static bool session_owns_selection;
static char **offered_types;
static const char *user_clipboard_text;
static const char *primary_text;
static char typed[1024];
static char restored_read[1024];
static char bg_read[1024];
static bool capture_restore;
static bool capture_bg;
static int out_fd = -1;
static unsigned serial_seq;
static GVariant *signal_queue[64];
static int signal_kinds[64];
static int queue_head, queue_tail;
static gint64 offer_started_us = -1;
static struct {
  gint64 delay_us;
  const char *mime;
  bool fired;
} scheduled_bg[8];
static int scheduled_bg_count;
static bool bg_hint_aware;
static bool bg_saw_secret_hint;
static gint64 bg_hint_delay_us;
static bool bg_hint_checked;

static void enqueue_signal(int kind, GVariant *v) {
  assert(queue_tail < 64);
  signal_kinds[queue_tail] = kind;
  signal_queue[queue_tail++] = v;
}

static void schedule_bg_read(gint64 delay_ms, const char *mime) {
  assert(scheduled_bg_count < 8);
  scheduled_bg[scheduled_bg_count].delay_us = delay_ms * 1000;
  scheduled_bg[scheduled_bg_count].mime = mime;
  scheduled_bg[scheduled_bg_count].fired = false;
  scheduled_bg_count++;
}

static bool offer_has_type(const char *type) {
  if (!offered_types)
    return false;
  for (int i = 0; offered_types[i]; i++)
    if (!strcmp(offered_types[i], type))
      return true;
  return false;
}

static void emit_owner_changed(void) {
  GVariantBuilder b;
  g_variant_builder_init(&b, "a{sv}");
  GVariant *flag = vnew("b");
  flag->n[0] = session_owns_selection;
  g_variant_builder_add(&b, "{sv}", "session-is-owner", flag);
  if (!session_owns_selection && user_clipboard_text) {
    const char *types[] = {"text/plain;charset=utf-8"};
    g_variant_builder_add(&b, "{sv}", "mime-types", g_variant_new_strv(types, 1));
  }
  enqueue_signal(0, g_variant_new("(a{sv})", &b));
}

static void request_transfer(const char *mime) {
  enqueue_signal(1, g_variant_new("(su)", mime, ++serial_seq));
}

static void trigger_clipboard_paste(void) {
  if (session_owns_selection)
    request_transfer("text/plain;charset=utf-8");
  else if (user_clipboard_text)
    strcat(typed, user_clipboard_text);
}

static gboolean g_main_context_iteration(void *c, gboolean block) {
  (void)c;
  (void)block;
  if (bg_hint_aware && !bg_hint_checked && offer_started_us >= 0 &&
      session_owns_selection && fake_now_us - offer_started_us >= bg_hint_delay_us) {
    bg_hint_checked = true;
    if (offer_has_type("x-kde-passwordManagerHint"))
      enqueue_signal(2, g_variant_new("(su)", "x-kde-passwordManagerHint", ++serial_seq));
    else
      enqueue_signal(2, g_variant_new("(su)", "text/plain;charset=utf-8", ++serial_seq));
  }
  for (int i = 0; i < scheduled_bg_count; i++) {
    if (!scheduled_bg[i].fired && offer_started_us >= 0 && session_owns_selection &&
        fake_now_us - offer_started_us >= scheduled_bg[i].delay_us) {
      scheduled_bg[i].fired = true;
      enqueue_signal(2, g_variant_new("(su)", scheduled_bg[i].mime, ++serial_seq));
    }
  }
  if (queue_head == queue_tail)
    return FALSE;
  int idx = queue_head++;
  if (signal_kinds[idx] == 0)
    gnome_on_owner(NULL, "", "", "", "", signal_queue[idx], NULL);
  else {
    capture_bg = signal_kinds[idx] == 2;
    gnome_on_transfer(NULL, "", "", "", "", signal_queue[idx], NULL);
    capture_bg = false;
  }
  return TRUE;
}

static GDBusConnection *g_bus_get_sync(int t, void *c, GError **e) {
  (void)t;
  (void)c;
  (void)e;
  return NULL;
}

static guint g_dbus_connection_signal_subscribe(GDBusConnection *b,
                                                const char *s, const char *i,
                                                const char *m, const char *o,
                                                const char *a, int f, void *cb,
                                                void *d, void *df) {
  (void)b;
  (void)s;
  (void)i;
  (void)m;
  (void)o;
  (void)a;
  (void)f;
  (void)cb;
  (void)d;
  (void)df;
  return 1;
}

static GVariant *g_dbus_connection_call_sync(GDBusConnection *b, const char *n,
                                             const char *p, const char *i,
                                             const char *m, GVariant *a,
                                             const char *t, int f, int ms,
                                             void *c, GError **e) {
  (void)b;
  (void)n;
  (void)p;
  (void)i;
  (void)t;
  (void)f;
  (void)ms;
  (void)c;
  (void)e;
  if (!strcmp(m, "EnableClipboard"))
    emit_owner_changed();
  if (!strcmp(m, "SetSelection")) {
    session_owns_selection = true;
    offered_types = g_variant_lookup_value(a->v[0], "mime-types", NULL)->list;
    if (gnome_text_offer && offer_started_us < 0)
      offer_started_us = fake_now_us;
    emit_owner_changed();
  }
  if (!strcmp(m, "NotifyKeyboardKeysym") && a->n[1]) {
    char ch[2] = {(char)a->n[0], 0};
    strcat(typed, ch);
  }
  if (!strcmp(m, "NotifyKeyboardKeycode")) {
    int code = (int)a->n[0];
    int down = (int)a->n[1];
    if (code == 29)
      ctrl_held = down != 0;
    else if (code == 42)
      shift_held = down != 0;
    else if (code == 110) {
      insert_held = down != 0;
      if (down) {
        if (shift_held && ctrl_held)
          ctrl_shift_insert_count++;
        else if (shift_held)
          shift_insert_count++;

        if (mode == TARGET_TERMINAL) {
          if (shift_held && ctrl_held)
            trigger_clipboard_paste();
          else if (shift_held)
            strcat(typed, primary_text);
        } else if (mode == TARGET_TEXTBOX) {
          if (shift_held && !ctrl_held)
            trigger_clipboard_paste();
        } else if (mode == TARGET_BAD_MIME_THEN_TEXTBOX) {
          if (shift_held && ctrl_held)
            request_transfer("image/png");
          else if (shift_held && !ctrl_held)
            trigger_clipboard_paste();
        } else if (mode == TARGET_OWNER_TAKEN_MID_PASTE) {
          if (shift_held && ctrl_held) {
            session_owns_selection = false;
            user_clipboard_text = "copied-by-other-app";
            emit_owner_changed();
          } else if (shift_held) {
            trigger_clipboard_paste();
          }
        }
      }
    }
  }
  if (!strcmp(m, "SelectionWriteDone") && out_fd >= 0) {
    if (a->n[1]) {
      off_t size = lseek(out_fd, 0, SEEK_END);
      assert(size >= 0 && size < 1000);
      char buf[1001] = {0};
      ssize_t got = pread(out_fd, buf, (size_t)size, 0);
      assert(got == size);
      if (capture_bg) {
        strcat(bg_read, buf);
        if (!strcmp(buf, "secret"))
          bg_saw_secret_hint = true;
      } else {
        strcat(capture_restore ? restored_read : typed, buf);
      }
    }
    close(out_fd);
    out_fd = -1;
  }
  return vnew("()");
}

static GVariant *g_dbus_connection_call_with_unix_fd_list_sync(
    GDBusConnection *b, const char *n, const char *p, const char *i,
    const char *m, GVariant *a, const char *t, int f, int ms, void *c,
    GUnixFDList **l, void *o, GError **e) {
  (void)b;
  (void)n;
  (void)p;
  (void)i;
  (void)a;
  (void)t;
  (void)f;
  (void)ms;
  (void)c;
  (void)o;
  (void)e;
  char name[] = "/tmp/cindy-gnome-test-XXXXXX";
  int fd = mkstemp(name);
  assert(fd >= 0);
  unlink(name);
  *l = calloc(1, sizeof **l);
  if (!strcmp(m, "SelectionRead")) {
    ssize_t written = write(fd, user_clipboard_text, strlen(user_clipboard_text));
    assert(written == (ssize_t)strlen(user_clipboard_text));
    lseek(fd, 0, SEEK_SET);
    (*l)->fd = fd;
  } else {
    out_fd = fd;
    (*l)->fd = dup(fd);
  }
  return g_variant_new("(h)", 0);
}

static void reset_case(enum target_mode target) {
  for (int i = 0; i < gnome_saved_count; i++) {
    g_free(gnome_saved[i].type);
    g_free(gnome_saved[i].data);
  }
  gnome_saved_count = 0;
  g_strfreev(gnome_owner_types);
  gnome_owner_types = NULL;
  gnome_clipboard = false;
  gnome_session_owns = false;
  gnome_owner_generation = 0;
  gnome_text_offer = NULL;
  gnome_text_size = 0;
  gnome_transfers = 0;
  gnome_closed = 0;
  stopping = 0;

  static GDBusConnection fake_bus;
  gnome_bus = &fake_bus;
  gnome_session = "/session";

  mode = target;
  fake_now_us = 0;
  ctrl_held = shift_held = insert_held = false;
  ctrl_shift_insert_count = shift_insert_count = 0;
  session_owns_selection = false;
  offered_types = NULL;
  user_clipboard_text = "saved-clipboard";
  primary_text = "previous-selection";
  typed[0] = 0;
  restored_read[0] = 0;
  bg_read[0] = 0;
  capture_restore = false;
  capture_bg = false;
  offer_started_us = -1;
  scheduled_bg_count = 0;
  bg_hint_aware = false;
  bg_saw_secret_hint = false;
  bg_hint_delay_us = 0;
  bg_hint_checked = false;
  if (out_fd >= 0) {
    close(out_fd);
    out_fd = -1;
  }
  queue_head = queue_tail = 0;
}

static void assert_restored_clipboard(const char *expected) {
  assert(session_owns_selection);
  assert(offered_types != NULL);
  capture_restore = true;
  request_transfer("text/plain;charset=utf-8");
  gnome_pump(20);
  capture_restore = false;
  assert(!strcmp(restored_read, expected));
}

int main(void) {
  (void)gnome_open;
  (void)gnome_move;
  (void)gnome_button;
  (void)gnome_key;
  (void)gnome_scroll;
  (void)gnome_close;

  reset_case(TARGET_TERMINAL);
  assert(gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, "\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 0);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  reset_case(TARGET_TERMINAL);
  assert(gnome_text("ls"));
  assert(!strcmp(typed, "ls"));
  assert(!gnome_clipboard);
  assert(ctrl_shift_insert_count == 0 && shift_insert_count == 0);

  reset_case(TARGET_TEXTBOX);
  assert(gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, "\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 1);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  reset_case(TARGET_UNRESPONSIVE);
  assert(!gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, ""));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 1);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  reset_case(TARGET_BAD_MIME_THEN_TEXTBOX);
  assert(gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, "\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 1);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  reset_case(TARGET_OWNER_TAKEN_MID_PASTE);
  assert(!gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, ""));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 0);
  assert(!ctrl_held && !shift_held && !insert_held);

  reset_case(TARGET_TEXTBOX);
  schedule_bg_read(15, "text/plain;charset=utf-8");
  schedule_bg_read(35, "UTF8_STRING");
  assert(gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(!strcmp(typed, "\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 1);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  reset_case(TARGET_TEXTBOX);
  bg_hint_aware = true;
  bg_hint_delay_us = 80000;
  assert(gnome_text("\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(bg_saw_secret_hint);
  assert(!strcmp(typed, "\xe4\xbd\xa0\xe5\xa5\xbd"));
  assert(ctrl_shift_insert_count == 1 && shift_insert_count == 1);
  assert(!ctrl_held && !shift_held && !insert_held);
  assert_restored_clipboard("saved-clipboard");

  puts("PASS: GNOME paste uses Ctrl+Shift+Insert for terminals, falls back to Shift+Insert, rejects unread pastes and restores clipboard");
  return 0;
}
