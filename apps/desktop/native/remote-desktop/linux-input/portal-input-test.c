#define _GNU_SOURCE
#include <gio/gio.h>
#include <gio/gunixfdlist.h>
#include <wayland-client.h>
#include "ext-data-control-v1.h"
static GVariant *fake_call(const char *method, GVariant *args);
static void fake_receive(const char *type, int fd);
#define g_dbus_connection_call_sync(bus, name, path, iface, method, args, ...) \
  fake_call(method, args)
#define ext_data_control_offer_v1_receive(proxy, type, fd) fake_receive(type, fd)
static int fake_flush(struct wl_display *display) { return display != NULL; }
#define wl_display_flush fake_flush
static int fake_events(void);
#define wl_display_roundtrip(display) fake_events()
#define wl_display_dispatch_pending(display) fake_events()
#define wl_display_get_fd(display) -1
#define ext_data_control_manager_v1_create_data_source(manager) \
  ((struct ext_data_control_source_v1 *)&fake_source)
#define ext_data_control_source_v1_add_listener(source, listener, data) ((void)(listener))
#define ext_data_control_source_v1_offer(source, type) ((void)(type))
#define ext_data_control_source_v1_destroy(source) ((void)(source))
#define ext_data_control_device_v1_set_selection(device, source) ((void)(source))
#define ext_data_control_device_v1_set_primary_selection(device, source) ((void)(source))
static int fake_source;
#define main cindy_input_entry
#include "main.c"
#undef main
#include <assert.h>
#include <sys/wait.h>

static bool fail_down, fail_up;
static int downs, ups;
static GVariant *fake_call(const char *method, GVariant *args) {
  g_variant_ref_sink(args);
  GVariant *state = g_variant_get_child_value(args, 3);
  bool down = g_variant_get_uint32(state);
  g_variant_unref(state);
  g_variant_unref(args);
  assert(strstr(method, "Button") || strstr(method, "Keycode"));
  if (!down) ups++;
  else if (++downs == 2) portal_text_reads++;
  return (down ? fail_down : fail_up) ? NULL
                                      : g_variant_ref_sink(g_variant_new("()"));
}
static int replaced = -1, events_left;
static const char *copied;
static struct portal_offer copy = {.types = {"text/plain;charset=utf-8"}, .count = 1};
static int fake_events(void) {
  if (replaced >= 0 && portal_selections[replaced].holds_text && !events_left--)
  {
    portal_on_cancelled(&portal_selections[replaced], portal_selections[replaced].source);
    portal_selections[replaced].offer = copied ? &copy : NULL;
  }
  return 0;
}
static bool pastes_over_a_new_copy(int selection, int after, const char *text) {
  copied = text;
  memset(portal_selections, 0, sizeof(portal_selections));
  replaced = selection;
  events_left = after;
  downs = ups = 0;
  bool pasted = portal_paste("remote");
  replaced = -1;
  copied = NULL;
  while (waitpid(-1, NULL, WNOHANG) > 0) {}
  return pasted || downs || ups;
}
static size_t payload;
static void fake_receive(const char *type, int fd) {
  if (fork()) return;
  if (copied) _exit(write(fd, copied, strlen(copied)) < 0);
  size_t left = strcmp(type, PORTAL_SECRET_TYPE) ? payload : 6;
  static char block[65536];
  if (!left) sleep(1);
  while (left) {
    ssize_t n = write(fd, block, left < sizeof(block) ? left : sizeof(block));
    if (n <= 0) break;
    left -= (size_t)n;
  }
  _exit(0);
}
static bool save(size_t size, int count, const char *first, const char *second) {
  struct portal_offer offer = {.types = {(char *)first, (char *)second}, .count = count};
  portal_selections[0].offer = &offer;
  payload = size;
  bool saved = portal_save(&portal_selections[0], portal_ms() + 400);
  portal_selections[0].offer = NULL;
  while (waitpid(-1, NULL, WNOHANG) > 0) {}
  return saved;
}
static void check(const char *name, bool passed, int *failures) {
  if (!passed) {
    printf("FAIL: %s\n", name);
    ++*failures;
  }
}

int main(void) {
  signal(SIGPIPE, SIG_IGN);
  struct portal_selection *kept = &portal_selections[0];
  int failures = 0;
  check("content at the limit is kept",
        save(PORTAL_SAVED_BYTES, 1, "image/png", NULL) && kept->saved_count == 1 &&
            kept->saved[0].size == PORTAL_SAVED_BYTES,
        &failures);
  check("content above the limit does not block typing",
        save(PORTAL_SAVED_BYTES + 1, 1, "image/png", NULL) && !kept->saved_count,
        &failures);
  check("a silent owner blocks the paste", !save(0, 1, "text/plain", NULL), &failures);
  check("a kept hint does not stand in for lost content",
        !save(0, 2, PORTAL_SECRET_TYPE, "text/plain"), &failures);
  portal_forget_saved(kept);

  session = &portal_input;
  portal_session = "/session";
  fail_down = true;
  portal_tap(KEY_ENTER);
  check("an unconfirmed press is still released", downs == 1 && ups == 1 && !stopping,
        &failures);
  fail_down = false;
  for (int after = 0; after < 3; after++) {
    for (int selection = 0; selection < 2; selection++) {
      check("an unreadable new copy is never pasted",
            !pastes_over_a_new_copy(selection, after, NULL), &failures);
      check("a different new copy is never pasted",
            !pastes_over_a_new_copy(selection, after, "locals"), &failures);
      check("a longer new copy is never pasted",
            !pastes_over_a_new_copy(selection, after, "remote and more"), &failures);
      check("a clipboard manager's copy of the same text is taken back",
            pastes_over_a_new_copy(selection, after, "remote") && downs == 2 && ups == 2,
            &failures);
    }
  }
  downs = ups = 0;
  portal_paste("remote");
  check("an undisturbed paste presses the shortcut", downs == 2 && ups == 2, &failures);
  memset(portal_selections, 0, sizeof(portal_selections));
  downs = ups = 0;
  key(KEY_LEFTCTRL, true);
  release_all();
  check("a confirmed release keeps the session", ups == 1 && !stopping, &failures);
  fail_up = true;
  key(KEY_LEFTCTRL, true);
  key(KEY_LEFTCTRL, false);
  check("a failed key release ends the session", stopping, &failures);
  stopping = 0;
  buttons[0] = true;
  release_all();
  check("a failed button release ends the session", stopping, &failures);
  if (!failures) puts("PASS: portal input");
  return failures ? 1 : 0;
}
