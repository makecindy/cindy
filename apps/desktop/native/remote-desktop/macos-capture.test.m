// Standalone native regression: compile with the same frameworks as macos-capture.m.
// Including production code keeps this test on the actual shape-recognition path.
#define main captureHelperMain
#include "macos-capture.m"
#undef main
#import <objc/runtime.h>
#include <assert.h>
#include <errno.h>
#include <spawn.h>
#include <sys/event.h>
#include <sys/wait.h>
extern char **environ;

static NSCursor *unavailableCursor(id receiver, SEL selector) { return nil; }
static NSCursor *testHand;
static NSCursor *availableHand(id receiver, SEL selector) { return testHand; }

// Real production lifecycle, with only the OS's asynchronous replies controlled.
// A child.kill() mock cannot catch the historical start-after-client-exit race.
@interface TestCaptureStream : NSObject
@property(nonatomic) int starts, stops;
@property(nonatomic, copy) void (^startReply)(NSError *);
@property(nonatomic, copy) void (^stopReply)(NSError *);
@end
@implementation TestCaptureStream
- (void)startCaptureWithCompletionHandler:(void (^)(NSError *))reply {
  self.starts++;
  self.startReply = reply;
}
- (void)stopCaptureWithCompletionHandler:(void (^)(NSError *))reply {
  self.stops++;
  self.stopReply = reply;
}
@end
static void drainLifetime(CaptureLifetime *lifetime) { dispatch_sync(lifetime.queue, ^{}); }
static void completeStart(TestCaptureStream *stream, NSError *error) {
  void (^reply)(NSError *) = stream.startReply;
  stream.startReply = nil;
  assert(reply);
  reply(error);
}
static void completeStop(TestCaptureStream *stream, NSError *error) {
  void (^reply)(NSError *) = stream.stopReply;
  stream.stopReply = nil;
  assert(reply);
  reply(error);
}
static void testCaptureLifetime(void) {
  // Cancellation during start must wait for both the late start and real stop.
  __block int exits = 0, code = -1;
  CaptureLifetime *lifetime = [[CaptureLifetime alloc] initWithShutdownTimeout:5 * NSEC_PER_SEC
    exitHandler:^(int value) { exits++; code = value; }];
  TestCaptureStream *stream = [TestCaptureStream new];
  dispatch_sync(lifetime.queue, ^{ [lifetime startStream:(SCStream *)stream]; });
  [lifetime requestExit:0];
  drainLifetime(lifetime);
  assert(stream.starts == 1 && stream.stops == 0 && exits == 0);
  completeStart(stream, nil);
  drainLifetime(lifetime);
  assert(stream.stops == 1 && exits == 0);
  [lifetime requestExit:5];
  drainLifetime(lifetime);
  assert(stream.stops == 1 && exits == 0);
  completeStop(stream, nil);
  drainLifetime(lifetime);
  assert(exits == 1 && code == 0);

  // A content lookup that completes after cancellation must not start capture.
  __block int earlyExits = 0;
  CaptureLifetime *early = [[CaptureLifetime alloc] initWithShutdownTimeout:5 * NSEC_PER_SEC
    exitHandler:^(int value) { earlyExits++; assert(value == 0); }];
  TestCaptureStream *late = [TestCaptureStream new];
  [early requestExit:0];
  drainLifetime(early);
  dispatch_sync(early.queue, ^{ [early startStream:(SCStream *)late]; });
  assert(earlyExits == 1 && late.starts == 0);

  // Failed starts also release the stream and preserve the failure exit code.
  __block int failedExits = 0, failedCode = -1;
  CaptureLifetime *failed = [[CaptureLifetime alloc] initWithShutdownTimeout:5 * NSEC_PER_SEC
    exitHandler:^(int value) { failedExits++; failedCode = value; }];
  TestCaptureStream *broken = [TestCaptureStream new];
  dispatch_sync(failed.queue, ^{ [failed startStream:(SCStream *)broken]; });
  completeStart(broken, [NSError errorWithDomain:@"test" code:1 userInfo:nil]);
  drainLifetime(failed);
  drainLifetime(failed); // start's callback enqueues the failure exit request.
  assert(broken.stops == 1 && failedExits == 0);
  completeStop(broken, nil);
  drainLifetime(failed);
  assert(failedExits == 1 && failedCode == 5);

  // Already-started capture still waits for stop; stop failures are not success.
  for (NSNumber *fails in @[@NO, @YES]) {
    __block int stoppedExits = 0, stoppedCode = -1;
    CaptureLifetime *started = [[CaptureLifetime alloc] initWithShutdownTimeout:5 * NSEC_PER_SEC
      exitHandler:^(int value) { stoppedExits++; stoppedCode = value; }];
    TestCaptureStream *active = [TestCaptureStream new];
    dispatch_sync(started.queue, ^{ [started startStream:(SCStream *)active]; });
    completeStart(active, nil);
    drainLifetime(started);
    [started requestExit:0];
    drainLifetime(started);
    assert(active.stops == 1 && stoppedExits == 0);
    NSError *error = fails.boolValue ? [NSError errorWithDomain:@"test" code:1 userInfo:nil] : nil;
    completeStop(active, error);
    drainLifetime(started);
    assert(stoppedExits == 1 && stoppedCode == (fails.boolValue ? 5 : 0));
  }

  // The bounded fallback must exit once even if a stalled start replies later.
  dispatch_semaphore_t ended = dispatch_semaphore_create(0);
  __block int stalledExits = 0;
  CaptureLifetime *stalled = [[CaptureLifetime alloc] initWithShutdownTimeout:0
    exitHandler:^(int value) { stalledExits++; dispatch_semaphore_signal(ended); }];
  TestCaptureStream *hung = [TestCaptureStream new];
  dispatch_sync(stalled.queue, ^{ [stalled startStream:(SCStream *)hung]; });
  [stalled requestExit:0];
  assert(dispatch_semaphore_wait(ended, dispatch_time(DISPATCH_TIME_NOW, NSEC_PER_SEC)) == 0);
  completeStart(hung, nil);
  drainLifetime(stalled);
  assert(stalledExits == 1 && hung.stops == 0);
  puts("PASS capture lifetime: pending start, late setup, stop completion/error, bounded exit");
}

