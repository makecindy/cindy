/* KDE Plasma Wayland through the desktop portal's RemoteDesktop session. The
 * user approves it once on this computer; the restore token reopens it without
 * a dialog until that approval is revoked. One process owns the session: it
 * delivers pointer and keys, and its monitor streams feed the capture helper.
 * Text is pasted, because injected keysyms are swallowed by input methods.
 * No uinput, root service or input logging. */
#include "ext-data-control-v1.h"
#include "kde-output-order-v1.h"
#include <fcntl.h>
#include <gio/gio.h>

#define PORTAL_NAME "org.freedesktop.portal.Desktop"
#define PORTAL_PATH "/org/freedesktop/portal/desktop"
#define PORTAL_RD "org.freedesktop.portal.RemoteDesktop"
#define PORTAL_SC "org.freedesktop.portal.ScreenCast"
#define PORTAL_STORE "org.freedesktop.impl.portal.PermissionStore"
#define PORTAL_STREAMS 16
#define PORTAL_RESTORE_MS 5000
#define PORTAL_DIALOG_MS 180000
enum { PORTAL_DENIED = 4, PORTAL_UNAUTHORIZED = 5, PORTAL_USER_STOPPED = 6 };

static GDBusConnection *portal_bus;
static char *portal_session;
static volatile int portal_closed;
static struct portal_stream {
  guint32 node;
  guint64 serial;
  gint32 x, y, width, height;
} portal_streams[PORTAL_STREAMS];
static int portal_stream_count, portal_stream = -1;

static gint64 portal_ms(void) { return g_get_monotonic_time() / 1000; }
static GVariant *portal_call(const char *name, const char *path,
                             const char *iface, const char *method,
                             GVariant *args, const char *type) {
  return g_dbus_connection_call_sync(portal_bus, name, path, iface, method,
                                     args, type ? G_VARIANT_TYPE(type) : NULL,
                                     G_DBUS_CALL_FLAGS_NONE, 3000, NULL, NULL);
}
static guint32 portal_property(const char *iface, const char *property) {
  GVariant *reply = portal_call(PORTAL_NAME, PORTAL_PATH,
                                "org.freedesktop.DBus.Properties", "Get",
                                g_variant_new("(ss)", iface, property), "(v)");
  if (!reply)
    return 0;
  GVariant *value;
  g_variant_get(reply, "(v)", &value);
  guint32 number = g_variant_is_of_type(value, G_VARIANT_TYPE_UINT32)
                       ? g_variant_get_uint32(value)
                       : 0;
  g_variant_unref(value);
  g_variant_unref(reply);
  return number;
}

/* --- Session handshake --------------------------------------------------- */
struct portal_response {
  bool done;
  guint32 code;
  GVariant *results;
};
static void portal_on_response(GDBusConnection *connection, const gchar *sender,
                               const gchar *path, const gchar *iface,
                               const gchar *signal, GVariant *parameters,
                               gpointer data) {
  (void)connection, (void)sender, (void)path, (void)iface, (void)signal;
  struct portal_response *response = data;
  if (response->done || !g_variant_is_of_type(parameters, G_VARIANT_TYPE("(ua{sv})")))
    return;
  g_variant_get(parameters, "(u@a{sv})", &response->code, &response->results);
  response->done = true;
}
static void portal_on_closed(GDBusConnection *connection, const gchar *sender,
                             const gchar *path, const gchar *iface,
                             const gchar *signal, GVariant *parameters,
                             gpointer data) {
  (void)connection, (void)sender, (void)path, (void)iface, (void)signal;
  (void)parameters, (void)data;
  portal_closed = 1;
  stopping = 1;
}
static bool portal_parent_gone(void) {
  struct pollfd parent = {STDIN_FILENO, 0, 0};
  return stopping || (poll(&parent, 1, 0) > 0 && (parent.revents & (POLLHUP | POLLERR)));
}
/* `options` gains the request's handle token. A pending restore is always
 * awaited: the portal spends the token first and returns it with the answer,
 * so leaving early would lose the user's approval. */
