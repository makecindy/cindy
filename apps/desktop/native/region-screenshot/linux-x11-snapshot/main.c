/*
 * Region screenshot snapshot helper (Linux X11).
 *
 * Same stdin/stdout JSON-line protocol as the macOS and Windows helpers:
 * one JSON request per stdin line, one JSON reply per stdout line.
 * All rectangles are physical X11 root pixels [left, top, right, bottom].
 *
 * Supported operations:
 * - {"id":1,"op":"windows"}
 *     Visible top-level windows in front-to-back stacking order.
 * - {"id":2,"op":"window-at","x":X,"y":Y,"exclude":[...]}
 *     Topmost visible window containing (X, Y), excluding only overlay XIDs.
 * - {"id":3,"op":"scroll-target","x":X,"y":Y,"exclude":[...]}
 *     Topmost visible window under (X, Y) eligible for auto-scroll.
 * - {"id":4,"op":"scroll","hwnd":W,"pid":P,"x":X,"y":Y,"delta":D,"exclude":[...]}
 *     Re-verifies target window unchanged at (X, Y), caps wheel clicks (1..3),
 *     sends XTest button-5 scroll, and restores the pointer position.
 * - {"id":5,"op":"elements",...}
 *     Geometry-only: returns empty rects (no window titles/content).
 * - {"id":6,"op":"keys"}
 *     Instantaneous allowlisted physical key labels currently pressed, queried
 *     only on demand during active recording when the user enables show-keys.
 *     No hooks, no history, never persistent, never logs input.
 * - {"id":7,"op":"frame","x":X,"y":Y,"width":W,"height":H,"edge":E,"encoding":"bgra"}
 *     Captures only the host-validated physical root rectangle via XGetImage
 *     and writes a JSON header line followed by exact raw BGRA bytes.
 *
 * Privacy: NEVER reads window titles, classes, or contents.
 * Security: Refuses Wayland/XWayland and remote TCP DISPLAY values.
 */

#define _POSIX_C_SOURCE 200809L

#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <math.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

#define MAX_LINE_BYTES 65536
#define MAX_WINDOWS 256
#define MAX_EXCLUDE 64
#define MIN_WINDOW_SIDE 4
#define MAX_SCROLL_CLICKS 3
#define MAX_KEY_LABELS 8
#define MAX_FRAME_DIM 32768
#define MIN_FRAME_EDGE 32
#define MAX_FRAME_PIXELS 32000000ULL

/* X11 core input state bits (X.h), defined here because headers are not required at build time.
 * Lock (Caps Lock) and Mod2 (conventionally Num Lock) are latched toggles that do not change
 * wheel semantics; every other modifier or held button would turn an injected wheel step into
 * zoom, horizontal scroll or a drag, so scrolling is refused while any of them is down. */
#define X11_SHIFT_MASK (1u << 0)
#define X11_CONTROL_MASK (1u << 2)
#define X11_MOD1_MASK (1u << 3)
#define X11_MOD3_MASK (1u << 5)
#define X11_MOD4_MASK (1u << 6)
#define X11_MOD5_MASK (1u << 7)
#define X11_BUTTONS_MASK (0x1fu << 8)
#define X11_UNSAFE_SCROLL_STATE                                                          \
  (X11_SHIFT_MASK | X11_CONTROL_MASK | X11_MOD1_MASK | X11_MOD3_MASK | X11_MOD4_MASK | \
   X11_MOD5_MASK | X11_BUTTONS_MASK)

/* Standard X11 ABI types matching <X11/Xlib.h> (LP64 and ILP32). */
typedef struct _XDisplay Display;
typedef unsigned long XID;
typedef XID Window;
typedef XID Drawable;
typedef XID Colormap;
typedef unsigned long Atom;
typedef unsigned long KeySym;
typedef unsigned char KeyCode;
typedef int Bool;
typedef int Status;
typedef unsigned long Time;

enum {
  X11_NONE = 0,
  X11_INPUT_OUTPUT = 1,
  X11_IS_VIEWABLE = 2,
  X11_ANY_PROPERTY_TYPE = 0,
  X11_XA_CARDINAL = 6,
  X11_XA_WINDOW = 33,
  X11_XA_ATOM = 4,
  X11_SHAPE_BOUNDING = 0,
  X11_SHAPE_INPUT = 2,
  X11_LSB_FIRST = 0,
  X11_Z_PIXMAP = 2,
};

typedef struct _XImage {
  int width, height;
  int xoffset;
  int format;
  char *data;
  int byte_order;
  int bitmap_unit;
  int bitmap_bit_order;
  int bitmap_pad;
  int depth;
  int bytes_per_line;
  int bits_per_pixel;
  unsigned long red_mask;
  unsigned long green_mask;
  unsigned long blue_mask;
  void *obdata;
  struct {
    struct _XImage *(*create_image)(void);
    int (*destroy_image)(struct _XImage *);
    unsigned long (*get_pixel)(struct _XImage *, int, int);
    int (*put_pixel)(struct _XImage *, int, int, unsigned long);
    struct _XImage *(*sub_image)(struct _XImage *, int, int, unsigned int, unsigned int);
    int (*add_pixel)(struct _XImage *, long);
  } f;
} XImage;

typedef struct {
  short x, y;
  unsigned short width, height;
} XRectangle;

typedef struct {
  int x, y;
  int width, height;
  int border_width;
  int depth;
  void *visual;
  Window root;
  int c_class;
  int bit_gravity;
  int win_gravity;
  int backing_store;
  unsigned long backing_planes;
  unsigned long backing_pixel;
  Bool save_under;
  Colormap colormap;
  Bool map_installed;
  int map_state;
  long all_event_masks;
  long your_event_mask;
  long do_not_propagate_mask;
  Bool override_redirect;
  void *screen;
} XWindowAttributes;

typedef int (*XErrorHandler)(Display *, void *);

/* Dynamically resolved libX11 + libXtst + libXext entry points. */
typedef struct {
  void *lib_x11;
  void *lib_xtst;
  void *lib_xext;
  Display *(*XOpenDisplay)(const char *);
  int (*XCloseDisplay)(Display *);
  int (*XDefaultScreen)(Display *);
  Window (*XRootWindow)(Display *, int);
  Atom (*XInternAtom)(Display *, const char *, Bool);
  int (*XGetWindowProperty)(Display *, Window, Atom, long, long, Bool, Atom,
                            Atom *, int *, unsigned long *, unsigned long *,
                            unsigned char **);
  int (*XFree)(void *);
  Status (*XGetWindowAttributes)(Display *, Window, XWindowAttributes *);
  Bool (*XTranslateCoordinates)(Display *, Window, Window, int, int, int *,
                                int *, Window *);
  Status (*XQueryTree)(Display *, Window, Window *, Window *, Window **,
                       unsigned int *);
  Bool (*XQueryPointer)(Display *, Window, Window *, Window *, int *, int *,
                        int *, int *, unsigned int *);
  int (*XFlush)(Display *);
  int (*XSync)(Display *, Bool);
  XErrorHandler (*XSetErrorHandler)(XErrorHandler);

  /* Optional libX11 symbols for on-demand keymap & region BGRA frame capture. */
  int (*XQueryKeymap)(Display *, char[32]);
  KeySym (*XkbKeycodeToKeysym)(Display *, KeyCode, int, int);
  KeySym (*XKeycodeToKeysym)(Display *, KeyCode, int);
  XImage *(*XGetImage)(Display *, Drawable, int, int, unsigned int, unsigned int,
                       unsigned long, int);
  int (*XDestroyImage)(XImage *);
  unsigned long (*XGetPixel)(XImage *, int, int);

  Bool (*XTestQueryExtension)(Display *, int *, int *, int *, int *);
  int (*XTestFakeMotionEvent)(Display *, int, int, int, unsigned long);
  int (*XTestFakeButtonEvent)(Display *, unsigned int, Bool, unsigned long);
  bool has_xtest;

  Bool (*XShapeQueryExtension)(Display *, int *, int *);
  XRectangle *(*XShapeGetRectangles)(Display *, Window, int, int *, int *);
  bool has_xshape;
} X11Api;

static volatile int g_x11_last_error = 0;

static int ignore_x11_error(Display *dpy, void *ev) {
  (void)dpy;
  (void)ev;
  g_x11_last_error = 1;
  return 0;
}

static bool load_symbol(void *handle, const char *name, void *dest) {
  void *sym = dlsym(handle, name);
  if (!sym) return false;
  memcpy(dest, &sym, sizeof(void *));
  return true;
}

static bool load_x11_api(X11Api *api) {
  memset(api, 0, sizeof(*api));
  api->lib_x11 = dlopen("libX11.so.6", RTLD_LAZY | RTLD_LOCAL);
  if (!api->lib_x11) return false;

  bool ok =
      load_symbol(api->lib_x11, "XOpenDisplay", &api->XOpenDisplay) &&
      load_symbol(api->lib_x11, "XCloseDisplay", &api->XCloseDisplay) &&
      load_symbol(api->lib_x11, "XDefaultScreen", &api->XDefaultScreen) &&
      load_symbol(api->lib_x11, "XRootWindow", &api->XRootWindow) &&
      load_symbol(api->lib_x11, "XInternAtom", &api->XInternAtom) &&
      load_symbol(api->lib_x11, "XGetWindowProperty", &api->XGetWindowProperty) &&
      load_symbol(api->lib_x11, "XFree", &api->XFree) &&
      load_symbol(api->lib_x11, "XGetWindowAttributes", &api->XGetWindowAttributes) &&
      load_symbol(api->lib_x11, "XTranslateCoordinates", &api->XTranslateCoordinates) &&
      load_symbol(api->lib_x11, "XQueryTree", &api->XQueryTree) &&
      load_symbol(api->lib_x11, "XQueryPointer", &api->XQueryPointer) &&
      load_symbol(api->lib_x11, "XFlush", &api->XFlush) &&
      load_symbol(api->lib_x11, "XSync", &api->XSync) &&
      load_symbol(api->lib_x11, "XSetErrorHandler", &api->XSetErrorHandler);
  if (!ok) {
    dlclose(api->lib_x11);
    api->lib_x11 = NULL;
    return false;
  }

  (void)load_symbol(api->lib_x11, "XQueryKeymap", &api->XQueryKeymap);
  (void)load_symbol(api->lib_x11, "XkbKeycodeToKeysym", &api->XkbKeycodeToKeysym);
  (void)load_symbol(api->lib_x11, "XKeycodeToKeysym", &api->XKeycodeToKeysym);
  (void)load_symbol(api->lib_x11, "XGetImage", &api->XGetImage);
  (void)load_symbol(api->lib_x11, "XDestroyImage", &api->XDestroyImage);
  (void)load_symbol(api->lib_x11, "XGetPixel", &api->XGetPixel);

  api->lib_xtst = dlopen("libXtst.so.6", RTLD_LAZY | RTLD_LOCAL);
  if (api->lib_xtst) {
    if (load_symbol(api->lib_xtst, "XTestQueryExtension", &api->XTestQueryExtension) &&
        load_symbol(api->lib_xtst, "XTestFakeMotionEvent", &api->XTestFakeMotionEvent) &&
        load_symbol(api->lib_xtst, "XTestFakeButtonEvent", &api->XTestFakeButtonEvent)) {
      api->has_xtest = true;
    } else {
      dlclose(api->lib_xtst);
      api->lib_xtst = NULL;
    }
  }

  api->lib_xext = dlopen("libXext.so.6", RTLD_LAZY | RTLD_LOCAL);
  if (api->lib_xext) {
    if (load_symbol(api->lib_xext, "XShapeQueryExtension", &api->XShapeQueryExtension) &&
        load_symbol(api->lib_xext, "XShapeGetRectangles", &api->XShapeGetRectangles)) {
      api->has_xshape = true;
    } else {
      dlclose(api->lib_xext);
      api->lib_xext = NULL;
    }
  }
  return true;
}