// Regression for the static-screen cost: an unchanged picture must be named by
// version, not re-encoded, and changed area must accumulate across skipped frames.
static IOSurfaceRef testSurface(void) {
  return IOSurfaceCreate((__bridge CFDictionaryRef)@{
    (__bridge NSString *)kIOSurfaceWidth: @64, (__bridge NSString *)kIOSurfaceHeight: @36,
    (__bridge NSString *)kIOSurfaceBytesPerElement: @4,
    (__bridge NSString *)kIOSurfacePixelFormat: @(kCVPixelFormatType_32BGRA)
  });
}
static void testFrameVersions(void) {
  __block int encodes = 0;
  CaptureFrameStore *store = [[CaptureFrameStore alloc] initWithOnRequest:YES encoder:^NSData *(IOSurfaceRef surface) {
    encodes++;
    return [NSData dataWithBytes:"jpeg" length:4];
  }];
  // Rectangles in display points (1280x720) for a 2560x1440 output: the
  // smallest space containing them all is the one they were reported in.
  CGSize spaces[] = { CGSizeMake(2560, 1440), CGSizeMake(1280, 720) };
  CGRect band = CGRectMake(0, 0, 1280, 80), caret = CGRectMake(100, 100, 2, 16), far = CGRectMake(2000, 1000, 40, 40);
  IOSurfaceRef a = testSurface(), b = testSurface();
  assert(a && b && store.version == 0 && ![store jpeg]);
  [store acceptSurface:a dirty:&band count:1 spaces:spaces spaceCount:2];
  [store acceptSurface:b dirty:&band count:1 spaces:spaces spaceCount:2];
  assert(store.version == 2 && encodes == 0);
  assert([store jpeg] && encodes == 1);
  // The very first picture counts as fully changed.
  assert([store takeChange] == 1);
  // Some complete samples have no dirty pixels. Keep the current picture.
  CGRect empty = CGRectZero;
  [store acceptSurface:a dirty:&empty count:1 spaces:spaces spaceCount:2];
  [store acceptSurface:a dirty:&empty count:0 spaces:spaces spaceCount:2];
  // No new surface: the same version and JPEG, without encoding again.
  assert([store jpeg] && encodes == 1 && store.version == 2 && [store takeChange] == 0);
  // A band redrawn on every frame counts once (a union, not a sum): 4 of 36 rows.
  [store acceptSurface:a dirty:&band count:1 spaces:spaces spaceCount:2];
  [store acceptSurface:b dirty:&band count:1 spaces:spaces spaceCount:2];
  assert([store jpeg] && encodes == 2 && fabs([store takeChange] - 4.0 / 36) < 1e-9);
  // A caret marks a single grid cell, far below the motion threshold.
  [store acceptSurface:a dirty:&caret count:1 spaces:spaces spaceCount:2];
  assert(fabs([store takeChange] - 1.0 / (64 * 36)) < 1e-9);
  // Outside the point space, the pixel space is the one that contains it.
  [store acceptSurface:b dirty:&far count:1 spaces:spaces spaceCount:2];
  assert(fabs([store takeChange] - 1.0 / (64 * 36)) < 1e-9);
  // Unknown area poisons the union until taken; a stream start is all new.
  [store acceptSurface:a];
  [store acceptSurface:b dirty:&band count:1 spaces:spaces spaceCount:2];
  assert([store takeChange] < 0 && [store takeChange] == 0);
  [store acceptSurfaceFullyChanged:a];
  assert([store takeChange] == 1);
  [store clear]; // blank display: a new version, nothing to serve
  assert(store.version == 10 && ![store jpeg] && [store takeChange] == 1);
  CFRelease(a);
  CFRelease(b);
  puts("PASS frame versions: unchanged picture not re-encoded, changed area is a union across frames");
}