static GVariant *portal_request(const char *iface, const char *method,
                                const char *session, const char *parent,
                                GVariantBuilder *options, int timeout_ms,
                                bool abandonable, guint32 *code) {
  static unsigned serial;
  char token[32];
  snprintf(token, sizeof(token), "cindy%u", ++serial);
  char *sender = g_strdup(g_dbus_connection_get_unique_name(portal_bus) + 1);
  for (char *p = sender; *p; p++)
    if (*p == '.')
      *p = '_';
  char *path = g_strdup_printf(PORTAL_PATH "/request/%s/%s", sender, token);
  g_free(sender);
  g_variant_builder_add(options, "{sv}", "handle_token", g_variant_new_string(token));
  struct portal_response response = {0};
  guint subscription = g_dbus_connection_signal_subscribe(
      portal_bus, PORTAL_NAME, "org.freedesktop.portal.Request", "Response",
      path, NULL, G_DBUS_SIGNAL_FLAGS_NONE, portal_on_response, &response, NULL);
  GVariant *args = !session ? g_variant_new("(a{sv})", options)
                   : parent ? g_variant_new("(osa{sv})", session, parent, options)
                            : g_variant_new("(oa{sv})", session, options);
  GVariant *reply = portal_call(PORTAL_NAME, PORTAL_PATH, iface, method, args, "(o)");
  *code = 2;
  if (reply) {
    g_variant_unref(reply);
    gint64 until = portal_ms() + timeout_ms;
    while (!response.done && !portal_closed && portal_ms() < until &&
           !(abandonable && portal_parent_gone())) {
      while (g_main_context_iteration(NULL, FALSE))
        ;
      g_usleep(5000);
    }
    if (!response.done) {
      /* Takes an unanswered dialog off the user's screen. */
      reply = portal_call(PORTAL_NAME, path, "org.freedesktop.portal.Request",
                          "Close", NULL, NULL);
      if (reply)
        g_variant_unref(reply);
    }
  }
  g_dbus_connection_signal_unsubscribe(portal_bus, subscription);
  g_free(path);
  if (!response.done)
    return NULL;
  *code = response.code;
  if (response.code) {
    g_variant_unref(response.results);
    return NULL;
  }
  return response.results;
}
/* Read-only lookup: a revoked approval must not surprise the user with a
 * dialog while they are away from this computer. */
