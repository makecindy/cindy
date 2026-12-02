#define _GNU_SOURCE
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <linux/input.h>
#include <linux/joystick.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/ioctl.h>
#include <time.h>
#include <unistd.h>

/*
 * Linux native gamepad helper for Cindy Desktop.
 *
 * Speaks the same line-delimited JSON protocol over stdin/stdout as the macOS
 * and Windows gamepad helpers (`apps/desktop/src/main/xbox-gamepad/protocol.ts`):
 *   - Primary backend: Linux evdev (`/dev/input/event*`) with full axis
 *     calibration, transport detection (`usb` / `bluetooth`), and sysfs battery.
 *   - Fallback backend: Linux joydev (`/dev/input/js*`) when `/dev/input/event*`
 *     is inaccessible (e.g. without `uaccess` or `input` group) and deduplicated
 *     against already-opened evdev devices via sysfs device realpath.
 *   - Hotplug via inotify on `/dev/input` (including `IN_ATTRIB` for udev ACLs).
 *   - Zero third-party library dependencies (kernel headers + libc + libm only).
 */

#define MAX_DEVICES 16
#define FAMILY_COUNT 4
#define BATTERY_REFRESH_MS 15000
#define TRIGGER_PRESS_THRESHOLD 0.55
#define TRIGGER_RELEASE_THRESHOLD 0.40

enum gamepad_family {
  FAMILY_XBOX = 0,
  FAMILY_PLAYSTATION = 1,
  FAMILY_NINTENDO = 2,
  FAMILY_GENERIC = 3,
};

static const char *const FAMILY_NAMES[FAMILY_COUNT] = {
    "xbox",
    "playstation",
    "nintendo",
    "generic",
};

enum backend_kind {
  BACKEND_EVDEV = 1,
  BACKEND_JOYDEV = 2,
};

struct button_state {
  bool a;
  bool b;
  bool x;
  bool y;
  bool lb;
  bool rb;
  bool lt;
  bool rt;
  bool view;
  bool menu;
  bool xbox;
  bool ls;
  bool rs;
  bool dpad_up;
  bool dpad_down;
  bool dpad_left;
  bool dpad_right;
};

struct abs_calib {
  bool present;
  int32_t min;
  int32_t max;
  int32_t value;
};

struct gamepad_device {
  bool active;
  enum backend_kind backend;
  int fd;
  char dev_path[300];
  char sys_device_real[PATH_MAX];
  char name[256];
  char category[64];
  char uniq[128];
  uint16_t vendor;
  uint16_t product;
  enum gamepad_family family;
  char transport[16];
  int battery_percentage; /* -1 when unknown */
  char battery_state[16];
  struct button_state buttons;
  bool lt_digital;
  bool rt_digital;
  bool lt_analog_active;
  bool rt_analog_active;
  double lx;
  double ly;
  double rx;
  double ry;
  double lt_analog;
  double rt_analog;
  /* evdev axis calibrations */
  struct abs_calib abs_x;
  struct abs_calib abs_y;
  struct abs_calib abs_rx;
  struct abs_calib abs_ry;
  struct abs_calib abs_z;
  struct abs_calib abs_rz;
  struct abs_calib abs_brake;
  struct abs_calib abs_gas;
  struct abs_calib abs_hat0x;
  struct abs_calib abs_hat0y;
  bool use_z_rz_as_right_stick;
  /* joydev layout info */
  uint8_t js_axes;
  uint8_t js_buttons;
  bool js_has_axmap;
  uint8_t js_axmap[ABS_CNT];
  bool js_has_btnmap;
  uint16_t js_btnmap[KEY_MAX - BTN_MISC + 1];
  bool dirty;
};

typedef void (*frame_emit_fn)(const struct gamepad_device *dev, void *ctx);

static struct gamepad_device g_devices[MAX_DEVICES];
static char g_last_presence_sig[FAMILY_COUNT][512];
static char g_last_seen_summary[1024];
static bool g_seen_summary_initialized = false;
static volatile sig_atomic_t g_stopping = 0;

static void handle_signal(int sig) {
  (void)sig;
  g_stopping = 1;
}

static uint64_t monotonic_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000ULL + (uint64_t)ts.tv_nsec / 1000000ULL;
}

static bool test_bit(unsigned long bit, const unsigned long *array) {
  return (array[bit / (sizeof(unsigned long) * 8)] &
          (1UL << (bit % (sizeof(unsigned long) * 8)))) != 0;
}

static void write_json_escaped(FILE *out, const char *text) {
  fputc('"', out);
  if (text) {
    for (const unsigned char *p = (const unsigned char *)text; *p; p++) {
      if (*p == '"' || *p == '\\') {
        fputc('\\', out);
        fputc((int)*p, out);
      } else if (*p == '\b') {
        fputs("\\b", out);
      } else if (*p == '\f') {
        fputs("\\f", out);
      } else if (*p == '\n') {
        fputs("\\n", out);
      } else if (*p == '\r') {
        fputs("\\r", out);
      } else if (*p == '\t') {
        fputs("\\t", out);
      } else if (*p < 0x20) {
        fprintf(out, "\\u%04x", *p);
      } else {
        fputc((int)*p, out);
      }
    }
  }
  fputc('"', out);
}

static void emit_log(const char *level, const char *message) {
  fputs("{\"kind\":\"log\",\"level\":", stdout);
  write_json_escaped(stdout, level);
  fputs(",\"message\":", stdout);
  write_json_escaped(stdout, message);
  fputs("}\n", stdout);
  fflush(stdout);
}

static bool contains_icase(const char *haystack, const char *needle) {
  if (!haystack || !needle || !*needle) return false;
  size_t nlen = strlen(needle);
  for (const char *p = haystack; *p; p++) {
    size_t i = 0;
    while (i < nlen && p[i] && tolower((unsigned char)p[i]) == tolower((unsigned char)needle[i])) {
      i++;
    }
    if (i == nlen) return true;
  }
  return false;
}

static bool contains_word_ps4_or_ps5(const char *haystack) {
  if (!haystack) return false;
  for (const char *p = haystack; *p; p++) {
    if (tolower((unsigned char)p[0]) == 'p' && tolower((unsigned char)p[1]) == 's' &&
        (p[2] == '4' || p[2] == '5')) {
      bool left_ok = (p == haystack) || !isalnum((unsigned char)p[-1]);
      bool right_ok = !isalnum((unsigned char)p[3]);
      if (left_ok && right_ok) return true;
    }
  }
  return false;
}

static bool equals_icase(const char *a, const char *b) {
  if (!a || !b) return false;
  while (*a && *b) {
    if (tolower((unsigned char)*a) != tolower((unsigned char)*b)) return false;
    a++;
    b++;
  }
  return *a == '\0' && *b == '\0';
}

static enum gamepad_family classify_family(uint16_t vendor, const char *name) {
  if (vendor == 0x054c) return FAMILY_PLAYSTATION;
  if (vendor == 0x057e) return FAMILY_NINTENDO;
  if (contains_icase(name, "dualsense") || contains_icase(name, "dualshock") ||
      contains_icase(name, "playstation") || contains_icase(name, "sony") ||
      contains_word_ps4_or_ps5(name)) {
    return FAMILY_PLAYSTATION;
  }
  if (contains_icase(name, "nintendo") || contains_icase(name, "switch") ||
      contains_icase(name, "joy-con") || contains_icase(name, "joycon")) {
    return FAMILY_NINTENDO;
  }
  if (vendor == 0x045e || contains_icase(name, "xbox") || contains_icase(name, "x-box") ||
      contains_icase(name, "elite") || contains_icase(name, "microsoft") ||
      contains_icase(name, "series x") || contains_icase(name, "series s") ||
      equals_icase(name, "controller")) {
    return FAMILY_XBOX;
  }
  return FAMILY_GENERIC;
}

