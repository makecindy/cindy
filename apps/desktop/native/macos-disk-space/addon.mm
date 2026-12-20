#import <Foundation/Foundation.h>
#include <node_api.h>
#include <cmath>
#include <string>

static napi_value ReadImportantCapacity(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1];
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  napi_valuetype valueType = napi_undefined;
  if (argc != 1 || napi_typeof(env, args[0], &valueType) != napi_ok || valueType != napi_string) {
    napi_throw_type_error(env, nullptr, "Expected a directory path");
    return nullptr;
  }

  size_t length = 0;
  if (napi_get_value_string_utf8(env, args[0], nullptr, 0, &length) != napi_ok) return nullptr;
  std::string directory(length + 1, '\0');
  if (napi_get_value_string_utf8(env, args[0], directory.data(), length + 1, &length) != napi_ok) return nullptr;
  directory.resize(length);

  napi_value result;
  @autoreleasepool {
    NSString *path = [NSString stringWithUTF8String:directory.c_str()];
    if (!path) {
      napi_get_null(env, &result);
      return result;
    }
    NSURL *url = [NSURL fileURLWithPath:path];
    NSNumber *capacity = nil;
    NSError *error = nil;
    if (![url getResourceValue:&capacity
                        forKey:NSURLVolumeAvailableCapacityForImportantUsageKey
                         error:&error]
        || !capacity) {
      if (error) {
        napi_throw_error(env, "CINDY_MACOS_DISK_SPACE_QUERY_FAILED", "macOS capacity query failed");
        return nullptr;
      }
      napi_get_null(env, &result);
      return result;
    }
    const double bytes = capacity.doubleValue;
    if (!std::isfinite(bytes) || bytes < 0) {
      napi_get_null(env, &result);
      return result;
    }
    napi_create_double(env, bytes, &result);
  }
  return result;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
    {"volumeAvailableCapacityForImportantUsage", nullptr, ReadImportantCapacity, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 1, properties);
  return exports;
}