// Feed the real SCStream delegate. Idle samples preserve the window's last
// image, but blank/suspended samples may carry a stale (or missing) buffer.
API_AVAILABLE(macos(12.3))
static void testFilteredCaptureTransitions(void) {
  CVPixelBufferRef buffer = NULL;
  NSDictionary *attributes = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  assert(CVPixelBufferCreate(NULL, 8, 8, kCVPixelFormatType_32BGRA,
    (__bridge CFDictionaryRef)attributes, &buffer) == kCVReturnSuccess);
  CMVideoFormatDescriptionRef format = NULL;
  assert(CMVideoFormatDescriptionCreateForImageBuffer(NULL, buffer, &format) == noErr);
  CMSampleBufferRef sample = NULL;
  CMSampleTimingInfo timing = { CMTimeMake(1, 30), kCMTimeZero, kCMTimeInvalid };
  assert(CMSampleBufferCreateReadyWithImageBuffer(NULL, buffer, format, &timing, &sample) == noErr);
  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, YES);
  NSMutableDictionary *info = (__bridge NSMutableDictionary *)CFArrayGetValueAtIndex(attachments, 0);
  __block int pictures = 0, invalidations = 0;
  PrivacyCaptureOutput *output = [PrivacyCaptureOutput new];
  output.handler = ^(IOSurfaceRef surface, const CGRect *rects, size_t count) {
    if (surface) pictures++; else invalidations++;
  };
  SCStream *stream = (SCStream *)[TestCaptureStream new];
  for (NSNumber *status in @[@(SCFrameStatusStarted), @(SCFrameStatusIdle), @(SCFrameStatusBlank),
                             @(SCFrameStatusSuspended), @(SCFrameStatusComplete)]) {
    info[SCStreamFrameInfoStatus] = status;
    [output stream:stream didOutputSampleBuffer:sample ofType:SCStreamOutputTypeScreen];
  }
  assert(pictures == 2 && invalidations == 2);
  CFRelease(sample); CFRelease(format); CFRelease(buffer);
  puts("PASS filtered capture: idle, blank, suspend and resumed screen samples");
}