static double clamp_unit(double v) {
  if (!isfinite(v)) return 0.0;
  if (v < -1.0) return -1.0;
  if (v > 1.0) return 1.0;
  return v;
}

static double clamp01(double v) {
  if (!isfinite(v)) return 0.0;
  if (v < 0.0) return 0.0;
  if (v > 1.0) return 1.0;
  return v;
}

static double normalize_signed_axis(int32_t value, int32_t min_v, int32_t max_v) {
  if (max_v <= min_v) return 0.0;
  double mid = 0.5 * ((double)min_v + (double)max_v);
  double half = 0.5 * ((double)max_v - (double)min_v);
  if (half <= 0.0) return 0.0;
  return clamp_unit(((double)value - mid) / half);
}

static double normalize_trigger_axis(int32_t value, int32_t min_v, int32_t max_v) {
  if (max_v <= min_v) return 0.0;
  return clamp01(((double)value - (double)min_v) / ((double)max_v - (double)min_v));
}

static bool trigger_hysteresis(bool previous, double value) {
  if (!isfinite(value)) return previous;
  return previous ? (value > TRIGGER_RELEASE_THRESHOLD) : (value >= TRIGGER_PRESS_THRESHOLD);
}

static double round_axis(double v) {
  if (fabs(v) < 0.0005) return 0.0;
  return round(v * 10000.0) / 10000.0;
}

static bool read_trimmed_file(const char *path, char *buf, size_t size) {
  int fd = open(path, O_RDONLY | O_CLOEXEC);
  if (fd < 0) return false;
  ssize_t n = read(fd, buf, size - 1);
  close(fd);
  if (n <= 0) return false;
  buf[n] = '\0';
  while (n > 0 && (buf[n - 1] == '\n' || buf[n - 1] == '\r' || buf[n - 1] == ' ' ||
                   buf[n - 1] == '\t')) {
    buf[--n] = '\0';
  }
  return n > 0;
}

static void resolve_sys_device_real(const char *node_name, char *out, size_t out_size) {
  out[0] = '\0';
  char link_path[PATH_MAX];
  snprintf(link_path, sizeof(link_path), "/sys/class/input/%s/device", node_name);
  char resolved[PATH_MAX];
  if (realpath(link_path, resolved)) {
    snprintf(out, out_size, "%s", resolved);
  }
}

static void normalize_mac_lower(const char *src, char *dst, size_t dst_size) {
  size_t j = 0;
  for (size_t i = 0; src && src[i] && j + 1 < dst_size; i++) {
    unsigned char ch = (unsigned char)src[i];
    if (isxdigit(ch)) dst[j++] = (char)tolower(ch);
  }
  dst[j] = '\0';
}

static bool sysfs_paths_share_hid_parent(const char *dev_path, const char *ps_dev_path) {
  if (!dev_path[0] || !ps_dev_path[0]) return false;
  size_t ps_len = strlen(ps_dev_path);
  if (strncmp(dev_path, ps_dev_path, ps_len) == 0 &&
      (dev_path[ps_len] == '/' || dev_path[ps_len] == '\0')) {
    return true;
  }
  /* Compare common prefix up to `/input/inputN` */
  const char *input_pos = strstr(dev_path, "/input/");
  if (input_pos) {
    size_t parent_len = (size_t)(input_pos - dev_path);
    if (parent_len > 1 && strncmp(ps_dev_path, dev_path, parent_len) == 0 &&
        (ps_dev_path[parent_len] == '/' || ps_dev_path[parent_len] == '\0')) {
      return true;
    }
  }
  return false;
}

static void refresh_battery(struct gamepad_device *dev) {
  dev->battery_percentage = -1;
  snprintf(dev->battery_state, sizeof(dev->battery_state), "unknown");

  DIR *dir = opendir("/sys/class/power_supply");
  if (!dir) return;

  char dev_uniq_hex[64];
  normalize_mac_lower(dev->uniq, dev_uniq_hex, sizeof(dev_uniq_hex));

  struct dirent *ent;
  while ((ent = readdir(dir)) != NULL) {
    if (ent->d_name[0] == '.') continue;
    char scope_path[PATH_MAX];
    char scope[32];
    snprintf(scope_path, sizeof(scope_path), "/sys/class/power_supply/%s/scope", ent->d_name);
    if (!read_trimmed_file(scope_path, scope, sizeof(scope)) || strcmp(scope, "Device") != 0) {
      continue;
    }
    bool matched = false;
    char ps_dev_link[PATH_MAX];
    char ps_dev_real[PATH_MAX];
    snprintf(ps_dev_link, sizeof(ps_dev_link), "/sys/class/power_supply/%s/device", ent->d_name);
    if (realpath(ps_dev_link, ps_dev_real) &&
        sysfs_paths_share_hid_parent(dev->sys_device_real, ps_dev_real)) {
      matched = true;
    }
    if (!matched && strlen(dev_uniq_hex) >= 12) {
      char ps_name_hex[128];
      normalize_mac_lower(ent->d_name, ps_name_hex, sizeof(ps_name_hex));
      if (strstr(ps_name_hex, dev_uniq_hex) != NULL) {
        matched = true;
      }
    }
    if (!matched) continue;

    char cap_path[PATH_MAX];
    char cap_str[32];
    snprintf(cap_path, sizeof(cap_path), "/sys/class/power_supply/%s/capacity", ent->d_name);
    if (read_trimmed_file(cap_path, cap_str, sizeof(cap_str))) {
      char *end = NULL;
      long val = strtol(cap_str, &end, 10);
      if (end && *end == '\0' && val >= 0 && val <= 100) {
        dev->battery_percentage = (int)val;
      }
    }
    char status_path[PATH_MAX];
    char status_str[32];
    snprintf(status_path, sizeof(status_path), "/sys/class/power_supply/%s/status", ent->d_name);
    if (read_trimmed_file(status_path, status_str, sizeof(status_str))) {
      if (equals_icase(status_str, "Charging")) {
        snprintf(dev->battery_state, sizeof(dev->battery_state), "charging");
      } else if (equals_icase(status_str, "Full")) {
        snprintf(dev->battery_state, sizeof(dev->battery_state), "full");
      } else if (equals_icase(status_str, "Discharging") ||
                 equals_icase(status_str, "Not charging")) {
        snprintf(dev->battery_state, sizeof(dev->battery_state), "discharging");
      }
    }
    break;
  }
  closedir(dir);
}

static bool dev_has_lt_trigger_axis(const struct gamepad_device *dev) {
  return (!dev->use_z_rz_as_right_stick && dev->abs_z.present) || dev->abs_brake.present;
}

static bool dev_has_rt_trigger_axis(const struct gamepad_device *dev) {
  return (!dev->use_z_rz_as_right_stick && dev->abs_rz.present) || dev->abs_gas.present;
}

