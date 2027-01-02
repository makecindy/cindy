#define NAPI_VERSION 8
#include <node_api.h>
#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <IOSurface/IOSurface.h>
#import <CoreVideo/CoreVideo.h>
#include <memory>
#include <algorithm>
#include <array>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <mutex>

struct CindyGpuPicture {
  CVPixelBufferRef buffer;
  IOSurfaceRef surface;
  explicit CindyGpuPicture(CVPixelBufferRef source) : buffer(CVPixelBufferRetain(source)),
      surface(CVPixelBufferGetIOSurface(source)) {
    IOSurfaceIncrementUseCount(surface);
  }
  ~CindyGpuPicture() {
    IOSurfaceDecrementUseCount(surface);
    CVPixelBufferRelease(buffer);
  }
};
using PictureRef = std::shared_ptr<CindyGpuPicture>;

class ScreenMotionGrid {
  static constexpr size_t columns = 64, rows = 36;
  using Clock = std::chrono::steady_clock;
  std::array<uint8_t, columns * rows * 3> previous{};
  std::mutex lock;
  Clock::time_point measured{};
  size_t width = 0, height = 0;
  double fraction = 1;

 public:
  double sample(CVPixelBufferRef buffer) {
    std::lock_guard guard(lock);
    const size_t w = CVPixelBufferGetWidth(buffer), h = CVPixelBufferGetHeight(buffer);
    const size_t stride = CVPixelBufferGetBytesPerRow(buffer);
    const bool sameSize = width == w && height == h;
    const auto now = Clock::now();
    if (sameSize && now - measured < std::chrono::milliseconds(50)) return fraction;
    if (w < columns || h < rows || stride < w * 4 ||
        CVPixelBufferLockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly) != kCVReturnSuccess)
      return 1;
    const auto *base = static_cast<const uint8_t *>(CVPixelBufferGetBaseAddress(buffer));
    if (!base) {
      CVPixelBufferUnlockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
      return 1;
    }
    size_t changed = 0;
    for (size_t y = 0; y < rows; ++y) {
      const auto *line = base + ((2 * y + 1) * h / (2 * rows)) * stride;
      for (size_t x = 0; x < columns; ++x) {
        const auto *pixel = line + ((2 * x + 1) * w / (2 * columns)) * 4;
        auto *last = previous.data() + (y * columns + x) * 3;
        bool different = false;
        for (int c = 0; c < 3; ++c) {
          if (std::abs(int(pixel[c]) - int(last[c])) >= 12) different = true;
          last[c] = pixel[c];
        }
        if (different) ++changed;
      }
    }
    CVPixelBufferUnlockBaseAddress(buffer, kCVPixelBufferLock_ReadOnly);
    width = w;
    height = h;
    measured = now;
    fraction = sameSize ? double(changed) / (columns * rows) : 1;
    return fraction;
  }
};

static void callUserStopped(napi_env env, napi_value jsCallback, void *, void *) {
  if (!env || !jsCallback) return;
  napi_value undefined;
  if (napi_get_undefined(env, &undefined) == napi_ok) {
    napi_call_function(env, undefined, jsCallback, 0, nullptr, nullptr);
  }
}

struct Frames {
  std::mutex lock;
  ScreenMotionGrid motion;
  std::condition_variable ready;
  bool closed = false;
  bool userStopped = false;
  bool userStopNotified = false;
  bool fresh = false;
  PictureRef latest;
  double change = 0;
  napi_threadsafe_function onUserStopped = nullptr;

  ~Frames() {
    releaseCallback();
  }

  void releaseCallback() {
    napi_threadsafe_function fn = nullptr;
    {
      std::lock_guard guard(lock);
      fn = onUserStopped;
      onUserStopped = nullptr;
    }
    if (fn) napi_release_threadsafe_function(fn, napi_tsfn_abort);
  }

  void stop(bool stoppedByUser = false) {
    napi_threadsafe_function notify = nullptr;
    {
      std::lock_guard guard(lock);
      closed = true;
      if (stoppedByUser) {
        userStopped = true;
        if (onUserStopped && !userStopNotified) {
          userStopNotified = true;
          notify = onUserStopped;
          onUserStopped = nullptr;
        }
      }
      latest.reset();
      ready.notify_all();
    }
    if (notify) {
      napi_call_threadsafe_function(notify, nullptr, napi_tsfn_nonblocking);
      napi_release_threadsafe_function(notify, napi_tsfn_release);
    }
  }