static bool portal_token_valid(const char *token, const char *app) {
  GVariant *reply =
      portal_call(PORTAL_STORE, "/org/freedesktop/impl/portal/PermissionStore",
                  PORTAL_STORE, "Lookup",
                  g_variant_new("(ss)", "remote-desktop", token), "(a{sas}v)");
  if (!reply)
    return false;
  GVariant *permissions = g_variant_get_child_value(reply, 0);
  char **values = NULL;
  bool valid = g_variant_lookup(permissions, app, "^as", &values) && values[0] &&
               !strcmp(values[0], "yes");
  g_strfreev(values);
  g_variant_unref(permissions);
  g_variant_unref(reply);
  return valid;
}
static void portal_read_streams(GVariant *results) {
  GVariant *streams = g_variant_lookup_value(results, "streams", G_VARIANT_TYPE("a(ua{sv})"));
  if (!streams)
    return;
  for (gsize i = 0; i < g_variant_n_children(streams) && portal_stream_count < PORTAL_STREAMS; i++) {
    GVariant *properties;
    struct portal_stream stream = {0};
    g_variant_get_child(streams, i, "(u@a{sv})", &stream.node, &properties);
    g_variant_lookup(properties, "pipewire-serial", "t", &stream.serial);
    if (g_variant_lookup(properties, "position", "(ii)", &stream.x, &stream.y) &&
        g_variant_lookup(properties, "size", "(ii)", &stream.width, &stream.height) &&
        stream.width > 0 && stream.height > 0)
      portal_streams[portal_stream_count++] = stream;
    g_variant_unref(properties);
  }
  g_variant_unref(streams);
}
static void portal_report(const char *token) {
  json_object *report = json_object_new_object(), *streams = json_object_new_array();
  json_object_object_add(report, "token", json_object_new_string(token));
  for (int i = 0; i < portal_stream_count; i++) {
    json_object *stream = json_object_new_object();
    json_object_object_add(stream, "node", json_object_new_int64(portal_streams[i].node));
    char serial[24];
    snprintf(serial, sizeof(serial), "%" G_GUINT64_FORMAT, portal_streams[i].serial);
    json_object_object_add(stream, "serial", json_object_new_string(serial));
    json_object_object_add(stream, "x", json_object_new_int(portal_streams[i].x));
    json_object_object_add(stream, "y", json_object_new_int(portal_streams[i].y));
    json_object_object_add(stream, "width", json_object_new_int(portal_streams[i].width));
    json_object_object_add(stream, "height", json_object_new_int(portal_streams[i].height));
    json_object_array_add(streams, stream);
  }
  json_object_object_add(report, "streams", streams);
  puts(json_object_to_json_string_ext(report, JSON_C_TO_STRING_PLAIN));
  fflush(stdout);
  json_object_put(report);
}
static json_object *portal_read_config(void) {
  char line[4096];
  size_t used = 0;
  gint64 until = portal_ms() + 3000;
  while (used < sizeof(line) - 1 && portal_ms() < until) {
    struct pollfd input = {STDIN_FILENO, POLLIN, 0};
    if (poll(&input, 1, 100) <= 0)
      continue;
    if (read(STDIN_FILENO, line + used, 1) != 1)
      return NULL;
    if (line[used] == '\n') {
      line[used] = 0;
      return json_tokener_parse(line);
    }
    used++;
  }
  return NULL;
}
static int portal_start(const char *app, const char *token, bool interactive) {
  guint32 code;
  GVariantBuilder options;
  bool restorable = token && *token && portal_token_valid(token, app);
  if (!restorable && !interactive)
    return PORTAL_UNAUTHORIZED;
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&options, "{sv}", "session_handle_token",
                        g_variant_new_string("cindy_remote_desktop"));
  GVariant *results = portal_request(PORTAL_RD, "CreateSession", NULL, NULL,
                                     &options, 3000, true, &code);
  if (!results)
    return 2;
  g_variant_lookup(results, "session_handle", "s", &portal_session);
  g_variant_unref(results);
  if (!portal_session || !g_variant_is_object_path(portal_session))
    return 2;
  g_dbus_connection_signal_subscribe(
      portal_bus, PORTAL_NAME, "org.freedesktop.portal.Session", "Closed",
      portal_session, NULL, G_DBUS_SIGNAL_FLAGS_NONE, portal_on_closed, NULL, NULL);
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(1));
  g_variant_builder_add(&options, "{sv}", "multiple", g_variant_new_boolean(TRUE));
  g_variant_builder_add(&options, "{sv}", "cursor_mode", g_variant_new_uint32(4));
  results = portal_request(PORTAL_SC, "SelectSources", portal_session, NULL,
                           &options, 3000, true, &code);
  if (!results)
    return 2;
  g_variant_unref(results);
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  g_variant_builder_add(&options, "{sv}", "types", g_variant_new_uint32(3));
  g_variant_builder_add(&options, "{sv}", "persist_mode", g_variant_new_uint32(2));
  if (restorable)
    g_variant_builder_add(&options, "{sv}", "restore_token", g_variant_new_string(token));
  results = portal_request(PORTAL_RD, "SelectDevices", portal_session, NULL,
                           &options, 3000, !restorable, &code);
  if (!results)
    return 2;
  g_variant_unref(results);
  g_variant_builder_init(&options, G_VARIANT_TYPE("a{sv}"));
  results = portal_request(PORTAL_RD, "Start", portal_session, "", &options,
                           interactive ? PORTAL_DIALOG_MS : PORTAL_RESTORE_MS,
                           interactive, &code);
  if (!results)
    return restorable && !portal_token_valid(token, app) ? PORTAL_UNAUTHORIZED
           : code == 1                                   ? PORTAL_DENIED
                                                         : 2;
  guint32 devices = 0;
  const char *restored = "";
  g_variant_lookup(results, "devices", "u", &devices);
  g_variant_lookup(results, "restore_token", "&s", &restored);
  portal_read_streams(results);
  bool complete = (devices & 3) == 3 && portal_stream_count;
  if (complete)
    portal_report(restored);
  g_variant_unref(results);
  return complete ? 0 : PORTAL_DENIED;
}

/* --- Clipboard ------------------------------------------------------------ */
#define PORTAL_TYPES 32
#define PORTAL_SAVED_BYTES (32 << 20)
#define PORTAL_SAVE_MS 2000
#define PORTAL_IDLE_RESTORE_MS 800
#define PORTAL_SECRET_TYPE "x-kde-passwordManagerHint"
static const char *const portal_text_types[] = {
    "text/plain;charset=utf-8", "text/plain", "UTF8_STRING", "STRING", "TEXT"};