static void update_evdev_axes(struct gamepad_device *dev) {
  if (dev->abs_x.present) {
    dev->lx = round_axis(normalize_signed_axis(dev->abs_x.value, dev->abs_x.min, dev->abs_x.max));
  }
  if (dev->abs_y.present) {
    /* GameController Y is up-positive; Linux evdev ABS_Y is down-positive. */
    dev->ly = round_axis(-normalize_signed_axis(dev->abs_y.value, dev->abs_y.min, dev->abs_y.max));
  }
  if (dev->use_z_rz_as_right_stick) {
    if (dev->abs_z.present) {
      dev->rx = round_axis(normalize_signed_axis(dev->abs_z.value, dev->abs_z.min, dev->abs_z.max));
    }
    if (dev->abs_rz.present) {
      dev->ry =
          round_axis(-normalize_signed_axis(dev->abs_rz.value, dev->abs_rz.min, dev->abs_rz.max));
    }
  } else {
    if (dev->abs_rx.present) {
      dev->rx =
          round_axis(normalize_signed_axis(dev->abs_rx.value, dev->abs_rx.min, dev->abs_rx.max));
    }
    if (dev->abs_ry.present) {
      dev->ry =
          round_axis(-normalize_signed_axis(dev->abs_ry.value, dev->abs_ry.min, dev->abs_ry.max));
    }
  }

  /* Trigger axes are evaluated independently of right-stick axis selection so pads
   * using ABS_Z/ABS_RZ as right stick still report digital BTN_TL2/BTN_TR2 (or ABS_BRAKE/ABS_GAS). */
  if (!dev->use_z_rz_as_right_stick && dev->abs_z.present) {
    dev->lt_analog =
        round_axis(normalize_trigger_axis(dev->abs_z.value, dev->abs_z.min, dev->abs_z.max));
    dev->lt_analog_active = trigger_hysteresis(dev->lt_analog_active, dev->lt_analog);
  } else if (dev->abs_brake.present) {
    dev->lt_analog = round_axis(
        normalize_trigger_axis(dev->abs_brake.value, dev->abs_brake.min, dev->abs_brake.max));
    dev->lt_analog_active = trigger_hysteresis(dev->lt_analog_active, dev->lt_analog);
  } else {
    dev->lt_analog_active = false;
    dev->lt_analog = dev->lt_digital ? 1.0 : 0.0;
  }

  if (!dev->use_z_rz_as_right_stick && dev->abs_rz.present) {
    dev->rt_analog =
        round_axis(normalize_trigger_axis(dev->abs_rz.value, dev->abs_rz.min, dev->abs_rz.max));
    dev->rt_analog_active = trigger_hysteresis(dev->rt_analog_active, dev->rt_analog);
  } else if (dev->abs_gas.present) {
    dev->rt_analog = round_axis(
        normalize_trigger_axis(dev->abs_gas.value, dev->abs_gas.min, dev->abs_gas.max));
    dev->rt_analog_active = trigger_hysteresis(dev->rt_analog_active, dev->rt_analog);
  } else {
    dev->rt_analog_active = false;
    dev->rt_analog = dev->rt_digital ? 1.0 : 0.0;
  }

  dev->buttons.lt = dev->lt_digital || dev->lt_analog_active;
  dev->buttons.rt = dev->rt_digital || dev->rt_analog_active;
  if (dev->abs_hat0x.present) {
    dev->buttons.dpad_left = dev->abs_hat0x.value < 0;
    dev->buttons.dpad_right = dev->abs_hat0x.value > 0;
  }
  if (dev->abs_hat0y.present) {
    dev->buttons.dpad_up = dev->abs_hat0y.value < 0;
    dev->buttons.dpad_down = dev->abs_hat0y.value > 0;
  }
}

static void apply_evdev_key(struct gamepad_device *dev, uint16_t code, bool pressed) {
  switch (code) {
    case BTN_SOUTH: dev->buttons.a = pressed; break;
    case BTN_EAST: dev->buttons.b = pressed; break;
    case BTN_WEST: dev->buttons.x = pressed; break;
    case BTN_NORTH: dev->buttons.y = pressed; break;
    case BTN_TL: dev->buttons.lb = pressed; break;
    case BTN_TR: dev->buttons.rb = pressed; break;
    case BTN_TL2:
      dev->lt_digital = pressed;
      if (!dev_has_lt_trigger_axis(dev)) {
        dev->lt_analog = pressed ? 1.0 : 0.0;
      }
      dev->buttons.lt = dev->lt_digital || dev->lt_analog_active;
      break;
    case BTN_TR2:
      dev->rt_digital = pressed;
      if (!dev_has_rt_trigger_axis(dev)) {
        dev->rt_analog = pressed ? 1.0 : 0.0;
      }
      dev->buttons.rt = dev->rt_digital || dev->rt_analog_active;
      break;
    case BTN_SELECT: dev->buttons.view = pressed; break;
    case BTN_START: dev->buttons.menu = pressed; break;
    case BTN_MODE: dev->buttons.xbox = pressed; break;
    case BTN_THUMBL: dev->buttons.ls = pressed; break;
    case BTN_THUMBR: dev->buttons.rs = pressed; break;
    case BTN_DPAD_UP: dev->buttons.dpad_up = pressed; break;
    case BTN_DPAD_DOWN: dev->buttons.dpad_down = pressed; break;
    case BTN_DPAD_LEFT: dev->buttons.dpad_left = pressed; break;
    case BTN_DPAD_RIGHT: dev->buttons.dpad_right = pressed; break;
    default: break;
  }
}

static void read_evdev_abs_info(int fd, int code, const unsigned long *abs_bits,
                                struct abs_calib *out) {
  memset(out, 0, sizeof(*out));
  if (!test_bit((unsigned long)code, abs_bits)) return;
  struct input_absinfo info;
  if (ioctl(fd, EVIOCGABS(code), &info) == 0) {
    out->present = true;
    out->min = info.minimum;
    out->max = info.maximum;
    out->value = info.value;
  }
}

static void sync_evdev_state(struct gamepad_device *dev) {
  unsigned long key_state[(KEY_MAX / (sizeof(unsigned long) * 8)) + 2];
  memset(key_state, 0, sizeof(key_state));
  if (ioctl(dev->fd, EVIOCGKEY(sizeof(key_state)), key_state) >= 0) {
    static const uint16_t codes[] = {
        BTN_SOUTH, BTN_EAST, BTN_WEST, BTN_NORTH, BTN_TL, BTN_TR, BTN_TL2, BTN_TR2,
        BTN_SELECT, BTN_START, BTN_MODE, BTN_THUMBL, BTN_THUMBR,
        BTN_DPAD_UP, BTN_DPAD_DOWN, BTN_DPAD_LEFT, BTN_DPAD_RIGHT,
    };
    for (size_t i = 0; i < sizeof(codes) / sizeof(codes[0]); i++) {
      apply_evdev_key(dev, codes[i], test_bit(codes[i], key_state));
    }
  }
  struct input_absinfo info;
  struct {
    int code;
    struct abs_calib *slot;
  } axes[] = {
      {ABS_X, &dev->abs_x},
      {ABS_Y, &dev->abs_y},
      {ABS_RX, &dev->abs_rx},
      {ABS_RY, &dev->abs_ry},
      {ABS_Z, &dev->abs_z},
      {ABS_RZ, &dev->abs_rz},
      {ABS_BRAKE, &dev->abs_brake},
      {ABS_GAS, &dev->abs_gas},
      {ABS_HAT0X, &dev->abs_hat0x},
      {ABS_HAT0Y, &dev->abs_hat0y},
  };
  for (size_t i = 0; i < sizeof(axes) / sizeof(axes[0]); i++) {
    if (axes[i].slot->present && ioctl(dev->fd, EVIOCGABS(axes[i].code), &info) == 0) {
      axes[i].slot->value = info.value;
    }
  }
  update_evdev_axes(dev);
}

static void emit_frame(const struct gamepad_device *dev) {
  const struct button_state *b = &dev->buttons;
  printf(
      "{\"kind\":\"frame\",\"family\":\"%s\",\"buttons\":{"
      "\"a\":%s,\"b\":%s,\"x\":%s,\"y\":%s,"
      "\"lb\":%s,\"rb\":%s,\"lt\":%s,\"rt\":%s,"
      "\"view\":%s,\"menu\":%s,\"xbox\":%s,"
      "\"ls\":%s,\"rs\":%s,"
      "\"dpadUp\":%s,\"dpadDown\":%s,\"dpadLeft\":%s,\"dpadRight\":%s"
      "},\"axes\":{\"lx\":%.4f,\"ly\":%.4f,\"rx\":%.4f,\"ry\":%.4f},"
      "\"ltAnalog\":%.4f,\"rtAnalog\":%.4f}\n",
      FAMILY_NAMES[dev->family],
      b->a ? "true" : "false", b->b ? "true" : "false",
      b->x ? "true" : "false", b->y ? "true" : "false",
      b->lb ? "true" : "false", b->rb ? "true" : "false",
      b->lt ? "true" : "false", b->rt ? "true" : "false",
      b->view ? "true" : "false", b->menu ? "true" : "false", b->xbox ? "true" : "false",
      b->ls ? "true" : "false", b->rs ? "true" : "false",
      b->dpad_up ? "true" : "false", b->dpad_down ? "true" : "false",
      b->dpad_left ? "true" : "false", b->dpad_right ? "true" : "false",
      dev->lx, dev->ly, dev->rx, dev->ry, dev->lt_analog, dev->rt_analog);
  fflush(stdout);
}

