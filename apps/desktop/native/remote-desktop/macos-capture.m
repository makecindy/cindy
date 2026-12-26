#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <IOSurface/IOSurface.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <CoreAudio/CoreAudio.h>
#import <dlfcn.h>
#import <errno.h>
#import <pthread.h>
#import <signal.h>
#import <unistd.h>
#import <stdatomic.h>
#import <time.h>

static _Atomic(time_t) lastRequest;
static atomic_bool awaitingFrame;
static _Atomic(int) activePhotos;
static pthread_mutex_t stdoutLock = PTHREAD_MUTEX_INITIALIZER;

static BOOL writeFrameData(NSData *data) {
  const uint8_t *bytes = data.bytes;
  size_t remaining = data.length;
  while (remaining) {
    ssize_t count = write(STDOUT_FILENO, bytes, remaining);
    if (count <= 0) return NO;
    bytes += count;
    remaining -= count;
  }
  return YES;
}

static BOOL writeStdoutData(NSData *header, NSData *payload) {
  pthread_mutex_lock(&stdoutLock);
  BOOL ok = writeFrameData(header) && (!payload || writeFrameData(payload));
  pthread_mutex_unlock(&stdoutLock);
  return ok;
}

// Compatibility capture for an already logged-in macOS session. These public
// legacy symbols are unavailable at compile time in SDK 15+, and may eventually
// disappear at runtime. Resolve them explicitly and fail closed if unavailable.
// No private WindowServer APIs, elevation, TCC changes, or network listener.
typedef void (^FrameHandler)(int32_t, uint64_t, IOSurfaceRef, const void *);
typedef CFTypeRef (*CreateStream)(CGDirectDisplayID, size_t, size_t, int32_t,
                                 CFDictionaryRef, dispatch_queue_t, FrameHandler);
typedef CGError (*StartStream)(CFTypeRef);

static NSData *encodeCaptureImage(CIContext *context, CGColorSpaceRef color, CIImage *image,
                                  double quality, long frameLimit, BOOL overlay) {
  NSData *jpeg = [context JPEGRepresentationOfImage:image colorSpace:color
    options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @(quality)}];
  NSUInteger limit = (NSUInteger)frameLimit;
  if (overlay) {
    for (NSNumber *q in @[@0.45, @0.25, @0.1]) {
      if (jpeg.length <= limit) break;
      jpeg = [context JPEGRepresentationOfImage:image colorSpace:color
        options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: q}];
    }
    // Bound high-detail screens without turning them into disconnects.
    for (int attempt = 0; jpeg.length > limit && attempt < 4; attempt++) {
      image = [image imageByApplyingTransform:CGAffineTransformMakeScale(0.75, 0.75)];
      jpeg = [context JPEGRepresentationOfImage:image colorSpace:color
        options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: @0.25}];
    }
  }
  return jpeg.length <= limit ? jpeg : nil;
}

static NSData *encodeCaptureSurface(CIContext *context, CGColorSpaceRef color, IOSurfaceRef surface,
                                    double quality, long frameLimit, BOOL overlay) {
  return encodeCaptureImage(context, color, [CIImage imageWithIOSurface:surface], quality, frameLimit, overlay);
}

// Changed area since the last reply, as a union on a coarse grid: a region
// redrawn on every frame counts once, as a comparison of two pictures would.
enum { ChangeColumns = 64, ChangeRows = 36 };
typedef struct {
  BOOL unknown;
  uint8_t cells[ChangeColumns * ChangeRows];
} ChangeGrid;
static void markAllChanged(ChangeGrid *grid) { grid->unknown = NO; memset(grid->cells, 1, sizeof(grid->cells)); }
// Capture APIs disagree on the space of dirty rectangles (output pixels,
// display pixels or points); measure against the smallest candidate space
// that contains them all. Returns NO when the rectangles are unusable.
static BOOL markDirty(ChangeGrid *grid, const CGRect *rects, size_t count, const CGSize *spaces, size_t spaceCount) {
  double right = 0, bottom = 0;
  for (size_t i = 0; i < count; i++) {
    CGRect rect = CGRectStandardize(rects[i]);
    if (CGRectIsNull(rect) || CGRectIsInfinite(rect)) return NO;
    right = MAX(right, CGRectGetMaxX(rect));
    bottom = MAX(bottom, CGRectGetMaxY(rect));
  }
  CGSize space = CGSizeZero, largest = CGSizeZero;
  for (size_t i = 0; i < spaceCount; i++) {
    CGSize candidate = spaces[i];
    if (candidate.width < 1 || candidate.height < 1) continue;
    if (candidate.width * candidate.height > largest.width * largest.height) largest = candidate;
    if (right <= candidate.width + 1 && bottom <= candidate.height + 1 &&
        (space.width < 1 || candidate.width * candidate.height < space.width * space.height))
      space = candidate;
  }
  if (space.width < 1) space = largest;
  if (space.width < 1) return NO;
  for (size_t i = 0; i < count; i++) {
    CGRect rect = CGRectIntersection(CGRectStandardize(rects[i]), CGRectMake(0, 0, space.width, space.height));
    if (CGRectIsNull(rect) || rect.size.width <= 0 || rect.size.height <= 0) continue;
    int left = (int)floor(rect.origin.x / space.width * ChangeColumns);
    int top = (int)floor(rect.origin.y / space.height * ChangeRows);
    int end = MIN(ChangeColumns, (int)ceil(CGRectGetMaxX(rect) / space.width * ChangeColumns));
    int last = MIN(ChangeRows, (int)ceil(CGRectGetMaxY(rect) / space.height * ChangeRows));
    for (int row = MAX(0, top); row < last; row++)
      memset(grid->cells + row * ChangeColumns + MAX(0, left), 1, MAX(0, end - MAX(0, left)));
  }
  return YES;
}
static double changedShare(const ChangeGrid *grid) {
  if (grid->unknown) return -1;
  int marked = 0;
  for (int i = 0; i < ChangeColumns * ChangeRows; i++) marked += grid->cells[i];
  return (double)marked / (ChangeColumns * ChangeRows);
}

// The serial capture queue owns this slot. Demand mode keeps only the newest
// surface, without copying or encoding frames the recorder will never request.
// Pinning both the CF object and its use count prevents WindowServer reuse
// after the callback returns (CGDisplayStreamFrameAvailableHandler contract).
// `version` advances with every picture, so a reply can name an unchanged
// picture instead of encoding and sending the same JPEG again.
@interface CaptureFrameStore : NSObject
@property(nonatomic, readonly) uint64_t version;
- (instancetype)initWithOnRequest:(BOOL)onRequest encoder:(NSData *(^)(IOSurfaceRef))encoder;
- (void)acceptSurface:(IOSurfaceRef)surface; // changed area unknown
// `rects` NULL: changed area unknown. `count` 0: nothing changed.
- (void)acceptSurface:(IOSurfaceRef)surface dirty:(const CGRect *)rects count:(size_t)count
               spaces:(const CGSize *)spaces spaceCount:(size_t)spaceCount;