static void unload_x11_api(X11Api *api) {
  if (api->lib_xext) dlclose(api->lib_xext);
  if (api->lib_xtst) dlclose(api->lib_xtst);
  if (api->lib_x11) dlclose(api->lib_x11);
  memset(api, 0, sizeof(*api));
}

/* Validate local X11 display string (:N or :N.M) and reject Wayland/XWayland. */
static bool parse_local_display_number(const char *display_str,
                                       const char *wayland_display,
                                       const char *session_type,
                                       long *out_num) {
  if (wayland_display && *wayland_display) return false;
  if (session_type && strcmp(session_type, "wayland") == 0) return false;
  if (!display_str || display_str[0] != ':') return false;

  const char *p = display_str + 1;
  if (!isdigit((unsigned char)*p)) return false;
  long num = 0;
  size_t digits = 0;
  while (isdigit((unsigned char)*p)) {
    num = num * 10 + (*p - '0');
    if (++digits > 5 || num > 65535) return false;
    p++;
  }
  if (*p == '.') {
    p++;
    if (!isdigit((unsigned char)*p)) return false;
    long screen = 0;
    size_t sdigits = 0;
    while (isdigit((unsigned char)*p)) {
      screen = screen * 10 + (*p - '0');
      if (++sdigits > 2 || screen > 99) return false;
      p++;
    }
  }
  if (*p != '\0') return false;
  if (out_num) *out_num = num;
  return true;
}

static bool has_local_x11_socket(long display_num) {
  char sock_path[64];
  int n = snprintf(sock_path, sizeof(sock_path), "/tmp/.X11-unix/X%ld", display_num);
  if (n <= 0 || (size_t)n >= sizeof(sock_path)) return false;
  struct stat st;
  if (lstat(sock_path, &st) != 0) return false;
  return S_ISSOCK(st.st_mode);
}

/* Window geometry snapshot entry (no titles/classes/content). */
typedef struct {
  uint32_t hwnd;      /* Client window XID (identity for scroll/exclude). */
  uint32_t frame;     /* Own decoration frame: outermost ancestor holding no other client, or hwnd. */
  bool has_pid;
  int32_t pid;
  /* Whole-window snap rect (includes WM titlebar/borders, trims CSD shadow). */
  int left;
  int top;
  int right;
  int bottom;
  /* Scrollable client rect (excludes WM titlebar/borders, trims CSD shadow). */
  int client_left;
  int client_top;
  int client_right;
  int client_bottom;
} WindowEntry;

static bool apply_csd_frame_extents(int *left, int *top, int *right, int *bottom,
                                    long ext_left, long ext_right,
                                    long ext_top, long ext_bottom) {
  if (ext_left < 0 || ext_right < 0 || ext_top < 0 || ext_bottom < 0) return false;
  if (ext_left > 1024 || ext_right > 1024 || ext_top > 1024 || ext_bottom > 1024) return false;
  long nl = (long)(*left) + ext_left;
  long nt = (long)(*top) + ext_top;
  long nr = (long)(*right) - ext_right;
  long nb = (long)(*bottom) - ext_bottom;
  if (nr - nl < MIN_WINDOW_SIDE || nb - nt < MIN_WINDOW_SIDE) return false;
  if (nl < INT_MIN || nt < INT_MIN || nr > INT_MAX || nb > INT_MAX) return false;
  *left = (int)nl;
  *top = (int)nt;
  *right = (int)nr;
  *bottom = (int)nb;
  return true;
}

static bool apply_wm_frame_extents(int *left, int *top, int *right, int *bottom,
                                   long ext_left, long ext_right,
                                   long ext_top, long ext_bottom) {
  if (ext_left < 0 || ext_right < 0 || ext_top < 0 || ext_bottom < 0) return false;
  if (ext_left > 512 || ext_right > 512 || ext_top > 512 || ext_bottom > 512) return false;
  if (ext_left == 0 && ext_right == 0 && ext_top == 0 && ext_bottom == 0) return false;
  long nl = (long)(*left) - ext_left;
  long nt = (long)(*top) - ext_top;
  long nr = (long)(*right) + ext_right;
  long nb = (long)(*bottom) + ext_bottom;
  if (nr - nl < MIN_WINDOW_SIDE || nb - nt < MIN_WINDOW_SIDE) return false;
  if (nl < INT_MIN || nt < INT_MIN || nr > INT_MAX || nb > INT_MAX) return false;
  *left = (int)nl;
  *top = (int)nt;
  *right = (int)nr;
  *bottom = (int)nb;
  return true;
}

static bool apply_reparented_frame_bounds(int *left, int *top, int *right, int *bottom,
                                          int frame_left, int frame_top,
                                          int frame_right, int frame_bottom) {
  long dl = (long)(*left) - (long)frame_left;
  long dr = (long)frame_right - (long)(*right);
  long dt = (long)(*top) - (long)frame_top;
  long db = (long)frame_bottom - (long)(*bottom);
  if (dl < 0 || dr < 0 || dt < 0 || db < 0) return false;
  if (dl == 0 && dr == 0 && dt == 0 && db == 0) return false;
  /* Guard against multi-window tiling containers masquerading as a single window frame. */
  if (dl > 64 || dr > 64 || dt > 128 || db > 64) return false;
  if (frame_right - frame_left < MIN_WINDOW_SIDE || frame_bottom - frame_top < MIN_WINDOW_SIDE) {
    return false;
  }
  *left = frame_left;
  *top = frame_top;
  *right = frame_right;
  *bottom = frame_bottom;
  return true;
}

static bool point_in_xrects(const XRectangle *rects, int count, int x, int y) {
  if (!rects || count <= 0) return false;
  for (int i = 0; i < count; i++) {
    int rx = rects[i].x;
    int ry = rects[i].y;
    int rw = (int)rects[i].width;
    int rh = (int)rects[i].height;
    if (x >= rx && x < rx + rw && y >= ry && y < ry + rh) {
      return true;
    }
  }
  return false;
}

static bool point_in_client_rect(const WindowEntry *w, int x, int y) {
  return x >= w->client_left && x < w->client_right &&
         y >= w->client_top && y < w->client_bottom;
}

static bool is_excluded_hwnd(uint32_t hwnd, const uint32_t *exclude, size_t exclude_count) {
  for (size_t i = 0; i < exclude_count; i++) {
    if (exclude[i] == hwnd) return true;
  }
  return false;
}

static bool is_excluded_window(const WindowEntry *w, const uint32_t *exclude,
                               size_t exclude_count) {
  return is_excluded_hwnd(w->hwnd, exclude, exclude_count) ||
         (w->frame != 0 && is_excluded_hwnd(w->frame, exclude, exclude_count));
}

static bool window_contains_point(const WindowEntry *w, int x, int y) {
  return x >= w->left && x < w->right && y >= w->top && y < w->bottom;
}

typedef struct {
  const WindowEntry *entry;
  bool in_client; /* The input lands in the client's scrollable area, not its WM frame. */
} InputOwner;

/*
 * Pick the snap candidate that owns the real X11 input window at (x, y). client_match[i]: the input
 * window is entries[i]'s client or a descendant; frame_match[i]: it is inside entries[i]'s WM frame
 * (titlebar/borders). The real input hit alone decides, never list order, so click-through windows
 * and a _NET_CLIENT_LIST that is not in stacking order cannot pick a different window than the one
 * XTest would deliver to. A frame shared by several candidates (virtual root, container) is ignored.
 */
static InputOwner pick_input_owner(const WindowEntry *entries, size_t count, int x, int y,
                                   const uint32_t *exclude, size_t exclude_count,
                                   const bool *client_match, const bool *frame_match) {
  for (size_t i = 0; i < count; i++) {
    const WindowEntry *w = &entries[i];
    if (!client_match[i] || is_excluded_window(w, exclude, exclude_count)) continue;
    if (!window_contains_point(w, x, y)) continue;
    return (InputOwner){w, point_in_client_rect(w, x, y)};
  }
  for (size_t i = 0; i < count; i++) {
    const WindowEntry *w = &entries[i];
    if (!frame_match[i] || is_excluded_window(w, exclude, exclude_count)) continue;
    if (!window_contains_point(w, x, y)) continue;
    bool shared = false;
    for (size_t j = 0; j < count && !shared; j++) {
      shared = j != i && entries[j].frame == w->frame;
    }
    if (!shared) return (InputOwner){w, false};
  }
  return (InputOwner){NULL, false};
}

static int compute_scroll_clicks(long delta) {
  if (delta >= 0 || delta < -120) return 0;
  int clicks = (int)((-delta + 20) / 40);
  if (clicks < 1) clicks = 1;
  if (clicks > MAX_SCROLL_CLICKS) clicks = MAX_SCROLL_CLICKS;
  return clicks;
}

/* X11 session context. */
typedef struct {
  X11Api api;
  Display *dpy;
  int screen;
  Window root;
  bool xtest_ready;
  bool xshape_ready;
  Atom a_client_list_stacking;
  Atom a_client_list;
  Atom a_wm_pid;
  Atom a_wm_state;
  Atom a_wm_state_hidden;
  Atom a_wm_window_type;
  Atom a_wm_window_type_desktop;
  Atom a_wm_window_type_dock;
  Atom a_gtk_frame_extents;
  Atom a_net_frame_extents;
} X11Context;