struct portal_offer {
  struct ext_data_control_offer_v1 *proxy;
  char *types[PORTAL_TYPES];
  int count;
};
/* The regular clipboard, and the primary selection terminals paste from. */
static struct portal_selection {
  struct portal_offer *offer;
  struct ext_data_control_source_v1 *source; /* ours while it is the owner */
  bool holds_text;
  struct {
    char *type;
    unsigned char *data;
    size_t size;
  } saved[PORTAL_TYPES];
  int saved_count;
} portal_selections[2];
static struct ext_data_control_manager_v1 *portal_data_manager;
static struct ext_data_control_device_v1 *portal_data_device;
static struct portal_offer *portal_new_offer;
static char *portal_text_data;
static unsigned portal_text_reads;
static gint64 portal_restore_at;

static void portal_free_offer(struct portal_offer *offer) {
  if (!offer)
    return;
  ext_data_control_offer_v1_destroy(offer->proxy);
  for (int i = 0; i < offer->count; i++)
    free(offer->types[i]);
  free(offer);
}
static void portal_on_offer_type(void *data, struct ext_data_control_offer_v1 *proxy,
                                 const char *type) {
  (void)proxy;
  struct portal_offer *offer = data;
  if (offer->count < PORTAL_TYPES)
    offer->types[offer->count++] = strdup(type);
}
static const struct ext_data_control_offer_v1_listener portal_offer_listener = {
    portal_on_offer_type};
static void portal_on_offer(void *data, struct ext_data_control_device_v1 *device,
                            struct ext_data_control_offer_v1 *proxy) {
  (void)data, (void)device;
  portal_free_offer(portal_new_offer);
  portal_new_offer = calloc(1, sizeof(*portal_new_offer));
  if (!portal_new_offer)
    abort();
  portal_new_offer->proxy = proxy;
  ext_data_control_offer_v1_add_listener(proxy, &portal_offer_listener, portal_new_offer);
}
static void portal_take_offer(struct portal_selection *selection,
                              struct ext_data_control_offer_v1 *proxy) {
  portal_free_offer(selection->offer);
  selection->offer = NULL;
  if (proxy && portal_new_offer && portal_new_offer->proxy == proxy) {
    selection->offer = portal_new_offer;
    portal_new_offer = NULL;
  }
}
static void portal_on_clipboard(void *data, struct ext_data_control_device_v1 *device,
                                struct ext_data_control_offer_v1 *proxy) {
  (void)data, (void)device;
  portal_take_offer(&portal_selections[0], proxy);
}
static void portal_on_primary(void *data, struct ext_data_control_device_v1 *device,
                              struct ext_data_control_offer_v1 *proxy) {
  (void)data, (void)device;
  portal_take_offer(&portal_selections[1], proxy);
}
static void portal_on_device_finished(void *data, struct ext_data_control_device_v1 *device) {
  (void)data, (void)device;
  stopping = 1;
}
static const struct ext_data_control_device_v1_listener portal_device_listener = {
    .data_offer = portal_on_offer,
    .selection = portal_on_clipboard,
    .finished = portal_on_device_finished,
    .primary_selection = portal_on_primary};

static bool portal_wait_fd(int fd, short events, gint64 until) {
  gint64 left = until - portal_ms();
  struct pollfd wait = {fd, events, 0};
  return left > 0 && poll(&wait, 1, (int)left) > 0;
}
static void portal_on_send(void *data, struct ext_data_control_source_v1 *source,
                           const char *type, int32_t fd) {
  struct portal_selection *selection = data;
  const unsigned char *bytes = NULL;
  size_t size = 0;
  bool text = false;
  if (source == selection->source && selection->holds_text) {
    if (!strcmp(type, PORTAL_SECRET_TYPE)) {
      bytes = (const unsigned char *)"secret";
      size = 6;
    } else {
      bytes = (const unsigned char *)portal_text_data;
      size = strlen(portal_text_data);
      text = true;
    }
  } else if (source == selection->source)
    for (int i = 0; i < selection->saved_count; i++)
      if (!strcmp(type, selection->saved[i].type)) {
        bytes = selection->saved[i].data;
        size = selection->saved[i].size;
      }
  /* A reader that stalls must not freeze input with it. */
  fcntl(fd, F_SETFL, fcntl(fd, F_GETFL) | O_NONBLOCK);
  gint64 until = portal_ms() + 2000;
  size_t sent = 0;
  while (sent < size) {
    ssize_t n = write(fd, bytes + sent, size - sent);
    if (n > 0)
      sent += (size_t)n;
    else if (errno != EINTR &&
             (errno != EAGAIN || !portal_wait_fd(fd, POLLOUT, until)))
      break;
  }
  close(fd);
  if (text && sent == size)
    portal_text_reads++;
}
static void portal_on_cancelled(void *data, struct ext_data_control_source_v1 *source) {
  struct portal_selection *selection = data;
  /* Someone else owns the selection now, so there is nothing to put back. */
  if (source == selection->source) {
    selection->source = NULL;
    selection->holds_text = false;
  }
  ext_data_control_source_v1_destroy(source);
}
static const struct ext_data_control_source_v1_listener portal_source_listener = {
    portal_on_send, portal_on_cancelled};