- (void)acceptSurfaceFullyChanged:(IOSurfaceRef)surface;
- (NSData *)jpeg;
// Changed share (0-1) since the previous take; -1 when unknown.
- (double)takeChange;
- (void)clear;
@end
@implementation CaptureFrameStore {
  BOOL _onRequest;
  IOSurfaceRef _surface;
  NSData *_jpeg;
  NSData *(^_encoder)(IOSurfaceRef);
  ChangeGrid _changed;
}
- (instancetype)initWithOnRequest:(BOOL)onRequest encoder:(NSData *(^)(IOSurfaceRef))encoder {
  if ((self = [super init])) {
    _onRequest = onRequest;
    _encoder = [encoder copy];
    markAllChanged(&_changed); // the first picture is new in full
  }
  return self;
}
- (void)releaseSurface {
  if (!_surface) return;
  IOSurfaceDecrementUseCount(_surface);
  CFRelease(_surface);
  _surface = NULL;
}
- (void)acceptSurface:(IOSurfaceRef)surface { [self acceptSurface:surface dirty:NULL count:0 spaces:NULL spaceCount:0]; }
- (void)acceptSurfaceFullyChanged:(IOSurfaceRef)surface {
  markAllChanged(&_changed);
  [self storeSurface:surface];
}
- (void)acceptSurface:(IOSurfaceRef)surface dirty:(const CGRect *)rects count:(size_t)count
               spaces:(const CGSize *)spaces spaceCount:(size_t)spaceCount {
  if (!_jpeg && !_surface) { [self acceptSurfaceFullyChanged:surface]; return; }
  if (rects) {
    size_t i = 0;
    while (i < count && CGRectIsEmpty(rects[i])) i++;
    if (i == count) return; // A complete sample can still have an empty dirty region.
  }
  if (!rects || !markDirty(&_changed, rects, count, spaces, spaceCount)) _changed.unknown = YES;
  [self storeSurface:surface];
}
- (void)storeSurface:(IOSurfaceRef)surface {
  _version++;
  if (_onRequest) {
    CFRetain(surface);
    IOSurfaceIncrementUseCount(surface);
    [self releaseSurface];
    _surface = surface;
    _jpeg = nil;
  } else {
    _jpeg = _encoder(surface);
  }
}
- (NSData *)jpeg {
  if (_surface) {
    _jpeg = _encoder(_surface);
    [self releaseSurface];
  }
  return _jpeg;
}
- (double)takeChange {
  double change = changedShare(&_changed);
  memset(&_changed, 0, sizeof(_changed));
  return change;
}
- (void)clear { [self releaseSurface]; _jpeg = nil; _version++; markAllChanged(&_changed); }
- (void)dealloc { [self releaseSurface]; }
@end

// A disconnected client can otherwise leave replayd starting a stream after the
// helper has exited. Serialize capture setup, start completion and stop on a
// control queue independent of pixel encoding / a blocked stdout write.
@interface CaptureLifetime : NSObject {
  dispatch_queue_t _queue;
  id _stream; // SCStream; untyped so the 10.15 deployment target needs no guard here.
  dispatch_source_t _deadline;
  NSMutableArray *_signals;
  void (^_exitHandler)(int);
  int64_t _shutdownTimeout;
  atomic_bool _stopping;
  BOOL _starting, _stopSent, _finished;
  int _exitCode;
}
@property(nonatomic, readonly) dispatch_queue_t queue;
@property(nonatomic, readonly) BOOL stopping;
- (instancetype)initWithShutdownTimeout:(int64_t)timeout exitHandler:(void (^)(int))exitHandler;
- (void)observeTerminationSignals;
- (void)startStream:(SCStream *)stream API_AVAILABLE(macos(12.3)); // Called on queue, after checking stopping.
- (void)requestExit:(int)code; // May be called from any queue.
@end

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

@implementation CaptureLifetime
- (instancetype)initWithShutdownTimeout:(int64_t)timeout exitHandler:(void (^)(int))exitHandler {
  if ((self = [super init])) {
    _queue = dispatch_queue_create("cindy-capture-lifetime", DISPATCH_QUEUE_SERIAL);
    _signals = [NSMutableArray new];
    _shutdownTimeout = timeout;
    _exitHandler = [exitHandler copy];
    atomic_init(&_stopping, false);
  }
  return self;
}
- (dispatch_queue_t)queue { return _queue; }
- (BOOL)stopping { return atomic_load(&_stopping); }
- (void)finishExit {
  if (_finished) return;
  _finished = YES;
  if (_deadline) { dispatch_source_cancel(_deadline); _deadline = nil; }
  for (dispatch_source_t source in _signals) dispatch_source_cancel(source);
  [_signals removeAllObjects];
  _stream = nil;
  _exitHandler(_exitCode);
}
- (void)stopStream {
  if (_starting || _stopSent || _finished) return;
  if (!_stream) { [self finishExit]; return; }
  _stopSent = YES;
  [_stream stopCaptureWithCompletionHandler:^(NSError *error) {
    dispatch_async(self->_queue, ^{
      if (error && self->_exitCode == 0) self->_exitCode = 5;
      [self finishExit];
    });
  }];
}
- (void)startStream:(SCStream *)stream API_AVAILABLE(macos(12.3)) {
  dispatch_assert_queue(_queue);
  if (self.stopping) return;
  _stream = stream;
  _starting = YES;
  [stream startCaptureWithCompletionHandler:^(NSError *error) {
    dispatch_async(self->_queue, ^{
      if (self->_finished) return;
      self->_starting = NO;
      if (error) [self requestExit:isUserStoppedStreamError(error) ? 6 : 5];
      else if (self.stopping) [self stopStream];
    });
  }];
}
- (void)requestExit:(int)code {
  dispatch_async(_queue, ^{
    if (self->_finished) return;
    if (!atomic_exchange(&self->_stopping, true)) {
      self->_exitCode = code;
      self->_deadline = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, self->_queue);
      dispatch_source_set_timer(self->_deadline,
        dispatch_time(DISPATCH_TIME_NOW, self->_shutdownTimeout), DISPATCH_TIME_FOREVER, 0);
      dispatch_source_set_event_handler(self->_deadline, ^{ [self finishExit]; });
      dispatch_resume(self->_deadline);
    } else if (code == 6 && self->_exitCode == 5) {
      self->_exitCode = 6;
    }
    // stopCapture must follow start's completion; stopping a not-yet-started
    // stream cannot prevent a late successful start in the system service.
    [self stopStream];
  });
}
- (void)observeTerminationSignals {
  dispatch_sync(_queue, ^{
    for (NSNumber *number in @[@(SIGTERM), @(SIGINT)]) {
      int value = number.intValue;
      signal(value, SIG_IGN);
      dispatch_source_t source = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, value, 0, self->_queue);
      dispatch_source_set_event_handler(source, ^{ [self requestExit:0]; });
      [self->_signals addObject:source];
      dispatch_resume(source);
    }
  });
}
@end