static bool x11_ctx_open(X11Context *ctx) {
  memset(ctx, 0, sizeof(*ctx));
  const char *display_str = getenv("DISPLAY");
  const char *wayland_str = getenv("WAYLAND_DISPLAY");
  const char *session_str = getenv("XDG_SESSION_TYPE");
  long display_num = -1;
  if (!parse_local_display_number(display_str, wayland_str, session_str, &display_num)) {
    return false;
  }
  if (!has_local_x11_socket(display_num)) {
    return false;
  }
  if (!load_x11_api(&ctx->api)) {
    return false;
  }
  ctx->api.XSetErrorHandler(ignore_x11_error);
  ctx->dpy = ctx->api.XOpenDisplay(display_str);
  if (!ctx->dpy) {
    unload_x11_api(&ctx->api);
    return false;
  }
  ctx->screen = ctx->api.XDefaultScreen(ctx->dpy);
  ctx->root = ctx->api.XRootWindow(ctx->dpy, ctx->screen);

  if (ctx->api.has_xtest) {
    int ev = 0, err = 0, maj = 0, min = 0;
    if (ctx->api.XTestQueryExtension(ctx->dpy, &ev, &err, &maj, &min)) {
      ctx->xtest_ready = true;
    }
  }
  if (ctx->api.has_xshape) {
    int ev = 0, err = 0;
    if (ctx->api.XShapeQueryExtension(ctx->dpy, &ev, &err)) {
      ctx->xshape_ready = true;
    }
  }

  ctx->a_client_list_stacking = ctx->api.XInternAtom(ctx->dpy, "_NET_CLIENT_LIST_STACKING", 0);
  ctx->a_client_list = ctx->api.XInternAtom(ctx->dpy, "_NET_CLIENT_LIST", 0);
  ctx->a_wm_pid = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_PID", 0);
  ctx->a_wm_state = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_STATE", 0);
  ctx->a_wm_state_hidden = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_STATE_HIDDEN", 0);
  ctx->a_wm_window_type = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_WINDOW_TYPE", 0);
  ctx->a_wm_window_type_desktop = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_WINDOW_TYPE_DESKTOP", 0);
  ctx->a_wm_window_type_dock = ctx->api.XInternAtom(ctx->dpy, "_NET_WM_WINDOW_TYPE_DOCK", 0);
  ctx->a_gtk_frame_extents = ctx->api.XInternAtom(ctx->dpy, "_GTK_FRAME_EXTENTS", 0);
  ctx->a_net_frame_extents = ctx->api.XInternAtom(ctx->dpy, "_NET_FRAME_EXTENTS", 0);
  return true;
}

static void x11_ctx_close(X11Context *ctx) {
  if (ctx->dpy && ctx->api.XCloseDisplay) {
    ctx->api.XCloseDisplay(ctx->dpy);
    ctx->dpy = NULL;
  }
  unload_x11_api(&ctx->api);
}

static bool prop_contains_atom(X11Context *ctx, Window win, Atom prop, Atom needle1, Atom needle2) {
  if (!prop) return false;
  Atom actual_type = 0;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *data = NULL;
  g_x11_last_error = 0;
  int rc = ctx->api.XGetWindowProperty(ctx->dpy, win, prop, 0, 64, 0,
                                       X11_XA_ATOM, &actual_type, &actual_format,
                                       &nitems, &bytes_after, &data);
  if (rc != 0 || g_x11_last_error || !data) {
    if (data) ctx->api.XFree(data);
    return false;
  }
  bool found = false;
  if (actual_format == 32 && nitems > 0) {
    const unsigned long *atoms = (const unsigned long *)data;
    for (unsigned long i = 0; i < nitems; i++) {
      if ((needle1 && atoms[i] == needle1) || (needle2 && atoms[i] == needle2)) {
        found = true;
        break;
      }
    }
  }
  ctx->api.XFree(data);
  return found;
}

static bool read_window_pid(X11Context *ctx, Window win, int32_t *out_pid) {
  if (!ctx->a_wm_pid) return false;
  Atom actual_type = 0;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *data = NULL;
  g_x11_last_error = 0;
  int rc = ctx->api.XGetWindowProperty(ctx->dpy, win, ctx->a_wm_pid, 0, 1, 0,
                                       X11_XA_CARDINAL, &actual_type, &actual_format,
                                       &nitems, &bytes_after, &data);
  if (rc != 0 || g_x11_last_error || !data) {
    if (data) ctx->api.XFree(data);
    return false;
  }
  bool ok = false;
  if (actual_format == 32 && nitems >= 1) {
    unsigned long raw = *(const unsigned long *)data;
    if (raw > 0 && raw <= (unsigned long)INT32_MAX) {
      *out_pid = (int32_t)raw;
      ok = true;
    }
  }
  ctx->api.XFree(data);
  return ok;
}

static void maybe_trim_gtk_extents(X11Context *ctx, Window win,
                                   int *left, int *top, int *right, int *bottom) {
  if (!ctx->a_gtk_frame_extents) return;
  Atom actual_type = 0;
  int actual_format = 0;
  unsigned long nitems = 0;
  unsigned long bytes_after = 0;
  unsigned char *data = NULL;
  g_x11_last_error = 0;
  int rc = ctx->api.XGetWindowProperty(ctx->dpy, win, ctx->a_gtk_frame_extents, 0, 4, 0,
                                       X11_XA_CARDINAL, &actual_type, &actual_format,
                                       &nitems, &bytes_after, &data);
  if (rc == 0 && !g_x11_last_error && data && actual_format == 32 && nitems >= 4) {
    const unsigned long *ext = (const unsigned long *)data;
    apply_csd_frame_extents(left, top, right, bottom,
                            (long)ext[0], (long)ext[1], (long)ext[2], (long)ext[3]);
  }
  if (data) ctx->api.XFree(data);
}

#define MAX_ANCESTORS 16

/* A client window followed by its ancestors bottom-up, root excluded; len 0 if the walk fails. */
typedef struct {
  Window w[MAX_ANCESTORS];
  size_t len;
} AncestorChain;

static void collect_ancestors(X11Context *ctx, Window win, AncestorChain *chain) {
  chain->len = 0;
  if (win == 0 || win == ctx->root) return;
  Window cur = win;
  while (chain->len < MAX_ANCESTORS) {
    chain->w[chain->len++] = cur;
    Window root_ret = 0, parent_ret = 0;
    Window *children = NULL;
    unsigned int nchildren = 0;
    g_x11_last_error = 0;
    Status st = ctx->api.XQueryTree(ctx->dpy, cur, &root_ret, &parent_ret, &children, &nchildren);
    if (children) ctx->api.XFree(children);
    if (!st || g_x11_last_error || parent_ret == 0 || parent_ret == cur) break;
    if (parent_ret == ctx->root) return;
    cur = parent_ret;
  }
  chain->len = 0;
}

/*
 * Narrow each entry's frame from its root-level ancestor to its own decoration frame: the
 * outermost ancestor below root that holds no other snapshotted client. A virtual root or a
 * shared root-level container holds several clients, so it is nobody's frame, while a WM frame
 * wrapping only this client still owns its titlebar. Run after sorting by root stacking.
 */
static void assign_dedicated_frames(WindowEntry *entries, const AncestorChain *chains,
                                    size_t count) {
  for (size_t i = 0; i < count; i++) {
    Window frame = (Window)entries[i].hwnd;
    for (size_t a = 1; a < chains[i].len; a++) {
      Window ancestor = chains[i].w[a];
      bool shared = false;
      for (size_t k = 0; k < count && !shared; k++) {
        if (k == i) continue;
        for (size_t b = 0; b < chains[k].len && !shared; b++) shared = chains[k].w[b] == ancestor;
      }
      if (shared) break;
      frame = ancestor;
    }
    if (frame <= 0xFFFFFFFFUL) entries[i].frame = (uint32_t)frame;
  }
}

static bool window_is_same_or_descendant(X11Context *ctx, Window leaf, Window ancestor) {
  if (leaf == 0 || ancestor == 0) return false;
  Window cur = leaf;
  for (int depth = 0; depth < 32; depth++) {
    if (cur == ancestor) return true;
    if (cur == ctx->root) return false;
    Window root_ret = 0, parent_ret = 0;
    Window *children = NULL;
    unsigned int nchildren = 0;
    g_x11_last_error = 0;
    Status st = ctx->api.XQueryTree(ctx->dpy, cur, &root_ret, &parent_ret, &children, &nchildren);
    if (children) ctx->api.XFree(children);
    if (!st || g_x11_last_error || parent_ret == 0 || parent_ret == cur) return false;
    cur = parent_ret;
  }
  return false;
}

static bool maybe_apply_wm_frame(X11Context *ctx, Window win, Window frame,
                                 int *left, int *top, int *right, int *bottom) {
  /* 1. Prefer EWMH _NET_FRAME_EXTENTS (left, right, top, bottom) set by the WM on the client. */
  if (ctx->a_net_frame_extents) {
    Atom actual_type = 0;
    int actual_format = 0;
    unsigned long nitems = 0;
    unsigned long bytes_after = 0;
    unsigned char *data = NULL;
    g_x11_last_error = 0;
    int rc = ctx->api.XGetWindowProperty(ctx->dpy, win, ctx->a_net_frame_extents, 0, 4, 0,
                                         X11_XA_CARDINAL, &actual_type, &actual_format,
                                         &nitems, &bytes_after, &data);
    bool applied = false;
    if (rc == 0 && !g_x11_last_error && data && actual_format == 32 && nitems >= 4) {
      const unsigned long *ext = (const unsigned long *)data;
      if (ext[0] <= 512UL && ext[1] <= 512UL && ext[2] <= 512UL && ext[3] <= 512UL) {
        applied = apply_wm_frame_extents(left, top, right, bottom,
                                         (long)ext[0], (long)ext[1],
                                         (long)ext[2], (long)ext[3]);
      }
    }
    if (data) ctx->api.XFree(data);
    if (applied) return true;
  }

  /* 2. Fallback for reparenting WMs that omit _NET_FRAME_EXTENTS: use the outer root-child frame. */
  if (frame != 0 && frame != win) {
    XWindowAttributes fattr;
    memset(&fattr, 0, sizeof(fattr));
    g_x11_last_error = 0;
    if (ctx->api.XGetWindowAttributes(ctx->dpy, frame, &fattr) && !g_x11_last_error &&
        fattr.map_state == X11_IS_VIEWABLE && fattr.c_class == X11_INPUT_OUTPUT) {
      int fl = fattr.x;
      int ft = fattr.y;
      int fr = fattr.x + fattr.width + 2 * fattr.border_width;
      int fb = fattr.y + fattr.height + 2 * fattr.border_width;
      if (apply_reparented_frame_bounds(left, top, right, bottom, fl, ft, fr, fb)) {
        return true;
      }
    }
  }
  return false;
}

static bool window_shape_contains_point(X11Context *ctx, Window w, int local_x, int local_y,
                                        const XWindowAttributes *attr) {
  if (!ctx->xshape_ready) return true;

  if (attr->c_class == X11_INPUT_OUTPUT) {
    int count = -1, ordering = 0;
    g_x11_last_error = 0;
    XRectangle *rects = ctx->api.XShapeGetRectangles(ctx->dpy, w, X11_SHAPE_BOUNDING,
                                                     &count, &ordering);
    if (!g_x11_last_error && count >= 0) {
      bool hit = point_in_xrects(rects, count, local_x, local_y);
      if (rects) ctx->api.XFree(rects);
      if (!hit) return false;
    } else if (rects) {
      ctx->api.XFree(rects);
    }
  }

  int count = -1, ordering = 0;
  g_x11_last_error = 0;
  XRectangle *rects = ctx->api.XShapeGetRectangles(ctx->dpy, w, X11_SHAPE_INPUT,
                                                   &count, &ordering);
  if (!g_x11_last_error && count >= 0) {
    bool hit = point_in_xrects(rects, count, local_x, local_y);
    if (rects) ctx->api.XFree(rects);
    if (!hit) return false;
  } else if (rects) {
    ctx->api.XFree(rects);
  }
  return true;
}

