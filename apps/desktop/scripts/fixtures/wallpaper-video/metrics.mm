#import <AppKit/AppKit.h>
#include <cstring>
#include <libproc.h>
#include <node_api.h>
#include <sys/resource.h>

static napi_value WindowVisible(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg, result;
  void *bytes;
  size_t length;
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
      count != 1 || napi_get_buffer_info(env, arg, &bytes, &length) != napi_ok ||
      length != sizeof(void *) || ![NSThread isMainThread]) {
    napi_throw_type_error(env, nullptr, "Expected a native window handle on the main thread");
    return nullptr;
  }
  void *handle;
  std::memcpy(&handle, bytes, sizeof(handle));
  for (NSWindow *window in NSApp.windows) {
    if ((__bridge void *)window.contentView != handle) continue;
    napi_get_boolean(env, (window.occlusionState & NSWindowOcclusionStateVisible) != 0, &result);
    return result;
  }
  napi_throw_error(env, nullptr, "Fixture window not found");
  return nullptr;
}

static napi_value EnergyNanojoules(napi_env env, napi_callback_info info) {
  size_t count = 1;
  napi_value arg, result;
  int32_t pid;
  rusage_info_v6 usage{};
  if (napi_get_cb_info(env, info, &count, &arg, nullptr, nullptr) != napi_ok ||
      count != 1 || napi_get_value_int32(env, arg, &pid) != napi_ok || pid <= 0 ||
      proc_pid_rusage(pid, RUSAGE_INFO_V6, reinterpret_cast<rusage_info_t *>(&usage)) != 0 ||
      usage.ri_energy_nj == 0) {
    napi_get_null(env, &result);
  } else {
    napi_create_double(env, static_cast<double>(usage.ri_energy_nj), &result);
  }
  return result;
}

NAPI_MODULE_INIT() {
  napi_value visible, energy;
  napi_create_function(env, "windowVisible", NAPI_AUTO_LENGTH, WindowVisible, nullptr, &visible);
  napi_create_function(env, "energyNanojoules", NAPI_AUTO_LENGTH, EnergyNanojoules, nullptr, &energy);
  napi_set_named_property(env, exports, "windowVisible", visible);
  napi_set_named_property(env, exports, "energyNanojoules", energy);
  return exports;
}
