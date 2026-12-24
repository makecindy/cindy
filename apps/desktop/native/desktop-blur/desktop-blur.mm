// Own-window backdrop and fullscreen-space inspection only. No screen capture,
// global input, or foreign window IDs.
// CGS is private SPI: resolve at runtime and report failure to the caller's fallback.
#import <Cocoa/Cocoa.h>
#import <CoreGraphics/CoreGraphics.h>
#import <QuartzCore/QuartzCore.h>
#include <node_api.h>
#include <dlfcn.h>
#include <cmath>
#include <cstring>
#include <algorithm>
#import <objc/runtime.h>
#import <objc/message.h>
#import "away-mask.h"

using Connection = uint32_t (*)(void);
using SetBlur = int32_t (*)(uint32_t, uint32_t, uint32_t);
using CopySpacesForWindows = CFArrayRef (*)(uint32_t, uint32_t, CFArrayRef);
using SpaceGetType = int32_t (*)(uint32_t, uint64_t);

static constexpr uint32_t kCGSAllSpacesMask = 0x7;

static char originalBackgroundKey;
static char sidebarKey;
static char radiusKey;
static char neutralStateKey;

static NSWindow *OwnedWindow(void *bytes) {
  if (![NSThread isMainThread]) return nil;
  void *handle = nullptr;
  std::memcpy(&handle, bytes, sizeof(handle));
  for (NSWindow *window in NSApp.windows) {
    if ((__bridge void *)window.contentView == handle) return window;
  }
  return nil;
}
static napi_value BindAwayMask(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0;
  napi_value handle, result;
  void *data = nullptr, *bytes = nullptr;
  bool isBuffer = false;
  napi_get_cb_info(env, info, &argc, &handle, nullptr, &data);
  bool armed = argc == 1 && napi_is_buffer(env, handle, &isBuffer) == napi_ok && isBuffer &&
    napi_get_buffer_info(env, handle, &bytes, &length) == napi_ok && length == sizeof(void *) &&
    WatchAwayMask(OwnedWindow(bytes), (__bridge CindyAwaySignal *)data, ^NSDictionary *{
      return CFBridgingRelease(CGSessionCopyCurrentDictionary());
    });
  napi_get_boolean(env, armed, &result);
  return result;
}

static void FinalizeAwaySignal(napi_env, void *data, void *) {
  (void)CFBridgingRelease(data);
}

static napi_value OpenAwaySignal(napi_env env, napi_callback_info) {
  napi_value result, bind, descriptor, unavailable;
  napi_get_null(env, &unavailable);
  CindyAwaySignal *signal = [CindyAwaySignal new];
  void *ref = (__bridge_retained void *)signal;
  if (napi_create_function(env, "watchLock", NAPI_AUTO_LENGTH, BindAwayMask, ref, &bind) != napi_ok ||
      napi_add_finalizer(env, bind, ref, FinalizeAwaySignal, nullptr, nullptr) != napi_ok) {
    FinalizeAwaySignal(env, ref, nullptr);
    return unavailable;
  }
  int writer = [signal openWriter];
  if (writer < 0) return unavailable;
  if (napi_create_object(env, &result) != napi_ok ||
      napi_create_int32(env, writer, &descriptor) != napi_ok ||
      napi_set_named_property(env, result, "writeFd", descriptor) != napi_ok ||
      napi_set_named_property(env, result, "watchLock", bind) != napi_ok) {
    close(writer);
    return unavailable;
  }
  return result;
}