typedef enum {
  INPUT_HIT_NONE = 0,
  INPUT_HIT_EXCLUDED = 1,
  INPUT_HIT_WINDOW = 2,
} InputHitKind;

/*
 * Walk the real X11 window stacking tree top-to-bottom to determine which window
 * would actually receive XTest pointer/button events at root coordinates (px, py).
 * Unlike snap-candidate enumeration, this NEVER ignores Dock windows, override-redirect
 * popups/menus, or InputOnly blockers — it skips ONLY excluded overlay XIDs (and a
 * reparenting WM frame wrapping an excluded overlay) plus click-through XShape holes.
 *
 * An excluded overlay is transparent at its own level: the walk keeps checking the
 * lower siblings in the same parent, so a virtual root or shared container holding
 * both the overlay and the source client still reaches the client. A parent is
 * skipped as a whole only when the overlay was the only thing under the point inside
 * it (a WM frame dedicated to the overlay); INPUT_HIT_EXCLUDED reports exactly that.
 */
static InputHitKind find_input_window_at_rec(X11Context *ctx, Window parent,
                                             int px, int py,
                                             const uint32_t *exclude, size_t exclude_count,
                                             int depth, Window *out_win) {
  Window root_ret = 0, parent_ret = 0;
  Window *children = NULL;
  unsigned int nchildren = 0;
  g_x11_last_error = 0;
  if (!ctx->api.XQueryTree(ctx->dpy, parent, &root_ret, &parent_ret, &children, &nchildren) ||
      g_x11_last_error || !children) {
    if (children) ctx->api.XFree(children);
    return INPUT_HIT_NONE;
  }

  bool saw_excluded = false;
  for (unsigned int idx = nchildren; idx > 0; idx--) {
    Window w = children[idx - 1];
    XWindowAttributes attr;
    memset(&attr, 0, sizeof(attr));
    g_x11_last_error = 0;
    if (!ctx->api.XGetWindowAttributes(ctx->dpy, w, &attr) || g_x11_last_error) continue;
    if (attr.map_state != X11_IS_VIEWABLE) continue;
    int bw = attr.border_width > 0 ? attr.border_width : 0;
    int outer_right = attr.x + attr.width + 2 * bw;
    int outer_bottom = attr.y + attr.height + 2 * bw;
    if (px < attr.x || px >= outer_right || py < attr.y || py >= outer_bottom) continue;

    int local_x = px - (attr.x + bw);
    int local_y = py - (attr.y + bw);
    if (!window_shape_contains_point(ctx, w, local_x, local_y, &attr)) continue;

    if (w <= 0xFFFFFFFFUL && is_excluded_hwnd((uint32_t)w, exclude, exclude_count)) {
      saw_excluded = true;
      continue;
    }

    if (depth < 16) {
      InputHitKind sub = find_input_window_at_rec(ctx, w, local_x, local_y,
                                                  exclude, exclude_count, depth + 1, out_win);
      if (sub == INPUT_HIT_WINDOW) {
        ctx->api.XFree(children);
        return INPUT_HIT_WINDOW;
      }
      if (sub == INPUT_HIT_EXCLUDED) {
        /* Only the overlay was under the point inside w: w is its dedicated frame. */
        saw_excluded = true;
        continue;
      }
    }

    *out_win = w;
    ctx->api.XFree(children);
    return INPUT_HIT_WINDOW;
  }

  ctx->api.XFree(children);
  return saw_excluded ? INPUT_HIT_EXCLUDED : INPUT_HIT_NONE;
}

static bool find_input_window_at(X11Context *ctx, int x, int y,
                                 const uint32_t *exclude, size_t exclude_count,
                                 Window *out_win) {
  *out_win = 0;
  return find_input_window_at_rec(ctx, ctx->root, x, y, exclude, exclude_count, 0, out_win) ==
         INPUT_HIT_WINDOW;
}

/* The single hit-test used by window-at, scroll-target and scroll. */
static InputOwner find_input_owner_at(X11Context *ctx, const WindowEntry *entries, size_t count,
                                      int x, int y, const uint32_t *exclude,
                                      size_t exclude_count) {
  Window input_win = 0;
  if (!find_input_window_at(ctx, x, y, exclude, exclude_count, &input_win)) {
    return (InputOwner){NULL, false};
  }
  bool client_match[MAX_WINDOWS];
  bool frame_match[MAX_WINDOWS];
  for (size_t i = 0; i < count; i++) {
    const WindowEntry *w = &entries[i];
    bool inside = window_contains_point(w, x, y);
    client_match[i] = inside && window_is_same_or_descendant(ctx, input_win, (Window)w->hwnd);
    frame_match[i] = inside && !client_match[i] && w->frame != 0 && w->frame != w->hwnd &&
                     window_is_same_or_descendant(ctx, input_win, (Window)w->frame);
  }
  return pick_input_owner(entries, count, x, y, exclude, exclude_count, client_match,
                          frame_match);
}

/* _NET_CLIENT_LIST is in mapping order, not z-order: reorder by the frames' real root stacking.
 * Runs while entries[i].frame is still the root-level ancestor; chains move with their entries. */
static void sort_by_root_stacking(X11Context *ctx, WindowEntry *entries, AncestorChain *chains,
                                  size_t count) {
  Window root_ret = 0, parent_ret = 0;
  Window *children = NULL;
  unsigned int nchildren = 0;
  g_x11_last_error = 0;
  if (!ctx->api.XQueryTree(ctx->dpy, ctx->root, &root_ret, &parent_ret, &children, &nchildren) ||
      g_x11_last_error || !children) {
    if (children) ctx->api.XFree(children);
    return;
  }
  long rank[MAX_WINDOWS];
  for (size_t i = 0; i < count; i++) {
    rank[i] = -1;
    for (unsigned int c = 0; c < nchildren; c++) {
      if (children[c] == (Window)entries[i].frame) {
        rank[i] = (long)c;
        break;
      }
    }
  }
  ctx->api.XFree(children);
  /* Stable insertion sort, topmost (highest root child index) first. */
  for (size_t i = 1; i < count; i++) {
    WindowEntry entry = entries[i];
    AncestorChain chain = chains[i];
    long r = rank[i];
    size_t j = i;
    while (j > 0 && rank[j - 1] < r) {
      entries[j] = entries[j - 1];
      chains[j] = chains[j - 1];
      rank[j] = rank[j - 1];
      j--;
    }
    entries[j] = entry;
    chains[j] = chain;
    rank[j] = r;
  }
}

static bool inspect_window(X11Context *ctx, Window win, bool allow_override_redirect,
                           WindowEntry *out, AncestorChain *chain) {
  if (win == 0 || win == ctx->root || win > 0xFFFFFFFFUL) return false;
  XWindowAttributes attr;
  memset(&attr, 0, sizeof(attr));
  g_x11_last_error = 0;
  if (!ctx->api.XGetWindowAttributes(ctx->dpy, win, &attr) || g_x11_last_error) return false;
  if (attr.map_state != X11_IS_VIEWABLE) return false;
  if (attr.c_class != X11_INPUT_OUTPUT) return false;
  if (!allow_override_redirect && attr.override_redirect) return false;
  if (attr.width < MIN_WINDOW_SIDE || attr.height < MIN_WINDOW_SIDE) return false;

  if (prop_contains_atom(ctx, win, ctx->a_wm_state, ctx->a_wm_state_hidden, 0)) return false;
  if (prop_contains_atom(ctx, win, ctx->a_wm_window_type,
                         ctx->a_wm_window_type_desktop, ctx->a_wm_window_type_dock)) {
    return false;
  }

  int rx = 0, ry = 0;
  Window child = 0;
  g_x11_last_error = 0;
  if (!ctx->api.XTranslateCoordinates(ctx->dpy, win, ctx->root, 0, 0, &rx, &ry, &child) ||
      g_x11_last_error) {
    return false;
  }
  int client_left = rx;
  int client_top = ry;
  int client_right = rx + attr.width;
  int client_bottom = ry + attr.height;

  int snap_left = client_left;
  int snap_top = client_top;
  int snap_right = client_right;
  int snap_bottom = client_bottom;

  /* Root-level ancestor for stacking and the reparented-frame geometry fallback (whose size guard
   * rejects shared containers); assign_dedicated_frames narrows it for input ownership later. */
  collect_ancestors(ctx, win, chain);
  Window frame = chain->len > 0 ? chain->w[chain->len - 1] : 0;
  if (frame == 0 || frame > 0xFFFFFFFFUL) frame = win;

  if (!maybe_apply_wm_frame(ctx, win, frame, &snap_left, &snap_top, &snap_right, &snap_bottom)) {
    /* CSD window: trim invisible drop-shadow from both snap and scrollable client rects. */
    maybe_trim_gtk_extents(ctx, win, &snap_left, &snap_top, &snap_right, &snap_bottom);
    client_left = snap_left;
    client_top = snap_top;
    client_right = snap_right;
    client_bottom = snap_bottom;
  }

  if (snap_right - snap_left < MIN_WINDOW_SIDE || snap_bottom - snap_top < MIN_WINDOW_SIDE) {
    return false;
  }
  if (client_right - client_left < MIN_WINDOW_SIDE ||
      client_bottom - client_top < MIN_WINDOW_SIDE) {
    return false;
  }

  out->hwnd = (uint32_t)win;
  out->frame = (uint32_t)frame;
  out->pid = 0;
  out->has_pid = read_window_pid(ctx, win, &out->pid);
  out->left = snap_left;
  out->top = snap_top;
  out->right = snap_right;
  out->bottom = snap_bottom;
  out->client_left = client_left;
  out->client_top = client_top;
  out->client_right = client_right;
  out->client_bottom = client_bottom;
  return true;
}