static void emit_presence_for_device(const struct gamepad_device *dev, bool force) {
  char sig[512];
  snprintf(sig, sizeof(sig), "present|%.200s|%.48s|%.15s|%d|%.15s", dev->name, dev->category,
           dev->transport, dev->battery_percentage, dev->battery_state);
  if (!force && strcmp(g_last_presence_sig[dev->family], sig) == 0) return;
  snprintf(g_last_presence_sig[dev->family], sizeof(g_last_presence_sig[dev->family]), "%s", sig);

  fputs("{\"kind\":\"presence\",\"present\":true,\"name\":", stdout);
  write_json_escaped(stdout, dev->name);
  fputs(",\"category\":", stdout);
  write_json_escaped(stdout, dev->category);
  printf(",\"family\":\"%s\",\"transport\":\"%s\",\"batteryState\":\"%s\"",
         FAMILY_NAMES[dev->family], dev->transport, dev->battery_state);
  if (dev->battery_percentage >= 0 && dev->battery_percentage <= 100) {
    printf(",\"batteryPercentage\":%d", dev->battery_percentage);
  }
  fputs("}\n", stdout);
  fflush(stdout);
}

static void emit_absence(enum gamepad_family family, bool force) {
  if (!force && strcmp(g_last_presence_sig[family], "absent") == 0) return;
  snprintf(g_last_presence_sig[family], sizeof(g_last_presence_sig[family]), "absent");
  printf("{\"kind\":\"presence\",\"present\":false,\"family\":\"%s\"}\n", FAMILY_NAMES[family]);
  fflush(stdout);
}

static void close_device(struct gamepad_device *dev) {
  if (!dev->active) return;
  if (dev->fd >= 0) close(dev->fd);
  memset(dev, 0, sizeof(*dev));
  dev->fd = -1;
}

static bool has_open_dev_path(const char *dev_path) {
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active && strcmp(g_devices[i].dev_path, dev_path) == 0) return true;
  }
  return false;
}

static bool has_open_sys_device(const char *sys_real) {
  if (!sys_real[0]) return false;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active && g_devices[i].sys_device_real[0] &&
        strcmp(g_devices[i].sys_device_real, sys_real) == 0) {
      return true;
    }
  }
  return false;
}

static bool has_open_evdev_sys_device(const char *sys_real) {
  if (!sys_real[0]) return false;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active && g_devices[i].backend == BACKEND_EVDEV &&
        g_devices[i].sys_device_real[0] &&
        strcmp(g_devices[i].sys_device_real, sys_real) == 0) {
      return true;
    }
  }
  return false;
}

static int find_joydev_slot_by_sys_device(const char *sys_real) {
  if (!sys_real[0]) return -1;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active && g_devices[i].backend == BACKEND_JOYDEV &&
        g_devices[i].sys_device_real[0] &&
        strcmp(g_devices[i].sys_device_real, sys_real) == 0) {
      return i;
    }
  }
  return -1;
}

static int find_free_slot(void) {
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (!g_devices[i].active) return i;
  }
  return -1;
}

/* Prefer replacing an existing joydev fallback for the same physical device so
 * hotplug ACL races (js* readable before event*) cleanly upgrade to evdev in-place. */
static int acquire_evdev_slot(const char *sys_real) {
  int replace_slot = find_joydev_slot_by_sys_device(sys_real);
  if (replace_slot >= 0) {
    close_device(&g_devices[replace_slot]);
    return replace_slot;
  }
  return find_free_slot();
}

static void init_joydev_axis_capabilities(struct gamepad_device *dev) {
  dev->abs_rx.present = false;
  dev->abs_ry.present = false;
  dev->abs_z.present = false;
  dev->abs_rz.present = false;
  dev->abs_brake.present = false;
  dev->abs_gas.present = false;
  if (!dev->js_has_axmap) {
    dev->use_z_rz_as_right_stick = false;
    return;
  }
  uint8_t axis_count = dev->js_axes < ABS_CNT ? dev->js_axes : (uint8_t)ABS_CNT;
  for (uint8_t i = 0; i < axis_count; i++) {
    switch (dev->js_axmap[i]) {
      case ABS_RX: dev->abs_rx.present = true; break;
      case ABS_RY: dev->abs_ry.present = true; break;
      case ABS_Z: dev->abs_z.present = true; break;
      case ABS_RZ: dev->abs_rz.present = true; break;
      case ABS_BRAKE: dev->abs_brake.present = true; break;
      case ABS_GAS: dev->abs_gas.present = true; break;
      default: break;
    }
  }
  dev->use_z_rz_as_right_stick =
      !dev->abs_rx.present && !dev->abs_ry.present && dev->abs_z.present && dev->abs_rz.present;
}