  void publish(CVPixelBufferRef buffer, double area) {
    std::lock_guard guard(lock);
    if (closed || (area == 0 && latest)) return;
    latest = std::make_shared<CindyGpuPicture>(buffer);
    change = std::min(1.0, change + area);
    fresh = true;
    ready.notify_one();
  }
};

static double changedFraction(NSArray *dirty, CGSize bounds) {
  if (![dirty isKindOfClass:NSArray.class] || dirty.count > 1024) return 1;
  double total = 0;
  for (id rect in dirty) {
    CGRect value;
    if ([rect isKindOfClass:NSValue.class] && !strcmp([rect objCType], @encode(CGRect)))
      value = [rect rectValue];
    else if (![rect isKindOfClass:NSDictionary.class] ||
             !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)rect, &value))
      return 1;
    if (!CGRectIsEmpty(value)) total += value.size.width * value.size.height;
  }
  return std::min(1.0, total / std::max(1.0, bounds.width * bounds.height));
}

static BOOL isUserStoppedStreamError(NSError *error) {
  if (@available(macOS 12.3, *)) {
    NSError *current = error;
    for (int depth = 0; current && depth < 4; depth++) {
      if ([current.domain isEqualToString:SCStreamErrorDomain] &&
          current.code == SCStreamErrorUserStopped) {
        return YES;
      }
      id underlying = current.userInfo[NSUnderlyingErrorKey];
      current = [underlying isKindOfClass:[NSError class]] ? underlying : nil;
    }
  }
  return NO;
}

API_AVAILABLE(macos(12.3))
@interface CindyGpuScreen : NSObject <SCStreamOutput, SCStreamDelegate> {
 @public
  std::shared_ptr<Frames> frames;
 @private
  dispatch_queue_t _control;
  SCStream *_stream;
  BOOL _closed;
  BOOL _starting;
  CGSize _bounds;
  IOPMAssertionID _wakeAssertion;
}
- (void)open:(CGDirectDisplayID)display fps:(int)fps edge:(int)edge
     overlay:(BOOL)overlay excluded:(NSSet<NSNumber *> *)excluded;
- (void)close;
@end

@implementation CindyGpuScreen
- (instancetype)init {
  if ((self = [super init])) {
    frames = std::make_shared<Frames>();
    _control = dispatch_queue_create("cindy.gpu.screen", DISPATCH_QUEUE_SERIAL);
    _wakeAssertion = kIOPMNullAssertionID;
  }
  return self;
}

- (void)releaseWakeAssertion {
  if (_wakeAssertion != kIOPMNullAssertionID) {
    IOPMAssertionRelease(_wakeAssertion);
    _wakeAssertion = kIOPMNullAssertionID;
  }
}

- (void)dealloc {
  [self releaseWakeAssertion];
}

- (void)stopStream {
  [self releaseWakeAssertion];
  SCStream *stream = _stream;
  _stream = nil;
  if (stream) {
    [stream removeStreamOutput:self type:SCStreamOutputTypeScreen error:NULL];
    [stream stopCaptureWithCompletionHandler:^(NSError *error) {}];
  }
}

- (void)close {
  frames->stop();
  frames->releaseCallback();
  dispatch_async(_control, ^{
    self->_closed = YES;
    [self releaseWakeAssertion];
    if (!self->_starting) [self stopStream];
  });
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  frames->stop(isUserStoppedStreamError(error));
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample
        ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
  @autoreleasepool {
    CFArrayRef array = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *metadata = array && CFArrayGetCount(array)
      ? (__bridge NSDictionary *)CFArrayGetValueAtIndex(array, 0) : nil;
    NSNumber *status = metadata[SCStreamFrameInfoStatus];
    if (!status || status.integerValue == SCFrameStatusIdle) return;
    if (status.integerValue == SCFrameStatusStopped ||
        status.integerValue == SCFrameStatusBlank ||
        status.integerValue == SCFrameStatusSuspended) {
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), self->_control, ^{
        if (!self->_closed) self->frames->stop();
      });
      return;
    }
    if (status.integerValue != SCFrameStatusComplete && status.integerValue != SCFrameStatusStarted) {
      frames->stop();
      return;
    }
    CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    if (!buffer && status.integerValue == SCFrameStatusStarted) return;
    if (!buffer || CVPixelBufferGetPixelFormatType(buffer) != kCVPixelFormatType_32BGRA ||
        !CVPixelBufferGetIOSurface(buffer)) {
      frames->stop();
      return;
    }
    frames->publish(buffer, status.integerValue == SCFrameStatusStarted ? 1 :
      changedFraction(metadata[SCStreamFrameInfoDirtyRects], _bounds));
  }
}