API_AVAILABLE(macos(12.3))
static void testUserStoppedStreamHandling(void) {
  NSError *userStopped = [NSError errorWithDomain:SCStreamErrorDomain
                                             code:SCStreamErrorUserStopped
                                         userInfo:nil];
  NSError *wrapped = [NSError errorWithDomain:@"test.wrapper"
                                         code:1
                                     userInfo:@{NSUnderlyingErrorKey: userStopped}];
  NSError *internal = [NSError errorWithDomain:SCStreamErrorDomain
                                          code:SCStreamErrorInternalError
                                      userInfo:nil];
  assert(isUserStoppedStreamError(userStopped));
  assert(isUserStoppedStreamError(wrapped));
  assert(!isUserStoppedStreamError(internal));
  assert(!isUserStoppedStreamError(nil));

  TestCaptureStream *upgradeStream = [TestCaptureStream new];
  __block int upgradedCode = -1;
  CaptureLifetime *upgradeLifetime = [[CaptureLifetime alloc]
      initWithShutdownTimeout:200 * NSEC_PER_MSEC
                  exitHandler:^(int code) { upgradedCode = code; }];
  dispatch_sync(upgradeLifetime.queue, ^{ [upgradeLifetime startStream:(SCStream *)upgradeStream]; });
  upgradeStream.startReply(nil);
  [upgradeLifetime requestExit:5];
  [upgradeLifetime requestExit:6];
  dispatch_sync(upgradeLifetime.queue, ^{});
  assert(upgradeStream.stopReply != nil);
  upgradeStream.stopReply(nil);
  dispatch_sync(upgradeLifetime.queue, ^{});
  assert(upgradedCode == 6);

  TestCaptureStream *cleanStream = [TestCaptureStream new];
  __block int cleanCode = -1;
  CaptureLifetime *cleanLifetime = [[CaptureLifetime alloc]
      initWithShutdownTimeout:200 * NSEC_PER_MSEC
                  exitHandler:^(int code) { cleanCode = code; }];
  dispatch_sync(cleanLifetime.queue, ^{ [cleanLifetime startStream:(SCStream *)cleanStream]; });
  cleanStream.startReply(nil);
  [cleanLifetime requestExit:0];
  [cleanLifetime requestExit:6];
  dispatch_sync(cleanLifetime.queue, ^{});
  cleanStream.stopReply(nil);
  dispatch_sync(cleanLifetime.queue, ^{});
  assert(cleanCode == 0);

  CVPixelBufferRef buffer = NULL;
  NSDictionary *attributes = @{(id)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  assert(CVPixelBufferCreate(NULL, 8, 8, kCVPixelFormatType_32BGRA,
    (__bridge CFDictionaryRef)attributes, &buffer) == kCVReturnSuccess);
  CMVideoFormatDescriptionRef format = NULL;
  assert(CMVideoFormatDescriptionCreateForImageBuffer(NULL, buffer, &format) == noErr);
  CMSampleBufferRef sample = NULL;
  CMSampleTimingInfo timing = { CMTimeMake(1, 30), kCMTimeZero, kCMTimeInvalid };
  assert(CMSampleBufferCreateReadyWithImageBuffer(NULL, buffer, format, &timing, &sample) == noErr);
  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sample, YES);
  NSMutableDictionary *info = (__bridge NSMutableDictionary *)CFArrayGetValueAtIndex(attachments, 0);
  info[SCStreamFrameInfoStatus] = @(SCFrameStatusStopped);

  TestCaptureStream *raceStream = [TestCaptureStream new];
  __block int raceCode = -1;
  CaptureLifetime *raceLifetime = [[CaptureLifetime alloc]
      initWithShutdownTimeout:200 * NSEC_PER_MSEC
                  exitHandler:^(int code) { raceCode = code; }];
  dispatch_sync(raceLifetime.queue, ^{ [raceLifetime startStream:(SCStream *)raceStream]; });
  raceStream.startReply(nil);
  PrivacyCaptureOutput *output = [PrivacyCaptureOutput new];
  output.lifetime = raceLifetime;
  [output stream:(SCStream *)raceStream didOutputSampleBuffer:sample ofType:SCStreamOutputTypeScreen];
  [output stream:(SCStream *)raceStream didStopWithError:userStopped];
  dispatch_sync(raceLifetime.queue, ^{});
  raceStream.stopReply(nil);
  dispatch_sync(raceLifetime.queue, ^{});
  assert(raceCode == 6);
  CFRelease(sample); CFRelease(format); CFRelease(buffer);
  puts("PASS user-stopped stream: error detection, exit code upgrade, stopped-frame race");
}

@interface TestExcludedWindow : NSObject <ExcludedWindowIdentity>
@property(nonatomic, readonly) CGWindowID windowID;
- (instancetype)initWithWindowID:(CGWindowID)windowID;
@end
@implementation TestExcludedWindow
- (instancetype)initWithWindowID:(CGWindowID)windowID {
  if ((self = [super init])) _windowID = windowID;
  return self;
}
@end

