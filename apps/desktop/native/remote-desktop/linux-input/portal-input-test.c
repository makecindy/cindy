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
  if (down) downs++;
  else ups++;
  return (down ? fail_down : fail_up) ? NULL
                                      : g_variant_ref_sink(g_variant_new("()"));
}
static size_t payload;
static void fake_receive(const char *type, int fd) {
  if (fork()) return;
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
  key(KEY_LEFTCTRL, true);
  release_all();
  check("a confirmed release keeps the session", ups == 2 && !stopping, &failures);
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
