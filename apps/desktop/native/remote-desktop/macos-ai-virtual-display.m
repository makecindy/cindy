#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <dlfcn.h>
#import <signal.h>
#import <stdlib.h>
#import <string.h>
#import <unistd.h>

// Persistent, independent extended AI virtual display helper for macOS.
// Completely decoupled from macos-viewer-display.m (which mirrors a physical display
// temporarily for remote-desktop viewer aspect-ratio fitting).
//
// Resolve CGVirtualDisplay SPI classes at runtime so OS versions without this SPI
// fail closed without affecting physical displays.
@interface NSObject (CindyAiVirtualDisplay)
- (id)initWithDescriptor:(id)descriptor;
- (id)initWithWidth:(unsigned int)width height:(unsigned int)height refreshRate:(double)rate;
- (BOOL)applySettings:(id)settings;
- (unsigned int)displayID;
@end

static id activeDisplay;
static unsigned int activeWidth = 0;
static unsigned int activeHeight = 0;
static dispatch_source_t terminationSource;
static dispatch_source_t interruptSource;

static dispatch_queue_t displayEventQueue(void) {
  static dispatch_queue_t queue;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    queue = dispatch_queue_create("app.cindy.ai-virtual-display.events", DISPATCH_QUEUE_SERIAL);
  });
  return queue;
}

static void cleanup(void) {
  @autoreleasepool {
    activeDisplay = nil;
    activeWidth = 0;
    activeHeight = 0;
  }
}

static void requestGracefulShutdown(dispatch_queue_t signalQueue) {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    dispatch_async(dispatch_get_main_queue(), ^{
      cleanup();
      exit(0);
    });
    // Guarantee prompt exit on SIGTERM/SIGINT/stdin-EOF even if WindowServer
    // wedged a CoreGraphics call on the main queue.
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, (int64_t)(1 * NSEC_PER_SEC)), signalQueue, ^{
      _exit(0);
    });
  });
}

static void emit(NSDictionary *value) {
  NSData *data = [NSJSONSerialization dataWithJSONObject:value options:0 error:nil];
  if (!data) return;
  fwrite(data.bytes, 1, data.length, stdout);
  fputc('\n', stdout);
  fflush(stdout);
}

static BOOL available(void) {
  return NSClassFromString(@"CGVirtualDisplay") &&
    NSClassFromString(@"CGVirtualDisplayDescriptor") &&
    NSClassFromString(@"CGVirtualDisplaySettings") &&
    NSClassFromString(@"CGVirtualDisplayMode");
}

// Fail closed before invoking CGVirtualDisplay or CGCompleteDisplayConfiguration
// whenever the macOS console session is locked, off-console, or has no active
// display (e.g. built-in screen asleep with active=0). Otherwise WindowServer
// can hang display reconfiguration and leave behind a leaked virtual display.
static NSString *sessionUnavailableReason(BOOL requireActiveDisplay) {
  CFDictionaryRef rawSession = CGSessionCopyCurrentDictionary();
  if (!rawSession) {
    return @"NO_GUI_SESSION";
  }
  NSDictionary *session = CFBridgingRelease(rawSession);

  id onConsole = session[(__bridge NSString *)kCGSessionOnConsoleKey];
  if ([onConsole respondsToSelector:@selector(boolValue)] && ![onConsole boolValue]) {
    return @"SESSION_NOT_ON_CONSOLE";
  }

  id loginDone = session[(__bridge NSString *)kCGSessionLoginDoneKey];
  if ([loginDone respondsToSelector:@selector(boolValue)] && ![loginDone boolValue]) {
    return @"SESSION_LOGIN_INCOMPLETE";
  }

  id screenLocked = session[@"CGSSessionScreenIsLocked"];
  if ([screenLocked respondsToSelector:@selector(boolValue)] && [screenLocked boolValue]) {
    return @"SCREEN_LOCKED";
  }

  if (requireActiveDisplay) {
    uint32_t activeCount = 0;
    if (CGGetActiveDisplayList(0, NULL, &activeCount) != kCGErrorSuccess || activeCount == 0) {
      return @"NO_ACTIVE_DISPLAY";
    }
  }
  return nil;
}