- (void)open:(CGDirectDisplayID)display fps:(int)fps edge:(int)edge
     overlay:(BOOL)overlay excluded:(NSSet<NSNumber *> *)excluded {
  dispatch_async(_control, ^{
    if (self->_closed || !CGPreflightScreenCaptureAccess() || !CGDisplayIsOnline(display)) {
      self->frames->stop();
      return;
    }
    IOPMAssertionID activity = self->_wakeAssertion;
    if (IOPMAssertionDeclareUserActivity(
          CFSTR("Cindy remote desktop viewer"),
          kIOPMUserActiveLocal,
          &activity
        ) == kIOReturnSuccess) {
      self->_wakeAssertion = activity;
    }
    [SCShareableContent getShareableContentExcludingDesktopWindows:NO onScreenWindowsOnly:NO
      completionHandler:^(SCShareableContent *content, NSError *error) {
        dispatch_async(self->_control, ^{
          if (self->_closed) return;
          SCDisplay *selected = nil;
          for (SCDisplay *candidate in content.displays)
            if (candidate.displayID == display) selected = candidate;
          NSMutableArray<SCWindow *> *windows = [NSMutableArray array];
          for (SCWindow *window in content.windows)
            if ([excluded containsObject:@(window.windowID)]) [windows addObject:window];
          if (error || !selected || windows.count != excluded.count) {
            [self releaseWakeAssertion];
            self->frames->stop();
            return;
          }
          size_t width = CGDisplayPixelsWide(display), height = CGDisplayPixelsHigh(display);
          if (!width || !height) {
            [self releaseWakeAssertion];
            self->frames->stop();
            return;
          }
          double limit = 4096;
          if (edge > 0) {
            limit = MAX((double)edge, MIN(limit, (double)MAX(width, height)));
            CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
            if (mode) {
              if (CGDisplayModeGetPixelWidth(mode) > width && CGDisplayModeGetPixelHeight(mode) > height) {
                width = CGDisplayModeGetPixelWidth(mode);
                height = CGDisplayModeGetPixelHeight(mode);
              }
              CGDisplayModeRelease(mode);
            }
          }
          const double scale = MIN(1.0, limit / MAX(width, height));
          SCStreamConfiguration *config = [SCStreamConfiguration new];
          config.width = MAX(1, (size_t)(width * scale));
          config.height = MAX(1, (size_t)(height * scale));
          config.minimumFrameInterval = CMTimeMake(1, fps);
          config.showsCursor = !overlay;
          config.queueDepth = 5;
          config.colorSpaceName = kCGColorSpaceSRGB;
          config.pixelFormat = kCVPixelFormatType_32BGRA;
          CGSize points = CGDisplayBounds(display).size;
          self->_bounds = CGSizeMake(MIN(points.width, config.width), MIN(points.height, config.height));
          SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:windows];
          self->_stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:self];
          NSError *failure = nil;
          if (![self->_stream addStreamOutput:self type:SCStreamOutputTypeScreen
                            sampleHandlerQueue:self->_control error:&failure]) {
            [self releaseWakeAssertion];
            self->frames->stop();
            self->_stream = nil;
            return;
          }
          self->_starting = YES;
          [self->_stream startCaptureWithCompletionHandler:^(NSError *reason) {
            dispatch_async(self->_control, ^{
              self->_starting = NO;
              if (reason) self->frames->stop(isUserStoppedStreamError(reason));
              if (reason || self->_closed) [self stopStream];
            });
          }];
        });
      }];
  });
}
@end

static napi_value unavailable(napi_env env) {
  napi_throw_error(env, nullptr, "DESKTOP_MAC_GPU_UNAVAILABLE");
  return nullptr;
}

static const napi_type_tag sessionTag = {0xb76c4d29888acd21, 0x8d152731950acac9};
static const napi_type_tag pictureTag = {0x88203b0e1b5a4833, 0x8ad69c0eb1b7437f};

static void *external(napi_env env, napi_value value, const napi_type_tag *tag) {
  void *pointer = nullptr;
  bool matches = false;
  if (napi_check_object_type_tag(env, value, tag, &matches) != napi_ok || !matches ||
      napi_get_value_external(env, value, &pointer) != napi_ok) return nullptr;
  return pointer;
}