static void try_open_evdev(const char *node_name) {
  char dev_path[300];
  int n = snprintf(dev_path, sizeof(dev_path), "/dev/input/%s", node_name);
  if (n < 0 || (size_t)n >= sizeof(dev_path)) return;
  if (has_open_dev_path(dev_path)) return;

  char sys_real[PATH_MAX];
  resolve_sys_device_real(node_name, sys_real, sizeof(sys_real));
  if (has_open_evdev_sys_device(sys_real)) return;
  if (find_joydev_slot_by_sys_device(sys_real) < 0 && find_free_slot() < 0) return;

  int fd = open(dev_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return;

  unsigned long ev_bits[(EV_MAX / (sizeof(unsigned long) * 8)) + 2];
  unsigned long key_bits[(KEY_MAX / (sizeof(unsigned long) * 8)) + 2];
  unsigned long abs_bits[(ABS_MAX / (sizeof(unsigned long) * 8)) + 2];
  unsigned long prop_bits[(INPUT_PROP_MAX / (sizeof(unsigned long) * 8)) + 2];
  memset(ev_bits, 0, sizeof(ev_bits));
  memset(key_bits, 0, sizeof(key_bits));
  memset(abs_bits, 0, sizeof(abs_bits));
  memset(prop_bits, 0, sizeof(prop_bits));

  if (ioctl(fd, EVIOCGBIT(0, sizeof(ev_bits)), ev_bits) < 0 ||
      !test_bit(EV_KEY, ev_bits) || !test_bit(EV_ABS, ev_bits)) {
    close(fd);
    return;
  }
  if (ioctl(fd, EVIOCGPROP(sizeof(prop_bits)), prop_bits) >= 0 &&
      test_bit(INPUT_PROP_ACCELEROMETER, prop_bits)) {
    close(fd);
    return;
  }
  if (ioctl(fd, EVIOCGBIT(EV_KEY, sizeof(key_bits)), key_bits) < 0 ||
      ioctl(fd, EVIOCGBIT(EV_ABS, sizeof(abs_bits)), abs_bits) < 0) {
    close(fd);
    return;
  }
  bool has_gamepad_btn = test_bit(BTN_SOUTH, key_bits) || test_bit(BTN_GAMEPAD, key_bits);
  bool has_stick_axes = test_bit(ABS_X, abs_bits) && test_bit(ABS_Y, abs_bits);
  if (!has_gamepad_btn || !has_stick_axes) {
    close(fd);
    return;
  }

  int slot = acquire_evdev_slot(sys_real);
  if (slot < 0) {
    close(fd);
    return;
  }

  struct gamepad_device *dev = &g_devices[slot];
  memset(dev, 0, sizeof(*dev));
  dev->active = true;
  dev->backend = BACKEND_EVDEV;
  dev->fd = fd;
  snprintf(dev->dev_path, sizeof(dev->dev_path), "%s", dev_path);
  snprintf(dev->sys_device_real, sizeof(dev->sys_device_real), "%s", sys_real);

  if (ioctl(fd, EVIOCGNAME(sizeof(dev->name) - 1), dev->name) < 0 || !dev->name[0]) {
    snprintf(dev->name, sizeof(dev->name), "Linux Gamepad");
  }
  if (ioctl(fd, EVIOCGUNIQ(sizeof(dev->uniq) - 1), dev->uniq) < 0) {
    dev->uniq[0] = '\0';
  }
  struct input_id id;
  memset(&id, 0, sizeof(id));
  if (ioctl(fd, EVIOCGID, &id) == 0) {
    dev->vendor = id.vendor;
    dev->product = id.product;
    if (id.bustype == BUS_USB) {
      snprintf(dev->transport, sizeof(dev->transport), "usb");
    } else if (id.bustype == BUS_BLUETOOTH) {
      snprintf(dev->transport, sizeof(dev->transport), "bluetooth");
    } else {
      snprintf(dev->transport, sizeof(dev->transport), "unknown");
    }
  } else {
    snprintf(dev->transport, sizeof(dev->transport), "unknown");
  }
  dev->family = classify_family(dev->vendor, dev->name);
  snprintf(dev->category, sizeof(dev->category), "Extended Gamepad");

  read_evdev_abs_info(fd, ABS_X, abs_bits, &dev->abs_x);
  read_evdev_abs_info(fd, ABS_Y, abs_bits, &dev->abs_y);
  read_evdev_abs_info(fd, ABS_RX, abs_bits, &dev->abs_rx);
  read_evdev_abs_info(fd, ABS_RY, abs_bits, &dev->abs_ry);
  read_evdev_abs_info(fd, ABS_Z, abs_bits, &dev->abs_z);
  read_evdev_abs_info(fd, ABS_RZ, abs_bits, &dev->abs_rz);
  read_evdev_abs_info(fd, ABS_BRAKE, abs_bits, &dev->abs_brake);
  read_evdev_abs_info(fd, ABS_GAS, abs_bits, &dev->abs_gas);
  read_evdev_abs_info(fd, ABS_HAT0X, abs_bits, &dev->abs_hat0x);
  read_evdev_abs_info(fd, ABS_HAT0Y, abs_bits, &dev->abs_hat0y);
  /* Some older HID/DirectInput pads map right stick onto Z/RZ with no RX/RY. */
  dev->use_z_rz_as_right_stick =
      !dev->abs_rx.present && !dev->abs_ry.present && dev->abs_z.present && dev->abs_rz.present;

  sync_evdev_state(dev);
  refresh_battery(dev);
}

static void try_open_joydev(const char *node_name) {
  char dev_path[300];
  int n = snprintf(dev_path, sizeof(dev_path), "/dev/input/%s", node_name);
  if (n < 0 || (size_t)n >= sizeof(dev_path)) return;
  if (has_open_dev_path(dev_path)) return;

  char sys_real[PATH_MAX];
  resolve_sys_device_real(node_name, sys_real, sizeof(sys_real));
  if (has_open_sys_device(sys_real)) return;

  int slot = find_free_slot();
  if (slot < 0) return;

  int fd = open(dev_path, O_RDONLY | O_NONBLOCK | O_CLOEXEC);
  if (fd < 0) return;

  uint8_t axes = 0;
  uint8_t buttons = 0;
  if (ioctl(fd, JSIOCGAXES, &axes) < 0 || ioctl(fd, JSIOCGBUTTONS, &buttons) < 0 ||
      axes < 2 || buttons < 4) {
    close(fd);
    return;
  }

  struct gamepad_device *dev = &g_devices[slot];
  memset(dev, 0, sizeof(*dev));
  dev->active = true;
  dev->backend = BACKEND_JOYDEV;
  dev->fd = fd;
  dev->js_axes = axes;
  dev->js_buttons = buttons;
  if (ioctl(fd, JSIOCGAXMAP, dev->js_axmap) >= 0) {
    dev->js_has_axmap = true;
  }
  if (ioctl(fd, JSIOCGBTNMAP, dev->js_btnmap) >= 0) {
    dev->js_has_btnmap = true;
  }
  init_joydev_axis_capabilities(dev);
  snprintf(dev->dev_path, sizeof(dev->dev_path), "%s", dev_path);
  snprintf(dev->sys_device_real, sizeof(dev->sys_device_real), "%s", sys_real);
  if (ioctl(fd, JSIOCGNAME(sizeof(dev->name) - 1), dev->name) < 0 || !dev->name[0]) {
    snprintf(dev->name, sizeof(dev->name), "Linux Gamepad");
  }
  dev->family = classify_family(0, dev->name);
  snprintf(dev->category, sizeof(dev->category), "Extended Gamepad");
  snprintf(dev->transport, sizeof(dev->transport), "unknown");
  refresh_battery(dev);
}

static struct gamepad_device *primary_device_for_family(enum gamepad_family family) {
  struct gamepad_device *fallback = NULL;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (!g_devices[i].active || g_devices[i].family != family) continue;
    if (g_devices[i].backend == BACKEND_EVDEV) return &g_devices[i];
    if (!fallback) fallback = &g_devices[i];
  }
  return fallback;
}

static void emit_all_presence(bool force) {
  char summary[1024];
  summary[0] = '\0';
  size_t used = 0;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (!g_devices[i].active) continue;
    int written = snprintf(summary + used, sizeof(summary) - used, "%s%s/%s/family=%s",
                           used ? "; " : "", g_devices[i].name,
                           g_devices[i].backend == BACKEND_EVDEV ? "evdev" : "joydev",
                           FAMILY_NAMES[g_devices[i].family]);
    if (written > 0 && (size_t)written < sizeof(summary) - used) {
      used += (size_t)written;
    }
  }
  if (!g_seen_summary_initialized || strcmp(summary, g_last_seen_summary) != 0) {
    g_seen_summary_initialized = true;
    snprintf(g_last_seen_summary, sizeof(g_last_seen_summary), "%s", summary);
    if (summary[0]) {
      char msg[1100];
      snprintf(msg, sizeof(msg), "controllers: %s", summary);
      emit_log("info", msg);
    } else {
      emit_log("info", "no Linux gamepad devices");
    }
  }

  for (int f = 0; f < FAMILY_COUNT; f++) {
    struct gamepad_device *dev = primary_device_for_family((enum gamepad_family)f);
    if (!dev) {
      emit_absence((enum gamepad_family)f, force);
    } else {
      emit_presence_for_device(dev, force);
      emit_frame(dev);
    }
  }
}

static void scan_devices(bool force_emit) {
  /* Drop any device whose node disappeared. */
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active && access(g_devices[i].dev_path, F_OK) != 0) {
      close_device(&g_devices[i]);
    }
  }

  DIR *dir = opendir("/dev/input");
  if (dir) {
    struct dirent *ent;
    /* Pass 1: evdev first (preferred: full calibration, VID/PID, transport). */
    while ((ent = readdir(dir)) != NULL) {
      if (strncmp(ent->d_name, "event", 5) == 0 && isdigit((unsigned char)ent->d_name[5])) {
        try_open_evdev(ent->d_name);
      }
    }
    rewinddir(dir);
    /* Pass 2: joydev fallback for devices whose evdev node is inaccessible. */
    while ((ent = readdir(dir)) != NULL) {
      if (strncmp(ent->d_name, "js", 2) == 0 && isdigit((unsigned char)ent->d_name[2])) {
        try_open_joydev(ent->d_name);
      }
    }
    closedir(dir);
  }

  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active) refresh_battery(&g_devices[i]);
  }
  emit_all_presence(force_emit);
}