static size_t enumerate_windows(X11Context *ctx, WindowEntry *out, size_t max_out) {
  if (max_out == 0) return 0;
  if (max_out > MAX_WINDOWS) max_out = MAX_WINDOWS;
  static AncestorChain chains[MAX_WINDOWS];

  /* 1. Try EWMH _NET_CLIENT_LIST_STACKING (bottom-to-top), then _NET_CLIENT_LIST (mapping order). */
  Atom props[2] = {ctx->a_client_list_stacking, ctx->a_client_list};
  for (int p = 0; p < 2; p++) {
    if (!props[p]) continue;
    Atom actual_type = 0;
    int actual_format = 0;
    unsigned long nitems = 0;
    unsigned long bytes_after = 0;
    unsigned char *data = NULL;
    g_x11_last_error = 0;
    int rc = ctx->api.XGetWindowProperty(ctx->dpy, ctx->root, props[p], 0, 4096, 0,
                                         X11_XA_WINDOW, &actual_type, &actual_format,
                                         &nitems, &bytes_after, &data);
    if (rc == 0 && !g_x11_last_error && data && actual_format == 32 && nitems > 0) {
      /* If the list exceeds 4096 entries, re-read the tail so frontmost windows win. */
      if (bytes_after > 0) {
        unsigned long total = nitems + (bytes_after / 4);
        long tail_offset = total > MAX_WINDOWS ? (long)(total - MAX_WINDOWS) : 0;
        unsigned char *tail_data = NULL;
        unsigned long tail_items = 0;
        unsigned long tail_after = 0;
        Atom tail_type = 0;
        int tail_fmt = 0;
        g_x11_last_error = 0;
        int trc = ctx->api.XGetWindowProperty(ctx->dpy, ctx->root, props[p], tail_offset,
                                              MAX_WINDOWS, 0, X11_XA_WINDOW, &tail_type,
                                              &tail_fmt, &tail_items, &tail_after, &tail_data);
        if (trc == 0 && !g_x11_last_error && tail_data && tail_fmt == 32 && tail_items > 0) {
          ctx->api.XFree(data);
          data = tail_data;
          nitems = tail_items;
        } else if (tail_data) {
          ctx->api.XFree(tail_data);
        }
      }
      const unsigned long *wins = (const unsigned long *)data;
      size_t count = 0;
      for (unsigned long idx = nitems; idx > 0 && count < max_out; idx--) {
        WindowEntry entry;
        if (inspect_window(ctx, (Window)wins[idx - 1], true, &entry, &chains[count])) {
          out[count++] = entry;
        }
      }
      ctx->api.XFree(data);
      if (props[p] == ctx->a_client_list) sort_by_root_stacking(ctx, out, chains, count);
      assign_dedicated_frames(out, chains, count);
      return count;
    }
    if (data) ctx->api.XFree(data);
  }

  /* 2. Fallback (bare X server without WM): XQueryTree top-level windows, top-to-bottom. */
  Window root_ret = 0, parent_ret = 0;
  Window *children = NULL;
  unsigned int nchildren = 0;
  g_x11_last_error = 0;
  if (!ctx->api.XQueryTree(ctx->dpy, ctx->root, &root_ret, &parent_ret, &children, &nchildren) ||
      g_x11_last_error || !children) {
    if (children) ctx->api.XFree(children);
    return 0;
  }
  size_t count = 0;
  for (unsigned int idx = nchildren; idx > 0 && count < max_out; idx--) {
    WindowEntry entry;
    if (inspect_window(ctx, children[idx - 1], false, &entry, &chains[count])) {
      out[count++] = entry;
    }
  }
  ctx->api.XFree(children);
  assign_dedicated_frames(out, chains, count);
  return count;
}

/* Minimal strict JSON request parser for flat SnapshotHelper request objects. */
typedef struct {
  bool has_id;
  long long id_num;
  char op[32];
  bool has_op;
  bool has_x;
  double x;
  bool has_y;
  double y;
  bool has_hwnd;
  uint32_t hwnd;
  bool has_pid;
  bool pid_is_null;
  int32_t pid;
  bool has_delta;
  long delta;
  bool has_width;
  long width;
  bool has_height;
  long height;
  bool has_edge;
  long edge;
  bool has_encoding;
  char encoding[16];
  uint32_t exclude[MAX_EXCLUDE];
  size_t exclude_count;
} Request;

static const char *skip_ws(const char *p) {
  while (*p == ' ' || *p == '\t' || *p == '\r' || *p == '\n') p++;
  return p;
}

static const char *parse_json_string(const char *p, char *out, size_t out_cap) {
  if (*p != '"') return NULL;
  p++;
  size_t len = 0;
  while (*p && *p != '"') {
    unsigned char ch = (unsigned char)*p++;
    if (ch < 0x20) return NULL;
    if (ch == '\\') {
      char esc = *p++;
      if (!esc) return NULL;
      switch (esc) {
        case '"': ch = '"'; break;
        case '\\': ch = '\\'; break;
        case '/': ch = '/'; break;
        case 'b': ch = '\b'; break;
        case 'f': ch = '\f'; break;
        case 'n': ch = '\n'; break;
        case 'r': ch = '\r'; break;
        case 't': ch = '\t'; break;
        case 'u': {
          for (int i = 0; i < 4; i++) {
            if (!isxdigit((unsigned char)p[i])) return NULL;
          }
          p += 4;
          ch = '?';
          break;
        }
        default: return NULL;
      }
    }
    if (out && len + 1 < out_cap) out[len++] = (char)ch;
  }
  if (*p != '"') return NULL;
  if (out && out_cap > 0) out[len] = '\0';
  return p + 1;
}

static const char *parse_json_number(const char *p, double *out_val, bool *out_is_int,
                                     long long *out_int) {
  const char *start = p;
  if (*p == '-') p++;
  if (*p == '0') {
    p++;
  } else if (*p >= '1' && *p <= '9') {
    while (isdigit((unsigned char)*p)) p++;
  } else {
    return NULL;
  }
  bool is_int = true;
  if (*p == '.') {
    is_int = false;
    p++;
    if (!isdigit((unsigned char)*p)) return NULL;
    while (isdigit((unsigned char)*p)) p++;
  }
  if (*p == 'e' || *p == 'E') {
    is_int = false;
    p++;
    if (*p == '+' || *p == '-') p++;
    if (!isdigit((unsigned char)*p)) return NULL;
    while (isdigit((unsigned char)*p)) p++;
  }
  char buf[64];
  size_t len = (size_t)(p - start);
  if (len == 0 || len >= sizeof(buf)) return NULL;
  memcpy(buf, start, len);
  buf[len] = '\0';

  errno = 0;
  char *end = NULL;
  double d = strtod(buf, &end);
  if (errno != 0 || end != buf + len || !isfinite(d)) return NULL;
  if (out_val) *out_val = d;
  if (out_is_int) *out_is_int = is_int;
  if (out_int) {
    if (is_int) {
      errno = 0;
      long long iv = strtoll(buf, &end, 10);
      if (errno != 0 || end != buf + len) {
        if (out_is_int) *out_is_int = false;
        *out_int = 0;
      } else {
        *out_int = iv;
      }
    } else {
      *out_int = 0;
    }
  }
  return p;
}

static const char *skip_json_value(const char *p, int depth);

static const char *skip_json_value(const char *p, int depth) {
  if (depth > 16) return NULL;
  p = skip_ws(p);
  if (*p == '"') return parse_json_string(p, NULL, 0);
  if (*p == '-' || isdigit((unsigned char)*p)) return parse_json_number(p, NULL, NULL, NULL);
  if (strncmp(p, "true", 4) == 0) return p + 4;
  if (strncmp(p, "false", 5) == 0) return p + 5;
  if (strncmp(p, "null", 4) == 0) return p + 4;
  if (*p == '[') {
    p = skip_ws(p + 1);
    if (*p == ']') return p + 1;
    for (;;) {
      p = skip_json_value(p, depth + 1);
      if (!p) return NULL;
      p = skip_ws(p);
      if (*p == ']') return p + 1;
      if (*p != ',') return NULL;
      p++;
    }
  }
  if (*p == '{') {
    p = skip_ws(p + 1);
    if (*p == '}') return p + 1;
    for (;;) {
      p = skip_ws(p);
      p = parse_json_string(p, NULL, 0);
      if (!p) return NULL;
      p = skip_ws(p);
      if (*p != ':') return NULL;
      p = skip_json_value(p + 1, depth + 1);
      if (!p) return NULL;
      p = skip_ws(p);
      if (*p == '}') return p + 1;
      if (*p != ',') return NULL;
      p++;
    }
  }
  return NULL;
}

static bool parse_request(const char *line, Request *req) {
  memset(req, 0, sizeof(*req));
  const char *p = skip_ws(line);
  if (*p != '{') return false;
  p = skip_ws(p + 1);
  if (*p == '}') return true;

  for (;;) {
    char key[32];
    p = skip_ws(p);
    p = parse_json_string(p, key, sizeof(key));
    if (!p) return false;
    p = skip_ws(p);
    if (*p != ':') return false;
    p = skip_ws(p + 1);

    if (strcmp(key, "id") == 0) {
      if (strncmp(p, "null", 4) == 0) {
        req->has_id = false;
        p += 4;
      } else {
        double d = 0;
        bool is_int = false;
        long long iv = 0;
        p = parse_json_number(p, &d, &is_int, &iv);
        if (!p) return false;
        if (is_int) {
          req->has_id = true;
          req->id_num = iv;
        }
      }
    } else if (strcmp(key, "op") == 0) {
      if (*p == '"') {
        p = parse_json_string(p, req->op, sizeof(req->op));
        if (!p) return false;
        req->has_op = true;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "x") == 0 || strcmp(key, "y") == 0) {
      double d = 0;
      const char *np = parse_json_number(p, &d, NULL, NULL);
      if (np) {
        if (key[0] == 'x') {
          req->has_x = true;
          req->x = d;
        } else {
          req->has_y = true;
          req->y = d;
        }
        p = np;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "hwnd") == 0) {
      double d = 0;
      bool is_int = false;
      long long iv = 0;
      const char *np = parse_json_number(p, &d, &is_int, &iv);
      if (np) {
        if (is_int && iv > 0 && iv <= 0xFFFFFFFFLL) {
          req->has_hwnd = true;
          req->hwnd = (uint32_t)iv;
        }
        p = np;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "pid") == 0) {
      if (strncmp(p, "null", 4) == 0) {
        req->pid_is_null = true;
        req->has_pid = false;
        p += 4;
      } else {
        double d = 0;
        bool is_int = false;
        long long iv = 0;
        const char *np = parse_json_number(p, &d, &is_int, &iv);
        if (np) {
          if (is_int && iv > 0 && iv <= INT32_MAX) {
            req->has_pid = true;
            req->pid_is_null = false;
            req->pid = (int32_t)iv;
          }
          p = np;
        } else {
          p = skip_json_value(p, 0);
          if (!p) return false;
        }
      }
    } else if (strcmp(key, "delta") == 0) {
      double d = 0;
      bool is_int = false;
      long long iv = 0;
      const char *np = parse_json_number(p, &d, &is_int, &iv);
      if (np) {
        if (is_int && iv >= LONG_MIN && iv <= LONG_MAX) {
          req->has_delta = true;
          req->delta = (long)iv;
        }
        p = np;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "width") == 0 || strcmp(key, "height") == 0 ||
               strcmp(key, "edge") == 0) {
      double d = 0;
      bool is_int = false;
      long long iv = 0;
      const char *np = parse_json_number(p, &d, &is_int, &iv);
      if (np) {
        if (is_int && iv >= 0 && iv <= MAX_FRAME_DIM) {
          if (key[0] == 'w') {
            req->has_width = true;
            req->width = (long)iv;
          } else if (key[0] == 'h') {
            req->has_height = true;
            req->height = (long)iv;
          } else {
            req->has_edge = true;
            req->edge = (long)iv;
          }
        }
        p = np;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "encoding") == 0) {
      if (*p == '"') {
        p = parse_json_string(p, req->encoding, sizeof(req->encoding));
        if (!p) return false;
        req->has_encoding = true;
      } else {
        p = skip_json_value(p, 0);
        if (!p) return false;
      }
    } else if (strcmp(key, "exclude") == 0 && *p == '[') {
      p = skip_ws(p + 1);
      if (*p != ']') {
        for (;;) {
          p = skip_ws(p);
          double d = 0;
          bool is_int = false;
          long long iv = 0;
          const char *np = parse_json_number(p, &d, &is_int, &iv);
          if (np) {
            if (is_int && iv > 0 && iv <= 0xFFFFFFFFLL && req->exclude_count < MAX_EXCLUDE) {
              req->exclude[req->exclude_count++] = (uint32_t)iv;
            }
            p = np;
          } else {
            p = skip_json_value(p, 1);
            if (!p) return false;
          }
          p = skip_ws(p);
          if (*p == ']') break;
          if (*p != ',') return false;
          p++;
        }
      }
      p++; /* consume ']' */
    } else {
      p = skip_json_value(p, 0);
      if (!p) return false;
    }

    p = skip_ws(p);
    if (*p == '}') {
      p = skip_ws(p + 1);
      return *p == '\0';
    }
    if (*p != ',') return false;
    p++;
  }
}