static napi_value openScreen(napi_env env, napi_callback_info info) {
  @autoreleasepool {
    if (@available(macOS 12.3, *)) {
      napi_value args[6], token;
      size_t count = 6;
      uint32_t display, fps, edge, length;
      bool overlay;
      if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok ||
          (count != 5 && count != 6) ||
          napi_get_value_uint32(env, args[0], &display) != napi_ok || !display ||
          napi_get_value_uint32(env, args[1], &fps) != napi_ok || (fps != 30 && fps != 60) ||
          napi_get_value_uint32(env, args[2], &edge) != napi_ok || edge > 8192 ||
          napi_get_value_bool(env, args[3], &overlay) != napi_ok ||
          napi_get_array_length(env, args[4], &length) != napi_ok || length > 128)
        return unavailable(env);
      napi_threadsafe_function userStoppedCallback = nullptr;
      if (count == 6) {
        napi_valuetype type = napi_undefined;
        if (napi_typeof(env, args[5], &type) != napi_ok) return unavailable(env);
        if (type == napi_function) {
          napi_value resourceName;
          if (napi_create_string_utf8(env, "mac-gpu-user-stopped", NAPI_AUTO_LENGTH, &resourceName) != napi_ok ||
              napi_create_threadsafe_function(env, args[5], nullptr, resourceName, 1, 1, nullptr, nullptr, nullptr,
                                              callUserStopped, &userStoppedCallback) != napi_ok)
            return unavailable(env);
          napi_unref_threadsafe_function(env, userStoppedCallback);
        } else if (type != napi_undefined && type != napi_null) {
          return unavailable(env);
        }
      }
      NSMutableSet<NSNumber *> *excluded = [NSMutableSet set];
      for (uint32_t i = 0; i < length; ++i) {
        napi_value value;
        uint32_t idValue;
        if (napi_get_element(env, args[4], i, &value) != napi_ok ||
            napi_get_value_uint32(env, value, &idValue) != napi_ok || !idValue) {
          if (userStoppedCallback) napi_release_threadsafe_function(userStoppedCallback, napi_tsfn_abort);
          return unavailable(env);
        }
        [excluded addObject:@(idValue)];
      }
      CindyGpuScreen *source = [CindyGpuScreen new];
      source->frames->onUserStopped = userStoppedCallback;
      void *owned = (__bridge_retained void *)source;
      if (napi_create_external(env, owned, [](napi_env, void *ptr, void *) {
            if (@available(macOS 12.3, *)) {
              CindyGpuScreen *session = (__bridge_transfer CindyGpuScreen *)ptr;
              [session close];
            }
          }, nullptr, &token) != napi_ok) {
        CFRelease(owned);
        return unavailable(env);
      }
      if (napi_type_tag_object(env, token, &sessionTag) != napi_ok) return unavailable(env);
      [source open:display fps:(int)fps edge:(int)edge overlay:overlay excluded:excluded];
      return token;
    }
    return unavailable(env);
  }
}

struct Read {
  std::shared_ptr<Frames> frames;
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  bool keyframe = false;
  bool measure = false;
  uint32_t timeout = 0;
  PictureRef picture;
  double change = 0;
  bool failed = false;
  bool userStopped = false;
};

static void waitForPicture(napi_env, void *data) {
  Read &read = *static_cast<Read *>(data);
  Frames &frames = *read.frames;
  std::unique_lock guard(frames.lock);
  frames.ready.wait_for(guard, std::chrono::milliseconds(read.timeout), [&] {
    return frames.closed || frames.fresh || (read.keyframe && frames.latest);
  });
  read.userStopped = frames.userStopped;
  read.failed = frames.closed || !frames.latest;
  if (!read.failed && (frames.fresh || read.keyframe)) {
    read.picture = frames.latest;
    read.change = frames.change;
    frames.fresh = false;
    frames.change = 0;
  }
  guard.unlock();
  if (read.measure && read.picture && read.change > 0)
    read.change = frames.motion.sample(read.picture->buffer);
}