static void emit_frame_if_primary(const struct gamepad_device *dev, void *ctx) {
  (void)ctx;
  if (primary_device_for_family(dev->family) == dev) {
    emit_frame(dev);
  }
}

static void process_evdev_event(struct gamepad_device *dev, const struct input_event *ev,
                                frame_emit_fn on_frame, void *ctx) {
  if (ev->type == EV_KEY) {
    apply_evdev_key(dev, ev->code, ev->value != 0);
    dev->dirty = true;
  } else if (ev->type == EV_ABS) {
    switch (ev->code) {
      case ABS_X: dev->abs_x.value = ev->value; break;
      case ABS_Y: dev->abs_y.value = ev->value; break;
      case ABS_RX: dev->abs_rx.value = ev->value; break;
      case ABS_RY: dev->abs_ry.value = ev->value; break;
      case ABS_Z: dev->abs_z.value = ev->value; break;
      case ABS_RZ: dev->abs_rz.value = ev->value; break;
      case ABS_BRAKE: dev->abs_brake.value = ev->value; break;
      case ABS_GAS: dev->abs_gas.value = ev->value; break;
      case ABS_HAT0X: dev->abs_hat0x.value = ev->value; break;
      case ABS_HAT0Y: dev->abs_hat0y.value = ev->value; break;
      default: break;
    }
    dev->dirty = true;
  } else if (ev->type == EV_SYN) {
    if (ev->code == SYN_DROPPED) {
      sync_evdev_state(dev);
      dev->dirty = false;
      if (on_frame) on_frame(dev, ctx);
    } else if (ev->code == SYN_REPORT && dev->dirty) {
      update_evdev_axes(dev);
      dev->dirty = false;
      if (on_frame) on_frame(dev, ctx);
    }
  }
}

static bool drain_evdev(struct gamepad_device *dev) {
  struct input_event events[64];
  for (;;) {
    ssize_t n = read(dev->fd, events, sizeof(events));
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
      return false; /* disconnected or fatal error */
    }
    if (n == 0) return false;
    size_t count = (size_t)n / sizeof(struct input_event);
    for (size_t i = 0; i < count; i++) {
      process_evdev_event(dev, &events[i], emit_frame_if_primary, NULL);
    }
  }
  return true;
}

static void apply_joydev_axis_code(struct gamepad_device *dev, uint8_t abs_code, int16_t raw) {
  double norm = round_axis(normalize_signed_axis(raw, -32767, 32767));
  switch (abs_code) {
    case ABS_X: dev->lx = norm; break;
    case ABS_Y: dev->ly = round_axis(-norm); break;
    case ABS_RX:
      if (!dev->use_z_rz_as_right_stick) dev->rx = norm;
      break;
    case ABS_RY:
      if (!dev->use_z_rz_as_right_stick) dev->ry = round_axis(-norm);
      break;
    case ABS_Z:
      if (dev->use_z_rz_as_right_stick) {
        dev->rx = norm;
      } else {
        dev->lt_analog = round_axis(normalize_trigger_axis(raw, -32767, 32767));
        dev->lt_analog_active = trigger_hysteresis(dev->lt_analog_active, dev->lt_analog);
        dev->buttons.lt = dev->lt_digital || dev->lt_analog_active;
      }
      break;
    case ABS_RZ:
      if (dev->use_z_rz_as_right_stick) {
        dev->ry = round_axis(-norm);
      } else {
        dev->rt_analog = round_axis(normalize_trigger_axis(raw, -32767, 32767));
        dev->rt_analog_active = trigger_hysteresis(dev->rt_analog_active, dev->rt_analog);
        dev->buttons.rt = dev->rt_digital || dev->rt_analog_active;
      }
      break;
    case ABS_BRAKE:
      if (dev->use_z_rz_as_right_stick || !dev->abs_z.present) {
        dev->lt_analog = round_axis(normalize_trigger_axis(raw, -32767, 32767));
        dev->lt_analog_active = trigger_hysteresis(dev->lt_analog_active, dev->lt_analog);
        dev->buttons.lt = dev->lt_digital || dev->lt_analog_active;
      }
      break;
    case ABS_GAS:
      if (dev->use_z_rz_as_right_stick || !dev->abs_rz.present) {
        dev->rt_analog = round_axis(normalize_trigger_axis(raw, -32767, 32767));
        dev->rt_analog_active = trigger_hysteresis(dev->rt_analog_active, dev->rt_analog);
        dev->buttons.rt = dev->rt_digital || dev->rt_analog_active;
      }
      break;
    case ABS_HAT0X:
      dev->buttons.dpad_left = raw < -16000;
      dev->buttons.dpad_right = raw > 16000;
      break;
    case ABS_HAT0Y:
      dev->buttons.dpad_up = raw < -16000;
      dev->buttons.dpad_down = raw > 16000;
      break;
    default: break;
  }
}

static void process_joydev_event(struct gamepad_device *dev, const struct js_event *ev,
                                 bool *pending_frame, frame_emit_fn on_frame, void *ctx) {
  bool is_init = (ev->type & JS_EVENT_INIT) != 0;
  uint8_t type = (uint8_t)(ev->type & ~JS_EVENT_INIT);
  struct button_state prev_buttons = dev->buttons;

  if (type == JS_EVENT_BUTTON) {
    bool pressed = ev->value != 0;
    size_t btn_idx = ev->number;
    if (dev->js_has_btnmap && ev->number < dev->js_buttons &&
        btn_idx < (sizeof(dev->js_btnmap) / sizeof(dev->js_btnmap[0]))) {
      apply_evdev_key(dev, dev->js_btnmap[btn_idx], pressed);
    } else {
      switch (ev->number) {
        case 0: dev->buttons.a = pressed; break;
        case 1: dev->buttons.b = pressed; break;
        case 2: dev->buttons.x = pressed; break;
        case 3: dev->buttons.y = pressed; break;
        case 4: dev->buttons.lb = pressed; break;
        case 5: dev->buttons.rb = pressed; break;
        case 6: dev->buttons.view = pressed; break;
        case 7: dev->buttons.menu = pressed; break;
        case 8: dev->buttons.xbox = pressed; break;
        case 9: dev->buttons.ls = pressed; break;
        case 10: dev->buttons.rs = pressed; break;
        default: break;
      }
    }
    if (!is_init && on_frame) {
      *pending_frame = false;
      on_frame(dev, ctx);
    } else {
      *pending_frame = true;
    }
  } else if (type == JS_EVENT_AXIS) {
    if (dev->js_has_axmap && ev->number < dev->js_axes && ev->number < ABS_CNT) {
      apply_joydev_axis_code(dev, dev->js_axmap[ev->number], ev->value);
    } else {
      static const uint8_t default_xbox_axmap[8] = {
          ABS_X, ABS_Y, ABS_Z, ABS_RX, ABS_RY, ABS_RZ, ABS_HAT0X, ABS_HAT0Y,
      };
      if (ev->number < sizeof(default_xbox_axmap)) {
        apply_joydev_axis_code(dev, default_xbox_axmap[ev->number], ev->value);
      }
    }
    bool button_changed = memcmp(&prev_buttons, &dev->buttons, sizeof(prev_buttons)) != 0;
    if (!is_init && button_changed && on_frame) {
      *pending_frame = false;
      on_frame(dev, ctx);
    } else {
      *pending_frame = true;
    }
  }
}