static void testCaptureModeParsing(void) {
  BOOL configured = NO, separateCursor = NO, onRequest = NO;

  const char *legacyArgs[] = {"macos-capture", "1"};
  assert(parseCaptureMode(2, legacyArgs, &configured, &separateCursor, &onRequest));
  assert(!configured && !separateCursor && !onRequest);

  const char *legacyExcludedArgs[] = {"macos-capture", "1", "101,202"};
  assert(parseCaptureMode(3, legacyExcludedArgs, &configured, &separateCursor, &onRequest));
  assert(!configured && !separateCursor && !onRequest);

  const char *videoArgs[] = {"macos-capture", "1", "video", "60", "0.9", "3840", "3000000"};
  assert(parseCaptureMode(7, videoArgs, &configured, &separateCursor, &onRequest));
  assert(configured && !separateCursor && !onRequest);

  const char *videoDemandArgs[] = {
    "macos-capture", "1", "video-demand", "60", "0.9", "3840", "3000000", "101,202"
  };
  assert(parseCaptureMode(8, videoDemandArgs, &configured, &separateCursor, &onRequest));
  assert(configured && !separateCursor && onRequest);

  const char *overlayArgs[] = {"macos-capture", "1", "cursor-overlay", "30", "0.8", "2560", "1500000"};
  assert(parseCaptureMode(7, overlayArgs, &configured, &separateCursor, &onRequest));
  assert(configured && separateCursor && !onRequest);

  const char *overlayDemandArgs[] = {
    "macos-capture", "1", "cursor-overlay-demand", "60", "0.9", "3840", "3000000", "101"
  };
  assert(parseCaptureMode(8, overlayDemandArgs, &configured, &separateCursor, &onRequest));
  assert(configured && separateCursor && onRequest);

  const char *badModeArgs[] = {"macos-capture", "1", "unknown", "60", "0.9", "3840", "3000000"};
  assert(!parseCaptureMode(7, badModeArgs, &configured, &separateCursor, &onRequest));

  const char *badArityArgs[] = {"macos-capture", "1", "video", "60"};
  assert(!parseCaptureMode(4, badArityArgs, &configured, &separateCursor, &onRequest));

  const char *videoWindowArgs[] = {
    "macos-capture", "1", "video-demand", "60", "0.9", "3840", "3000000", "window:4242"
  };
  assert(captureHelperMain(8, videoWindowArgs) == 2);

  puts("PASS capture mode parsing: video/video-demand preserve quality with baked cursor, reject window-only");
}

static void testExcludedWindowSelection(void) {
  NSArray<NSNumber *> *expectedParsed = @[@101, @202];
  assert([parseExcludedWindowIDs(@"101,202,101") isEqualToArray:expectedParsed]);
  assert(parseExcludedWindowIDs(@"0") == nil);
  assert(parseExcludedWindowIDs(@"101,") == nil);
  assert(parseExcludedWindowIDs(@"-1") == nil);
  assert(parseExcludedWindowIDs(@"abc") == nil);
  assert(parseExcludedWindowIDs(@"4294967296") == nil);

  CGRect primary = CGRectMake(0, 0, 1440, 900);
  CGRect secondary = CGRectMake(1440, 0, 1920, 1080);
  TestExcludedWindow *overlay = [[TestExcludedWindow alloc] initWithWindowID:100];
  TestExcludedWindow *maskPrimary = [[TestExcludedWindow alloc] initWithWindowID:201];
  TestExcludedWindow *maskSecondary = [[TestExcludedWindow alloc] initWithWindowID:202];

  NSArray<NSNumber *> *overlayAndPrimary = @[@100, @201];
  NSArray<NSNumber *> *bothMasks = @[@201, @202];
  NSArray *overlayAndPrimaryWindows = @[overlay, maskPrimary];

  NSMutableArray *matched = [NSMutableArray array];
  BOOL allMatched = selectExcludedWindows(
    overlayAndPrimary,
    overlayAndPrimaryWindows,
    primary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      return NO;
    },
    matched
  );
  assert(allMatched && matched.count == 2);

  matched = [NSMutableArray array];
  BOOL missingSameDisplay = selectExcludedWindows(
    overlayAndPrimary,
    @[overlay],
    primary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      if (wid == 201) {
        *boundsOut = primary;
        *onScreenOut = YES;
        return YES;
      }
      return NO;
    },
    matched
  );
  assert(!missingSameDisplay);

  matched = [NSMutableArray array];
  BOOL missingHiddenWindow = selectExcludedWindows(
    overlayAndPrimary,
    @[overlay],
    primary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      if (wid == 201) {
        *boundsOut = secondary;
        *onScreenOut = NO;
        return YES;
      }
      return NO;
    },
    matched
  );
  assert(!missingHiddenWindow);

  matched = [NSMutableArray array];
  BOOL missingTargetDisplayMask = selectExcludedWindows(
    bothMasks,
    @[maskPrimary],
    secondary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      if (wid == 202) {
        *boundsOut = secondary;
        *onScreenOut = YES;
        return YES;
      }
      return NO;
    },
    matched
  );
  assert(!missingTargetDisplayMask);

  matched = [NSMutableArray array];
  BOOL offDisplayOmitted = selectExcludedWindows(
    bothMasks,
    @[maskSecondary],
    secondary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      if (wid == 201) {
        *boundsOut = primary;
        *onScreenOut = YES;
        return YES;
      }
      return NO;
    },
    matched
  );
  assert(offDisplayOmitted && matched.count == 1 && [(TestExcludedWindow *)matched[0] windowID] == 202);

  matched = [NSMutableArray array];
  BOOL emptyDisplayBounds = selectExcludedWindows(
    bothMasks,
    @[maskSecondary],
    CGRectZero,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      if (wid == 201) {
        *boundsOut = primary;
        *onScreenOut = YES;
        return YES;
      }
      return NO;
    },
    matched
  );
  assert(!emptyDisplayBounds);

  matched = [NSMutableArray array];
  BOOL unknownTarget = selectExcludedWindows(
    @[@999],
    @[],
    primary,
    ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
      return NO;
    },
    matched
  );
  assert(!unknownTarget);

  puts("PASS excluded window selection: all matched, same-display/offscreen fail-closed, cross-display disjoint allowed");
}