/* XTest wheel events inherit the real keyboard/pointer state; never alter that state, refuse instead. */
static bool scroll_input_state_safe(unsigned int mask) {
  return (mask & X11_UNSAFE_SCROLL_STATE) == 0;
}

static bool double_to_coord(double v, int *out) {
  if (!isfinite(v)) return false;
  double r = floor(v + 0.5);
  if (r < -1000000.0 || r > 1000000.0) return false;
  *out = (int)r;
  return true;
}

static void print_id_prefix(const Request *req) {
  if (req->has_id) {
    printf("{\"id\":%lld,", req->id_num);
  } else {
    printf("{\"id\":null,");
  }
}

static bool perform_scroll(X11Context *ctx, const Request *req) {
  int x = 0, y = 0;
  if (!ctx->xtest_ready || !req->has_hwnd || !req->has_x || !req->has_y || !req->has_delta) {
    return false;
  }
  if (!double_to_coord(req->x, &x) || !double_to_coord(req->y, &y)) return false;
  int clicks = compute_scroll_clicks(req->delta);
  if (clicks <= 0) return false;

  /* Verify the real X11 input window at (x, y) belongs to the target client's scrollable area
   * (rejecting Docks, override-redirect popups/menus, InputOnly blockers and WM frames), and the
   * client still has the PID that was captured. */
  WindowEntry windows[MAX_WINDOWS];
  size_t count = enumerate_windows(ctx, windows, MAX_WINDOWS);
  InputOwner owner = find_input_owner_at(ctx, windows, count, x, y,
                                         req->exclude, req->exclude_count);
  const WindowEntry *hit = owner.entry;
  if (!hit || !owner.in_client || hit->hwnd != req->hwnd) return false;
  if (req->has_pid) {
    if (!hit->has_pid || hit->pid != req->pid) return false;
  } else if (req->pid_is_null) {
    if (hit->has_pid) return false;
  }

  /* Save pointer position so scrolling does not permanently move the user's cursor, and
   * confirm no modifier or mouse button is held before moving the pointer or injecting. */
  Window q_root = 0, q_child = 0;
  int saved_x = 0, saved_y = 0, win_x = 0, win_y = 0;
  unsigned int mask = 0;
  Bool had_pointer = ctx->api.XQueryPointer(ctx->dpy, ctx->root, &q_root, &q_child,
                                            &saved_x, &saved_y, &win_x, &win_y, &mask);
  if (!had_pointer || !scroll_input_state_safe(mask)) return false;

  ctx->api.XTestFakeMotionEvent(ctx->dpy, ctx->screen, x, y, 0);
  for (int i = 0; i < clicks; i++) {
    ctx->api.XTestFakeButtonEvent(ctx->dpy, 5, 1, 0);
    ctx->api.XTestFakeButtonEvent(ctx->dpy, 5, 0, 0);
  }
  ctx->api.XSync(ctx->dpy, 0);
  ctx->api.XTestFakeMotionEvent(ctx->dpy, ctx->screen, saved_x, saved_y, 0);
  ctx->api.XFlush(ctx->dpy);
  return true;
}

/* Fixed allowlist of display labels for on-demand show-keys (modifier-first). */
static const char *const KEY_LABELS[] = {
    "Ctrl",  "Alt",  "Shift", "Super", "Enter", "Tab",  "Space", "Backspace",
    "\xe2\x86\x90", "\xe2\x86\x91", "\xe2\x86\x92", "\xe2\x86\x93",
    "Delete", "Esc",
    "0", "1", "2", "3", "4", "5", "6", "7", "8", "9",
    "A", "B", "C", "D", "E", "F", "G", "H", "I", "J", "K", "L", "M",
    "N", "O", "P", "Q", "R", "S", "T", "U", "V", "W", "X", "Y", "Z",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
};

#define KEY_SLOT_COUNT ((int)(sizeof(KEY_LABELS) / sizeof(KEY_LABELS[0])))

static int keysym_to_slot(KeySym sym) {
  switch (sym) {
    case 0xffe3ul: /* XK_Control_L */
    case 0xffe4ul: /* XK_Control_R */
      return 0;
    case 0xffe9ul: /* XK_Alt_L */
    case 0xffeaul: /* XK_Alt_R */
    case 0xfe03ul: /* XK_ISO_Level3_Shift */
      return 1;
    case 0xffe1ul: /* XK_Shift_L */
    case 0xffe2ul: /* XK_Shift_R */
      return 2;
    case 0xffebul: /* XK_Super_L */
    case 0xffecul: /* XK_Super_R */
      return 3;
    case 0xff0dul: /* XK_Return */
    case 0xff8dul: /* XK_KP_Enter */
      return 4;
    case 0xff09ul: /* XK_Tab */
    case 0xfe20ul: /* XK_ISO_Left_Tab */
      return 5;
    case 0x0020ul: /* XK_space */
      return 6;
    case 0xff08ul: /* XK_BackSpace */
      return 7;
    case 0xff51ul: /* XK_Left */
    case 0xff96ul: /* XK_KP_Left */
      return 8;
    case 0xff52ul: /* XK_Up */
    case 0xff97ul: /* XK_KP_Up */
      return 9;
    case 0xff53ul: /* XK_Right */
    case 0xff98ul: /* XK_KP_Right */
      return 10;
    case 0xff54ul: /* XK_Down */
    case 0xff99ul: /* XK_KP_Down */
      return 11;
    case 0xfffful: /* XK_Delete */
    case 0xff9ful: /* XK_KP_Delete */
      return 12;
    case 0xff1bul: /* XK_Escape */
      return 13;
    default:
      break;
  }
  if (sym >= 0x0030ul && sym <= 0x0039ul) return 14 + (int)(sym - 0x0030ul);
  if (sym >= 0xffb0ul && sym <= 0xffb9ul) return 14 + (int)(sym - 0xffb0ul);
  if (sym >= 0x0041ul && sym <= 0x005aul) return 24 + (int)(sym - 0x0041ul);
  if (sym >= 0x0061ul && sym <= 0x007aul) return 24 + (int)(sym - 0x0061ul);
  if (sym >= 0xffbeul && sym <= 0xffc9ul) return 50 + (int)(sym - 0xffbeul);
  return -1;
}

static size_t collect_key_labels_from_syms(const KeySym *syms, size_t count,
                                           const char **out, size_t max_out) {
  bool present[KEY_SLOT_COUNT];
  memset(present, 0, sizeof(present));
  for (size_t i = 0; i < count; i++) {
    int slot = keysym_to_slot(syms[i]);
    if (slot >= 0 && slot < KEY_SLOT_COUNT) present[slot] = true;
  }
  size_t emitted = 0;
  for (int slot = 0; slot < KEY_SLOT_COUNT && emitted < max_out; slot++) {
    if (present[slot]) out[emitted++] = KEY_LABELS[slot];
  }
  return emitted;
}

/* On-demand instantaneous keymap query (no hooks, no history, never persistent). */
static int query_pressed_keys(X11Context *ctx, const char **out, size_t max_out) {
  if (!ctx->api.XQueryKeymap ||
      (!ctx->api.XkbKeycodeToKeysym && !ctx->api.XKeycodeToKeysym)) {
    return -1;
  }
  char keymap[32];
  memset(keymap, 0, sizeof(keymap));
  g_x11_last_error = 0;
  ctx->api.XQueryKeymap(ctx->dpy, keymap);
  if (g_x11_last_error) return -1;

  KeySym syms[256];
  size_t nsyms = 0;
  for (unsigned int kc = 8; kc < 256; kc++) {
    if (((unsigned char)keymap[kc >> 3] & (1u << (kc & 7u))) == 0) continue;
    KeySym sym = ctx->api.XkbKeycodeToKeysym
                     ? ctx->api.XkbKeycodeToKeysym(ctx->dpy, (KeyCode)kc, 0, 0)
                     : ctx->api.XKeycodeToKeysym(ctx->dpy, (KeyCode)kc, 0);
    if (sym != 0) syms[nsyms++] = sym;
  }
  return (int)collect_key_labels_from_syms(syms, nsyms, out, max_out);
}

static bool compute_frame_output_size(int width, int height, int edge,
                                      int *out_w, int *out_h) {
  if (width <= 0 || height <= 0 || width > MAX_FRAME_DIM || height > MAX_FRAME_DIM) {
    return false;
  }
  if (edge < MIN_FRAME_EDGE || edge > MAX_FRAME_DIM) return false;
  int max_side = width > height ? width : height;
  int ow = width;
  int oh = height;
  if (max_side > edge) {
    long long sw = ((long long)width * edge + max_side / 2) / max_side;
    long long sh = ((long long)height * edge + max_side / 2) / max_side;
    if (sw < 1) sw = 1;
    if (sh < 1) sh = 1;
    if (sw > edge) sw = edge;
    if (sh > edge) sh = edge;
    ow = (int)sw;
    oh = (int)sh;
  }
  if ((uint64_t)ow * (uint64_t)oh > MAX_FRAME_PIXELS) return false;
  if (out_w) *out_w = ow;
  if (out_h) *out_h = oh;
  return true;
}

static uint8_t extract_channel_u8(unsigned long pixel, unsigned long mask) {
  if (mask == 0) return 0;
  unsigned long val = pixel & mask;
  unsigned int shift = 0;
  while (((mask >> shift) & 1ul) == 0) shift++;
  unsigned long shifted_mask = mask >> shift;
  unsigned long shifted_val = val >> shift;
  if (shifted_mask == 0xfful) return (uint8_t)shifted_val;
  return (uint8_t)((shifted_val * 255ul + shifted_mask / 2ul) / shifted_mask);
}