static bool drain_joydev(struct gamepad_device *dev) {
  struct js_event events[64];
  bool pending_frame = false;
  for (;;) {
    ssize_t n = read(dev->fd, events, sizeof(events));
    if (n < 0) {
      if (errno == EAGAIN || errno == EWOULDBLOCK) break;
      return false;
    }
    if (n == 0) return false;
    size_t count = (size_t)n / sizeof(struct js_event);
    for (size_t i = 0; i < count; i++) {
      process_joydev_event(dev, &events[i], &pending_frame, emit_frame_if_primary, NULL);
    }
  }
  if (pending_frame) {
    emit_frame_if_primary(dev, NULL);
  }
  return true;
}

static bool handle_stdin_line(const char *line) {
  while (*line == ' ' || *line == '\t' || *line == '\r') line++;
  if (strcmp(line, "stop") == 0) {
    g_stopping = 1;
    return false;
  }
  if (strcmp(line, "probe") == 0) {
    scan_devices(true);
  }
  /* `switch2-usb on/off` is accepted without error; Linux HID handles Switch pads via evdev. */
  return true;
}

struct test_frame_log {
  int count;
  struct button_state buttons[8];
  double lx[8];
  double rx[8];
  double ry[8];
  double lt_analog[8];
  double rt_analog[8];
};

static void record_test_frame(const struct gamepad_device *dev, void *ctx) {
  struct test_frame_log *log = (struct test_frame_log *)ctx;
  if (log->count < 8) {
    log->buttons[log->count] = dev->buttons;
    log->lx[log->count] = dev->lx;
    log->rx[log->count] = dev->rx;
    log->ry[log->count] = dev->ry;
    log->lt_analog[log->count] = dev->lt_analog;
    log->rt_analog[log->count] = dev->rt_analog;
  }
  log->count++;
}

static int run_self_test(void) {
  if (classify_family(0x045e, "Controller") != FAMILY_XBOX) return 1;
  if (classify_family(0x054c, "Wireless Controller") != FAMILY_PLAYSTATION) return 1;
  if (classify_family(0x057e, "Pro Controller") != FAMILY_NINTENDO) return 1;
  if (classify_family(0x0000, "DualSense Wireless Controller") != FAMILY_PLAYSTATION) return 1;
  if (classify_family(0x0000, "Nintendo Switch Pro Controller") != FAMILY_NINTENDO) return 1;
  if (classify_family(0x0000, "Xbox Series X Controller") != FAMILY_XBOX) return 1;
  if (classify_family(0x1234, "8BitDo Ultimate 2C") != FAMILY_GENERIC) return 1;

  if (fabs(normalize_signed_axis(-32768, -32768, 32767) - (-1.0)) > 0.001) return 2;
  if (fabs(normalize_signed_axis(32767, -32768, 32767) - 1.0) > 0.001) return 2;
  if (fabs(normalize_trigger_axis(512, 0, 1023) - 0.5) > 0.01) return 3;
  if (!trigger_hysteresis(false, 0.55) || trigger_hysteresis(false, 0.54)) return 4;
  if (!trigger_hysteresis(true, 0.41) || trigger_hysteresis(true, 0.40)) return 4;

  struct gamepad_device fake;
  memset(&fake, 0, sizeof(fake));
  fake.family = FAMILY_XBOX;
  fake.abs_x = (struct abs_calib){.present = true, .min = -32768, .max = 32767, .value = 32767};
  fake.abs_y = (struct abs_calib){.present = true, .min = -32768, .max = 32767, .value = -32768};
  fake.abs_z = (struct abs_calib){.present = true, .min = 0, .max = 1023, .value = 1023};
  fake.abs_hat0y = (struct abs_calib){.present = true, .min = -1, .max = 1, .value = -1};
  update_evdev_axes(&fake);
  /* Left stick pushed UP in evdev (-32768) must become ly = +1.0. */
  if (fabs(fake.lx - 1.0) > 0.001 || fabs(fake.ly - 1.0) > 0.001) return 5;
  if (!fake.buttons.lt || !fake.buttons.dpad_up || fake.buttons.dpad_down) return 6;

  /* Regression 1 (P1): rapid press+release within one evdev read must emit two distinct frames. */
  struct gamepad_device ev_tap;
  memset(&ev_tap, 0, sizeof(ev_tap));
  ev_tap.family = FAMILY_XBOX;
  struct test_frame_log ev_log;
  memset(&ev_log, 0, sizeof(ev_log));
  struct input_event tap_seq[4] = {
      {.type = EV_KEY, .code = BTN_SOUTH, .value = 1},
      {.type = EV_SYN, .code = SYN_REPORT, .value = 0},
      {.type = EV_KEY, .code = BTN_SOUTH, .value = 0},
      {.type = EV_SYN, .code = SYN_REPORT, .value = 0},
  };
  for (int i = 0; i < 4; i++) {
    process_evdev_event(&ev_tap, &tap_seq[i], record_test_frame, &ev_log);
  }
  if (ev_log.count != 2 || !ev_log.buttons[0].a || ev_log.buttons[1].a) return 7;

  /* Regression 2 (P1): joydev uses JSIOCGAXMAP / JSIOCGBTNMAP (non-Xbox layout) and preserves rapid clicks. */
  struct gamepad_device js_pad;
  memset(&js_pad, 0, sizeof(js_pad));
  js_pad.backend = BACKEND_JOYDEV;
  js_pad.family = FAMILY_PLAYSTATION;
  js_pad.js_axes = 8;
  js_pad.js_has_axmap = true;
  /* Non-Xbox axis order: 2=RX, 3=RY, 4=Z(LT), 5=RZ(RT) */
  js_pad.js_axmap[0] = ABS_X;
  js_pad.js_axmap[1] = ABS_Y;
  js_pad.js_axmap[2] = ABS_RX;
  js_pad.js_axmap[3] = ABS_RY;
  js_pad.js_axmap[4] = ABS_Z;
  js_pad.js_axmap[5] = ABS_RZ;
  js_pad.js_axmap[6] = ABS_HAT0X;
  js_pad.js_axmap[7] = ABS_HAT0Y;
  js_pad.js_buttons = 4;
  js_pad.js_has_btnmap = true;
  /* Non-Xbox button order: 0=Y(BTN_NORTH), 2=A(BTN_SOUTH) */
  js_pad.js_btnmap[0] = BTN_NORTH;
  js_pad.js_btnmap[1] = BTN_EAST;
  js_pad.js_btnmap[2] = BTN_SOUTH;
  js_pad.js_btnmap[3] = BTN_WEST;
  init_joydev_axis_capabilities(&js_pad);
  struct test_frame_log js_log;
  memset(&js_log, 0, sizeof(js_log));
  bool js_pending = false;
  struct js_event js_seq[5] = {
      {.type = JS_EVENT_AXIS | JS_EVENT_INIT, .number = 2, .value = 32767}, /* RX = +1.0 (init coalesced) */
      {.type = JS_EVENT_AXIS, .number = 4, .value = 32767},                 /* LT = 1.0 -> buttons.lt=true -> emit */
      {.type = JS_EVENT_BUTTON, .number = 0, .value = 1},                   /* Y press -> emit */
      {.type = JS_EVENT_BUTTON, .number = 0, .value = 0},                   /* Y release -> emit */
      {.type = JS_EVENT_BUTTON, .number = 2, .value = 1},                   /* A press -> emit */
  };
  for (int i = 0; i < 5; i++) {
    process_joydev_event(&js_pad, &js_seq[i], &js_pending, record_test_frame, &js_log);
  }
  if (js_log.count != 4) return 8;
  if (fabs(js_log.rx[0] - 1.0) > 0.001 || fabs(js_log.lt_analog[0] - 1.0) > 0.001 || !js_log.buttons[0].lt) return 9;
  if (!js_log.buttons[1].y || js_log.buttons[1].a) return 10;
  if (js_log.buttons[2].y) return 11;
  if (!js_log.buttons[3].a) return 12;

  /* Regression 3 (P1): ABS_Z/ABS_RZ as right stick + digital BTN_TL2/BTN_TR2 triggers emit 0/1 properly. */
  struct gamepad_device zrz_pad;
  memset(&zrz_pad, 0, sizeof(zrz_pad));
  zrz_pad.family = FAMILY_GENERIC;
  zrz_pad.abs_z = (struct abs_calib){.present = true, .min = 0, .max = 255, .value = 255};
  zrz_pad.abs_rz = (struct abs_calib){.present = true, .min = 0, .max = 255, .value = 0};
  zrz_pad.use_z_rz_as_right_stick = true;
  apply_evdev_key(&zrz_pad, BTN_TL2, true);
  apply_evdev_key(&zrz_pad, BTN_TR2, true);
  update_evdev_axes(&zrz_pad);
  if (fabs(zrz_pad.rx - 1.0) > 0.01 || fabs(zrz_pad.ry - 1.0) > 0.01) return 13;
  if (!zrz_pad.buttons.lt || fabs(zrz_pad.lt_analog - 1.0) > 0.001) return 14;
  if (!zrz_pad.buttons.rt || fabs(zrz_pad.rt_analog - 1.0) > 0.001) return 15;
  apply_evdev_key(&zrz_pad, BTN_TL2, false);
  apply_evdev_key(&zrz_pad, BTN_TR2, false);
  update_evdev_axes(&zrz_pad);
  if (zrz_pad.buttons.lt || fabs(zrz_pad.lt_analog) > 0.001) return 16;
  if (zrz_pad.buttons.rt || fabs(zrz_pad.rt_analog) > 0.001) return 17;

  /* Regression 4 (P2): evdev replaces existing joydev slot for same physical device path. */
  for (int i = 0; i < MAX_DEVICES; i++) {
    memset(&g_devices[i], 0, sizeof(g_devices[i]));
    g_devices[i].fd = -1;
  }
  g_devices[0].active = true;
  g_devices[0].backend = BACKEND_JOYDEV;
  g_devices[0].family = FAMILY_XBOX;
  snprintf(g_devices[0].sys_device_real, sizeof(g_devices[0].sys_device_real),
           "/sys/devices/pci0/usb1/input/input99");
  int upgraded_slot = acquire_evdev_slot("/sys/devices/pci0/usb1/input/input99");
  if (upgraded_slot != 0 || g_devices[0].active) return 18;
  g_devices[upgraded_slot].active = true;
  g_devices[upgraded_slot].backend = BACKEND_EVDEV;
  g_devices[upgraded_slot].family = FAMILY_XBOX;
  snprintf(g_devices[upgraded_slot].sys_device_real, sizeof(g_devices[upgraded_slot].sys_device_real),
           "/sys/devices/pci0/usb1/input/input99");
  int active_count = 0;
  for (int i = 0; i < MAX_DEVICES; i++) {
    if (g_devices[i].active) active_count++;
  }
  if (active_count != 1 || primary_device_for_family(FAMILY_XBOX) != &g_devices[0] ||
      primary_device_for_family(FAMILY_XBOX)->backend != BACKEND_EVDEV) {
    return 19;
  }
  g_devices[0].active = false;

  puts("{\"selfTest\":\"ok\"}");
  return 0;
}