static NSDictionary *geometryPayload(CGDirectDisplayID displayId) {
  CGRect bounds = CGDisplayBounds(displayId);
  CGDisplayModeRef mode = CGDisplayCopyDisplayMode(displayId);
  double scale = 1.0;
  if (mode) {
    size_t pixelW = CGDisplayModeGetPixelWidth(mode);
    if (bounds.size.width > 0 && pixelW > 0) {
      scale = (double)pixelW / (double)bounds.size.width;
    }
    CGDisplayModeRelease(mode);
  }
  return @{
    @"id": @(displayId),
    @"x": @((int)llround(bounds.origin.x)),
    @"y": @((int)llround(bounds.origin.y)),
    @"width": @((int)llround(bounds.size.width)),
    @"height": @((int)llround(bounds.size.height)),
    @"scaleFactor": @(scale > 0 ? scale : 1.0),
  };
}

// Place the extended AI canvas to the right of all active non-virtual displays
// so it never overlaps or mirrors the user's primary workspace. Uses active
// displays only so sleeping/inactive physical displays (active=0) never cause
// placement at negative coordinates or hang CGCompleteDisplayConfiguration.
static BOOL positionExtendedDisplay(CGDirectDisplayID virtualId) {
  uint32_t count = 0;
  if (CGGetActiveDisplayList(0, NULL, &count) != kCGErrorSuccess || count == 0) return NO;
  if (count > 32) count = 32;
  CGDirectDisplayID list[32];
  if (CGGetActiveDisplayList(count, list, &count) != kCGErrorSuccess) return NO;

  BOOL foundOtherActive = NO;
  int32_t maxRight = 0;
  for (uint32_t i = 0; i < count; i++) {
    if (list[i] == virtualId) continue;
    if (!CGDisplayIsActive(list[i])) continue;
    CGRect b = CGDisplayBounds(list[i]);
    if (b.size.width <= 0 || b.size.height <= 0) continue;
    int32_t right = (int32_t)llround(b.origin.x + b.size.width);
    if (!foundOtherActive || right > maxRight) {
      maxRight = right;
      foundOtherActive = YES;
    }
  }
  if (!foundOtherActive || maxRight <= 0) {
    return NO;
  }

  CGRect currentBounds = CGDisplayBounds(virtualId);
  if ((int32_t)llround(currentBounds.origin.x) == maxRight &&
      (int32_t)llround(currentBounds.origin.y) == 0) {
    return YES;
  }

  CGDisplayConfigRef config = NULL;
  if (CGBeginDisplayConfiguration(&config) != kCGErrorSuccess || !config) {
    return NO;
  }
  if (CGConfigureDisplayOrigin(config, virtualId, maxRight, 0) != kCGErrorSuccess) {
    CGCancelDisplayConfiguration(config);
    return NO;
  }
  if (CGCompleteDisplayConfiguration(config, kCGConfigureForSession) != kCGErrorSuccess) {
    return NO;
  }
  return YES;
}

