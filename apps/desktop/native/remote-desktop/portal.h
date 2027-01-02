#include <fcntl.h>
#include <stdbool.h>
#include <sys/file.h>

#define PORTAL "org.freedesktop.portal.Desktop"
#define PORTAL_PATH "/org/freedesktop/portal/desktop"
#define PORTAL_INPUT "org.freedesktop.portal.RemoteDesktop"
#define PORTAL_SCREEN "org.freedesktop.portal.ScreenCast"
#define PORTAL_STORE "org.freedesktop.impl.portal.PermissionStore"
enum { PORTAL_FAILED = 1, PORTAL_UNAPPROVED = 3 };
struct portal_session {
  char *path;
  guint32 node;
  gint32 width, height;
};

static void portal_on_response(GDBusConnection *connection, const gchar *sender,
                               const gchar *path, const gchar *iface,
                               const gchar *signal, GVariant *parameters,
                               gpointer data) {
  (void)connection, (void)sender, (void)path, (void)iface, (void)signal;
  GVariant **response = data;
  if (!*response && g_variant_is_of_type(parameters, G_VARIANT_TYPE("(ua{sv})")))
    *response = g_variant_ref(parameters);
}
static GVariant *portal_request(const char *iface, const char *method,
                                GVariant *args) {
  GVariant *response = NULL, *results = NULL;
  guint subscription = g_dbus_connection_signal_subscribe(
      portal_bus, PORTAL, "org.freedesktop.portal.Request", "Response", NULL,
      NULL, G_DBUS_SIGNAL_FLAGS_NONE, portal_on_response, &response, NULL);
  GVariant *reply = portal_call(PORTAL, PORTAL_PATH, iface, method, args, "(o)");
  if (reply) {
    g_variant_unref(reply);
    while (!response)
      g_main_context_iteration(NULL, TRUE);
  }
  g_dbus_connection_signal_unsubscribe(portal_bus, subscription);
  if (!response)
    return NULL;
  guint32 code;
  g_variant_get(response, "(u@a{sv})", &code, &results);
  g_variant_unref(response);
  if (!code)
    return results;
  g_variant_unref(results);
  return NULL;
}
static bool portal_register(const char *app) {
  static bool registered;
  if (registered)
    return true;
  GVariant *reply = portal_call(PORTAL, PORTAL_PATH,
                                "org.freedesktop.host.portal.Registry", "Register",
                                g_variant_new_parsed("(%s, @a{sv} {})", app), NULL);
  if (!reply)
    return false;
  g_variant_unref(reply);
  return registered = true;
}
static int portal_approval(const char *app, const char *token) {
  GError *error = NULL;
  GVariant *reply = g_dbus_connection_call_sync(
      portal_bus, PORTAL_STORE, "/org/freedesktop/impl/portal/PermissionStore",
      PORTAL_STORE, "Lookup", g_variant_new("(ss)", "remote-desktop", token),
      G_VARIANT_TYPE("(a{sas}v)"), G_DBUS_CALL_FLAGS_NONE, 3000, NULL, &error);
  if (!reply) {
    char *name = g_dbus_error_get_remote_error(error);
    bool missing = !g_strcmp0(name, "org.freedesktop.portal.Error.NotFound");
    g_free(name);
    g_error_free(error);
    return missing ? PORTAL_UNAPPROVED : PORTAL_FAILED;
  }
  GVariant *permissions = g_variant_get_child_value(reply, 0);
  char **granted = NULL;
  bool approved = g_variant_lookup(permissions, app, "^as", &granted) &&
                  !g_strcmp0(granted[0], "yes");
  g_strfreev(granted);
  g_variant_unref(permissions);
  g_variant_unref(reply);
  return approved ? 0 : PORTAL_UNAPPROVED;
}
static bool portal_open_session(struct portal_session *session, char *token,
                                gsize token_size, const char *position,
                                GDBusSignalCallback closed) {
  static guint32 count;
  char name[16];
  g_snprintf(name, sizeof(name), "cindy%u", ++count);
  GVariant *results = portal_request(
      PORTAL_INPUT, "CreateSession",
      g_variant_new_parsed("({'session_handle_token': <%s>},)", name));
  if (!results)
    return false;
  g_variant_lookup(results, "session_handle", "s", &session->path);
  g_variant_unref(results);
  if (!session->path || !g_variant_is_object_path(session->path))
    return false;
  g_dbus_connection_signal_subscribe(
      portal_bus, PORTAL, "org.freedesktop.portal.Session", "Closed",
      session->path, NULL, G_DBUS_SIGNAL_FLAGS_NONE, closed, NULL, NULL);
  results = portal_request(
      PORTAL_SCREEN, "SelectSources",
      g_variant_new_parsed("(%o, {'types': <uint32 1>, 'multiple': <true>, "
                           "'cursor_mode': <uint32 2>})",
                           session->path));
  if (!results)
    return false;
  g_variant_unref(results);
  results = portal_request(
      PORTAL_INPUT, "SelectDevices",
      *token ? g_variant_new_parsed("(%o, {'types': <uint32 3>, 'persist_mode': "
                                    "<uint32 2>, 'restore_token': <%s>})",
                                    session->path, token)
             : g_variant_new_parsed(
                   "(%o, {'types': <uint32 3>, 'persist_mode': <uint32 2>})",
                   session->path));
  if (!results)
    return false;
  g_variant_unref(results);
  results = portal_request(PORTAL_INPUT, "Start",
                           g_variant_new_parsed("(%o, '', @a{sv} {})", session->path));
  if (!results)
    return false;
  guint32 devices = 0;
  char *restore = NULL;
  GVariant *streams =
      g_variant_lookup_value(results, "streams", G_VARIANT_TYPE("a(ua{sv})"));
  g_variant_lookup(results, "devices", "u", &devices);
  g_variant_lookup(results, "restore_token", "s", &restore);
  for (gsize i = 0; streams && i < g_variant_n_children(streams); i++) {
    GVariant *stream;
    guint32 node;
    gint32 x, y;
    char at[32] = "";
    g_variant_get_child(streams, i, "(u@a{sv})", &node, &stream);
    if (g_variant_lookup(stream, "position", "(ii)", &x, &y))
      g_snprintf(at, sizeof(at), "%d,%d", x, y);
    if (!strcmp(at, position) && g_variant_lookup(stream, "size", "(ii)",
                                                  &session->width, &session->height))
      session->node = node;
    g_variant_unref(stream);
  }
  bool usable = session->node && (devices & 3) == 3 && restore && *restore &&
                g_strlcpy(token, restore, token_size) < token_size;
  g_free(restore);
  if (streams)
    g_variant_unref(streams);
  g_variant_unref(results);
  return usable;
}
static int portal_start(struct portal_session *session, char **target, bool ask,
                        GDBusSignalCallback closed) {
  const char *app = target[0], *file = target[1], *position = target[2];
  int fd = open(file, O_RDWR | O_CLOEXEC | (ask ? O_CREAT : 0), 0600);
  if (fd < 0)
    return PORTAL_UNAPPROVED;
  char saved[512] = "", token[512] = "";
  int status = PORTAL_FAILED;
  if (ask)
    status = portal_register(app) ? 0 : PORTAL_FAILED;
  else if (!flock(fd, LOCK_EX) && read(fd, saved, sizeof(saved) - 1) >= 0 &&
           portal_register(app))
    status = *saved ? portal_approval(app, saved) : PORTAL_UNAPPROVED;
  g_strlcpy(token, saved, sizeof(token));
  if (status == PORTAL_UNAPPROVED && ftruncate(fd, 0))
    status = PORTAL_FAILED;
  if (!status && !portal_open_session(session, token, sizeof(token), position, closed))
    status = PORTAL_FAILED;
  ssize_t length = strlen(token);
  if (!status && strcmp(token, saved) &&
      (ftruncate(fd, 0) || pwrite(fd, token, length, 0) != length))
    status = PORTAL_FAILED;
  close(fd);
  return status;
}