static bool portal_pump(int milliseconds) {
  gint64 until = portal_ms() + milliseconds;
  do {
    if (wl_display_dispatch_pending(display) < 0 || wl_display_flush(display) < 0)
      return false;
    if (portal_wait_fd(wl_display_get_fd(display), POLLIN, until) &&
        wl_display_dispatch(display) < 0)
      return false;
  } while (!stopping && portal_ms() < until);
  return true;
}
static void portal_forget_saved(struct portal_selection *selection) {
  for (int i = 0; i < selection->saved_count; i++) {
    free(selection->saved[i].type);
    free(selection->saved[i].data);
  }
  selection->saved_count = 0;
}
static bool portal_receive(struct portal_offer *offer, const char *type, size_t limit,
                           gint64 until, unsigned char **data, size_t *size) {
  int fds[2];
  if (pipe2(fds, O_CLOEXEC | O_NONBLOCK))
    return false;
  fcntl(fds[1], F_SETFL, 0);
  ext_data_control_offer_v1_receive(offer->proxy, type, fds[1]);
  bool complete = wl_display_flush(display) >= 0;
  close(fds[1]);
  size_t capacity = 65536, used = 0;
  unsigned char *bytes = complete ? malloc(capacity) : NULL;
  complete = false;
  while (bytes) {
    if (used == capacity) {
      unsigned char *grown = capacity < limit ? realloc(bytes, capacity * 2) : NULL;
      if (!grown)
        break;
      bytes = grown;
      capacity *= 2;
    }
    ssize_t n = read(fds[0], bytes + used, capacity - used);
    if (n > 0)
      used += (size_t)n;
    else if (!n) {
      complete = used <= limit;
      break;
    } else if (errno != EINTR &&
               (errno != EAGAIN || !portal_wait_fd(fds[0], POLLIN, until)))
      break;
  }
  close(fds[0]);
  if (!complete) {
    free(bytes);
    return false;
  }
  *data = bytes;
  *size = used;
  return true;
}
/* Content first: applications offer one image in a dozen encodings, and the
 * lossless one is enough to put the picture back. */
static int portal_type_rank(const char *type, bool has_png) {
  if (!strcmp(type, PORTAL_SECRET_TYPE))
    return 0;
  if (!strcmp(type, "text/uri-list"))
    return 1;
  if (!strcmp(type, "image/png"))
    return 2;
  if (!strncmp(type, "text/plain", 10))
    return 3;
  if (!strcmp(type, "TARGETS") || !strcmp(type, "MULTIPLE") ||
      !strcmp(type, "TIMESTAMP") || !strcmp(type, "SAVE_TARGETS") ||
      (has_png && (!strncmp(type, "image/", 6) || !strcmp(type, "application/x-qt-image"))))
    return -1;
  return 4;
}
static void portal_save(struct portal_selection *selection, gint64 until) {
  portal_forget_saved(selection);
  struct portal_offer *offer = selection->offer;
  if (!offer)
    return;
  bool has_png = false;
  size_t total = 0;
  for (int i = 0; i < offer->count; i++)
    has_png |= !strcmp(offer->types[i], "image/png");
  for (int rank = 0; rank <= 4; rank++)
    for (int i = 0; i < offer->count; i++) {
      unsigned char *data;
      size_t size;
      if (portal_type_rank(offer->types[i], has_png) != rank ||
          !portal_receive(offer, offer->types[i], PORTAL_SAVED_BYTES - total, until,
                          &data, &size))
        continue;
      selection->saved[selection->saved_count].type = strdup(offer->types[i]);
      selection->saved[selection->saved_count].data = data;
      selection->saved[selection->saved_count++].size = size;
      total += size;
    }
}
static void portal_own(int index, bool text) {
  struct portal_selection *selection = &portal_selections[index];
  struct ext_data_control_source_v1 *source = NULL;
  if (text || selection->saved_count) {
    source = ext_data_control_manager_v1_create_data_source(portal_data_manager);
    ext_data_control_source_v1_add_listener(source, &portal_source_listener, selection);
    if (text) {
      for (size_t i = 0; i < G_N_ELEMENTS(portal_text_types); i++)
        ext_data_control_source_v1_offer(source, portal_text_types[i]);
      ext_data_control_source_v1_offer(source, PORTAL_SECRET_TYPE);
    } else
      for (int i = 0; i < selection->saved_count; i++)
        ext_data_control_source_v1_offer(source, selection->saved[i].type);
  }
  selection->source = source;
  selection->holds_text = text;
  if (index)
    ext_data_control_device_v1_set_primary_selection(portal_data_device, source);
  else
    ext_data_control_device_v1_set_selection(portal_data_device, source);
}
static void portal_restore_clipboard(void) {
  portal_restore_at = 0;
  if (!portal_data_device || wl_display_roundtrip(display) < 0)
    return;
  for (int i = 0; i < 2; i++)
    if (portal_selections[i].holds_text)
      portal_own(i, false);
  if (portal_text_data) {
    explicit_bzero(portal_text_data, strlen(portal_text_data));
    free(portal_text_data);
    portal_text_data = NULL;
  }
  wl_display_roundtrip(display);
}
/* A Wayland selection dies with its owner. If the user's own content is back
 * in place, a detached process keeps offering it until they copy again. */