static NSColor *CornerMaskBackground() {
  // AppKit disables the WindowServer corner mask for a completely clear
  // background. Keep its native mask (including resize/fullscreen geometry)
  // without adding a visible tint or changing renderer/content opacity.
  return [NSColor.whiteColor colorWithAlphaComponent:0.001];
}
static void RestoreBackground(NSWindow *window) {
  NSColor *original = objc_getAssociatedObject(window, &originalBackgroundKey);
  // The caller may already have installed the next theme's background.
  if (original && [window.backgroundColor isEqual:CornerMaskBackground()]) {
    window.backgroundColor = original;
  }
  objc_setAssociatedObject(window, &originalBackgroundKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}
static void PreserveCornerMask(NSWindow *window) {
  if (window.backgroundColor.alphaComponent != 0) return;
  objc_setAssociatedObject(window, &originalBackgroundKey, window.backgroundColor,
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  window.backgroundColor = CornerMaskBackground();
}

// The sidebar keeps only the material's blur; Cindy paints its color in CSS, in
// the main area's hue (user decision, 2026-11-11). AppKit's private layer tree is
// a backdrop layer (blur + saturation) beside tint, blend and desktop-tinting
// layers. Any other layout is left untouched, keeping the system material.
static void StripMaterialColor(CALayer *layer) {
  for (CALayer *child in layer.sublayers) {
    if (![NSStringFromClass(child.class) isEqualToString:@"CABackdropLayer"]) {
      StripMaterialColor(child);
      continue;
    }
    NSMutableArray *filters = [NSMutableArray array];
    for (id filter in child.filters) {
      id name = [filter respondsToSelector:@selector(name)] ? [filter valueForKey:@"name"] : nil;
      if ([name isEqual:@"gaussianBlur"] || [name isEqual:@"sdrNormalize"]) [filters addObject:filter];
    }
    child.filters = filters;
    for (CALayer *sibling in layer.sublayers) {
      if (sibling != child && sibling.sublayers.count == 0) sibling.hidden = YES;
    }
    return;
  }
}
static void StripView(NSView *view) {
  [CATransaction begin];
  [CATransaction setDisableActions:YES];
  StripMaterialColor(view.layer);
  [CATransaction commit];
}
// AppKit rebuilds these layers on appearance, state and layout changes. A
// one-time hook on NSVisualEffectView strips them again after each rebuild, only
// for views marked here; no class is swapped, so KVO and other views are
// unaffected. Unmarking restores the untouched system material (0% and artwork).
static void InstallStripHook() {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    Class base = NSVisualEffectView.class;
    for (NSString *selectorName in @[@"updateLayer", @"layout", @"viewDidChangeEffectiveAppearance"]) {
      SEL selector = NSSelectorFromString(selectorName);
      Method method = class_getInstanceMethod(base, selector);
      if (!method) continue;
      IMP original = method_getImplementation(method);
      IMP hook = imp_implementationWithBlock(^(NSVisualEffectView *self) {
        ((void (*)(id, SEL))original)(self, selector);
        if (objc_getAssociatedObject(self, &neutralStateKey)) StripView(self);
      });
      if (!class_addMethod(base, selector, hook, method_getTypeEncoding(method))) {
        method_setImplementation(method, hook);
      }
    }
  });
}
static void SetNeutral(NSVisualEffectView *view, bool neutral) {
  NSNumber *state = objc_getAssociatedObject(view, &neutralStateKey);
  if (neutral) {
    InstallStripHook();
    if (!state) {
      objc_setAssociatedObject(view, &neutralStateKey, @(view.state), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      // An inactive window would swap the blur for an opaque gray in another hue.
      view.state = NSVisualEffectStateActive;
    }
    StripView(view);
  } else if (state) {
    objc_setAssociatedObject(view, &neutralStateKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
    view.state = (NSVisualEffectState)state.integerValue;
    // Reassigning the appearance makes AppKit rebuild its own tint layers.
    NSAppearance *appearance = view.appearance;
    view.appearance = nil;
    view.appearance = appearance;
  }
}

static napi_value SetSidebar(napi_env env, napi_callback_info info) {
  size_t argc = 3, length = 0;
  napi_value args[3], result;
  void *bytes = nullptr;
  double width = 0;
  bool isBuffer = false, dark = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 3 || napi_is_buffer(env, args[0], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(void *) ||
      napi_get_value_double(env, args[1], &width) != napi_ok || !std::isfinite(width) ||
      width < 0 || width > 16384 || napi_get_value_bool(env, args[2], &dark) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Invalid sidebar material handle or geometry");
    return nullptr;
  }
  NSWindow *window = OwnedWindow(bytes);
  if (window) {
    // Electron attaches its effect through Chromium's NativeViewHost, below
    // the web content. Reuse that view instead of adding an unmanaged NSView
    // inside Chromium's layer-hosting contentView (which may not sample behind).
    SEL selector = NSSelectorFromString(@"vibrantView");
    id candidate = [window respondsToSelector:selector]
      ? ((id (*)(id, SEL))objc_msgSend)(window, selector) : nil;
    NSVisualEffectView *view = [candidate isKindOfClass:NSVisualEffectView.class] ? candidate : nil;
    if (width == 0) {
      if (view) SetNeutral(view, false);
      objc_setAssociatedObject(window, &sidebarKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      if ([objc_getAssociatedObject(window, &radiusKey) doubleValue] == 0) RestoreBackground(window);
    } else if (view) {
      view.appearance = [NSAppearance appearanceNamed:dark ? NSAppearanceNameDarkAqua : NSAppearanceNameAqua];
      CGFloat visibleWidth = std::min(width, (double)window.contentView.bounds.size.width);
      // Keep one transparent guard point in the fixed cap: stretching the first
      // transparent sample would interpolate the opaque edge across the content.
      // Only the second transparent point stretches; the sidebar edge stays sharp.
      NSImage *mask = [NSImage imageWithSize:NSMakeSize(visibleWidth + 2, 1)
        flipped:NO drawingHandler:^BOOL(NSRect rect) {
          [NSColor.whiteColor setFill];
          NSRectFill(NSMakeRect(0, 0, visibleWidth, rect.size.height));
          return YES;
        }];
      mask.capInsets = NSEdgeInsetsMake(0, visibleWidth + 1, 0, 0);
      mask.resizingMode = NSImageResizingModeStretch;
      view.maskImage = mask;
      SetNeutral(view, true);
      objc_setAssociatedObject(window, &sidebarKey, @YES, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      PreserveCornerMask(window);
    } else {
      napi_get_boolean(env, false, &result);
      return result;
    }
  }
  napi_get_boolean(env, window != nil, &result);
  return result;
}

static napi_value Apply(napi_env env, napi_callback_info info) {
  size_t argc = 2, length = 0;
  napi_value args[2], result;
  void *bytes = nullptr;
  double radius = 0;
  bool isBuffer = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 2 || napi_is_buffer(env, args[0], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(void *) ||
      napi_get_value_double(env, args[1], &radius) != napi_ok || !std::isfinite(radius) ||
      radius < 0 || radius > 20 || std::floor(radius) != radius) {
    napi_throw_type_error(env, nullptr, "Invalid desktop blur handle or radius");
    return nullptr;
  }
  bool applied = false;
  if ([NSThread isMainThread]) {
    // Compare to live, owned views rather than dereferencing an arbitrary pointer.
    NSWindow *target = OwnedWindow(bytes);
    static void *library = dlopen(
      "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY);
    static Connection connection = library ? (Connection)dlsym(library, "CGSMainConnectionID") : nullptr;
    static SetBlur setBlur = library ? (SetBlur)dlsym(library, "CGSSetWindowBackgroundBlurRadius") : nullptr;
    if (target && connection && setBlur) {
      if (radius > 0) PreserveCornerMask(target);
      applied = setBlur(connection(), (uint32_t)target.windowNumber, (uint32_t)radius) == 0;
      if (applied) objc_setAssociatedObject(target, &radiusKey, @(radius), OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      if ((radius == 0 || !applied) && !objc_getAssociatedObject(target, &sidebarKey)) RestoreBackground(target);
    }
  }
  napi_get_boolean(env, applied, &result);
  return result;
}

static napi_value InspectFullscreen(napi_env env, napi_callback_info info) {
  size_t argc = 1, length = 0;
  napi_value args[1], result;
  void *bytes = nullptr;
  bool isBuffer = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 1 || napi_is_buffer(env, args[0], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(void *)) {
    napi_throw_type_error(env, nullptr, "Invalid window handle");
    return nullptr;
  }
  if (![NSThread isMainThread]) {
    napi_get_null(env, &result);
    return result;
  }
  @autoreleasepool {
    NSWindow *target = OwnedWindow(bytes);
    if (!target) {
      napi_get_null(env, &result);
      return result;
    }

    bool styleMaskFullScreen = (target.styleMask & NSWindowStyleMaskFullScreen) != 0;
    bool onActiveSpace = [target isOnActiveSpace];
    bool visible = [target isVisible];
    NSInteger winNum = target.windowNumber;

    napi_value obj;
    napi_create_object(env, &obj);

    napi_value styleVal, activeVal, visibleVal;
    napi_get_boolean(env, styleMaskFullScreen, &styleVal);
    napi_get_boolean(env, onActiveSpace, &activeVal);
    napi_get_boolean(env, visible, &visibleVal);
    napi_set_named_property(env, obj, "styleMaskFullScreen", styleVal);
    napi_set_named_property(env, obj, "onActiveSpace", activeVal);
    napi_set_named_property(env, obj, "visible", visibleVal);

    static void *library = dlopen(
      "/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LAZY);
    static Connection connection = library ? (Connection)dlsym(library, "CGSMainConnectionID") : nullptr;
    static CopySpacesForWindows copySpaces =
      library ? (CopySpacesForWindows)dlsym(library, "CGSCopySpacesForWindows") : nullptr;
    static SpaceGetType spaceGetType =
      library ? (SpaceGetType)dlsym(library, "CGSSpaceGetType") : nullptr;

    napi_value spaceTypesVal;
    if (connection && copySpaces && spaceGetType) {
      if (winNum <= 0) {
        // Window is not realized by WindowServer yet; treat as empty, not a failed query.
        napi_create_array(env, &spaceTypesVal);
      } else {
        uint32_t cid = connection();
        CFArrayRef rawSpaces = cid != 0
          ? copySpaces(cid, kCGSAllSpacesMask, (__bridge CFArrayRef)@[@((uint64_t)winNum)])
          : nullptr;
        if (!rawSpaces) {
          // Query failed: return null so the caller falls back to public CGWindowBounds.
          napi_get_null(env, &spaceTypesVal);
        } else {
          NSArray *spaces = CFBridgingRelease(rawSpaces);
          napi_create_array(env, &spaceTypesVal);
          uint32_t index = 0;
          for (id item in spaces) {
            if (![item isKindOfClass:[NSNumber class]]) continue;
            int32_t spaceType = spaceGetType(cid, [(NSNumber *)item unsignedLongLongValue]);
            napi_value numVal;
            napi_create_int32(env, spaceType, &numVal);
            napi_set_element(env, spaceTypesVal, index++, numVal);
          }
        }
      }
    } else {
      napi_get_null(env, &spaceTypesVal);
    }
    napi_set_named_property(env, obj, "spaceTypes", spaceTypesVal);

    napi_value cgBoundsVal, cgOnScreenVal;
    napi_get_null(env, &cgBoundsVal);
    napi_get_null(env, &cgOnScreenVal);
    if (winNum > 0) {
      CFArrayRef rawList =
        CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, (CGWindowID)winNum);
      NSArray *list = rawList ? CFBridgingRelease(rawList) : nil;
      if (list.count > 0 && [list.firstObject isKindOfClass:[NSDictionary class]]) {
        NSDictionary *entry = list.firstObject;
        CFDictionaryRef boundsDict = (__bridge CFDictionaryRef)entry[(id)kCGWindowBounds];
        CGRect rect = CGRectZero;
        if (boundsDict && CGRectMakeWithDictionaryRepresentation(boundsDict, &rect)) {
          napi_create_object(env, &cgBoundsVal);
          napi_value xVal, yVal, wVal, hVal;
          napi_create_double(env, rect.origin.x, &xVal);
          napi_create_double(env, rect.origin.y, &yVal);
          napi_create_double(env, rect.size.width, &wVal);
          napi_create_double(env, rect.size.height, &hVal);
          napi_set_named_property(env, cgBoundsVal, "x", xVal);
          napi_set_named_property(env, cgBoundsVal, "y", yVal);
          napi_set_named_property(env, cgBoundsVal, "width", wVal);
          napi_set_named_property(env, cgBoundsVal, "height", hVal);
        }
        NSNumber *onScreenNum = entry[(id)kCGWindowIsOnscreen];
        napi_get_boolean(env, onScreenNum != nil && [onScreenNum boolValue], &cgOnScreenVal);
      }
    }
    napi_set_named_property(env, obj, "cgBounds", cgBoundsVal);
    napi_set_named_property(env, obj, "cgOnScreen", cgOnScreenVal);

    return obj;
  }
}

// Privacy masks must stay stationary during Mission Control / Exposé gestures
// (without NSWindowCollectionBehaviorStationary, AppKit defaults elevated
// windows to Transient and hides them on Exposé) and sit at
// CGShieldingWindowLevel() above notification banners and Live Activities while
// remaining below cursorWindow and loginwindow's lock screen. Lowered mode
// drops to popUpMenu + 1 so the system Touch ID / password sheet shows above
// the cover while the Dock and menu bar stay covered.
static napi_value ConfigurePrivacyMask(napi_env env, napi_callback_info info) {
  size_t argc = 2, length = 0;
  napi_value args[2], result;
  void *bytes = nullptr;
  bool isBuffer = false, lowered = false;
  napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc != 2 || napi_is_buffer(env, args[0], &isBuffer) != napi_ok || !isBuffer ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(void *) ||
      napi_get_value_bool(env, args[1], &lowered) != napi_ok) {
    napi_throw_type_error(env, nullptr, "Invalid privacy mask handle or lowered flag");
    return nullptr;
  }
  bool applied = false;
  if ([NSThread isMainThread]) {
    NSWindow *window = OwnedWindow(bytes);
    if (window) {
      NSWindowCollectionBehavior behavior =
        NSWindowCollectionBehaviorCanJoinAllSpaces |
        NSWindowCollectionBehaviorStationary |
        NSWindowCollectionBehaviorIgnoresCycle |
        NSWindowCollectionBehaviorFullScreenAuxiliary;
      if (@available(macOS 13.0, *)) {
        behavior |= NSWindowCollectionBehaviorCanJoinAllApplications;
      }
      window.collectionBehavior = behavior;
      window.hidesOnDeactivate = NO;
      window.canHide = NO;
      window.level = lowered
        ? (NSInteger)CGWindowLevelForKey(kCGPopUpMenuWindowLevelKey) + 1
        : (NSInteger)CGShieldingWindowLevel();
      applied = true;
    }
  }
  napi_get_boolean(env, applied, &result);
  return result;
}

@interface CindyWallpaperObservation : NSObject
@property(nonatomic, strong) id change;
@property(nonatomic, strong) id close;
@property(nonatomic) napi_threadsafe_function channel;
@property(nonatomic) BOOL occluded;
- (void)stop;
@end

@implementation CindyWallpaperObservation
- (void)stop {
  if (self.change) [NSNotificationCenter.defaultCenter removeObserver:self.change];
  if (self.close) [NSNotificationCenter.defaultCenter removeObserver:self.close];
  self.change = nil;
  self.close = nil;
  napi_threadsafe_function channel = self.channel;
  self.channel = nullptr;
  if (channel) napi_release_threadsafe_function(channel, napi_tsfn_abort);
}
@end

static void DeliverOcclusion(napi_env env, napi_value callback, void *context, void *) {
  if (!env || !callback) return;
  CindyWallpaperObservation *watch = (__bridge CindyWallpaperObservation *)context;
  if (!watch.channel) return;
  napi_value receiver, value;
  napi_get_undefined(env, &receiver);
  napi_get_boolean(env, watch.occluded, &value);
  napi_call_function(env, receiver, callback, 1, &value, nullptr);
}

static void FinalizeOcclusionChannel(napi_env, void *data, void *) {
  CindyWallpaperObservation *watch = (__bridge_transfer CindyWallpaperObservation *)data;
  watch.channel = nullptr;
  [watch stop];
}

static void FinalizeOcclusionDisposer(napi_env, void *data, void *) {
  CindyWallpaperObservation *watch = (__bridge_transfer CindyWallpaperObservation *)data;
  [watch stop];
}

static napi_value StopOcclusion(napi_env env, napi_callback_info info) {
  void *data = nullptr;
  napi_get_cb_info(env, info, nullptr, nullptr, nullptr, &data);
  [(__bridge CindyWallpaperObservation *)data stop];
  napi_value result;
  napi_get_undefined(env, &result);
  return result;
}

static napi_value WatchOcclusion(napi_env env, napi_callback_info info) {
  size_t argc = 2, length = 0;
  napi_value args[2], unavailable, name, dispose;
  napi_valuetype type;
  void *bytes = nullptr;
  napi_get_null(env, &unavailable);
  if (napi_get_cb_info(env, info, &argc, args, nullptr, nullptr) != napi_ok || argc != 2 ||
      napi_get_buffer_info(env, args[0], &bytes, &length) != napi_ok || length != sizeof(void *) ||
      napi_typeof(env, args[1], &type) != napi_ok || type != napi_function) return unavailable;
  NSWindow *window = OwnedWindow(bytes);
  if (!window) return unavailable;
  CindyWallpaperObservation *watch = [CindyWallpaperObservation new];
  if (napi_create_function(env, "dispose", NAPI_AUTO_LENGTH, StopOcclusion, (__bridge void *)watch,
                           &dispose) != napi_ok) return unavailable;
  void *disposerRef = (__bridge_retained void *)watch;
  if (napi_add_finalizer(env, dispose, disposerRef, FinalizeOcclusionDisposer, nullptr, nullptr) != napi_ok) {
    FinalizeOcclusionDisposer(env, disposerRef, nullptr);
    return unavailable;
  }
  if (napi_create_string_utf8(env, "WallpaperOcclusion", NAPI_AUTO_LENGTH, &name) != napi_ok)
    return unavailable;
  napi_threadsafe_function channel;
  void *channelRef = (__bridge_retained void *)watch;
  if (napi_create_threadsafe_function(env, args[1], nullptr, name, 1, 1, channelRef,
      FinalizeOcclusionChannel, channelRef, DeliverOcclusion, &channel) != napi_ok) {
    FinalizeOcclusionChannel(env, channelRef, nullptr);
    return unavailable;
  }
  watch.channel = channel;
  napi_unref_threadsafe_function(env, channel);
  __weak CindyWallpaperObservation *weak = watch;
  NSNotificationCenter *center = NSNotificationCenter.defaultCenter;
  watch.change = [center addObserverForName:NSWindowDidChangeOcclusionStateNotification
      object:window queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *notification) {
    CindyWallpaperObservation *current = weak;
    if (!current.channel) return;
    NSWindow *target = notification.object;
    current.occluded = !(target.occlusionState & NSWindowOcclusionStateVisible);
    napi_call_threadsafe_function(current.channel, nullptr, napi_tsfn_nonblocking);
  }];
  watch.close = [center addObserverForName:NSWindowWillCloseNotification object:window
      queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *) { [weak stop]; }];
  watch.occluded = !(window.occlusionState & NSWindowOcclusionStateVisible);
  napi_call_threadsafe_function(channel, nullptr, napi_tsfn_nonblocking);
  return dispose;
}

NAPI_MODULE_INIT() {
  napi_property_descriptor properties[] = {
    {"watchOcclusion", nullptr, WatchOcclusion, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"apply", nullptr, Apply, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"setSidebar", nullptr, SetSidebar, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"inspectFullscreen", nullptr, InspectFullscreen, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"openAwaySignal", nullptr, OpenAwaySignal, nullptr, nullptr, nullptr, napi_default, nullptr},
    {"configurePrivacyMask", nullptr, ConfigurePrivacyMask, nullptr, nullptr, nullptr, napi_default, nullptr},
  };
  napi_define_properties(env, exports, sizeof(properties) / sizeof(properties[0]), properties);
  return exports;
}