int main(int argc, char **argv) {
  if (argc == 2 && strcmp(argv[1], "--self-test") == 0) {
    return run_self_test();
  }
  signal(SIGTERM, handle_signal);
  signal(SIGINT, handle_signal);
  signal(SIGPIPE, SIG_IGN);

  for (int i = 0; i < MAX_DEVICES; i++) g_devices[i].fd = -1;

  int inotify_fd = inotify_init1(IN_NONBLOCK | IN_CLOEXEC);
  if (inotify_fd >= 0) {
    inotify_add_watch(inotify_fd, "/dev/input",
                      IN_CREATE | IN_DELETE | IN_ATTRIB | IN_MOVED_TO | IN_MOVED_FROM);
  }

  scan_devices(false);
  uint64_t last_battery_ms = monotonic_ms();

  char stdin_buf[1024];
  size_t stdin_used = 0;

  while (!g_stopping) {
    struct pollfd pfds[2 + MAX_DEVICES];
    int pfd_dev_idx[2 + MAX_DEVICES];
    nfds_t nfds = 0;

    pfds[nfds] = (struct pollfd){.fd = STDIN_FILENO, .events = POLLIN};
    pfd_dev_idx[nfds] = -1;
    nfds++;

    int inotify_slot = -1;
    if (inotify_fd >= 0) {
      inotify_slot = (int)nfds;
      pfds[nfds] = (struct pollfd){.fd = inotify_fd, .events = POLLIN};
      pfd_dev_idx[nfds] = -2;
      nfds++;
    }

    bool any_active = false;
    for (int i = 0; i < MAX_DEVICES; i++) {
      if (!g_devices[i].active || g_devices[i].fd < 0) continue;
      any_active = true;
      pfds[nfds] = (struct pollfd){.fd = g_devices[i].fd, .events = POLLIN};
      pfd_dev_idx[nfds] = i;
      nfds++;
    }

    int timeout_ms = any_active ? 2000 : 5000;
    int ready = poll(pfds, nfds, timeout_ms);
    if (ready < 0) {
      if (errno == EINTR) continue;
      break;
    }

    if (pfds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
      ssize_t n = read(STDIN_FILENO, stdin_buf + stdin_used, sizeof(stdin_buf) - 1 - stdin_used);
      if (n <= 0) {
        break; /* EOF or broken pipe */
      }
      stdin_used += (size_t)n;
      stdin_buf[stdin_used] = '\0';
      char *nl;
      while ((nl = strchr(stdin_buf, '\n')) != NULL) {
        *nl = '\0';
        if (!handle_stdin_line(stdin_buf)) break;
        size_t rem = stdin_used - (size_t)(nl - stdin_buf) - 1;
        memmove(stdin_buf, nl + 1, rem);
        stdin_used = rem;
        stdin_buf[stdin_used] = '\0';
      }
      if (stdin_used >= sizeof(stdin_buf) - 1) stdin_used = 0;
      if (g_stopping) break;
    }

    bool need_rescan = false;
    if (inotify_slot >= 0 && (pfds[inotify_slot].revents & POLLIN)) {
      char ibuf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
      while (read(inotify_fd, ibuf, sizeof(ibuf)) > 0) {
        need_rescan = true;
      }
    }

    for (nfds_t i = 1; i < nfds; i++) {
      int idx = pfd_dev_idx[i];
      if (idx < 0 || !g_devices[idx].active) continue;
      if (pfds[i].revents & (POLLERR | POLLHUP | POLLNVAL)) {
        close_device(&g_devices[idx]);
        need_rescan = true;
        continue;
      }
      if (pfds[i].revents & POLLIN) {
        bool ok = (g_devices[idx].backend == BACKEND_EVDEV) ? drain_evdev(&g_devices[idx])
                                                            : drain_joydev(&g_devices[idx]);
        if (!ok) {
          close_device(&g_devices[idx]);
          need_rescan = true;
        }
      }
    }

    if (need_rescan) {
      scan_devices(false);
      last_battery_ms = monotonic_ms();
    } else if (any_active && monotonic_ms() - last_battery_ms >= BATTERY_REFRESH_MS) {
      last_battery_ms = monotonic_ms();
      for (int i = 0; i < MAX_DEVICES; i++) {
        if (g_devices[i].active) refresh_battery(&g_devices[i]);
      }
      emit_all_presence(false);
    }
  }

  for (int i = 0; i < MAX_DEVICES; i++) close_device(&g_devices[i]);
  if (inotify_fd >= 0) close(inotify_fd);
  return 0;
}
