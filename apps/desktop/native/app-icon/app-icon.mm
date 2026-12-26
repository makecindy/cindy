#import <AppKit/AppKit.h>
#include <node_api.h>
#include <sys/xattr.h>
#include <memory>

static const char *artworkKey = "com.cindy.app-icon";

static NSString *ReadPath(napi_env env, napi_value value) {
  char buffer[PATH_MAX];
  size_t length;
  if (napi_get_value_string_utf8(env, value, nullptr, 0, &length) != napi_ok ||
      length == 0 || length >= sizeof(buffer) ||
      napi_get_value_string_utf8(env, value, buffer, sizeof(buffer), &length) != napi_ok ||
      strlen(buffer) != length) return nil;
  NSString *path = [NSString stringWithUTF8String:buffer];
  return path.isAbsolutePath ? path : nil;
}

static bool ApplyIcon(NSString *bundle, NSString *icon) {
  NSString *file = [bundle stringByAppendingPathComponent:@"Icon\r"];
  char buffer[NAME_MAX];
  ssize_t size = getxattr(file.fileSystemRepresentation, artworkKey, buffer, sizeof(buffer), 0, XATTR_NOFOLLOW);
  if (!icon && size <= 0) return false;
  NSData *artwork = [icon.lastPathComponent dataUsingEncoding:NSUTF8StringEncoding];
  if (icon && size == artwork.length && memcmp(buffer, artwork.bytes, size) == 0) return true;

  NSImage *image = icon ? [[NSImage alloc] initWithContentsOfFile:icon] : nil;
  if (icon && !image.isValid) return false;
  if (![[NSWorkspace sharedWorkspace] setIcon:image forFile:bundle options:0]) return false;
  return !icon || setxattr(file.fileSystemRepresentation, artworkKey, artwork.bytes,
                           artwork.length, 0, XATTR_NOFOLLOW) == 0;
}

struct Request {
  NSString *bundle;
  NSString *icon;
  napi_async_work work;
  napi_deferred result;
  bool success;
};

static void Execute(napi_env, void *data) {
  Request *request = static_cast<Request *>(data);
  @autoreleasepool {
    @try {
      request->success = ApplyIcon(request->bundle, request->icon);
    } @catch (NSException *) {
      request->success = false;
    }
  }
}

static void Complete(napi_env env, napi_status status, void *data) {
  std::unique_ptr<Request> request(static_cast<Request *>(data));
  napi_value result;
  napi_get_boolean(env, status == napi_ok && request->success, &result);
  napi_resolve_deferred(env, request->result, result);
  napi_delete_async_work(env, request->work);
}

static napi_value SetBundleIcon(napi_env env, napi_callback_info info) {
  size_t count = 2;
  napi_value args[2], failure, label, promise;
  napi_get_boolean(env, false, &failure);
  napi_valuetype type;
  if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || count != 2 ||
      napi_typeof(env, args[1], &type) != napi_ok) return failure;
  auto request = std::make_unique<Request>();
  request->bundle = ReadPath(env, args[0]);
  if (![request->bundle.pathExtension isEqualToString:@"app"]) return failure;
  if (type != napi_null) {
    request->icon = ReadPath(env, args[1]);
    if (!request->icon) return failure;
  }
  napi_create_string_utf8(env, "app-icon", NAPI_AUTO_LENGTH, &label);
  if (napi_create_promise(env, &request->result, &promise) != napi_ok) return failure;
  if (napi_create_async_work(env, nullptr, label, Execute, Complete, request.get(), &request->work) != napi_ok ||
      napi_queue_async_work(env, request->work) != napi_ok) {
    if (request->work) napi_delete_async_work(env, request->work);
    napi_resolve_deferred(env, request->result, failure);
  } else {
    request.release();
  }
  return promise;
}

NAPI_MODULE_INIT() {
  napi_value setBundleIcon;
  napi_create_function(env, "setBundleIcon", NAPI_AUTO_LENGTH, SetBundleIcon, nullptr, &setBundleIcon);
  napi_set_named_property(env, exports, "setBundleIcon", setBundleIcon);
  return exports;
}