static void portal_leave_clipboard(void) {
  portal_restore_clipboard();
  if ((!portal_selections[0].source && !portal_selections[1].source) || fork())
    return;
  signal(SIGTERM, SIG_DFL);
  signal(SIGINT, SIG_DFL);
  alarm(0);
  stopping = 0;
  setsid();
  int null = open("/dev/null", O_RDWR), wayland = wl_display_get_fd(display);
  for (int fd = 0; fd < 3; fd++)
    dup2(null, fd);
  for (int fd = 3; fd < 1024; fd++)
    if (fd != wayland)
      close(fd);
  while ((portal_selections[0].source || portal_selections[1].source) && !stopping &&
         wl_display_dispatch(display) >= 0)
    ;
  _exit(0);
}

/* --- Input ---------------------------------------------------------------- */
static bool portal_notify(const char *method, GVariant *args) {
  GVariant *reply = portal_closed ? NULL
                                  : portal_call(PORTAL_NAME, PORTAL_PATH, PORTAL_RD,
                                                method, args, NULL);
  if (!reply)
    return false;
  g_variant_unref(reply);
  return true;
}
static bool portal_select(guint32 node) {
  for (int i = 0; i < portal_stream_count; i++)
    if (portal_streams[i].node == node) {
      portal_stream = i;
      return true;
    }
  return false;
}
static bool portal_move(double x, double y) {
  if (portal_stream < 0)
    return false;
  return portal_notify("NotifyPointerMotionAbsolute",
                       g_variant_new("(oa{sv}udd)", portal_session, NULL,
                                     portal_streams[portal_stream].node,
                                     x * (portal_streams[portal_stream].width - 1),
                                     y * (portal_streams[portal_stream].height - 1)));
}
static bool portal_button(uint32_t code, bool down) {
  return portal_notify("NotifyPointerButton",
                       g_variant_new("(oa{sv}iu)", portal_session, NULL,
                                     (gint32)code, (guint32)down));
}
static bool portal_key(uint32_t code, bool down) {
  return portal_notify("NotifyKeyboardKeycode",
                       g_variant_new("(oa{sv}iu)", portal_session, NULL,
                                     (gint32)code, (guint32)down));
}
/* KDE's portal reverses the vertical axis and takes plain pixels. */
static bool portal_scroll(double dx, double dy) {
  return portal_notify("NotifyPointerAxis",
                       g_variant_new("(oa{sv}dd)", portal_session, NULL, dx, -dy));
}
static bool portal_tap(uint32_t code) {
  return portal_key(code, true) && portal_key(code, false);
}
static bool portal_text(const char *text) {
  if (!strcmp(text, "\n") || !strcmp(text, "\r"))
    return portal_tap(KEY_ENTER);
  if (!strcmp(text, "\t"))
    return portal_tap(KEY_TAB);
  alarm(6);
  if (wl_display_roundtrip(display) < 0)
    return false;
  gint64 until = portal_ms() + PORTAL_SAVE_MS;
  for (int i = 0; i < 2; i++)
    if (!portal_selections[i].source)
      portal_save(&portal_selections[i], until);
  char *copy = strdup(text);
  if (!copy || stopping || wl_display_roundtrip(display) < 0)
    return false;
  if (portal_text_data) {
    explicit_bzero(portal_text_data, strlen(portal_text_data));
    free(portal_text_data);
  }
  portal_text_data = copy;
  portal_own(0, true);
  portal_own(1, true);
  portal_restore_at = portal_ms() + PORTAL_IDLE_RESTORE_MS;
  if (wl_display_roundtrip(display) < 0)
    return false;
  /* Let clipboard watchers look first, so their reads are not our paste. */
  for (unsigned seen = portal_text_reads - 1, waited = 0; seen != portal_text_reads && waited < 5; waited++) {
    seen = portal_text_reads;
    if (!portal_pump(20))
      return false;
  }
  unsigned before = portal_text_reads;
  bool pressed = portal_key(KEY_LEFTSHIFT, true) && portal_tap(KEY_INSERT);
  if (!portal_key(KEY_LEFTSHIFT, false) || !pressed)
    return false;
  for (gint64 waiting = portal_ms() + 1500; portal_text_reads == before &&
                                            portal_ms() < waiting && !stopping;)
    if (!portal_pump(5))
      return false;
  /* Some applications read more than once before they insert. */
  for (unsigned seen = before; seen != portal_text_reads && !stopping;) {
    seen = portal_text_reads;
    if (!portal_pump(30))
      return false;
  }
  portal_restore_at = portal_ms() + PORTAL_IDLE_RESTORE_MS;
  return true;
}
static void portal_tick(void) {
  while (g_main_context_iteration(NULL, FALSE))
    ;
  if (portal_restore_at && portal_ms() >= portal_restore_at)
    portal_restore_clipboard();
}

