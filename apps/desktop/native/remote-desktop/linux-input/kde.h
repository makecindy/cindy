#define portal_bus gnome_bus
#define portal_call gnome_call
#include "../portal.h"
#include <dlfcn.h>
#include <gio/gunixfdlist.h>

static struct portal_session kde_session;
static char **kde_target;
static bool kde_open(char **target) {
  kde_target = target;
  gnome_bus = g_bus_get_sync(G_BUS_TYPE_SESSION, NULL, NULL);
  return gnome_bus && !portal_start(&kde_session, target, false, gnome_on_closed);
}
static bool kde_notify(const char *method, GVariant *args) {
  GVariant *reply =
      gnome_closed ? NULL
                   : gnome_call(PORTAL, PORTAL_PATH, PORTAL_INPUT, method, args, NULL);
  if (!reply)
    return false;
  g_variant_unref(reply);
  return true;
}
static bool kde_move(double x, double y) {
  return kde_notify("NotifyPointerMotionAbsolute",
                    g_variant_new("(oa{sv}udd)", kde_session.path, NULL,
                                  kde_session.node, x * (kde_session.width - 1),
                                  y * (kde_session.height - 1)));
}
static bool kde_button(uint32_t code, bool down) {
  return kde_notify("NotifyPointerButton",
                    g_variant_new("(oa{sv}iu)", kde_session.path, NULL,
                                  (gint32)code, (guint32)down));
}
static bool kde_key(uint32_t code, bool down) {
  return kde_notify("NotifyKeyboardKeycode",
                    g_variant_new("(oa{sv}iu)", kde_session.path, NULL,
                                  (gint32)code, (guint32)down));
}
static bool kde_scroll(double dx, double dy) {
  return kde_notify("NotifyPointerAxis",
                    g_variant_new("(oa{sv}dd)", kde_session.path, NULL, dx, -dy));
}
enum { EI_SEAT_ADDED = 3, EI_DEVICE_RESUMED = 8, EI_TEXT = 1 << 6 };
enum { EI_TEXT_BYTES = 240, EI_SETTLE_US = 20000 };
static struct {
  void *(*new_sender)(void *);
  int (*setup_backend_fd)(void *, int);
  int (*get_fd)(void *);
  void (*dispatch)(void *);
  void *(*get_event)(void *);
  int (*event_get_type)(void *);
  void *(*event_get_seat)(void *);
  void *(*event_get_device)(void *);
  void *(*event_unref)(void *);
  void (*seat_bind_capabilities)(void *, ...);
  bool (*device_has_capability)(void *, int);
  void *(*device_ref)(void *);
  void (*device_start_emulating)(void *, uint32_t);
  void (*device_text_utf8)(void *, const char *);
  void (*device_frame)(void *, uint64_t);
  void (*device_stop_emulating)(void *);
  uint64_t (*now)(void *);
} ei;
static const char *const ei_names[] = {
    "ei_new_sender",          "ei_setup_backend_fd",
    "ei_get_fd",              "ei_dispatch",
    "ei_get_event",           "ei_event_get_type",
    "ei_event_get_seat",      "ei_event_get_device",
    "ei_event_unref",         "ei_seat_bind_capabilities",
    "ei_device_has_capability", "ei_device_ref",
    "ei_device_start_emulating", "ei_device_text_utf8",
    "ei_device_frame",        "ei_device_stop_emulating",
    "ei_now"};
static void *kde_ei, *kde_text_device;
static void kde_pump(int timeout) {
  struct pollfd ready = {.fd = ei.get_fd(kde_ei), .events = POLLIN};
  poll(&ready, 1, timeout);
  ei.dispatch(kde_ei);
  for (void *event; (event = ei.get_event(kde_ei)); ei.event_unref(event)) {
    int type = ei.event_get_type(event);
    if (type == EI_SEAT_ADDED)
      ei.seat_bind_capabilities(ei.event_get_seat(event), EI_TEXT, NULL);
    else if (type == EI_DEVICE_RESUMED && !kde_text_device &&
             ei.device_has_capability(ei.event_get_device(event), EI_TEXT))
      kde_text_device = ei.device_ref(ei.event_get_device(event));
  }
}
static void kde_open_text(void) {
  static struct portal_session session;
  void *library = dlopen("libei.so.1", RTLD_NOW);
  for (gsize i = 0; i < G_N_ELEMENTS(ei_names); i++) {
    void *symbol = library ? dlsym(library, ei_names[i]) : NULL;
    if (!symbol)
      return;
    memcpy((char *)&ei + i * sizeof(symbol), &symbol, sizeof(symbol));
  }
  if (portal_start(&session, kde_target, false, gnome_on_closed))
    return;
  GUnixFDList *fds = NULL;
  GVariant *reply = g_dbus_connection_call_with_unix_fd_list_sync(
      gnome_bus, PORTAL, PORTAL_PATH, PORTAL_INPUT, "ConnectToEIS",
      g_variant_new_parsed("(%o, @a{sv} {})", session.path), G_VARIANT_TYPE("(h)"),
      G_DBUS_CALL_FLAGS_NONE, 3000, NULL, &fds, NULL, NULL);
  if (!reply)
    return;
  kde_ei = ei.new_sender(NULL);
  if (!ei.setup_backend_fd(kde_ei, g_unix_fd_list_get(fds, 0, NULL)))
    for (int i = 0; i < 20 && !kde_text_device; i++)
      kde_pump(50);
  g_object_unref(fds);
  g_variant_unref(reply);
}
static bool kde_commit(const char *text) {
  static bool opened;
  if (!opened)
    kde_open_text();
  opened = true;
  if (!kde_text_device)
    return true;
  g_usleep(EI_SETTLE_US);
  kde_pump(0);
  ei.device_start_emulating(kde_text_device, 1);
  while (*text && !stopping) {
    char part[EI_TEXT_BYTES] = "";
    gsize size = MIN(strlen(text), sizeof(part) - 1);
    while ((text[size] & 0xc0) == 0x80)
      size--;
    memcpy(part, text, size);
    ei.device_text_utf8(kde_text_device, part);
    ei.device_frame(kde_text_device, ei.now(kde_ei));
    text += size;
  }
  ei.device_stop_emulating(kde_text_device);
  kde_pump(0);
  g_usleep(EI_SETTLE_US);
  return !stopping;
}
static bool kde_text(const char *text) {
  static const char plain[] =
      "\0\0001234567890-=\0\tqwertyuiop[]\n\0asdfghjkl;'`\0\\zxcvbnm,./";
  static const char shifted[] =
      "\0\0!@#$%^&*()_+\0\0QWERTYUIOP{}\r\0ASDFGHJKL:\"~\0|ZXCVBNM<>?";
  for (const char *c = text; *c; c++)
    if ((unsigned char)*c >= 0x7f)
      return kde_commit(text);
  for (; *text && !stopping; text++) {
    const char *key = memchr(plain, *text, sizeof(plain) - 1);
    const char *upper = memchr(shifted, *text, sizeof(shifted) - 1);
    uint32_t code = *text == ' ' ? KEY_SPACE
                    : key        ? (uint32_t)(key - plain)
                    : upper      ? (uint32_t)(upper - shifted)
                                 : 0;
    bool shift = !key && upper && *text != '\r';
    if (!code)
      continue;
    if (shift && !kde_key(KEY_LEFTSHIFT, true))
      return false;
    bool typed = kde_key(code, true);
    typed = kde_key(code, false) && typed;
    if ((shift && !kde_key(KEY_LEFTSHIFT, false)) || !typed)
      return false;
  }
  return !stopping;
}