// Dirty rectangles in an unspecified space; NULL with count SIZE_MAX means the
// whole picture is new, NULL with 0 that the changed area is unknown.
typedef void (^SurfaceHandler)(IOSurfaceRef, const CGRect *, size_t);
API_AVAILABLE(macos(12.3))
@interface PrivacyCaptureOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@property(copy) SurfaceHandler handler;
@property(strong) SCStream *stream;
@property(strong) CaptureLifetime *lifetime;
// A single-window stream marks its whole frame dirty on every update, so its
// rectangles say nothing about how much changed.
@property BOOL ignoresDirtyRects;
@end
@implementation PrivacyCaptureOutput
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
  if (self.lifetime.stopping || type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
  @autoreleasepool {
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *info = attachments && CFArrayGetCount(attachments) > 0
      ? (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0) : nil;
    NSNumber *status = [info[SCStreamFrameInfoStatus] isKindOfClass:NSNumber.class] ? info[SCStreamFrameInfoStatus] : nil;
    // An idle sample repeats the previous picture; serving it as new would
    // re-encode and resend an unchanged screen.
    if (status && status.integerValue == SCFrameStatusIdle) return;
    if (status && (status.integerValue == SCFrameStatusBlank || status.integerValue == SCFrameStatusSuspended)) {
      self.handler(NULL, NULL, 0);
      return;
    }
    if (status && status.integerValue == SCFrameStatusStopped) {
      CaptureLifetime *lifetime = self.lifetime;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), lifetime.queue, ^{
        if (!lifetime.stopping) [lifetime requestExit:5];
      });
      return;
    }
    CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    IOSurfaceRef surface = buffer ? CVPixelBufferGetIOSurface(buffer) : NULL;
    if (!surface) return;
    NSArray *dirty = [info[SCStreamFrameInfoDirtyRects] isKindOfClass:NSArray.class] ? info[SCStreamFrameInfoDirtyRects] : nil;
    if ((status && status.integerValue == SCFrameStatusStarted) || !dirty ||
        dirty.count > 4096) {
      self.handler(surface, NULL, status && status.integerValue == SCFrameStatusStarted ? SIZE_MAX : 0);
      return;
    }
    CGRect *rects = calloc(MAX(1, dirty.count), sizeof(CGRect));
    size_t count = 0;
    BOOL valid = rects != NULL;
    for (id item in dirty) {
      if (!valid) break;
      if ([item isKindOfClass:NSValue.class] && strcmp([item objCType], @encode(CGRect)) == 0)
        rects[count++] = [item rectValue];
      else if (![item isKindOfClass:NSDictionary.class] ||
               !CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)item, &rects[count++]))
        valid = NO;
    }
    // A window-wide dirty rectangle gives no measure of motion. Empty regions
    // are still authoritative and can reuse the previous picture.
    if (self.ignoresDirtyRects && valid && count) {
      for (size_t i = 0; i < count; i++) {
        if (!CGRectIsEmpty(rects[i])) { valid = NO; break; }
      }
    }
    self.handler(surface, valid ? rects : NULL, count);
    free(rects);
  }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  [self.lifetime requestExit:isUserStoppedStreamError(error) ? 6 : 5];
}
@end

static NSString *standardCursorShape(NSCursor *cursor) {
  if (!cursor) return @"default";
  // Some AppKit standard cursors are unavailable in capture-only processes.
  // A C array preserves nil entries (and their shape indices); NSArray would
  // throw before we could skip them, terminating the screen capture process.
  NSCursor *cursors[] = {
    NSCursor.arrowCursor, NSCursor.IBeamCursor, NSCursor.pointingHandCursor,
    NSCursor.crosshairCursor, NSCursor.openHandCursor, NSCursor.closedHandCursor,
    NSCursor.resizeLeftRightCursor, NSCursor.resizeUpDownCursor,
    NSCursor.operationNotAllowedCursor, NSCursor.dragCopyCursor,
    NSCursor.dragLinkCursor, NSCursor.IBeamCursorForVerticalLayout
  };
  NSArray<NSString *> *shapes = @[
    @"default", @"text", @"pointer", @"crosshair", @"grab", @"grabbing",
    @"ew-resize", @"ns-resize", @"not-allowed", @"copy", @"alias", @"vertical-text"
  ];
  NSData *raster = nil;
  for (NSUInteger i = 0; i < sizeof(cursors) / sizeof(cursors[0]); i++) {
    NSCursor *candidate = cursors[i];
    if (!candidate) continue;
    if ([cursor isEqual:candidate]) return shapes[i];
    if (!NSEqualSizes(cursor.image.size, candidate.image.size) ||
        !NSEqualPoints(cursor.hotSpot, candidate.hotSpot)) continue;
    if (!raster) raster = cursor.image.TIFFRepresentation;
    if (raster && [raster isEqualToData:candidate.image.TIFFRepresentation]) return shapes[i];
  }
  return @"default";
}

static BOOL windowPlacement(CGWindowID window, CGRect *boundsOut, BOOL *onScreenOut) {
  if (boundsOut) *boundsOut = CGRectNull;
  if (onScreenOut) *onScreenOut = NO;
  CFArrayRef list = CGWindowListCopyWindowInfo(kCGWindowListOptionIncludingWindow, window);
  BOOL found = NO;
  if (list && CFArrayGetCount(list) > 0) {
    found = YES;
    CFDictionaryRef info = CFArrayGetValueAtIndex(list, 0);
    CFDictionaryRef raw = CFDictionaryGetValue(info, kCGWindowBounds);
    CGRect bounds = CGRectNull;
    if (raw && CGRectMakeWithDictionaryRepresentation(raw, &bounds) && boundsOut) *boundsOut = bounds;
    CFTypeRef onscreen = CFDictionaryGetValue(info, kCGWindowIsOnscreen);
    if (onscreen && CFGetTypeID(onscreen) == CFBooleanGetTypeID() && onScreenOut) {
      *onScreenOut = CFBooleanGetValue((CFBooleanRef)onscreen) ? YES : NO;
    } else if (onscreen && CFGetTypeID(onscreen) == CFNumberGetTypeID() && onScreenOut) {
      int value = 0;
      if (CFNumberGetValue((CFNumberRef)onscreen, kCFNumberIntType, &value)) *onScreenOut = value != 0;
    }
  }
  if (list) CFRelease(list);
  return found;
}

static CGRect windowBounds(CGWindowID window) {
  CGRect bounds = CGRectNull;
  windowPlacement(window, &bounds, NULL);
  return bounds;
}

@protocol ExcludedWindowIdentity <NSObject>
@property(nonatomic, readonly) CGWindowID windowID;
@end

static NSArray<NSNumber *> *parseExcludedWindowIDs(NSString *excluded) {
  if (!excluded.length) return @[];
  NSArray<NSString *> *parts = [excluded componentsSeparatedByString:@","];
  NSMutableArray<NSNumber *> *result = [NSMutableArray arrayWithCapacity:parts.count];
  NSMutableSet<NSNumber *> *seen = [NSMutableSet setWithCapacity:parts.count];
  for (NSString *part in parts) {
    const char *raw = part.UTF8String;
    if (!raw || raw[0] < '0' || raw[0] > '9') return nil;
    char *end = NULL;
    unsigned long value = strtoul(raw, &end, 10);
    if (!end || *end != '\0' || value == 0 || value > UINT32_MAX) return nil;
    NSNumber *number = @((uint32_t)value);
    if (![seen containsObject:number]) {
      [seen addObject:number];
      [result addObject:number];
    }
  }
  return result.count ? result : nil;
}

static BOOL isExcludedWindowOffDisplay(
  CGWindowID window,
  CGRect displayBounds,
  BOOL (^inspect)(CGWindowID, CGRect *, BOOL *)
) {
  if (CGRectIsNull(displayBounds) || CGRectIsEmpty(displayBounds)) return NO;
  CGRect bounds = CGRectNull;
  BOOL onScreen = NO;
  if (!inspect(window, &bounds, &onScreen)) return NO;
  if (!onScreen || CGRectIsNull(bounds) || CGRectIsEmpty(bounds)) return NO;
  return !CGRectIntersectsRect(bounds, displayBounds);
}