static bool perform_frame_capture(X11Context *ctx, const Request *req) {
  if (!ctx->api.XGetImage || !ctx->api.XDestroyImage) return false;
  if (!req->has_x || !req->has_y || !req->has_width || !req->has_height ||
      !req->has_edge || !req->has_encoding || strcmp(req->encoding, "bgra") != 0) {
    return false;
  }
  int x = 0, y = 0;
  if (!double_to_coord(req->x, &x) || !double_to_coord(req->y, &y)) return false;
  int width = (int)req->width;
  int height = (int)req->height;
  int edge = (int)req->edge;
  int out_w = 0, out_h = 0;
  if (!compute_frame_output_size(width, height, edge, &out_w, &out_h)) return false;

  XWindowAttributes root_attr;
  memset(&root_attr, 0, sizeof(root_attr));
  g_x11_last_error = 0;
  if (!ctx->api.XGetWindowAttributes(ctx->dpy, ctx->root, &root_attr) || g_x11_last_error) {
    return false;
  }
  if (x < 0 || y < 0 || root_attr.width <= 0 || root_attr.height <= 0 ||
      (long long)x + width > root_attr.width || (long long)y + height > root_attr.height) {
    return false;
  }

  g_x11_last_error = 0;
  XImage *img = ctx->api.XGetImage(ctx->dpy, ctx->root, x, y,
                                   (unsigned int)width, (unsigned int)height,
                                   ~0ul, X11_Z_PIXMAP);
  if (!img || g_x11_last_error || !img->data || img->width != width || img->height != height) {
    if (img) ctx->api.XDestroyImage(img);
    return false;
  }

  size_t byte_len = (size_t)out_w * (size_t)out_h * 4u;
  uint8_t *bgra = malloc(byte_len);
  if (!bgra) {
    ctx->api.XDestroyImage(img);
    return false;
  }

  bool fast_bgra = (img->bits_per_pixel == 32 && img->byte_order == X11_LSB_FIRST &&
                    img->red_mask == 0xff0000ul && img->green_mask == 0x00ff00ul &&
                    img->blue_mask == 0x0000fful && img->bytes_per_line >= width * 4);
  if (!fast_bgra && !ctx->api.XGetPixel) {
    free(bgra);
    ctx->api.XDestroyImage(img);
    return false;
  }

  if (fast_bgra && out_w == width && out_h == height) {
    for (int row = 0; row < height; row++) {
      const uint8_t *src = (const uint8_t *)img->data + (size_t)row * (size_t)img->bytes_per_line;
      uint8_t *dst = bgra + (size_t)row * (size_t)width * 4u;
      for (int col = 0; col < width; col++) {
        dst[col * 4 + 0] = src[col * 4 + 0];
        dst[col * 4 + 1] = src[col * 4 + 1];
        dst[col * 4 + 2] = src[col * 4 + 2];
        dst[col * 4 + 3] = 0xffu;
      }
    }
  } else {
    for (int dy = 0; dy < out_h; dy++) {
      int sy = (int)(((long long)dy * height) / out_h);
      if (sy >= height) sy = height - 1;
      const uint8_t *src_row =
          fast_bgra ? (const uint8_t *)img->data + (size_t)sy * (size_t)img->bytes_per_line : NULL;
      uint8_t *dst_row = bgra + (size_t)dy * (size_t)out_w * 4u;
      for (int dx = 0; dx < out_w; dx++) {
        int sx = (int)(((long long)dx * width) / out_w);
        if (sx >= width) sx = width - 1;
        if (fast_bgra) {
          dst_row[dx * 4 + 0] = src_row[sx * 4 + 0];
          dst_row[dx * 4 + 1] = src_row[sx * 4 + 1];
          dst_row[dx * 4 + 2] = src_row[sx * 4 + 2];
          dst_row[dx * 4 + 3] = 0xffu;
        } else {
          unsigned long px = ctx->api.XGetPixel(img, sx, sy);
          dst_row[dx * 4 + 0] = extract_channel_u8(px, img->blue_mask);
          dst_row[dx * 4 + 1] = extract_channel_u8(px, img->green_mask);
          dst_row[dx * 4 + 2] = extract_channel_u8(px, img->red_mask);
          dst_row[dx * 4 + 3] = 0xffu;
        }
      }
    }
  }

  ctx->api.XDestroyImage(img);

  print_id_prefix(req);
  printf("\"width\":%d,\"height\":%d,\"encoding\":\"bgra\",\"byteLength\":%zu}\n",
         out_w, out_h, byte_len);
  fflush(stdout);
  size_t written = fwrite(bgra, 1, byte_len, stdout);
  free(bgra);
  fflush(stdout);
  return written == byte_len;
}

static void handle_request(X11Context *ctx, const Request *req) {
  if (!req->has_op) {
    print_id_prefix(req);
    printf("\"error\":\"unknown-op\"}\n");
    return;
  }

  if (strcmp(req->op, "windows") == 0) {
    WindowEntry windows[MAX_WINDOWS];
    size_t count = enumerate_windows(ctx, windows, MAX_WINDOWS);
    print_id_prefix(req);
    printf("\"windows\":[");
    for (size_t i = 0; i < count; i++) {
      const WindowEntry *w = &windows[i];
      if (i > 0) putchar(',');
      if (w->has_pid) {
        printf("{\"hwnd\":%" PRIu32 ",\"pid\":%" PRId32 ",\"rect\":[%d,%d,%d,%d]}",
               w->hwnd, w->pid, w->left, w->top, w->right, w->bottom);
      } else {
        printf("{\"hwnd\":%" PRIu32 ",\"pid\":null,\"rect\":[%d,%d,%d,%d]}",
               w->hwnd, w->left, w->top, w->right, w->bottom);
      }
    }
    printf("]}\n");
    return;
  }

  if (strcmp(req->op, "window-at") == 0) {
    int x = 0, y = 0;
    if (!req->has_x || !req->has_y || !double_to_coord(req->x, &x) || !double_to_coord(req->y, &y)) {
      print_id_prefix(req);
      printf("\"error\":\"invalid-request\"}\n");
      return;
    }
    WindowEntry windows[MAX_WINDOWS];
    size_t count = enumerate_windows(ctx, windows, MAX_WINDOWS);
    const WindowEntry *hit = find_input_owner_at(ctx, windows, count, x, y,
                                                 req->exclude, req->exclude_count).entry;
    print_id_prefix(req);
    printf("\"hwnd\":%" PRIu32 "}\n", hit ? hit->hwnd : 0u);
    return;
  }

  if (strcmp(req->op, "scroll-target") == 0) {
    int x = 0, y = 0;
    if (!req->has_x || !req->has_y || !double_to_coord(req->x, &x) || !double_to_coord(req->y, &y)) {
      print_id_prefix(req);
      printf("\"ok\":false}\n");
      return;
    }
    WindowEntry windows[MAX_WINDOWS];
    size_t count = enumerate_windows(ctx, windows, MAX_WINDOWS);
    InputOwner owner = find_input_owner_at(ctx, windows, count, x, y,
                                           req->exclude, req->exclude_count);
    const WindowEntry *hit = owner.entry;
    if (!hit || !owner.in_client) {
      print_id_prefix(req);
      printf("\"ok\":false}\n");
      return;
    }
    print_id_prefix(req);
    if (hit->has_pid) {
      printf("\"hwnd\":%" PRIu32 ",\"pid\":%" PRId32 "}\n", hit->hwnd, hit->pid);
    } else {
      printf("\"hwnd\":%" PRIu32 ",\"pid\":null}\n", hit->hwnd);
    }
    return;
  }

  if (strcmp(req->op, "scroll") == 0) {
    bool ok = perform_scroll(ctx, req);
    print_id_prefix(req);
    printf("\"ok\":%s}\n", ok ? "true" : "false");
    return;
  }

  if (strcmp(req->op, "elements") == 0) {
    print_id_prefix(req);
    printf("\"rects\":[]}\n");
    return;
  }

  if (strcmp(req->op, "keys") == 0) {
    const char *labels[MAX_KEY_LABELS];
    int count = query_pressed_keys(ctx, labels, MAX_KEY_LABELS);
    print_id_prefix(req);
    if (count < 0) {
      printf("\"keys\":null}\n");
      return;
    }
    printf("\"keys\":[");
    for (int i = 0; i < count; i++) {
      if (i > 0) putchar(',');
      printf("\"%s\"", labels[i]);
    }
    printf("]}\n");
    return;
  }

  if (strcmp(req->op, "frame") == 0) {
    if (!perform_frame_capture(ctx, req)) {
      print_id_prefix(req);
      printf("\"error\":\"capture-unavailable\"}\n");
    }
    return;
  }

  print_id_prefix(req);
  printf("\"error\":\"unknown-op\"}\n");
}