/* --- Monitors and lifecycle ----------------------------------------------- */
static struct portal_output {
  struct wl_output *proxy;
  char *name, *label;
  int x, y, width, height, transform, order;
} portal_outputs[PORTAL_STREAMS];
static int portal_output_count, portal_order_count;
static void portal_on_geometry(void *data, struct wl_output *proxy, int32_t x, int32_t y,
                               int32_t physical_width, int32_t physical_height,
                               int32_t subpixel, const char *make, const char *model,
                               int32_t transform) {
  (void)proxy, (void)physical_width, (void)physical_height, (void)subpixel;
  (void)make;
  struct portal_output *output = data;
  output->x = x;
  output->y = y;
  output->transform = transform;
  free(output->label);
  output->label = strdup(model);
}
static void portal_on_mode(void *data, struct wl_output *proxy, uint32_t flags,
                           int32_t width, int32_t height, int32_t refresh) {
  (void)proxy, (void)refresh;
  struct portal_output *output = data;
  if (!(flags & WL_OUTPUT_MODE_CURRENT))
    return;
  output->width = width;
  output->height = height;
}
static void portal_on_output_done(void *data, struct wl_output *proxy) {
  (void)data, (void)proxy;
}
static void portal_on_scale(void *data, struct wl_output *proxy, int32_t factor) {
  (void)data, (void)proxy, (void)factor;
}
static void portal_on_name(void *data, struct wl_output *proxy, const char *name) {
  (void)proxy;
  free(((struct portal_output *)data)->name);
  ((struct portal_output *)data)->name = strdup(name);
}
static void portal_on_description(void *data, struct wl_output *proxy, const char *text) {
  (void)data, (void)proxy, (void)text;
}
static const struct wl_output_listener portal_output_listener = {
    portal_on_geometry, portal_on_mode, portal_on_output_done,
    portal_on_scale,    portal_on_name, portal_on_description};
static void portal_on_order(void *data, struct kde_output_order_v1 *order, const char *name) {
  (void)data, (void)order;
  portal_order_count++;
  for (int i = 0; i < portal_output_count; i++)
    if (portal_outputs[i].name && !strcmp(portal_outputs[i].name, name))
      portal_outputs[i].order = portal_order_count;
}
static void portal_on_order_done(void *data, struct kde_output_order_v1 *order) {
  (void)data, (void)order;
}
static const struct kde_output_order_v1_listener portal_order_listener = {
    portal_on_order, portal_on_order_done};