static BOOL selectExcludedWindows(
  NSArray<NSNumber *> *targetIDs,
  NSArray *shareableWindows,
  CGRect displayBounds,
  BOOL (^inspect)(CGWindowID, CGRect *, BOOL *),
  NSMutableArray *matchedOut
) {
  if (!targetIDs.count) return NO;
  NSMutableSet<NSNumber *> *remaining = [NSMutableSet setWithArray:targetIDs];
  for (id window in shareableWindows) {
    CGWindowID wid = [(id<ExcludedWindowIdentity>)window windowID];
    NSNumber *key = @(wid);
    if ([remaining containsObject:key]) {
      [matchedOut addObject:window];
      [remaining removeObject:key];
    }
  }
  for (NSNumber *missing in remaining) {
    if (!isExcludedWindowOffDisplay((CGWindowID)missing.unsignedIntValue, displayBounds, inspect)) {
      return NO;
    }
  }
  return YES;
}

// The pointer moves constantly but its image rarely changes. Encode the PNG
// and match the standard shape only when the bitmap itself differs.
// Used only on the main queue.
@interface CursorImageCache : NSObject
@property(nonatomic, readonly) NSUInteger encodes;
- (BOOL)resolveImage:(CGImageRef)image cursor:(NSCursor *)cursor png:(NSString **)png shape:(NSString **)shape;
@end
@implementation CursorImageCache {
  NSData *_pixels;
  size_t _width, _height, _bytesPerRow, _bitsPerPixel;
  CGBitmapInfo _bitmapInfo;
  NSSize _size;
  NSPoint _hotSpot;
  NSString *_png, *_shape;
}
- (BOOL)resolveImage:(CGImageRef)image cursor:(NSCursor *)cursor png:(NSString **)png shape:(NSString **)shape {
  CGDataProviderRef provider = CGImageGetDataProvider(image);
  NSData *pixels = provider ? CFBridgingRelease(CGDataProviderCopyData(provider)) : nil;
  size_t width = CGImageGetWidth(image), height = CGImageGetHeight(image);
  size_t bytesPerRow = CGImageGetBytesPerRow(image), bitsPerPixel = CGImageGetBitsPerPixel(image);
  CGBitmapInfo bitmapInfo = CGImageGetBitmapInfo(image);
  NSSize size = cursor.image.size;
  NSPoint hotSpot = cursor.hotSpot;
  BOOL cached = _png && pixels && _pixels && width == _width && height == _height &&
    bytesPerRow == _bytesPerRow && bitsPerPixel == _bitsPerPixel && bitmapInfo == _bitmapInfo &&
    NSEqualSizes(size, _size) && NSEqualPoints(hotSpot, _hotSpot) && [pixels isEqualToData:_pixels];
  if (!cached) {
    _encodes++;
    NSBitmapImageRep *bitmap = [[NSBitmapImageRep alloc] initWithCGImage:image];
    NSData *data = [bitmap representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
    if (!data || data.length > 49152) { _png = nil; _pixels = nil; return NO; }
    // Without readable pixels nothing is cached; every read encodes as before.
    _pixels = pixels;
    _width = width; _height = height; _bytesPerRow = bytesPerRow; _bitsPerPixel = bitsPerPixel;
    _bitmapInfo = bitmapInfo; _size = size; _hotSpot = hotSpot;
    _png = [data base64EncodedStringWithOptions:0];
    _shape = standardCursorShape(cursor);
  }
  *png = _png;
  *shape = _shape;
  return YES;
}
@end

static NSDictionary *readCursor(CGRect bounds, CursorImageCache *cache) {
  // Read on the main queue. currentSystemCursor returns the actual global shape,
  // including cursors supplied by other applications (not this helper's cursor).
  typedef boolean_t (*CursorVisible)(void);
  CursorVisible visible = (CursorVisible)dlsym(RTLD_DEFAULT, "CGCursorIsVisible");
  if (!visible) return nil;
  NSCursor *cursor = [NSCursor currentSystemCursor];
  if (!cursor) return nil;
  NSImage *image = cursor.image;
  NSSize size = image.size;
  if (size.width <= 0 || size.height <= 0 || size.width > 256 || size.height > 256) return nil;
  CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:nil];
  if (!cg || CGImageGetWidth(cg) > 512 || CGImageGetHeight(cg) > 512) return nil;
  NSString *png = nil, *shape = nil;
  if (![cache resolveImage:cg cursor:cursor png:&png shape:&shape]) return nil;
  CGEventRef event = CGEventCreate(NULL);
  if (!event) return nil;
  CGPoint point = CGEventGetLocation(event);
  CFRelease(event);
  if (CGRectIsNull(bounds) || bounds.size.width <= 0 || bounds.size.height <= 0) return nil;
  NSPoint hot = cursor.hotSpot;
  return @{
    @"visible": visible() && CGRectContainsPoint(bounds, point) ? @YES : @NO,
    @"x": @(fmax(0, fmin(1, (point.x - bounds.origin.x) / bounds.size.width))),
    @"y": @(fmax(0, fmin(1, (point.y - bounds.origin.y) / bounds.size.height))),
    @"width": @(size.width), @"height": @(size.height),
    @"hotX": @(fmax(0, fmin(size.width, hot.x))),
    @"hotY": @(fmax(0, fmin(size.height, hot.y))),
    @"png": png,
    @"shape": shape
  };
}

static void appendText(NSMutableData *data, const char *text) { [data appendBytes:text length:strlen(text)]; }

static double displayBackingScale(CGDirectDisplayID display) {
  double backing = 1.0;
  CGDisplayModeRef displayMode = CGDisplayCopyDisplayMode(display);
  if (displayMode) {
    backing = MAX(1.0, (double)CGDisplayModeGetPixelHeight(displayMode) / MAX(1.0, (double)CGDisplayPixelsHigh(display)));
    CGDisplayModeRelease(displayMode);
  }
  return backing;
}

static BOOL parseWindowPhotoCommand(const char *line, uint64_t *reqIdOut, CGWindowID *windowIdOut) {
  if (!line || line[0] != ' ') return NO;
  const char *cursor = line + 1;
  if (*cursor < '0' || *cursor > '9') return NO;
  char *end = NULL;
  errno = 0;
  unsigned long long reqId = strtoull(cursor, &end, 10);
  if (errno != 0 || !end || end == cursor || end - cursor > 16 || reqId == 0 || *end != ' ') return NO;
  cursor = end + 1;
  if (*cursor < '0' || *cursor > '9') return NO;
  errno = 0;
  unsigned long wid = strtoul(cursor, &end, 10);
  if (errno != 0 || !end || end == cursor || *end != '\0' || wid == 0 || wid > UINT32_MAX) return NO;
  if (reqIdOut) *reqIdOut = (uint64_t)reqId;
  if (windowIdOut) *windowIdOut = (CGWindowID)wid;
  return YES;
}

static NSData *formatWindowPhotoReply(uint64_t reqId, NSData *jpeg) {
  NSMutableData *data = [NSMutableData dataWithCapacity:(jpeg ? (jpeg.length + 2) / 3 * 4 : 0) + 64];
  char header[48];
  snprintf(header, sizeof(header), "{\"photo\":%llu,\"jpeg\":", (unsigned long long)reqId);
  appendText(data, header);
  if (jpeg.length) {
    appendText(data, "\"");
    [data appendData:[jpeg base64EncodedDataWithOptions:0]];
    appendText(data, "\"}\n");
  } else {
    appendText(data, "null}\n");
  }
  return data;
}