static void testWindowPhotoProtocol(void) {
  uint64_t reqId = 0;
  CGWindowID windowId = 0;
  assert(parseWindowPhotoCommand(" 1 4242", &reqId, &windowId) && reqId == 1 && windowId == 4242);
  assert(parseWindowPhotoCommand(" 9999999999999999 4294967295", &reqId, &windowId) &&
         reqId == 9999999999999999ULL && windowId == UINT32_MAX);
  assert(!parseWindowPhotoCommand("", &reqId, &windowId));
  assert(!parseWindowPhotoCommand("1 4242", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 0 4242", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 1 0", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 1 4294967296", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 12345678901234567 4242", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 1 4242 extra", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" -1 4242", &reqId, &windowId));
  assert(!parseWindowPhotoCommand(" 1 -5", &reqId, &windowId));

  NSData *okReply = formatWindowPhotoReply(7, [NSData dataWithBytes:"abc" length:3]);
  NSString *okText = [[NSString alloc] initWithData:okReply encoding:NSUTF8StringEncoding];
  assert([okText isEqualToString:@"{\"photo\":7,\"jpeg\":\"YWJj\"}\n"]);

  NSData *nilReply = formatWindowPhotoReply(8, nil);
  NSString *nilText = [[NSString alloc] initWithData:nilReply encoding:NSUTF8StringEncoding];
  assert([nilText isEqualToString:@"{\"photo\":8,\"jpeg\":null}\n"]);

  puts("PASS window photo protocol: strict command parsing and tagged JSON replies");
}

static NSCursor *testCursor(uint8_t shade, NSPoint hotSpot) {
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc] initWithBitmapDataPlanes:NULL pixelsWide:16 pixelsHigh:16
    bitsPerSample:8 samplesPerPixel:4 hasAlpha:YES isPlanar:NO colorSpaceName:NSDeviceRGBColorSpace
    bytesPerRow:64 bitsPerPixel:32];
  memset(rep.bitmapData, shade, 64 * 16);
  NSImage *image = [[NSImage alloc] initWithSize:NSMakeSize(16, 16)];
  [image addRepresentation:rep];
  return [[NSCursor alloc] initWithImage:image hotSpot:hotSpot];
}
static void testCursorImageCache(void) {
  CursorImageCache *cache = [CursorImageCache new];
  NSString *png = nil, *shape = nil, *first = nil;
  NSCursor *cursors[] = {
    testCursor(0x80, NSZeroPoint), testCursor(0x80, NSZeroPoint), // a new object, same image
    testCursor(0x40, NSZeroPoint), testCursor(0x40, NSMakePoint(3, 3))
  };
  NSUInteger expected[] = {1, 1, 2, 3};
  for (int i = 0; i < 4; i++) {
    CGImageRef image = [cursors[i].image CGImageForProposedRect:NULL context:nil hints:nil];
    assert(image && [cache resolveImage:image cursor:cursors[i] png:&png shape:&shape]);
    assert(png.length > 0 && shape.length > 0 && cache.encodes == expected[i]);
    if (i == 0) first = png;
    if (i == 1) assert(png == first); // reused, not re-encoded
  }
  puts("PASS cursor image cache: position-only reads reuse PNG; bitmap or hotspot changes re-encode");
}