static BOOL createVirtualDisplay(unsigned int width, unsigned int height, NSString *label, NSString * __autoreleasing *reasonOut) {
  NSString *unavail = sessionUnavailableReason(YES);
  if (unavail) {
    if (reasonOut) *reasonOut = unavail;
    return NO;
  }

  BOOL createdHere = NO;
  if (!activeDisplay) {
    id descriptor = [NSClassFromString(@"CGVirtualDisplayDescriptor") new];
    NSString *name = (label.length > 0 && label.length <= 64) ? label : @"Cindy AI Canvas";
    [descriptor setValue:name forKey:@"name"];
    [descriptor setValue:@(4096) forKey:@"maxPixelsWide"];
    [descriptor setValue:@(4096) forKey:@"maxPixelsHigh"];
    [descriptor setValue:@(0x4349) forKey:@"vendorID"];
    // Distinct productID from viewerDisplay (1) so OS display preferences never collide.
    [descriptor setValue:@(2) forKey:@"productID"];
    [descriptor setValue:@(getpid()) forKey:@"serialNum"];
    if ([descriptor respondsToSelector:NSSelectorFromString(@"setSerialNumber:")]) {
      [descriptor setValue:@(getpid()) forKey:@"serialNumber"];
    }
    // Use a dedicated serial queue (never the main command queue) so SPI callbacks
    // cannot deadlock with command execution.
    [descriptor setValue:displayEventQueue() forKey:@"queue"];
    [descriptor setValue:[NSValue valueWithSize:NSMakeSize(527, 296)] forKey:@"sizeInMillimeters"];
    activeDisplay = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:descriptor];
    if (!activeDisplay) {
      if (reasonOut) *reasonOut = @"CG_VIRTUAL_DISPLAY_INIT_FAILED";
      return NO;
    }
    createdHere = YES;
  }
  id mode = [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:width height:height refreshRate:60];
  id settings = [NSClassFromString(@"CGVirtualDisplaySettings") new];
  [settings setValue:@0 forKey:@"hiDPI"];
  [settings setValue:@[mode] forKey:@"modes"];
  if (![activeDisplay applySettings:settings]) {
    if (createdHere) cleanup();
    if (reasonOut) *reasonOut = @"CG_VIRTUAL_DISPLAY_SETTINGS_FAILED";
    return NO;
  }

  // Re-verify session lock / active display state before display reconfiguration.
  unavail = sessionUnavailableReason(YES);
  if (unavail) {
    if (createdHere) cleanup();
    if (reasonOut) *reasonOut = unavail;
    return NO;
  }

  CGDirectDisplayID virtualId = (CGDirectDisplayID)[activeDisplay displayID];
  if (virtualId == kCGNullDirectDisplay) {
    if (createdHere) cleanup();
    if (reasonOut) *reasonOut = @"CG_VIRTUAL_DISPLAY_INVALID_ID";
    return NO;
  }

  if (!positionExtendedDisplay(virtualId)) {
    if (createdHere) cleanup();
    if (reasonOut) *reasonOut = @"DISPLAY_POSITION_FAILED";
    return NO;
  }

  activeWidth = width;
  activeHeight = height;
  return YES;
}

typedef AXError (*CindyAXUIElementGetWindowFn)(AXUIElementRef element, CGWindowID *windowIdOut);