API_AVAILABLE(macos(12.3))
@interface OneShotWindowPhotoOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@property(copy) void (^onSurface)(IOSurfaceRef);
@property(copy) void (^onError)(void);
@property(strong) SCStream *stream;
@end
@implementation OneShotWindowPhotoOutput
- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sample ofType:(SCStreamOutputType)type {
  if (type != SCStreamOutputTypeScreen || !CMSampleBufferIsValid(sample)) return;
  @autoreleasepool {
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, false);
    NSDictionary *info = attachments && CFArrayGetCount(attachments) > 0
      ? (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0) : nil;
    NSNumber *status = [info[SCStreamFrameInfoStatus] isKindOfClass:NSNumber.class] ? info[SCStreamFrameInfoStatus] : nil;
    if (status && (status.integerValue == SCFrameStatusIdle ||
                   status.integerValue == SCFrameStatusBlank ||
                   status.integerValue == SCFrameStatusSuspended)) return;
    if (status && status.integerValue == SCFrameStatusStopped) {
      void (^err)(void) = self.onError;
      if (err) err();
      return;
    }
    CVPixelBufferRef buffer = CMSampleBufferGetImageBuffer(sample);
    IOSurfaceRef surface = buffer ? CVPixelBufferGetIOSurface(buffer) : NULL;
    if (!surface) return;
    void (^handler)(IOSurfaceRef) = self.onSurface;
    if (handler) handler(surface);
  }
}
- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  void (^err)(void) = self.onError;
  if (err) err();
}
@end

static int serveCursor(CGDirectDisplayID display) {
  signal(SIGPIPE, SIG_IGN);
  CursorImageCache *cache = [CursorImageCache new];
  NSDictionary *previous = nil;
  char byte;
  while (read(STDIN_FILENO, &byte, 1) == 1) {
    @autoreleasepool {
      if (byte != 'c') return 2;
      NSDictionary *value = readCursor(CGDisplayBounds(display), cache);
      if (![previous isEqual:value]) {
        NSData *data = value ? [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL] : nil;
        if (data ? !writeFrameData(data) : write(STDOUT_FILENO, "null", 4) != 4) return 5;
        previous = value;
      }
      if (write(STDOUT_FILENO, "\n", 1) != 1) return 5;
    }
  }
  return 0;
}

// SCShareableContent can fail while macOS switches login state (unlock, fast
// user switching). Retry briefly inside this helper before failing the capture.
static const int contentAttempts = 6;
static const int64_t contentRetryDelay = 200 * NSEC_PER_MSEC;
// `start` runs on the lifetime queue; it returns NO to retry with fresh content.
API_AVAILABLE(macos(12.3))
static void loadShareableContent(CaptureLifetime *lifetime, BOOL excludeDesktop, BOOL onScreenOnly,
                                 int attempt, BOOL (^start)(SCShareableContent *)) {
  [SCShareableContent getShareableContentExcludingDesktopWindows:excludeDesktop onScreenWindowsOnly:onScreenOnly
    completionHandler:^(SCShareableContent *content, NSError *error) {
      dispatch_async(lifetime.queue, ^{
        if (lifetime.stopping) return;
        if (!error && content && start(content)) return;
        if (attempt + 1 >= contentAttempts) { [lifetime requestExit:5]; return; }
        dispatch_after(dispatch_time(DISPATCH_TIME_NOW, contentRetryDelay), lifetime.queue, ^{
          if (!lifetime.stopping) loadShareableContent(lifetime, excludeDesktop, onScreenOnly, attempt + 1, start);
        });
      });
    }];
}