static uint32_t portal_order_name;
static void portal_global(void *data, struct wl_registry *registry, uint32_t name,
                          const char *interface, uint32_t version) {
  bool monitors = *(bool *)data;
  if (monitors && !strcmp(interface, "wl_output") && version >= 4 &&
      portal_output_count < PORTAL_STREAMS) {
    struct portal_output *output = &portal_outputs[portal_output_count++];
    output->proxy = wl_registry_bind(registry, name, &wl_output_interface, 4);
    wl_output_add_listener(output->proxy, &portal_output_listener, output);
  }
  if (monitors && !strcmp(interface, "kde_output_order_v1"))
    portal_order_name = name;
  if (!monitors && !seat && !strcmp(interface, "wl_seat"))
    seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
  if (!monitors && !strcmp(interface, "ext_data_control_manager_v1"))
    portal_data_manager =
        wl_registry_bind(registry, name, &ext_data_control_manager_v1_interface, 1);
}
static const struct wl_registry_listener portal_registry_listener = {portal_global, removed};
static struct wl_registry *portal_connect(bool *monitors) {
  display = wl_display_connect(NULL);
  if (!display)
    return NULL;
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &portal_registry_listener, monitors);
  return wl_display_roundtrip(display) < 0 ? NULL : registry;
}
static int portal_monitors(void) {
  bool monitors = true;
  struct wl_registry *registry = portal_connect(&monitors);
  if (!registry || wl_display_roundtrip(display) < 0)
    return 2;
  if (portal_order_name) {
    struct kde_output_order_v1 *order =
        wl_registry_bind(registry, portal_order_name, &kde_output_order_v1_interface, 1);
    kde_output_order_v1_add_listener(order, &portal_order_listener, NULL);
    if (wl_display_roundtrip(display) < 0)
      return 2;
  }
  json_object *list = json_object_new_array();
  for (int i = 0; i < portal_output_count; i++) {
    struct portal_output *output = &portal_outputs[i];
    if (!output->name)
      continue;
    bool sideways = output->transform & 1;
    json_object *item = json_object_new_object();
    json_object_object_add(item, "id", json_object_new_string(output->name));
    json_object_object_add(item, "name", json_object_new_string(output->label ? output->label : ""));
    json_object_object_add(item, "x", json_object_new_int(output->x));
    json_object_object_add(item, "y", json_object_new_int(output->y));
    json_object_object_add(item, "width", json_object_new_int(sideways ? output->height : output->width));
    json_object_object_add(item, "height", json_object_new_int(sideways ? output->width : output->height));
    json_object_object_add(item, "order", json_object_new_int(output->order));
    json_object_array_add(list, item);
  }
  puts(json_object_to_json_string_ext(list, JSON_C_TO_STRING_PLAIN));
  return 0;
}
static bool portal_open(const char *app) {
  bool monitors = false;
  portal_bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
  if (!portal_bus || !portal_connect(&monitors) || !seat || !portal_data_manager)
    return false;
  g_dbus_connection_set_exit_on_close(portal_bus, FALSE);
  /* First portal call on this connection: the approval belongs to this app,
   * however Cindy was launched. */
  GVariant *reply = portal_call(PORTAL_NAME, PORTAL_PATH,
                                "org.freedesktop.host.portal.Registry", "Register",
                                g_variant_new("(sa{sv})", app, NULL), NULL);
  if (!reply)
    return false;
  g_variant_unref(reply);
  return portal_property(PORTAL_RD, "version") >= 2 &&
         (portal_property(PORTAL_RD, "AvailableDeviceTypes") & 3) == 3 &&
         (portal_property(PORTAL_SC, "AvailableCursorModes") & 4);
}
static int portal_begin(const char *app) {
  /* Every wait below has its own deadline; the dialog's is minutes long. */
  alarm(0);
  json_object *config = portal_read_config();
  bool interactive = false;
  int status = 2;
  if (config && boolean(config, "interactive", &interactive))
    status = portal_start(app, string(config, "token"), interactive);
  if (config)
    json_object_put(config);
  if (status)
    return portal_closed ? PORTAL_USER_STOPPED : status;
  portal_data_device = ext_data_control_manager_v1_get_data_device(portal_data_manager, seat);
  ext_data_control_device_v1_add_listener(portal_data_device, &portal_device_listener, NULL);
  alarm(6);
  return wl_display_roundtrip(display) < 0 ? 2 : 0;
}
static void portal_close(void) {
  if (portal_session && !portal_closed) {
    GVariant *reply = portal_call(PORTAL_NAME, portal_session,
                                  "org.freedesktop.portal.Session", "Close", NULL, NULL);
    if (reply)
      g_variant_unref(reply);
  }
  portal_leave_clipboard();
}