// Regression for the SkyLight first-call deadlock: on some macOS 13 systems
// (seen on dual-GPU MacBookPro14,3) the first display API call in a process
// can hang forever inside SkyLight's initDisplayState() — CGDisplayIsOnline()
// resolves to SLSDisplayStatusQuery, which deadlocks on an internal lock.
// main() warms up with CGMainDisplayID() first to avoid it. The deadlock is
// per-process initialization state, so the check must run in a fresh child.
static void testFirstDisplayQueryDoesNotHang(const char *self) {
  pid_t pid = 0;
  const char *args[] = {self, "--display-probe", NULL};
  // Keep spawn out of assert(): under NDEBUG the assert would drop the call
  // entirely, leaving pid == 0 and kill(0, ...) would signal the whole
  // process group instead of just the child.
  int spawnErr = posix_spawn(&pid, self, NULL, NULL, (char *const *)args, environ);
  if (spawnErr != 0 || pid <= 0) {
    fprintf(stderr, "FAIL first display query: spawn failed (%d)\n", spawnErr);
    exit(1);
  }
  // Event-driven bounded wait for the child's exit (kqueue NOTE_EXIT); no
  // fixed sleeps. The 5s budget is only consumed when the display query
  // hangs, which is exactly the failure this test exists to catch. All exit
  // orderings are covered: probe exiting before the registration below is
  // refused with ESRCH on Darwin and reaped as the healthy fast path; a
  // probe exiting after registration queues NOTE_EXIT immediately; only a
  // probe that never exits reaches the budget timeout.
  int status = 0;
  int kq = kqueue();
  if (kq < 0) {
    fprintf(stderr, "FAIL first display query: kqueue create failed (%d)\n", errno);
    if (pid > 0) kill(pid, SIGKILL);
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    exit(1);
  }
  struct kevent change;
  EV_SET(&change, pid, EVFILT_PROC, EV_ADD, NOTE_EXIT, 0, NULL);
  if (kevent(kq, &change, 1, NULL, 0, NULL) == 0) {
    struct timespec budget = {5, 0};
    struct kevent event;
    int ready;
    do { // an EINTR retry may only relax the bound marginally; fine for a test.
      ready = kevent(kq, NULL, 0, &event, 1, &budget);
    } while (ready < 0 && errno == EINTR);
    close(kq);
    if (ready == 0) { // timeout: the display query hung.
      if (pid > 0) kill(pid, SIGKILL);
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
      fprintf(stderr, "FAIL first display query: fresh process hung\n");
      exit(1);
    }
    if (ready < 0) {
      int saved = errno;
      if (pid > 0) kill(pid, SIGKILL);
      while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
      fprintf(stderr, "FAIL first display query: kevent wait failed (%d)\n", saved);
      exit(1);
    }
  } else if (errno == ESRCH) {
    // Darwin refuses EVFILT_PROC registration once the probe has already
    // exited (even before it is reaped), so ESRCH means the healthy fast
    // path won the race; fall through to reap and verify the exit status.
    close(kq);
  } else {
    int saved = errno;
    close(kq);
    if (pid > 0) kill(pid, SIGKILL);
    while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
    fprintf(stderr, "FAIL first display query: kqueue setup failed (%d)\n", saved);
    exit(1);
  }
  pid_t reaped;
  do { // reap; unlike assert, these checks also hold in NDEBUG builds.
    reaped = waitpid(pid, &status, 0);
  } while (reaped < 0 && errno == EINTR);
  if (reaped != pid) {
    fprintf(stderr, "FAIL first display query: probe reap failed (%d)\n", errno);
    exit(1);
  }
  // Contract: a bogus display id must make the production display-validation
  // path fail promptly and never report success. The concrete failure code
  // is a function of the runtime (2 = argument/display-id rejection at
  // macos-capture.m:321/335, 3 = TCC denied at :322, 4 = display-stream
  // symbols absent at :332, 5 = stream creation failure at :500), so the
  // assertion requires prompt nonzero completion, not a specific status,
  // and reports the observed status for diagnostics. The probe argv is the
  // documented two-argument invocation form (accepted at :300), so a
  // healthy run necessarily traverses the display validation.
  if (WIFEXITED(status) && WEXITSTATUS(status) != 0) {
    printf("PASS first display query: fresh process exits promptly (no SkyLight hang), status %d\n", WEXITSTATUS(status));
    return;
  }
  if (WIFSIGNALED(status))
    fprintf(stderr, "FAIL first display query: probe died by signal %d\n", WTERMSIG(status));
  else if (WIFEXITED(status))
    fprintf(stderr, "FAIL first display query: probe reported success for an unknown display id (status 0)\n");
  else
    fprintf(stderr, "FAIL first display query: unexpected probe status %d\n", status);
  exit(1);
}