// Move a target app's window onto the virtual display via Accessibility WITHOUT
// calling activate/raise so the owner's main-screen focused app keeps focus.
// When targetWindowId > 0, strictly match by CGWindowID via _AXUIElementGetWindow
// and never fall back to another window of the same PID.
static NSDictionary *moveWindowWithoutFocus(pid_t pid, uint32_t targetWindowId, NSString *titleFilter, CGPoint targetOrigin, CGSize targetSize) {
  if (!AXIsProcessTrusted()) {
    return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_PERMISSION_REQUIRED"};
  }
  CindyAXUIElementGetWindowFn getWindowId = NULL;
  if (targetWindowId > 0) {
    getWindowId = (CindyAXUIElementGetWindowFn)dlsym(RTLD_DEFAULT, "_AXUIElementGetWindow");
    if (!getWindowId) {
      return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"};
    }
  }
  AXUIElementRef appElement = AXUIElementCreateApplication(pid);
  if (!appElement) {
    return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"};
  }
  CFTypeRef windowsValue = NULL;
  AXError listErr = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute, &windowsValue);
  CFRelease(appElement);
  if (listErr != kAXErrorSuccess || !windowsValue || CFGetTypeID(windowsValue) != CFArrayGetTypeID()) {
    if (windowsValue) CFRelease(windowsValue);
    return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"};
  }

  CFArrayRef windows = (CFArrayRef)windowsValue;
  CFIndex count = CFArrayGetCount(windows);
  AXUIElementRef matched = NULL;
  for (CFIndex i = 0; i < count; i++) {
    AXUIElementRef win = (AXUIElementRef)CFArrayGetValueAtIndex(windows, i);
    if (targetWindowId > 0) {
      CGWindowID wid = 0;
      if (getWindowId(win, &wid) == kAXErrorSuccess && wid == (CGWindowID)targetWindowId) {
        matched = win;
        break;
      }
      continue;
    }
    if (titleFilter.length > 0) {
      CFTypeRef titleRef = NULL;
      if (AXUIElementCopyAttributeValue(win, kAXTitleAttribute, &titleRef) == kAXErrorSuccess && titleRef) {
        NSString *title = CFBridgingRelease(titleRef);
        if ([title isKindOfClass:NSString.class] && [title rangeOfString:titleFilter options:NSCaseInsensitiveSearch].location != NSNotFound) {
          matched = win;
          break;
        }
      }
    } else {
      matched = win;
      break;
    }
  }

  if (!matched) {
    CFRelease(windowsValue);
    return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_WINDOW_NOT_FOUND"};
  }

  AXValueRef posVal = AXValueCreate(kAXValueCGPointType, &targetOrigin);
  AXError posErr = posVal ? AXUIElementSetAttributeValue(matched, kAXPositionAttribute, posVal) : kAXErrorFailure;
  if (posVal) CFRelease(posVal);

  if (posErr == kAXErrorSuccess && targetSize.width >= 320 && targetSize.height >= 240) {
    AXValueRef sizeVal = AXValueCreate(kAXValueCGSizeType, &targetSize);
    if (sizeVal) {
      AXUIElementSetAttributeValue(matched, kAXSizeAttribute, sizeVal);
      CFRelease(sizeVal);
    }
  }

  CFRelease(windowsValue);
  if (posErr != kAXErrorSuccess) {
    return @{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_ROUTE_FAILED"};
  }
  return @{@"ok": @YES, @"moved": @YES, @"focusPreserved": @YES};
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "--probe") == 0) {
      BOOL spiAvailable = available();
      NSString *unavail = spiAvailable ? sessionUnavailableReason(YES) : @"SPI_UNAVAILABLE";
      NSMutableDictionary *payload = [NSMutableDictionary dictionaryWithDictionary:@{
        @"available": spiAvailable ? @YES : @NO,
        @"sessionReady": (spiAvailable && unavail == nil) ? @YES : @NO,
      }];
      if (unavail) payload[@"reason"] = unavail;
      emit(payload);
      return spiAvailable ? 0 : 2;
    }
    if (!available()) return 2;

    // Handle SIGTERM/SIGINT on an independent serial queue so a blocked
    // CoreGraphics call on the main queue can never prevent prompt termination.
    dispatch_queue_t signalQueue = dispatch_queue_create("app.cindy.ai-virtual-display.signal", DISPATCH_QUEUE_SERIAL);
    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    terminationSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, signalQueue);
    dispatch_source_set_event_handler(terminationSource, ^{ requestGracefulShutdown(signalQueue); });
    dispatch_resume(terminationSource);
    interruptSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, signalQueue);
    dispatch_source_set_event_handler(interruptSource, ^{ requestGracefulShutdown(signalQueue); });
    dispatch_resume(interruptSource);

    // Display stays alive only while the owning Main process holds stdin open.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char *line = NULL;
      size_t capacity = 0;
      while (getline(&line, &capacity, stdin) > 0) {
        @autoreleasepool {
          NSData *data = [[NSString stringWithUTF8String:line] dataUsingEncoding:NSUTF8StringEncoding];
          NSDictionary *command = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
          dispatch_sync(dispatch_get_main_queue(), ^{
            @autoreleasepool {
              id reqId = ([command isKindOfClass:NSDictionary.class] &&
                          ([command[@"reqId"] isKindOfClass:NSNumber.class] ||
                           [command[@"reqId"] isKindOfClass:NSString.class]))
                             ? command[@"reqId"]
                             : nil;
              void (^emitReply)(NSDictionary *) = ^(NSDictionary *payload) {
                if (!reqId) {
                  emit(payload);
                  return;
                }
                NSMutableDictionary *tagged = [payload mutableCopy];
                tagged[@"reqId"] = reqId;
                emit(tagged);
              };
              @try {
                if (![command isKindOfClass:NSDictionary.class]) {
                  emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"});
                  return;
                }
                NSString *op = [command[@"op"] isKindOfClass:NSString.class] ? command[@"op"] : @"";
                if ([op isEqualToString:@"create"]) {
                  unsigned int width = [command[@"width"] unsignedIntValue];
                  unsigned int height = [command[@"height"] unsignedIntValue];
                  NSString *label = [command[@"label"] isKindOfClass:NSString.class] ? command[@"label"] : nil;
                  if (width < 640 || height < 480 || width > 4096 || height > 4096) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"});
                    return;
                  }
                  NSString *failureReason = nil;
                  if (!createVirtualDisplay(width, height, label, &failureReason)) {
                    NSMutableDictionary *errPayload = [NSMutableDictionary dictionaryWithDictionary:@{
                      @"ok": @NO,
                      @"error": @"VIRTUAL_DISPLAY_UNAVAILABLE",
                    }];
                    if (failureReason.length > 0) errPayload[@"reason"] = failureReason;
                    emitReply(errPayload);
                    return;
                  }
                  NSMutableDictionary *reply = [geometryPayload([activeDisplay displayID]) mutableCopy];
                  reply[@"ok"] = @YES;
                  emitReply(reply);
                } else if ([op isEqualToString:@"geometry"]) {
                  if (!activeDisplay) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_NOT_ACTIVE"});
                    return;
                  }
                  NSMutableDictionary *reply = [geometryPayload([activeDisplay displayID]) mutableCopy];
                  reply[@"ok"] = @YES;
                  emitReply(reply);
                } else if ([op isEqualToString:@"move-window"]) {
                  if (!activeDisplay) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_NOT_ACTIVE"});
                    return;
                  }
                  NSString *unavail = sessionUnavailableReason(YES);
                  if (unavail) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_UNAVAILABLE", @"reason": unavail});
                    return;
                  }
                  CGDirectDisplayID virtualId = (CGDirectDisplayID)[activeDisplay displayID];
                  if (virtualId == kCGNullDirectDisplay || !CGDisplayIsActive(virtualId)) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_UNAVAILABLE", @"reason": @"DISPLAY_INACTIVE"});
                    return;
                  }
                  pid_t pid = (pid_t)[command[@"pid"] intValue];
                  if (pid <= 0) {
                    emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"});
                    return;
                  }
                  NSNumber *windowIdNum = [command[@"windowId"] isKindOfClass:NSNumber.class] ? command[@"windowId"] : nil;
                  uint32_t targetWindowId = 0;
                  if (windowIdNum) {
                    long long parsedWid = [windowIdNum longLongValue];
                    if (parsedWid <= 0 || parsedWid > UINT32_MAX) {
                      emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"});
                      return;
                    }
                    targetWindowId = (uint32_t)parsedWid;
                  }
                  NSString *title = [command[@"title"] isKindOfClass:NSString.class] ? command[@"title"] : nil;
                  CGRect bounds = CGDisplayBounds(virtualId);
                  CGPoint origin = CGPointMake(bounds.origin.x + 24, bounds.origin.y + 24);
                  CGSize size = CGSizeMake(MAX(320.0, bounds.size.width - 48), MAX(240.0, bounds.size.height - 48));
                  emitReply(moveWindowWithoutFocus(pid, targetWindowId, title, origin, size));
                } else if ([op isEqualToString:@"destroy"]) {
                  cleanup();
                  emitReply(@{@"ok": @YES, @"destroyed": @YES});
                  exit(0);
                } else {
                  emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_INVALID_PARAMS"});
                }
              } @catch (NSException *exception) {
                emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_UNAVAILABLE"});
              }
            }
          });
        }
      }
      free(line);
      requestGracefulShutdown(signalQueue);
    });
    dispatch_main();
  }
}
