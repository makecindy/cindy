#import <Foundation/Foundation.h>
#import <CoreGraphics/CoreGraphics.h>
#import <ApplicationServices/ApplicationServices.h>
#import <dlfcn.h>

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

static void cleanup(void) {
  activeDisplay = nil;
  activeWidth = 0;
  activeHeight = 0;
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

// Place the extended AI canvas to the right of all existing displays so it never
// overlaps or mirrors the user's primary workspace.
static void positionExtendedDisplay(CGDirectDisplayID virtualId) {
  uint32_t count = 0;
  if (CGGetOnlineDisplayList(0, NULL, &count) != kCGErrorSuccess || count == 0) return;
  if (count > 32) count = 32;
  CGDirectDisplayID list[32];
  if (CGGetOnlineDisplayList(count, list, &count) != kCGErrorSuccess) return;

  int32_t maxRight = 0;
  for (uint32_t i = 0; i < count; i++) {
    if (list[i] == virtualId) continue;
    CGRect b = CGDisplayBounds(list[i]);
    int32_t right = (int32_t)llround(b.origin.x + b.size.width);
    if (right > maxRight) maxRight = right;
  }

  CGDisplayConfigRef config;
  if (CGBeginDisplayConfiguration(&config) == kCGErrorSuccess) {
    CGConfigureDisplayOrigin(config, virtualId, maxRight, 0);
    CGCompleteDisplayConfiguration(config, kCGConfigureForSession);
  }
}

static BOOL createVirtualDisplay(unsigned int width, unsigned int height, NSString *label) {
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
    [descriptor setValue:dispatch_get_main_queue() forKey:@"queue"];
    [descriptor setValue:[NSValue valueWithSize:NSMakeSize(527, 296)] forKey:@"sizeInMillimeters"];
    activeDisplay = [[NSClassFromString(@"CGVirtualDisplay") alloc] initWithDescriptor:descriptor];
    if (!activeDisplay) return NO;
  }
  id mode = [[NSClassFromString(@"CGVirtualDisplayMode") alloc] initWithWidth:width height:height refreshRate:60];
  id settings = [NSClassFromString(@"CGVirtualDisplaySettings") new];
  [settings setValue:@0 forKey:@"hiDPI"];
  [settings setValue:@[mode] forKey:@"modes"];
  if (![activeDisplay applySettings:settings]) return NO;
  activeWidth = width;
  activeHeight = height;
  positionExtendedDisplay([activeDisplay displayID]);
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
      emit(@{@"available": @(available())});
      return available() ? 0 : 2;
    }
    if (!available()) return 2;

    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    dispatch_source_t termination = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(termination, ^{ cleanup(); exit(0); });
    dispatch_resume(termination);
    dispatch_source_t interrupt = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, dispatch_get_main_queue());
    dispatch_source_set_event_handler(interrupt, ^{ cleanup(); exit(0); });
    dispatch_resume(interrupt);

    // Display stays alive only while the owning Main process holds stdin open.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED, 0), ^{
      char *line = NULL;
      size_t capacity = 0;
      while (getline(&line, &capacity, stdin) > 0) {
        NSData *data = [[NSString stringWithUTF8String:line] dataUsingEncoding:NSUTF8StringEncoding];
        NSDictionary *command = data ? [NSJSONSerialization JSONObjectWithData:data options:0 error:nil] : nil;
        dispatch_sync(dispatch_get_main_queue(), ^{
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
              if (width < 640 || height < 480 || width > 4096 || height > 4096 || !createVirtualDisplay(width, height, label)) {
                emitReply(@{@"ok": @NO, @"error": @"VIRTUAL_DISPLAY_UNAVAILABLE"});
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
              CGRect bounds = CGDisplayBounds([activeDisplay displayID]);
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
        });
      }
      free(line);
      dispatch_async(dispatch_get_main_queue(), ^{ cleanup(); exit(0); });
    });
    dispatch_main();
  }
}