static void finishRead(napi_env env, napi_status status, void *data) {
  std::unique_ptr<Read> read(static_cast<Read *>(data));
  if (!env) return;
  napi_delete_async_work(env, read->work);
  napi_value result, none;
  napi_get_null(env, &none);
  if (status != napi_ok || read->failed) {
    if (read->userStopped) {
      napi_value message, error;
      if (napi_create_string_utf8(env, "DESKTOP_STOPPED", NAPI_AUTO_LENGTH, &message) == napi_ok &&
          napi_create_error(env, nullptr, message, &error) == napi_ok) {
        napi_reject_deferred(env, read->deferred, error);
        return;
      }
    }
    napi_reject_deferred(env, read->deferred, none);
    return;
  }
  if (!read->picture) {
    napi_resolve_deferred(env, read->deferred, none);
    return;
  }
  IOSurfaceRef surface = read->picture->surface;
  napi_value owner, buffer, width, height, change;
  auto retained = std::make_unique<PictureRef>(read->picture);
  if (napi_create_external(env, retained.get(), [](napi_env, void *ptr, void *) {
        delete static_cast<PictureRef *>(ptr);
      }, nullptr, &owner) != napi_ok) {
    napi_reject_deferred(env, read->deferred, none);
    return;
  }
  retained.release();
  if (napi_type_tag_object(env, owner, &pictureTag) != napi_ok ||
      napi_create_buffer_copy(env, sizeof(surface), &surface, nullptr, &buffer) != napi_ok ||
      napi_create_uint32(env, (uint32_t)IOSurfaceGetWidth(surface), &width) != napi_ok ||
      napi_create_uint32(env, (uint32_t)IOSurfaceGetHeight(surface), &height) != napi_ok ||
      napi_create_double(env, read->change, &change) != napi_ok ||
      napi_create_object(env, &result) != napi_ok ||
      napi_set_named_property(env, result, "owner", owner) != napi_ok ||
      napi_set_named_property(env, result, "handle", buffer) != napi_ok ||
      napi_set_named_property(env, result, "width", width) != napi_ok ||
      napi_set_named_property(env, result, "height", height) != napi_ok ||
      napi_set_named_property(env, result, "change", change) != napi_ok) {
    napi_reject_deferred(env, read->deferred, none);
    return;
  }
  napi_resolve_deferred(env, read->deferred, result);
}

static napi_value next(napi_env env, napi_callback_info info) {
  napi_value args[4], name, promise;
  size_t count = 4;
  if (@available(macOS 12.3, *)) {
    auto read = std::make_unique<Read>();
    if (napi_get_cb_info(env, info, &count, args, nullptr, nullptr) != napi_ok || (count != 3 && count != 4) ||
        (count == 4 && napi_get_value_bool(env, args[3], &read->measure) != napi_ok) ||
        napi_get_value_bool(env, args[1], &read->keyframe) != napi_ok ||
        napi_get_value_uint32(env, args[2], &read->timeout) != napi_ok ||
        read->timeout > 3000) return unavailable(env);
    CindyGpuScreen *source = (__bridge CindyGpuScreen *)external(env, args[0], &sessionTag);
    if (!source) return unavailable(env);
    read->frames = source->frames;
    if (napi_create_string_utf8(env, "mac-gpu-frame", NAPI_AUTO_LENGTH, &name) != napi_ok ||
        napi_create_promise(env, &read->deferred, &promise) != napi_ok ||
        napi_create_async_work(env, nullptr, name, waitForPicture, finishRead, read.get(), &read->work) != napi_ok)
      return unavailable(env);
    if (napi_queue_async_work(env, read->work) != napi_ok) {
      napi_delete_async_work(env, read->work);
      return unavailable(env);
    }
    read.release();
    return promise;
  }
  return unavailable(env);
}

static napi_value release(napi_env env, napi_callback_info info) {
  napi_value token;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &token, nullptr, nullptr);
  if (count != 1) return unavailable(env);
  auto picture = static_cast<PictureRef *>(external(env, token, &pictureTag));
  if (!picture) return unavailable(env);
  picture->reset();
  return nullptr;
}

static napi_value closeScreen(napi_env env, napi_callback_info info) {
  napi_value token;
  size_t count = 1;
  napi_get_cb_info(env, info, &count, &token, nullptr, nullptr);
  if (count != 1) return unavailable(env);
  if (@available(macOS 12.3, *)) {
    CindyGpuScreen *source = (__bridge CindyGpuScreen *)external(env, token, &sessionTag);
    if (!source) return unavailable(env);
    [source close];
  }
  return nullptr;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor methods[] = {
    {"open", nullptr, openScreen, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"next", nullptr, next, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"release", nullptr, release, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"close", nullptr, closeScreen, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, 4, methods);
  return exports;
}