int main(int argc, const char *argv[]) {
  if (argc == 2 && strcmp(argv[1], "--display-probe") == 0) {
    // Unknown display id: the production display-validation path must fail
    // promptly through this documented two-argument invocation without
    // hanging, exactly as a failed connection attempt does. Which failure
    // code occurs (2-5) depends on the runtime; the parent asserts prompt
    // nonzero completion and reports the observed status.
    const char *probe[] = {"macos-capture", "123456789", NULL};
    return captureHelperMain(2, probe);
  }
  testFirstDisplayQueryDoesNotHang(argv[0]);
  @autoreleasepool {
    testCaptureLifetime();
    testFrameVersions();
    testCaptureModeParsing();
    testExcludedWindowSelection();
    testWindowPhotoProtocol();
    if (@available(macOS 12.3, *)) {
      testFilteredCaptureTransitions();
      testUserStoppedStreamHandling();
    }
    testCursorImageCache();
    testHand = [[NSCursor alloc] initWithImage:[[NSImage alloc] initWithSize:NSMakeSize(16, 16)]
                                     hotSpot:NSZeroPoint];
    assert(testHand);
    SEL selectors[] = {
      @selector(arrowCursor), @selector(IBeamCursor), @selector(pointingHandCursor),
      @selector(crosshairCursor), @selector(openHandCursor), @selector(closedHandCursor),
      @selector(resizeLeftRightCursor), @selector(resizeUpDownCursor),
      @selector(operationNotAllowedCursor), @selector(dragCopyCursor),
      @selector(dragLinkCursor), @selector(IBeamCursorForVerticalLayout)
    };
    const size_t count = sizeof(selectors) / sizeof(selectors[0]);
    IMP original[sizeof(selectors) / sizeof(selectors[0])];
    for (size_t i = 0; i < count; i++) {
      Method method = class_getClassMethod(NSCursor.class, selectors[i]);
      original[i] = method_getImplementation(method);
    }
    @try {
      // A missing entry must neither abort capture nor shift later mappings.
      for (size_t i = 0; i < count; i++) {
        method_setImplementation(class_getClassMethod(NSCursor.class, selectors[i]), (IMP)unavailableCursor);
      }
      method_setImplementation(class_getClassMethod(NSCursor.class, selectors[2]), (IMP)availableHand);
      assert([standardCursorShape(testHand) isEqualToString:@"pointer"]);
      assert([standardCursorShape(nil) isEqualToString:@"default"]);
      for (size_t i = 0; i < count; i++) {
        method_setImplementation(class_getClassMethod(NSCursor.class, selectors[i]), (IMP)unavailableCursor);
      }
      assert([standardCursorShape(testHand) isEqualToString:@"default"]);
    } @catch (NSException *exception) {
      fprintf(stderr, "FAIL cursor recognition: %s\n", exception.name.UTF8String);
      return 1;
    } @finally {
      for (size_t i = 0; i < count; i++) {
        method_setImplementation(class_getClassMethod(NSCursor.class, selectors[i]), original[i]);
      }
    }
    puts("PASS cursor recognition: unavailable candidate, stable mapping, nil input, fallback");
  }
  return 0;
}