static BOOL parseCaptureMode(
  int argc,
  const char *argv[],
  BOOL *configuredOut,
  BOOL *separateCursorOut,
  BOOL *onRequestOut
) {
  BOOL configured = NO;
  BOOL separateCursor = NO;
  BOOL onRequest = NO;
  if (argc == 7 || argc == 8) {
    if (strcmp(argv[2], "cursor-overlay") == 0) {
      configured = YES;
      separateCursor = YES;
    } else if (strcmp(argv[2], "cursor-overlay-demand") == 0) {
      configured = YES;
      separateCursor = YES;
      onRequest = YES;
    } else if (strcmp(argv[2], "video") == 0) {
      configured = YES;
    } else if (strcmp(argv[2], "video-demand") == 0) {
      configured = YES;
      onRequest = YES;
    } else {
      return NO;
    }
  } else if (argc != 2 && argc != 3) {
    return NO;
  }
  if (configuredOut) *configuredOut = configured;
  if (separateCursorOut) *separateCursorOut = separateCursor;
  if (onRequestOut) *onRequestOut = onRequest;
  return YES;
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "--check-coreaudio") == 0) {
      AudioObjectPropertyAddress devices = {
        kAudioHardwarePropertyDevices, kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
      };
      UInt32 size = 0;
      OSStatus status = AudioObjectGetPropertyDataSize(kAudioObjectSystemObject, &devices, 0, NULL, &size);
      return status == noErr ? 0 : 6;
    }
    // SkyLight can deadlock in initDisplayState() on some macOS 13 systems
    // (seen on dual-GPU MacBookPro14,3) when a display-status query is the
    // first display API call in a process: CGDisplayIsOnline() below resolves
    // to SLSDisplayStatusQuery, which then hangs forever on an internal lock.
    // Any plain CG display call completes the connection setup first and
    // avoids it, so warm up before validating the display id.
    CGMainDisplayID();
    if (argc == 3 && strcmp(argv[1], "--cursor-only") == 0) {
      char *end = NULL;
      unsigned long display = strtoul(argv[2], &end, 10);
      if (!*argv[2] || *end || display > UINT32_MAX || !CGDisplayIsOnline((uint32_t)display)) return 2;
      if (!CGPreflightScreenCaptureAccess()) return 3;
      return serveCursor((CGDirectDisplayID)display);
    }
    // Desktop sessions and local recordings opt into deferred encoding.
    // Configured: <display> (cursor-overlay|video)[-demand] <fps> <quality> <physical max edge, 0 = logical> <max JPEG bytes> [excluded | window:<id>]
    BOOL configured = NO;
    BOOL separateCursor = NO;
    BOOL onRequest = NO;
    if (!parseCaptureMode(argc, argv, &configured, &separateCursor, &onRequest)) return 2;
    NSString *excluded = (configured && argc == 8) || (!configured && argc == 3)
      ? [NSString stringWithUTF8String:argv[argc - 1]] : @"";
    // 代输入 live view: only this one window is captured, never the rest of the screen.
    CGWindowID onlyWindow = 0;
    if ([excluded hasPrefix:@"window:"]) {
      char *windowEnd = NULL;
      const char *digits = argv[argc - 1] + 7;
      unsigned long id = strtoul(digits, &windowEnd, 10);
      if (!separateCursor || !*digits || *windowEnd || id == 0 || id > UINT32_MAX) return 2;
      onlyWindow = (CGWindowID)id;
      excluded = @"";
    }
    int fps = configured && strcmp(argv[3], "60") == 0 ? 60 : (configured ? 30 : 15);
    double quality = configured ? atof(argv[4]) : 0.55;
    if (quality < 0.1 || quality > 1) return 2;
    long physicalEdge = configured ? atol(argv[5]) : 0;
    long frameLimit = configured ? atol(argv[6]) : 180000;
    if (physicalEdge < 0 || physicalEdge > 8192 || frameLimit < 100000 || frameLimit > 4000000) return 2;
    char *end = NULL;
    unsigned long value = strtoul(argv[1], &end, 10);
    if (!*argv[1] || *end || value > UINT32_MAX || !CGDisplayIsOnline((uint32_t)value)) return 2;
    if (!CGPreflightScreenCaptureAccess()) return 3;
    // A sleeping display can accept CGDisplayStreamStart yet deliver no frames.
    // Wake its pixels without changing the lock/authentication state. Main holds
    // prevent-display-sleep only for the authenticated viewer lease.
    IOPMAssertionID activity = kIOPMNullAssertionID;
    IOPMAssertionDeclareUserActivity(CFSTR("Cindy remote desktop viewer"), kIOPMUserActiveLocal, &activity);
    CreateStream create = (CreateStream)dlsym(RTLD_DEFAULT, "CGDisplayStreamCreateWithDispatchQueue");
    StartStream start = (StartStream)dlsym(RTLD_DEFAULT, "CGDisplayStreamStart");
    const CFStringRef *intervalKey = dlsym(RTLD_DEFAULT, "kCGDisplayStreamMinimumFrameTime");
    const CFStringRef *cursorKey = dlsym(RTLD_DEFAULT, "kCGDisplayStreamShowCursor");
    if (!excluded.length && !onlyWindow && (!create || !start || !intervalKey || !cursorKey)) return 4;
    CGDirectDisplayID display = (uint32_t)value;
    size_t width = CGDisplayPixelsWide(display), height = CGDisplayPixelsHigh(display);
    if (!width || !height) return 2;
    // CGDisplayPixelsWide reports logical points on HiDPI modes. Higher tiers
    // capture backing pixels instead, bounded by the requested long edge.
    double edgeLimit = configured ? 4096.0 : 1280.0;
    if (physicalEdge) {
      CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
      if (mode) {
        size_t pixelWidth = CGDisplayModeGetPixelWidth(mode), pixelHeight = CGDisplayModeGetPixelHeight(mode);
        CGDisplayModeRelease(mode);
        if (pixelWidth > width && pixelHeight > height) { width = pixelWidth; height = pixelHeight; }
      }
      // Never below what the logical capture would have produced.
      double logicalEdge = (double)MAX(CGDisplayPixelsWide(display), CGDisplayPixelsHigh(display));
      edgeLimit = MAX((double)physicalEdge, MIN(edgeLimit, logicalEdge));
    }
    // Preserve full selected display resolution for configured capture modes.
    // The legacy compatibility path retains its original inexpensive bounds.
    double scale = MIN(1.0, edgeLimit / MAX(width, height));
    width = MAX(1, (size_t)(width * scale)); height = MAX(1, (size_t)(height * scale));
    // Dirty rectangles may be reported in display points or display pixels.
    CGSize pointSpace = CGDisplayBounds(display).size, pixelSpace = pointSpace;
    CGDisplayModeRef pixelMode = CGDisplayCopyDisplayMode(display);
    if (pixelMode) {
      pixelSpace = CGSizeMake(CGDisplayModeGetPixelWidth(pixelMode), CGDisplayModeGetPixelHeight(pixelMode));
      CGDisplayModeRelease(pixelMode);
    }
    // Run each request and reply in its own pool: multi-megabyte Base64 and
    // JSON buffers must not accumulate until the worker thread happens to drain.
    dispatch_queue_attr_t queueAttributes = dispatch_queue_attr_make_with_autorelease_frequency(
      DISPATCH_QUEUE_SERIAL, DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM);
    dispatch_queue_t queue = dispatch_queue_create("cindy.desktop.capture", queueAttributes);
    CaptureLifetime *lifetime = [[CaptureLifetime alloc] initWithShutdownTimeout:5 * NSEC_PER_SEC
      exitHandler:^(int code) { _exit(code); }];
    [lifetime observeTerminationSignals];
    void (^quit)(int) = ^(int code) { [lifetime requestExit:code]; };
    CIContext *context = [CIContext contextWithOptions:@{ kCIContextCacheIntermediates: @NO }];
    CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
    CaptureFrameStore *frames = [[CaptureFrameStore alloc] initWithOnRequest:onRequest encoder:^NSData *(IOSurfaceRef surface) {
      return encodeCaptureSurface(context, color, surface, quality, frameLimit, configured);
    }];
    __block BOOL requested = NO;
    __block BOOL binaryReply = NO;
    __block uint64_t requestNumber = 0;
    // The picture version the parent last received in full.
    __block uint64_t sentVersion = 0;
    atomic_store(&lastRequest, time(NULL));
    // The first system cursor read can block on WindowServer for many seconds.
    // Frames never wait for it: each reply carries the latest completed read
    // (null until one finishes) and starts the next read on the main queue.
    // The read is serialized once there, not again for every reply.
    __block NSDictionary *lastCursor = nil; // Main queue only.
    __block NSData *cursorJSON = nil, *sentCursorJSON = nil; // Capture queue only.
    __block BOOL cursorReading = NO;
    CursorImageCache *cursorImages = [CursorImageCache new];
    void (^refreshCursor)(void) = ^{
      if (!separateCursor || cursorReading) return;
      cursorReading = YES;
      dispatch_async(dispatch_get_main_queue(), ^{
        @autoreleasepool {
          NSDictionary *value = readCursor(onlyWindow ? windowBounds(onlyWindow) : CGDisplayBounds(display), cursorImages);
          BOOL changed = lastCursor != value && ![lastCursor isEqual:value];
          lastCursor = value;
          NSData *json = changed && value ? [NSJSONSerialization dataWithJSONObject:value options:0 error:NULL] : nil;
          dispatch_async(queue, ^{
            if (changed) cursorJSON = json;
            cursorReading = NO;
          });
        }
      });
    };
    void (^reply)(void) = ^{
      @autoreleasepool {
        if (lifetime.stopping || !requested) return;
        // Overlay replies name a picture the parent already has instead of
        // encoding and sending the same JPEG again; the cursor still updates.
        BOOL same = onRequest && sentVersion && frames.version == sentVersion;
        NSData *latest = same ? nil : [frames jpeg];
        if (!same && !latest) return;
        requested = NO;
        NSMutableData *data;
        if (configured) {
          if (separateCursor) refreshCursor();
          NSUInteger encodedSize = binaryReply ? 0 : (latest.length + 2) / 3 * 4;
          data = [NSMutableData dataWithCapacity:encodedSize + cursorJSON.length + 128];
          if (same) appendText(data, "{\"same\":true");
          else {
            if (binaryReply) {
              char header[64];
              snprintf(header, sizeof(header), "{\"bytes\":%zu,\"pacedFps\":%d", (size_t)latest.length, fps);
              appendText(data, header);
            } else {
              appendText(data, "{\"jpeg\":\"");
              [data appendData:[latest base64EncodedDataWithOptions:0]];
              appendText(data, "\"");
              if (onRequest) appendText(data, ",\"binary\":true");
            }
            double change = [frames takeChange];
            if (change >= 0) {
              char number[32];
              snprintf(number, sizeof(number), ",\"change\":%.4f", change);
              appendText(data, number);
            }
            sentVersion = frames.version;
          }
          if (!same || sentCursorJSON != cursorJSON) {
            appendText(data, ",\"cursor\":");
            if (cursorJSON) [data appendData:cursorJSON];
            else appendText(data, "null");
            sentCursorJSON = cursorJSON;
          }
          appendText(data, "}\n");
        } else {
          data = [[latest base64EncodedDataWithOptions:0] mutableCopy];
          appendText(data, "\n");
        }
        if (!writeStdoutData(data, binaryReply && !same ? latest : nil)) { quit(0); return; }
        atomic_store(&awaitingFrame, false);
      }
    };
    dispatch_queue_attr_t photoQueueAttributes = dispatch_queue_attr_make_with_autorelease_frequency(
      DISPATCH_QUEUE_SERIAL, DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM);
    dispatch_queue_t photoQueue = dispatch_queue_create("cindy.desktop.capture.photo", photoQueueAttributes);
    CIContext *photoContext = [CIContext contextWithOptions:@{ kCIContextCacheIntermediates: @NO }];
    void (^captureInlineWindowPhoto)(uint64_t, CGWindowID) = ^(uint64_t reqId, CGWindowID targetWindow) {
      atomic_fetch_add(&activePhotos, 1);
      __block atomic_bool settled = ATOMIC_VAR_INIT(false);
      void (^finishPhoto)(NSData *) = ^(NSData *jpeg) {
        if (atomic_exchange(&settled, true)) return;
        atomic_fetch_sub(&activePhotos, 1);
        if (lifetime.stopping) return;
        NSData *replyData = formatWindowPhotoReply(reqId, jpeg);
        if (!writeStdoutData(replyData, nil)) quit(0);
      };
      if (@available(macOS 12.3, *)) {
        [SCShareableContent getShareableContentExcludingDesktopWindows:YES onScreenWindowsOnly:YES
          completionHandler:^(SCShareableContent *content, NSError *error) {
            if (lifetime.stopping || error || !content) { finishPhoto(nil); return; }
            SCWindow *selected = nil;
            for (SCWindow *candidate in content.windows) {
              if (candidate.windowID == targetWindow) { selected = candidate; break; }
            }
            if (!selected || selected.frame.size.width < 1 || selected.frame.size.height < 1) {
              finishPhoto(nil);
              return;
            }
            CGDirectDisplayID photoDisplay = display;
            uint32_t matchCount = 0;
            CGDirectDisplayID matched = kCGNullDirectDisplay;
            if (CGGetDisplaysWithRect(selected.frame, 1, &matched, &matchCount) == kCGErrorSuccess && matchCount > 0) {
              photoDisplay = matched;
            }
            double backing = displayBackingScale(photoDisplay);
            double windowWidth = selected.frame.size.width * backing;
            double windowHeight = selected.frame.size.height * backing;
            double fit = MIN(1.0, 2800.0 / MAX(windowWidth, windowHeight));
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:selected];
            SCStreamConfiguration *config = [SCStreamConfiguration new];
            config.width = MAX(2, (size_t)(windowWidth * fit) & ~(size_t)1);
            config.height = MAX(2, (size_t)(windowHeight * fit) & ~(size_t)1);
            if ([config respondsToSelector:@selector(setScalesToFit:)]) [config setValue:@YES forKey:@"scalesToFit"];
            if ([config respondsToSelector:@selector(setPreservesAspectRatio:)]) [config setValue:@NO forKey:@"preservesAspectRatio"];
            config.showsCursor = NO;
            config.pixelFormat = kCVPixelFormatType_32BGRA;
            if (@available(macOS 14.0, *)) {
              [SCScreenshotManager captureImageWithFilter:filter configuration:config
                completionHandler:^(CGImageRef cgImage, NSError *shotError) {
                  if (lifetime.stopping || shotError || !cgImage) { finishPhoto(nil); return; }
                  CGImageRetain(cgImage);
                  dispatch_async(photoQueue, ^{
                    @autoreleasepool {
                      NSData *jpeg = encodeCaptureImage(photoContext, color, [CIImage imageWithCGImage:cgImage], 0.9, 3000000, YES);
                      CGImageRelease(cgImage);
                      finishPhoto(jpeg);
                    }
                  });
                }];
              return;
            }
            config.minimumFrameInterval = CMTimeMake(1, 30);
            config.queueDepth = 1;
            OneShotWindowPhotoOutput *shotOutput = [OneShotWindowPhotoOutput new];
            SCStream *shotStream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:shotOutput];
            shotOutput.stream = shotStream;
            dispatch_source_t shotTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, photoQueue);
            __block BOOL shotStarting = YES;
            __block BOOL shotStopped = NO;
            __block BOOL shotStopSent = NO;
            void (^stopShot)(void) = ^{
              shotStopped = YES;
              dispatch_source_cancel(shotTimer);
              shotOutput.onSurface = nil;
              shotOutput.onError = nil;
              if (shotStarting || shotStopSent) return;
              shotStopSent = YES;
              [shotStream stopCaptureWithCompletionHandler:^(NSError *stopErr) {
                (void)stopErr;
                (void)shotOutput;
                (void)shotStream;
              }];
            };
            shotOutput.onSurface = ^(IOSurfaceRef surface) {
              CFRetain(surface);
              IOSurfaceIncrementUseCount(surface);
              dispatch_async(photoQueue, ^{
                @autoreleasepool {
                  if (shotStopped) {
                    IOSurfaceDecrementUseCount(surface);
                    CFRelease(surface);
                    return;
                  }
                  NSData *jpeg = encodeCaptureSurface(photoContext, color, surface, 0.9, 3000000, YES);
                  IOSurfaceDecrementUseCount(surface);
                  CFRelease(surface);
                  stopShot();
                  finishPhoto(jpeg);
                }
              });
            };
            shotOutput.onError = ^{
              dispatch_async(photoQueue, ^{
                stopShot();
                finishPhoto(nil);
              });
            };
            dispatch_source_set_timer(shotTimer, dispatch_time(DISPATCH_TIME_NOW, 4 * NSEC_PER_SEC), DISPATCH_TIME_FOREVER, 0);
            dispatch_source_set_event_handler(shotTimer, ^{
              stopShot();
              finishPhoto(nil);
            });
            dispatch_resume(shotTimer);
            NSError *addErr = nil;
            if (![shotStream addStreamOutput:shotOutput type:SCStreamOutputTypeScreen sampleHandlerQueue:photoQueue error:&addErr]) {
              dispatch_async(photoQueue, ^{ shotStarting = NO; shotStopSent = YES; stopShot(); finishPhoto(nil); });
              return;
            }
            [shotStream startCaptureWithCompletionHandler:^(NSError *startErr) {
              dispatch_async(photoQueue, ^{
                shotStarting = NO;
                if (startErr) {
                  shotStopSent = YES;
                  stopShot();
                  finishPhoto(nil);
                } else if (shotStopped) {
                  stopShot();
                }
              });
            }];
          }];
      } else {
        finishPhoto(nil);
      }
    };
    void (^acceptFrame)(IOSurfaceRef, const CGRect *, size_t) = ^(IOSurfaceRef surface, const CGRect *rects, size_t count) {
      if (!surface) { [frames clear]; return; }
      if (!rects && count == SIZE_MAX) [frames acceptSurfaceFullyChanged:surface];
      else {
        CGSize spaces[] = { CGSizeMake(IOSurfaceGetWidth(surface), IOSurfaceGetHeight(surface)), pixelSpace, pointSpace };
        [frames acceptSurface:surface dirty:rects count:count spaces:spaces spaceCount:sizeof(spaces) / sizeof(spaces[0])];
      }
      if (!binaryReply || frames.version != sentVersion) reply();
    };
    typedef const CGRect *(*UpdateRects)(CFTypeRef, int32_t, size_t *);
    UpdateRects updateRects = (UpdateRects)dlsym(RTLD_DEFAULT, "CGDisplayStreamUpdateGetRects");
    FrameHandler receiveFrame = ^(int32_t status, uint64_t timestamp, IOSurfaceRef surface, const void *update) {
        @autoreleasepool {
          if (lifetime.stopping) return;
          if (status == 3) { quit(5); return; } // stopped; never serve the previous session's frame
          if (status == 2) { [frames clear]; return; } // blank display
          if (status != 0 || !surface) return;
          size_t count = 0;
          const CGRect *rects = update && updateRects ? updateRects(update, 2 /* kCGDisplayStreamUpdateDirtyRects */, &count) : NULL;
          acceptFrame(surface, rects, rects ? count : 0);
        }
      };
    if (onlyWindow || excluded.length) {
      // ScreenCaptureKit is the only filtered capture; never widen to the display.
      if (@available(macOS 12.3, *)) {
      } else {
        return 4;
      }
    }
    if (onlyWindow) {
      double backing = physicalEdge ? displayBackingScale(display) : 1.0;
      if (@available(macOS 12.3, *))
      loadShareableContent(lifetime, YES, YES, 0, ^BOOL(SCShareableContent *content) {
            SCWindow *selected = nil;
            for (SCWindow *candidate in content.windows) if (candidate.windowID == onlyWindow) selected = candidate;
            // A window that is gone or hidden is never replaced by anything else.
            if (!selected || selected.frame.size.width < 1 || selected.frame.size.height < 1) return NO;
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDesktopIndependentWindow:selected];
            double windowWidth = selected.frame.size.width * backing, windowHeight = selected.frame.size.height * backing;
            double fit = MIN(1.0, edgeLimit / MAX(windowWidth, windowHeight));
            SCStreamConfiguration *config = [SCStreamConfiguration new];
            config.width = MAX(2, (size_t)(windowWidth * fit) & ~(size_t)1);
            config.height = MAX(2, (size_t)(windowHeight * fit) & ~(size_t)1);
            // Fill the frame, so a point in the picture is the same fraction of the window.
            if ([config respondsToSelector:@selector(setScalesToFit:)]) [config setValue:@YES forKey:@"scalesToFit"];
            if ([config respondsToSelector:@selector(setPreservesAspectRatio:)]) [config setValue:@NO forKey:@"preservesAspectRatio"];
            config.minimumFrameInterval = CMTimeMake(1, fps);
            config.showsCursor = NO;
            config.pixelFormat = kCVPixelFormatType_32BGRA;
            config.queueDepth = 3;
            PrivacyCaptureOutput *output = [PrivacyCaptureOutput new];
            output.handler = acceptFrame;
            output.lifetime = lifetime;
            output.ignoresDirtyRects = YES;
            output.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
            NSError *failure = nil;
            if (![output.stream addStreamOutput:output type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&failure]) { quit(5); return YES; }
            CFRetain((__bridge CFTypeRef)output);
            [lifetime startStream:output.stream];
            return YES;
          });
    } else if (excluded.length) {
      NSArray<NSNumber *> *excludedIDs = parseExcludedWindowIDs(excluded);
      if (!excludedIDs.count) return 2;
      if (@available(macOS 12.3, *))
      loadShareableContent(lifetime, NO, NO, 0, ^BOOL(SCShareableContent *content) {
            SCDisplay *selected = nil;
            for (SCDisplay *candidate in content.displays) if (candidate.displayID == display) selected = candidate;
            NSMutableArray<SCWindow *> *windows = [NSMutableArray array];
            if (!selected || !selectExcludedWindows(
                  excludedIDs,
                  content.windows,
                  CGDisplayBounds(selected.displayID),
                  ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
                    return windowPlacement(wid, boundsOut, onScreenOut);
                  },
                  windows)) {
              return NO;
            }
            SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:selected excludingWindows:windows];
            SCStreamConfiguration *config = [SCStreamConfiguration new];
            config.width = width; config.height = height;
            config.minimumFrameInterval = CMTimeMake(1, fps);
            config.showsCursor = !separateCursor;
            config.pixelFormat = kCVPixelFormatType_32BGRA;
            config.queueDepth = 3;
            PrivacyCaptureOutput *output = [PrivacyCaptureOutput new];
            output.handler = acceptFrame;
            output.lifetime = lifetime;
            output.stream = [[SCStream alloc] initWithFilter:filter configuration:config delegate:output];
            NSError *failure = nil;
            if (![output.stream addStreamOutput:output type:SCStreamOutputTypeScreen sampleHandlerQueue:queue error:&failure]) { quit(5); return YES; }
            // Keep output alive until the lifetime stops the stream and exits.
            CFRetain((__bridge CFTypeRef)output);
            [lifetime startStream:output.stream];
            return YES;
          });
    } else {
      CFTypeRef stream = create(display, width, height, 'BGRA',
        (__bridge CFDictionaryRef)@{(__bridge NSString *)*intervalKey: @(1.0/fps), (__bridge NSString *)*cursorKey: separateCursor ? @NO : @YES}, queue, receiveFrame);
      if (!stream || start(stream) != kCGErrorSuccess) return 5;
    }
    if (separateCursor) dispatch_async(queue, refreshCursor);
    signal(SIGPIPE, SIG_IGN);
    // stdin is a private parent pipe: one byte asks for one latest frame. EOF
    // and a stalled parent both stop capture before exiting the helper.
    // A parent still waiting for its first frame gets a longer bound; it
    // normally gives up and closes this pipe first.
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      char byte;
      while (read(STDIN_FILENO, &byte, 1) == 1) {
        if (byte == 'f' || (onRequest && byte == 'b')) {
          atomic_store(&lastRequest, time(NULL));
          atomic_store(&awaitingFrame, true);
          dispatch_async(queue, ^{
            requested = YES;
            binaryReply = byte == 'b';
            uint64_t number = ++requestNumber;
            if (!binaryReply || !sentVersion || frames.version != sentVersion) {
              reply();
              return;
            }
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC / fps), queue, ^{
              if (requested && requestNumber == number) reply();
            });
          });
        } else if (byte == 'w') {
          char line[64];
          size_t len = 0;
          BOOL sawNewline = NO;
          while (len < sizeof(line) - 1 && read(STDIN_FILENO, &byte, 1) == 1) {
            if (byte == '\n') { sawNewline = YES; break; }
            line[len++] = byte;
          }
          line[len] = '\0';
          uint64_t reqId = 0;
          CGWindowID targetWindow = 0;
          if (!sawNewline || !parseWindowPhotoCommand(line, &reqId, &targetWindow)) {
            quit(2);
            return;
          }
          atomic_store(&lastRequest, time(NULL));
          captureInlineWindowPhoto(reqId, targetWindow);
        } else {
          quit(2);
          return;
        }
      }
      quit(0);
    });
    dispatch_source_t watchdog = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_timer(watchdog, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC), NSEC_PER_SEC, 0);
    dispatch_source_set_event_handler(watchdog, ^{
      // A pending frame or inline window photo extends the idle limit beyond the
      // parent's cold-start wait, but never indefinitely.
      BOOL busy = atomic_load(&awaitingFrame) || atomic_load(&activePhotos) > 0;
      if (time(NULL) - atomic_load(&lastRequest) > (busy ? 15 : 5)) quit(0);
    });
    dispatch_resume(watchdog);
    dispatch_main();
  }
}