static int run_self_test(void) {
  long num = -1;
  /* 1. Local DISPLAY and Wayland rejection tests. */
  if (!parse_local_display_number(":0", NULL, "x11", &num) || num != 0) return 1;
  if (!parse_local_display_number(":97", "", NULL, &num) || num != 97) return 2;
  if (!parse_local_display_number(":12.0", NULL, "x11", &num) || num != 12) return 3;
  if (parse_local_display_number(":0", "wayland-0", "x11", &num)) return 4;
  if (parse_local_display_number(":0", NULL, "wayland", &num)) return 5;
  if (parse_local_display_number("127.0.0.1:0", NULL, "x11", &num)) return 6;
  if (parse_local_display_number("localhost:10.0", NULL, "x11", &num)) return 7;
  if (parse_local_display_number("", NULL, "x11", &num)) return 8;
  if (parse_local_display_number(":-1", NULL, "x11", &num)) return 9;
  if (parse_local_display_number(":70000", NULL, "x11", &num)) return 10;

  /* 2. Scroll delta bounds & click capping. */
  if (compute_scroll_clicks(0) != 0) return 11;
  if (compute_scroll_clicks(40) != 0) return 12;
  if (compute_scroll_clicks(-121) != 0) return 13;
  if (compute_scroll_clicks(-1) != 1) return 14;
  if (compute_scroll_clicks(-40) != 1) return 15;
  if (compute_scroll_clicks(-80) != 2) return 16;
  if (compute_scroll_clicks(-120) != 3) return 17;

  /* 3. CSD _GTK_FRAME_EXTENTS trimming, SSD _NET_FRAME_EXTENTS expansion, and reparented frame bounds. */
  int l = 100, t = 200, r = 500, b = 600;
  if (!apply_csd_frame_extents(&l, &t, &r, &b, 10, 10, 8, 12)) return 18;
  if (l != 110 || t != 208 || r != 490 || b != 588) return 19;
  if (apply_csd_frame_extents(&l, &t, &r, &b, 300, 300, 0, 0)) return 20;

  int wl = 604, wt = 130, wr = 916, wb = 356;
  if (!apply_wm_frame_extents(&wl, &wt, &wr, &wb, 4, 4, 30, 4)) return 32;
  if (wl != 600 || wt != 100 || wr != 920 || wb != 360) return 33;
  if (apply_wm_frame_extents(&wl, &wt, &wr, &wb, 0, 0, 0, 0)) return 34;
  if (apply_wm_frame_extents(&wl, &wt, &wr, &wb, -1, 0, 30, 0)) return 35;
  if (apply_wm_frame_extents(&wl, &wt, &wr, &wb, 0, 0, 600, 0)) return 36;

  int fl = 604, ft = 130, fr = 916, fb = 356;
  if (!apply_reparented_frame_bounds(&fl, &ft, &fr, &fb, 600, 100, 920, 360)) return 37;
  if (fl != 600 || ft != 100 || fr != 920 || fb != 360) return 38;
  /* Multi-window container much larger than client must be rejected. */
  if (apply_reparented_frame_bounds(&fl, &ft, &fr, &fb, 0, 0, 1920, 1080)) return 39;

  /* 4. Window hit-testing, exclusion, SSD snap vs client rect separation, and XShape rects. */
  WindowEntry list[3] = {
      {999, 999, true, 100, 0, 0, 800, 600, 0, 0, 800, 600},          /* overlay */
      {200, 201, true, 2000, 50, 20, 300, 300, 54, 50, 296, 296},     /* SSD front window (titlebar y=20..50) */
      {100, 100, true, 1000, 0, 0, 500, 500, 0, 0, 500, 500},         /* back window */
  };
  uint32_t excl[1] = {999};
  /* The real input owner decides, not list order: input in window 100's client at a point where
   * window 200 is listed first (click-through front window, or a client list in mapping order). */
  bool cm[3] = {false, true, true}, fm[3] = {false, false, false};
  InputOwner owner = pick_input_owner(list, 3, 100, 100, excl, 1, cm, fm);
  if (owner.entry != &list[1] || !owner.in_client) return 21;
  bool cm_back[3] = {false, false, true};
  owner = pick_input_owner(list, 3, 100, 100, excl, 1, cm_back, fm);
  if (owner.entry != &list[2] || !owner.in_client) return 22;
  /* Hovering SSD titlebar (100, 30): frame-only match snaps window 200 but is not scrollable. */
  bool cm_none[3] = {false, false, false}, fm_title[3] = {false, true, false};
  owner = pick_input_owner(list, 3, 100, 30, excl, 1, cm_none, fm_title);
  if (owner.entry != &list[1] || owner.in_client) return 40;
  /* Excluded overlay, points outside the window, or no input owner never match. */
  bool cm_overlay[3] = {true, false, false};
  if (pick_input_owner(list, 3, 100, 100, excl, 1, cm_overlay, fm).entry != NULL) return 23;
  if (pick_input_owner(list, 3, 600, 500, excl, 1, cm_back, fm).entry != NULL) return 53;
  if (pick_input_owner(list, 3, 100, 100, excl, 1, cm_none, fm).entry != NULL) return 54;
  /* A frame shared by several candidates (virtual root / container) must not pick one of them. */
  WindowEntry shared[2] = {
      {300, 50, true, 1, 0, 0, 400, 400, 0, 0, 400, 400},
      {301, 50, true, 2, 0, 0, 400, 400, 0, 0, 400, 400},
  };
  bool cm_s[2] = {false, false}, fm_s[2] = {true, true};
  if (pick_input_owner(shared, 2, 10, 10, NULL, 0, cm_s, fm_s).entry != NULL) return 55;
  /* Clients in one virtual root keep their own decoration frames; the virtual root is nobody's. */
  WindowEntry vroot[3] = {
      {0x10, 0x99, true, 1, 0, 0, 400, 400, 0, 30, 400, 400},
      {0x20, 0x99, true, 2, 500, 0, 900, 400, 500, 30, 900, 400},
      {0x30, 0x31, true, 3, 0, 500, 400, 900, 0, 530, 400, 900},
  };
  AncestorChain vchains[3] = {
      {{0x10, 0x11, 0x99}, 3},
      {{0x20, 0x21, 0x99}, 3},
      {{0x30, 0x31}, 2},
  };
  assign_dedicated_frames(vroot, vchains, 3);
  if (vroot[0].frame != 0x11 || vroot[1].frame != 0x21) return 56;
  if (vroot[2].frame != 0x31) return 57;
  vchains[2].len = 0; /* failed ancestor walk: the client is its own frame */
  assign_dedicated_frames(vroot, vchains, 3);
  if (vroot[2].frame != 0x30) return 58;

  XRectangle shape_rects[1] = {{10, 10, 40, 20}};
  if (point_in_xrects(NULL, 0, 15, 15)) return 41;
  if (!point_in_xrects(shape_rects, 1, 15, 15)) return 42;
  if (point_in_xrects(shape_rects, 1, 5, 15)) return 43;
  if (sizeof(XRectangle) != 8) return 44;

  /* 5. Strict JSON request parsing. */
  Request req;
  if (!parse_request("{\"id\":7,\"op\":\"scroll\",\"hwnd\":2097153,\"pid\":4321,\"x\":120,\"y\":240,\"delta\":-80,\"exclude\":[999,1000]}", &req))
    return 24;
  if (!req.has_id || req.id_num != 7 || strcmp(req.op, "scroll") != 0 ||
      !req.has_hwnd || req.hwnd != 2097153u || !req.has_pid || req.pid != 4321 ||
      !req.has_x || req.x != 120.0 || !req.has_y || req.y != 240.0 ||
      !req.has_delta || req.delta != -80 || req.exclude_count != 2 ||
      req.exclude[0] != 999u || req.exclude[1] != 1000u)
    return 25;

  if (!parse_request("{\"id\":8,\"op\":\"scroll\",\"hwnd\":10,\"pid\":null,\"x\":1,\"y\":2,\"delta\":-40}", &req))
    return 26;
  if (req.has_pid || !req.pid_is_null) return 27;

  if (parse_request("not json", &req)) return 28;
  if (parse_request("[1,2,3]", &req)) return 29;
  if (parse_request("{\"id\":1,\"op\":\"windows\"} trailing", &req)) return 30;

  /* 6. Wheel injection is refused while modifiers or buttons are held; toggles are allowed. */
  if (!scroll_input_state_safe(0)) return 45;
  if (!scroll_input_state_safe((1u << 1) | (1u << 4))) return 46; /* Caps Lock + Num Lock */
  if (scroll_input_state_safe(1u << 0)) return 47;                /* Shift */
  if (scroll_input_state_safe(1u << 2)) return 48;                /* Control */
  if (scroll_input_state_safe(1u << 3)) return 49;                /* Alt (Mod1) */
  if (scroll_input_state_safe(1u << 6)) return 50;                /* Super (Mod4) */
  if (scroll_input_state_safe(1u << 8)) return 51;                /* Button1 held */
  if (scroll_input_state_safe((1u << 4) | (1u << 2))) return 52;  /* Num Lock + Control */

  /* 7. XWindowAttributes and XImage ABI sanity checks on LP64. */
  if (sizeof(unsigned long) == 8) {
    if (sizeof(XWindowAttributes) != 136 || offsetof(XWindowAttributes, map_state) != 92) {
      return 31;
    }
    if (sizeof(XImage) != 136 || offsetof(XImage, data) != 16 ||
        offsetof(XImage, bits_per_pixel) != 48 || offsetof(XImage, red_mask) != 56) {
      return 59;
    }
  }

  /* 8. Strict allowlist key label collection: modifier-first, dedup, 8-key cap, non-allowlisted ignored. */
  KeySym sample_syms[] = {
      0x0061ul,   /* 'a' -> "A" */
      0xffe4ul,   /* Control_R -> "Ctrl" */
      0xffe3ul,   /* Control_L -> deduplicated "Ctrl" */
      0xffe1ul,   /* Shift_L -> "Shift" */
      0x002ful,   /* '/' -> excluded */
      0x1004e2dul /* Unicode CJK -> excluded */
  };
  const char *labels[MAX_KEY_LABELS];
  size_t nlabels = collect_key_labels_from_syms(sample_syms, 6, labels, MAX_KEY_LABELS);
  if (nlabels != 3 || strcmp(labels[0], "Ctrl") != 0 || strcmp(labels[1], "Shift") != 0 ||
      strcmp(labels[2], "A") != 0) {
    return 60;
  }

  KeySym many_syms[] = {
      0xffe3ul, 0xffe9ul, 0xffe1ul, 0xffebul, 0xff0dul,
      0x0030ul, 0x0031ul, 0x0061ul, 0x0062ul, 0xffbeul,
  };
  nlabels = collect_key_labels_from_syms(many_syms, 10, labels, MAX_KEY_LABELS);
  if (nlabels != MAX_KEY_LABELS || strcmp(labels[0], "Ctrl") != 0 ||
      strcmp(labels[7], "A") != 0) {
    return 61;
  }

  /* 9. Frame output size bounds, proportional downscaling, and channel extraction. */
  int ow = 0, oh = 0;
  if (!compute_frame_output_size(640, 480, 1920, &ow, &oh) || ow != 640 || oh != 480) return 62;
  if (!compute_frame_output_size(3840, 2160, 1920, &ow, &oh) || ow != 1920 || oh != 1080) return 63;
  if (!compute_frame_output_size(1920, 1080, 960, &ow, &oh) || ow != 960 || oh != 540) return 64;
  if (compute_frame_output_size(0, 100, 960, &ow, &oh)) return 65;
  if (compute_frame_output_size(100, 100, 16, &ow, &oh)) return 66;
  if (extract_channel_u8(0x00336699ul, 0xff0000ul) != 0x33u ||
      extract_channel_u8(0x00336699ul, 0x00ff00ul) != 0x66u ||
      extract_channel_u8(0x00336699ul, 0x0000fful) != 0x99u) {
    return 67;
  }
  if (extract_channel_u8(0xf800ul, 0xf800ul) != 0xffu ||
      extract_channel_u8(0x07e0ul, 0x07e0ul) != 0xffu) {
    return 68;
  }

  /* 10. Frame request JSON parsing. */
  if (!parse_request("{\"id\":9,\"op\":\"frame\",\"x\":10,\"y\":20,\"width\":320,\"height\":240,\"edge\":960,\"encoding\":\"bgra\"}", &req)) {
    return 69;
  }
  if (!req.has_width || req.width != 320 || !req.has_height || req.height != 240 ||
      !req.has_edge || req.edge != 960 || !req.has_encoding || strcmp(req.encoding, "bgra") != 0) {
    return 70;
  }

  printf("self-test: ok\n");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--self-test") == 0) {
    return run_self_test();
  }
  if (argc != 1) {
    return 2;
  }

  X11Context ctx;
  if (!x11_ctx_open(&ctx)) {
    return 1;
  }

  setvbuf(stdout, NULL, _IOLBF, 0);
  char *line = malloc(MAX_LINE_BYTES);
  if (!line) {
    x11_ctx_close(&ctx);
    return 1;
  }

  while (fgets(line, MAX_LINE_BYTES, stdin) != NULL) {
    size_t len = strlen(line);
    if (len == MAX_LINE_BYTES - 1 && line[len - 1] != '\n') {
      /* Drain oversized line and skip safely. */
      int c;
      while ((c = getchar()) != '\n' && c != EOF) {}
      continue;
    }
    Request req;
    if (!parse_request(line, &req)) continue;
    handle_request(&ctx, &req);
    fflush(stdout);
  }

  free(line);
  x11_ctx_close(&ctx);
  return 0;
}
