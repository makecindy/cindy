// Native macOS ScreenCaptureKit + VideoToolbox hardware H.264 capture helper
// for Cindy Remote Daemon (`cindy-remote-media` H264Command video source).
//
// Incorporates PR #15027 production macOS optimizations directly on the native path:
//   1. Stationary-frame skip: ignores SCFrameStatusIdle & empty SCStreamFrameInfoDirtyRects
//      so unchanged screens never trigger redundant VideoToolbox hardware encodes.
//   2. Post-unlock settle (~750ms) + bounded retry backoff on SCShareableContent / SCStream
//      transient `code=5` errors during macOS login/unlock transitions.
//   3. Independent cached cursor overlay (PNG + hotspot + standard CSS shape) pushed via
//      the same stdout binary stream (`kFlagCursorJson = 0x02`) into `peer.rs` `latest_cursor`.
//   4. Upstream capture pause/resume on `viewer-hidden` (`'p'` pauses encoding & cursor poll;
//      `'r'` resumes and forces an immediate SPS/PPS + IDR keyframe).
//
// Wire format on stdout (big-endian, matching native-media/src/encoder.rs H264StreamFramer):
//   [u32 payload_len][u8 flags][u32 duration_ms][payload]
//   flags:
//     0x01 (kFlagKeyframe)   -> H.264 IDR keyframe (with prepended SPS/PPS)
//     0x02 (kFlagCursorJson) -> UTF-8 JSON RemoteDesktopCursor (or "null")
//
// Control on stdin:
//   'k' -> force an immediate IDR keyframe (SPS/PPS + IDR) on next encoded frame.
//   'p' -> pause capture encoding & cursor polling (`viewer-hidden = true`).
//   'r' -> resume capture encoding & cursor polling + force immediate IDR keyframe.
//   EOF -> gracefully stop SCStream + VTCompressionSession and exit 0.
//
// Usage:
//   cindy-macos-h264-capture --self-test
//   cindy-macos-h264-capture <displayId> <fps> <bitrateBps> <maxEdge> [excludedWindowIds]
//                            [--cursor-overlay] [--post-unlock-delay-ms <ms>]

#import <Foundation/Foundation.h>
#import <AppKit/AppKit.h>
#import <CoreGraphics/CoreGraphics.h>
#import <CoreImage/CoreImage.h>
#import <CoreMedia/CoreMedia.h>
#import <CoreVideo/CoreVideo.h>
#import <AudioToolbox/AudioToolbox.h>
#import <ImageIO/ImageIO.h>
#import <IOKit/pwr_mgt/IOPMLib.h>
#import <ScreenCaptureKit/ScreenCaptureKit.h>
#import <VideoToolbox/VideoToolbox.h>
#import <arpa/inet.h>
#import <dlfcn.h>
#import <errno.h>
#import <signal.h>
#import <stdatomic.h>
#import <stdint.h>
#import <unistd.h>
#import "H264DisplayPower.h"
#import "H264StreamLifetime.h"

static const uint8_t kAnnexBStartCode[4] = {0x00, 0x00, 0x00, 0x01};
static const uint8_t kFlagKeyframe = 0x01;
static const uint8_t kFlagCursorJson = 0x02;
static const uint8_t kFlagHardwareUHD = 0x04;
static const uint8_t kFlagAudioPcm = 0x08;
static const uint8_t kFlagPreview = 0x10;
static const uintptr_t kForcedKeyframe = 1;
static const unsigned kMaxFrameRetries = 3;

static const int32_t kInfiniteKeyFrameInterval = 10000000;

static const int kContentMaxAttempts = 4;
static const int64_t kContentRetryDelayNs = 300 * NSEC_PER_MSEC;
static const int kStreamMaxRestarts = 3;
static const int64_t kStreamRestartDelayNs = 350 * NSEC_PER_MSEC;
static const int64_t kFirstFrameTimeoutNs = 2 * NSEC_PER_SEC;
static const int kExitUserStopped = 6;

typedef void (^H264PacketCallback)(NSData *annexB, uint8_t flags, uint32_t durationMs);

static NSData *encodeSnapshot(CVPixelBufferRef pixels) {
  CIImage *image = [CIImage imageWithCVPixelBuffer:pixels];
  CGFloat edge = MAX(image.extent.size.width, image.extent.size.height);
  if (edge > 960) image = [image imageByApplyingTransform:CGAffineTransformMakeScale(960 / edge, 960 / edge)];
  CIContext *context = [CIContext contextWithOptions:nil];
  CGColorSpaceRef color = CGColorSpaceCreateWithName(kCGColorSpaceSRGB);
  NSData *jpeg = nil;
  for (NSNumber *quality in @[@0.55, @0.35, @0.15]) {
    jpeg = [context JPEGRepresentationOfImage:image colorSpace:color
      options:@{(__bridge NSString *)kCGImageDestinationLossyCompressionQuality: quality}];
    if (jpeg.length && jpeg.length <= 180000) break;
  }
  CGColorSpaceRelease(color);
  return jpeg.length <= 180000 ? jpeg : nil;
}

static BOOL writeFramedPacket(int fd, NSData *payload, uint8_t flags, uint32_t durationMs) {
  if (!payload || payload.length == 0 || payload.length > 8 * 1024 * 1024) return NO;
  uint8_t header[9];
  uint32_t lenBe = htonl((uint32_t)payload.length);
  uint32_t durBe = htonl(durationMs > 0 ? durationMs : 33);
  memcpy(header, &lenBe, 4);
  header[4] = flags;
  memcpy(header + 5, &durBe, 4);

  const uint8_t *parts[2] = {header, payload.bytes};
  size_t lens[2] = {sizeof(header), payload.length};
  for (int i = 0; i < 2; i++) {
    const uint8_t *p = parts[i];
    size_t rem = lens[i];
    while (rem > 0) {
      ssize_t written = write(fd, p, rem);
      if (written < 0) {
        if (errno == EINTR) continue;
        return NO;
      }
      if (written == 0) return NO;
      p += written;
      rem -= (size_t)written;
    }
  }
  return YES;
}

static BOOL dirtyRectArrayHasChanges(NSArray *dirtyRects) {
  if (!dirtyRects) return YES; // Unknown dirty region -> encode conservatively.
  if (dirtyRects.count == 0) return NO;
  for (id item in dirtyRects) {
    if (![item isKindOfClass:[NSDictionary class]]) return YES;
    CGRect rect = CGRectZero;
    if (!CGRectMakeWithDictionaryRepresentation((__bridge CFDictionaryRef)item, &rect)) {
      return YES;
    }
    if (!CGRectIsEmpty(rect)) return YES;
  }
  return NO;
}

// ─── VideoToolbox Hardware H.264 Encoder ──────────────────────────────────────

typedef NS_ENUM(NSInteger, CindyH264Profile) {
  CindyH264ProfileBaseline = 0,
  CindyH264ProfileConstrainedHigh = 1,
  CindyH264ProfileHigh = 2,
};

@interface CindyVTH264Encoder : NSObject
@property(nonatomic, assign, readonly) int32_t width;
@property(nonatomic, assign, readonly) int32_t height;
@property(nonatomic, assign, readonly) int32_t fps;
@property(nonatomic, assign, readonly) int32_t bitrateBps;
@property(nonatomic, assign, readonly) BOOL lowLatency;
@property(nonatomic, assign, readonly) BOOL hardware;
@property(nonatomic, assign, readonly) CindyH264Profile activeProfile;
@property(nonatomic, assign, readonly) BOOL highProfile;
- (nullable instancetype)initWithWidth:(int32_t)width
                                height:(int32_t)height
                                   fps:(int32_t)fps
                            bitrateBps:(int32_t)bitrateBps
                               profile:(CindyH264Profile)profile
                              callback:(H264PacketCallback)callback;
- (void)applyBitrate:(int32_t)bitrate fps:(int32_t)fps;
- (void)requestKeyframe;
- (BOOL)hasPendingKeyframe;
@property(nonatomic, readonly) uintptr_t submission;
@property(atomic, copy) void (^onFrameDropped)(uintptr_t);
- (BOOL)encodePixelBuffer:(CVPixelBufferRef)pixelBuffer pts:(CMTime)pts duration:(CMTime)duration;
- (void)flushAndInvalidate;
@end

static BOOL isSampleKeyframe(CMSampleBufferRef sampleBuffer) {
  CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
  if (!attachments || CFArrayGetCount(attachments) == 0) return YES;
  CFDictionaryRef dict = CFArrayGetValueAtIndex(attachments, 0);
  if (!dict) return YES;
  CFBooleanRef notSync = CFDictionaryGetValue(dict, kCMSampleAttachmentKey_NotSync);
  return (notSync == NULL || !CFBooleanGetValue(notSync));
}

static NSData *extractAnnexBFromSampleBuffer(CMSampleBufferRef sampleBuffer, BOOL keyframe) {
  NSMutableData *out = [NSMutableData data];

  if (keyframe) {
    CMFormatDescriptionRef format = CMSampleBufferGetFormatDescription(sampleBuffer);
    if (format) {
      size_t paramCount = 0;
      OSStatus countStatus = CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
          format, 0, NULL, NULL, &paramCount, NULL);
      if (countStatus == noErr) {
        for (size_t i = 0; i < paramCount; i++) {
          const uint8_t *psPtr = NULL;
          size_t psLen = 0;
          if (CMVideoFormatDescriptionGetH264ParameterSetAtIndex(
                  format, i, &psPtr, &psLen, NULL, NULL) == noErr &&
              psPtr != NULL && psLen > 0) {
            [out appendBytes:kAnnexBStartCode length:4];
            [out appendBytes:psPtr length:psLen];
          }
        }
      }
    }
  }

  CMBlockBufferRef blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer);
  if (!blockBuffer) return nil;

  size_t lengthAtOffset = 0;
  size_t totalLength = 0;
  char *dataPtr = NULL;
  if (CMBlockBufferGetDataPointer(blockBuffer, 0, &lengthAtOffset, &totalLength, &dataPtr) !=
          kCMBlockBufferNoErr ||
      totalLength == 0) {
    return nil;
  }

  NSMutableData *contiguousCopy = nil;
  const uint8_t *bytes = (const uint8_t *)dataPtr;
  if (!dataPtr || lengthAtOffset < totalLength) {
    contiguousCopy = [NSMutableData dataWithLength:totalLength];
    if (CMBlockBufferCopyDataBytes(blockBuffer, 0, totalLength, contiguousCopy.mutableBytes) !=
        kCMBlockBufferNoErr) {
      return nil;
    }
    bytes = (const uint8_t *)contiguousCopy.bytes;
  }

  size_t offset = 0;
  while (offset + 4 <= totalLength) {
    uint32_t nalLenBe = 0;
    memcpy(&nalLenBe, bytes + offset, 4);
    uint32_t nalLen = ntohl(nalLenBe);
    offset += 4;
    if (nalLen == 0 || offset + nalLen > totalLength) break;
    [out appendBytes:kAnnexBStartCode length:4];
    [out appendBytes:bytes + offset length:nalLen];
    offset += nalLen;
  }

  return out.length > 0 ? out : nil;
}

static int32_t boundedVideoBitrate(int32_t edge, int32_t fps, int32_t bitrate) {
  int32_t limit = edge <= 2560 ? 20000000 : (fps > 30 ? 40000000 : 24000000);
  return MAX(250000, MIN(limit, bitrate));
}

static int32_t effectiveLowLatencyFPS(int64_t pixels, int32_t bitrate, int32_t fps) {
  fps = MAX(5, MIN(60, fps));
  return (fps > 30 && bitrate < pixels * 3 / 4) ? 30 : fps;
}

static BOOL isRecoverableEncodeStatus(OSStatus status) {
  return status == kVTInvalidSessionErr || status == kVTVideoEncoderMalfunctionErr;
}

@implementation CindyVTH264Encoder {
  VTCompressionSessionRef _session;
  H264PacketCallback _callback;
  atomic_bool _forceKeyframe;
  uint32_t _defaultDurationMs;
  double _durationRemainder;
  CMTime _lastPTS;
  BOOL _lowLatency;
  BOOL _hardware;
  CindyH264Profile _preferredProfile;
  CindyH264Profile _activeProfile;
}

static void vtOutputCallback(void *outputCallbackRefCon,
                             void *sourceFrameRefCon,
                             OSStatus status,
                             VTEncodeInfoFlags infoFlags,
                             CMSampleBufferRef sampleBuffer) {
  CindyVTH264Encoder *self = (__bridge CindyVTH264Encoder *)outputCallbackRefCon;
  if (!self || !self->_callback) return;
  if (status != noErr || (infoFlags & kVTEncodeInfo_FrameDropped) ||
      !sampleBuffer || !CMSampleBufferDataIsReady(sampleBuffer)) {
    if (((uintptr_t)sourceFrameRefCon & kForcedKeyframe) || status != noErr) [self requestKeyframe];
    [self reportDrop:(uintptr_t)sourceFrameRefCon];
    return;
  }

  BOOL keyframe = isSampleKeyframe(sampleBuffer);
  NSData *annexB = extractAnnexBFromSampleBuffer(sampleBuffer, keyframe);
  if (annexB.length == 0) {
    [self requestKeyframe];
    [self reportDrop:(uintptr_t)sourceFrameRefCon];
    return;
  }

  CMTime dur = CMSampleBufferGetDuration(sampleBuffer);
  uint32_t durMs = self->_defaultDurationMs;
  if (CMTIME_IS_VALID(dur) && !CMTIME_IS_INDEFINITE(dur) && dur.timescale > 0) {
    double secs = CMTimeGetSeconds(dur);
    if (secs > 0.001 && secs < 1.0) {
      double ms = secs * 1000.0 + self->_durationRemainder;
      durMs = (uint32_t)llround(ms);
      self->_durationRemainder = ms - durMs;
    }
  }
  uint8_t flags = keyframe ? kFlagKeyframe : 0;
  if (self->_hardware && MAX(self->_width, self->_height) == 3840 && MIN(self->_width, self->_height) == 2160) {
    flags |= kFlagHardwareUHD;
  }
  self->_callback(annexB, flags, durMs);
}

- (BOOL)highProfile {
  return _activeProfile == CindyH264ProfileHigh;
}

- (nullable instancetype)initWithWidth:(int32_t)width
                                height:(int32_t)height
                                   fps:(int32_t)fps
                            bitrateBps:(int32_t)bitrateBps
                               profile:(CindyH264Profile)profile
                              callback:(H264PacketCallback)callback {
  if ((self = [super init])) {
    _width = (width & ~1);
    _height = (height & ~1);
    if (_width < 2 || _height < 2) return nil;
    fps = MAX(5, MIN(60, fps));
    bitrateBps = boundedVideoBitrate(MAX(_width, _height), fps, bitrateBps);
    _defaultDurationMs = 1000 / fps;
    _callback = [callback copy];
    _lastPTS = kCMTimeInvalid;
    _preferredProfile = profile;
    atomic_init(&_forceKeyframe, true);
    if ([self startSession:YES bitrate:bitrateBps fps:fps]) return self;
    if ([self startSession:NO bitrate:bitrateBps fps:fps]) return self;
  }
  return nil;
}

static void configureFrameRate(VTCompressionSessionRef session, int32_t fps) {
  VTSessionSetProperty(session, kVTCompressionPropertyKey_ExpectedFrameRate, (__bridge CFTypeRef)@(fps));
}

static BOOL configureBitrate(VTCompressionSessionRef session, int32_t bitrate) {
  if (VTSessionSetProperty(session, kVTCompressionPropertyKey_AverageBitRate,
                           (__bridge CFTypeRef)@(bitrate)) != noErr) return NO;
  NSArray *limits = @[@((int64_t)bitrate * 3 / 16), @(1.0)];
  VTSessionSetProperty(session, kVTCompressionPropertyKey_DataRateLimits, (__bridge CFArrayRef)limits);
  return YES;
}

- (BOOL)startSession:(BOOL)lowLatency bitrate:(int32_t)bitrate fps:(int32_t)fps {
  NSMutableDictionary *spec = [@{
    (__bridge NSString *)kVTVideoEncoderSpecification_EnableHardwareAcceleratedVideoEncoder: @YES
  } mutableCopy];
  BOOL requireHardware = lowLatency || MAX(_width, _height) > 2560;
  if (requireHardware) {
    spec[(__bridge NSString *)kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder] = @YES;
  }
  if (lowLatency) {
    if (@available(macOS 11.3, *)) {
      spec[(__bridge NSString *)kVTVideoEncoderSpecification_EnableLowLatencyRateControl] = @YES;
    } else {
      return NO;
    }
  }
  VTCompressionSessionRef session = NULL;
  OSStatus status = VTCompressionSessionCreate(
      kCFAllocatorDefault, _width, _height, kCMVideoCodecType_H264,
      (__bridge CFDictionaryRef)spec, NULL, NULL, vtOutputCallback, (__bridge void *)self, &session);
  if (status != noErr || !session) return NO;

  CFTypeRef hw = NULL;
  OSStatus query = VTSessionCopyProperty(session, kVTCompressionPropertyKey_UsingHardwareAcceleratedVideoEncoder,
                                         kCFAllocatorDefault, &hw);
  BOOL hardware = (hw && CFEqual(hw, kCFBooleanTrue)) || (requireHardware && query == kVTPropertyNotSupportedErr);
  if (hw) CFRelease(hw);
  VTSessionSetProperty(session, kVTCompressionPropertyKey_RealTime, kCFBooleanTrue);
  VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowTemporalCompression, kCFBooleanTrue);
  VTSessionSetProperty(session, kVTCompressionPropertyKey_AllowFrameReordering, kCFBooleanFalse);
  VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxFrameDelayCount, (__bridge CFTypeRef)@0);
  if (@available(macOS 11.0, *)) {
    VTSessionSetProperty(session, kVTCompressionPropertyKey_PrioritizeEncodingSpeedOverQuality, kCFBooleanTrue);
  }
  if (@available(macOS 12.0, *)) {
    if (lowLatency) VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxAllowedFrameQP,
                                          (__bridge CFTypeRef)@51);
  }
  VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameInterval,
                       (__bridge CFTypeRef)@(kInfiniteKeyFrameInterval));
  VTSessionSetProperty(session, kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration,
                       (__bridge CFTypeRef)@(kInfiniteKeyFrameInterval));
  configureFrameRate(session, fps);
  CindyH264Profile activeProfile = CindyH264ProfileBaseline;
  BOOL profileOk = NO;
  if (_preferredProfile == CindyH264ProfileHigh) {
    if (VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel,
                             kVTProfileLevel_H264_High_AutoLevel) == noErr) {
      activeProfile = CindyH264ProfileHigh;
      profileOk = YES;
    }
  } else if (_preferredProfile == CindyH264ProfileConstrainedHigh) {
    if (@available(macOS 12.0, *)) {
      if (VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel,
                               kVTProfileLevel_H264_ConstrainedHigh_AutoLevel) == noErr) {
        activeProfile = CindyH264ProfileConstrainedHigh;
        profileOk = YES;
      }
    }
  }
  if (!profileOk) {
    profileOk = VTSessionSetProperty(session, kVTCompressionPropertyKey_ProfileLevel,
                                     kVTProfileLevel_H264_Baseline_AutoLevel) == noErr;
    activeProfile = CindyH264ProfileBaseline;
  }
  if ((requireHardware && !hardware) || !profileOk ||
      !configureBitrate(session, bitrate) || VTCompressionSessionPrepareToEncodeFrames(session) != noErr) {
    VTCompressionSessionInvalidate(session);
    CFRelease(session);
    return NO;
  }
  [self flushAndInvalidate];
  _session = session;
  _fps = fps;
  _bitrateBps = bitrate;
  _hardware = hardware;
  _lowLatency = lowLatency;
  _activeProfile = activeProfile;
  [self requestKeyframe];
  return YES;
}

- (void)applyBitrate:(int32_t)bitrate fps:(int32_t)fps {
  if (!_session) return;
  fps = MAX(5, MIN(60, fps));
  bitrate = boundedVideoBitrate(MAX(_width, _height), fps, bitrate);
  if (fps != _fps) {
    _fps = fps;
    configureFrameRate(_session, fps);
  }
  if (bitrate != _bitrateBps && configureBitrate(_session, bitrate)) _bitrateBps = bitrate;
}

- (void)requestKeyframe {
  atomic_store(&_forceKeyframe, true);
}

- (BOOL)hasPendingKeyframe {
  return atomic_load(&_forceKeyframe);
}

- (void)reportDrop:(uintptr_t)submission {
  void (^notify)(uintptr_t) = self.onFrameDropped;
  if (notify) notify(submission);
}

- (BOOL)encodePixelBuffer:(CVPixelBufferRef)pixelBuffer pts:(CMTime)pts duration:(CMTime)duration {
  if (!_session || !pixelBuffer) return NO;
  NSDictionary *props = nil;
  if (atomic_exchange(&_forceKeyframe, false)) {
    props = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
  }
  if (!CMTIME_IS_NUMERIC(pts)) pts = CMClockGetTime(CMClockGetHostTimeClock());
  if (CMTIME_IS_NUMERIC(_lastPTS) && CMTimeCompare(pts, _lastPTS) <= 0) {
    pts = CMTimeAdd(_lastPTS, CMTimeMake(1, 90000));
  }
  _submission = ((_submission & ~kForcedKeyframe) + 2) | (props ? kForcedKeyframe : 0);
  OSStatus status = VTCompressionSessionEncodeFrame(
      _session, pixelBuffer, pts, duration, (__bridge CFDictionaryRef)props,
      (void *)_submission, NULL);
  if (isRecoverableEncodeStatus(status) &&
      ([self startSession:_lowLatency bitrate:_bitrateBps fps:_fps] ||
       (_lowLatency && [self startSession:NO bitrate:_bitrateBps fps:_fps]))) {
    NSDictionary *retryProps = @{(__bridge NSString *)kVTEncodeFrameOptionKey_ForceKeyFrame: @YES};
    atomic_store(&_forceKeyframe, false);
    _submission = ((_submission & ~kForcedKeyframe) + 2) | kForcedKeyframe;
    status = VTCompressionSessionEncodeFrame(
        _session, pixelBuffer, pts, duration, (__bridge CFDictionaryRef)retryProps,
        (void *)_submission, NULL);
  }
  if (status == noErr) _lastPTS = pts;
  else {
    [self requestKeyframe];
    [self reportDrop:_submission];
  }
  return status == noErr;
}

- (void)flushAndInvalidate {
  if (_session) {
    VTCompressionSessionCompleteFrames(_session, kCMTimeInvalid);
    VTCompressionSessionInvalidate(_session);
    CFRelease(_session);
    _session = NULL;
  }
}

- (void)dealloc {
  [self flushAndInvalidate];
}
@end

// ─── Cached Cursor PNG + Shape Overlay (aligned with PR #15027) ───────────────

@interface CindyCursorCacheEntry : NSObject
@property(nonatomic, copy) NSString *pngBase64;
@property(nonatomic, copy) NSString *shape;
@property(nonatomic, assign) double width;
@property(nonatomic, assign) double height;
@end
@implementation CindyCursorCacheEntry
@end

@interface CindyCursorImageCache : NSObject
@property(nonatomic, assign, readonly) NSUInteger encodeCount;
- (nullable CindyCursorCacheEntry *)entryForImageData:(NSData *)tiffData
                                                image:(nullable NSImage *)image
                                                 size:(NSSize)size
                                              hotSpot:(NSPoint)hotSpot
                                                shape:(NSString *)shape;
@end

@implementation CindyCursorImageCache {
  NSMutableDictionary<NSString *, CindyCursorCacheEntry *> *_entries;
  NSMutableArray<NSString *> *_order;
  NSUInteger _encodeCount;
}
- (instancetype)init {
  if ((self = [super init])) {
    _entries = [NSMutableDictionary dictionary];
    _order = [NSMutableArray array];
  }
  return self;
}
- (NSUInteger)encodeCount {
  return _encodeCount;
}
- (nullable CindyCursorCacheEntry *)entryForImageData:(NSData *)tiffData
                                                image:(nullable NSImage *)image
                                                 size:(NSSize)size
                                              hotSpot:(NSPoint)hotSpot
                                                shape:(NSString *)shape {
  if (!tiffData || tiffData.length == 0 || size.width <= 0 || size.height <= 0) return nil;
  // Fast FNV-1a 64-bit hash + length + geometry key to avoid re-encoding PNGs on stationary cursors.
  uint64_t h = 1469598103934665603ULL;
  const uint8_t *bytes = tiffData.bytes;
  for (NSUInteger i = 0; i < tiffData.length; i++) {
    h ^= bytes[i];
    h *= 1099511628211ULL;
  }
  NSString *key = [NSString stringWithFormat:@"%.1fx%.1f:%.1f,%.1f:%lu:%llx",
      size.width, size.height, hotSpot.x, hotSpot.y, (unsigned long)tiffData.length, h];
  CindyCursorCacheEntry *cached = _entries[key];
  if (cached) return cached;

  NSBitmapImageRep *rep = [NSBitmapImageRep imageRepWithData:tiffData];
  if (!rep && image) {
    CGImageRef cg = [image CGImageForProposedRect:NULL context:nil hints:nil];
    if (cg) rep = [[NSBitmapImageRep alloc] initWithCGImage:cg];
  }
  if (!rep) return nil;
  NSData *png = [rep representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
  if (!png || png.length == 0 || png.length > 48 * 1024) return nil;

  NSString *b64 = [png base64EncodedStringWithOptions:0];
  if (!b64 || b64.length > 65536) return nil;

  _encodeCount += 1;
  CindyCursorCacheEntry *entry = [CindyCursorCacheEntry new];
  entry.pngBase64 = b64;
  entry.shape = shape ?: @"default";
  entry.width = MIN(256.0, MAX(1.0, size.width));
  entry.height = MIN(256.0, MAX(1.0, size.height));

  if (_order.count >= 32) {
    NSString *oldest = _order.firstObject;
    if (oldest) {
      [_entries removeObjectForKey:oldest];
      [_order removeObjectAtIndex:0];
    }
  }
  _entries[key] = entry;
  [_order addObject:key];
  return entry;
}
@end

static NSString *standardCursorShape(NSCursor *cursor) {
  if (!cursor) return @"default";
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
  for (NSUInteger i = 0; i < sizeof(cursors) / sizeof(cursors[0]); i++) {
    NSCursor *cand = cursors[i];
    if (cand && [cursor isEqual:cand]) return shapes[i];
  }
  return @"default";
}

static NSDictionary *readCursorForBounds(CGRect bounds, CindyCursorImageCache *cache) {
  if (CGRectIsEmpty(bounds)) return nil;
  typedef boolean_t (*CursorVisibleFn)(void);
  CursorVisibleFn isVisibleFn = (CursorVisibleFn)dlsym(RTLD_DEFAULT, "CGCursorIsVisible");
  BOOL visible = isVisibleFn ? (isVisibleFn() != 0) : YES;
  NSCursor *cursor = [NSCursor currentSystemCursor];
  if (!cursor || !cursor.image) return nil;

  CGEventRef ev = CGEventCreate(NULL);
  CGPoint loc = ev ? CGEventGetLocation(ev) : CGPointZero;
  if (ev) CFRelease(ev);

  if (!CGRectContainsPoint(bounds, loc)) {
    visible = NO;
  }
  double nx = (loc.x - bounds.origin.x) / MAX(1.0, bounds.size.width);
  double ny = (loc.y - bounds.origin.y) / MAX(1.0, bounds.size.height);
  nx = MIN(1.0, MAX(0.0, nx));
  ny = MIN(1.0, MAX(0.0, ny));

  NSData *tiff = cursor.image.TIFFRepresentation;
  CindyCursorCacheEntry *entry = [cache entryForImageData:tiff
                                                    image:cursor.image
                                                     size:cursor.image.size
                                                  hotSpot:cursor.hotSpot
                                                    shape:standardCursorShape(cursor)];
  if (!entry) return nil;
  double hotX = MIN(entry.width, MAX(0.0, cursor.hotSpot.x));
  double hotY = MIN(entry.height, MAX(0.0, cursor.hotSpot.y));
  return @{
    @"visible": @(visible),
    @"x": @(nx),
    @"y": @(ny),
    @"width": @(entry.width),
    @"height": @(entry.height),
    @"hotX": @(hotX),
    @"hotY": @(hotY),
    @"shape": entry.shape,
    @"png": entry.pngBase64,
  };
}

// ─── ScreenCaptureKit Stream Output (with stationary-frame skip + pause gate) ─

API_AVAILABLE(macos(12.3))
@interface H264CaptureRecovery : NSObject
@property(nonatomic, readonly) uint64_t generation;
@property(nonatomic) BOOL suspended;
@property(nonatomic) BOOL startInFlight;
@property(nonatomic, copy) void (^schedule)(int64_t delay, dispatch_block_t action);
@property(nonatomic, copy) void (^start)(uint64_t generation, int contentAttempt);
@property(nonatomic, copy) void (^reset)(BOOL startupFailure);
@property(nonatomic, copy) dispatch_block_t exhausted;
- (void)begin:(int)contentAttempt;
- (void)retryContent:(uint64_t)generation attempt:(int)attempt;
- (void)restart:(uint64_t)generation;
- (void)firstFrame:(uint64_t)generation;
- (void)invalidate;
@end

@implementation H264CaptureRecovery {
  int _restarts;
  BOOL _waiting;
  BOOL _deferredRestart;
  uint64_t _deadline;
}

- (void)armDeadline {
  uint64_t token = ++_deadline;
  if (!_waiting || _suspended || _startInFlight) return;
  uint64_t generation = _generation;
  self.schedule(kFirstFrameTimeoutNs, ^{
    if (token == self->_deadline && self->_waiting && !self->_startInFlight) [self restart:generation];
  });
}

- (void)setSuspended:(BOOL)suspended {
  if (_suspended == suspended) return;
  _suspended = suspended;
  [self armDeadline];
}

- (void)setStartInFlight:(BOOL)startInFlight {
  if (_startInFlight == startInFlight) return;
  _startInFlight = startInFlight;
  if (!startInFlight && _deferredRestart) {
    _deferredRestart = NO;
    [self scheduleAttempt:0 after:kStreamRestartDelayNs];
    return;
  }
  [self armDeadline];
}

- (void)begin:(int)contentAttempt {
  if (_startInFlight) {
    _deferredRestart = YES;
    return;
  }
  ++_generation;
  _waiting = YES;
  [self armDeadline];
  self.start(_generation, contentAttempt);
}

- (void)firstFrame:(uint64_t)generation {
  if (_generation == generation) _waiting = NO;
}

- (void)invalidate {
  ++_generation;
  _waiting = NO;
  _deferredRestart = NO;
}

- (void)scheduleAttempt:(int)attempt after:(int64_t)delay {
  uint64_t token = _generation;
  self.schedule(delay, ^{
    if (token == self->_generation) [self begin:attempt];
  });
}

- (void)retryContent:(uint64_t)generation attempt:(int)attempt {
  if (generation != _generation) return;
  [self invalidate];
  if (attempt + 1 < kContentMaxAttempts) [self scheduleAttempt:attempt + 1 after:kContentRetryDelayNs];
  else self.exhausted();
}

- (void)restart:(uint64_t)generation {
  if (generation != _generation) return;
  BOOL startupFailure = _waiting;
  [self invalidate];
  self.reset(startupFailure);
  if (_restarts++ < kStreamMaxRestarts) {
    if (_startInFlight) _deferredRestart = YES;
    else [self scheduleAttempt:0 after:kStreamRestartDelayNs];
  } else {
    self.exhausted();
  }
}
@end

@interface H264ScreenOutput : NSObject <SCStreamOutput, SCStreamDelegate>
@property(nonatomic, strong) CindyVTH264Encoder *encoder;
@property(nonatomic, strong) dispatch_queue_t encodeQueue;
@property(nonatomic, copy) void (^onSnapshot)(CVPixelBufferRef pixels);
@property(nonatomic, copy) void (^onAudioPcm)(NSData *pcmData, uint32_t durationMs);
@property(nonatomic, copy) void (^onStreamStopped)(BOOL userStopped);
@property(nonatomic, copy) dispatch_block_t onFrameStopped;
@property(nonatomic, copy) dispatch_block_t onFirstFrame;
@property(atomic) BOOL retired;
@property(nonatomic, assign) BOOL held;
@property(nonatomic, assign) atomic_uint *writeBacklog;
- (void)submitFrame:(CVPixelBufferRef)pixels pts:(CMTime)pts;
- (void)encodePendingFrame;
- (void)sendPreview:(H264PacketCallback)emit;
@property(nonatomic, assign) BOOL emittedFirstFrame;
@property(nonatomic, assign) atomic_bool *pausedFlag;
- (void)reencodeCachedKeyframe;
- (void)refreshIdleFrame;
@end

static CMTime captureInterval(int32_t fps) {
  return CMTimeMake(1, fps == 30 ? 31 : fps);
}

static uint64_t nextFrameDeadline(uint64_t now, uint64_t previous) {
  const uint64_t interval = NSEC_PER_SEC / 30;
  return now > previous + interval / 2 ? now + interval : previous + interval;
}

static BOOL canRetryFrame(uintptr_t dropped, uintptr_t latest, BOOL pending, unsigned retries) {
  return dropped == latest && !pending && retries < kMaxFrameRetries;
}

static BOOL canRetryIdleKeyframe(BOOL pending, uintptr_t retrySubmission, unsigned retries) {
  return !pending && retrySubmission == 0 && retries < kMaxFrameRetries;
}

static int64_t retryDelayNs(int32_t fps, unsigned retries) {
  int32_t clampedFps = MAX(5, MIN(60, fps));
  return (NSEC_PER_SEC / clampedFps) << MIN(retries, 2u);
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

@implementation H264ScreenOutput {
  CVPixelBufferRef _lastPixelBuffer;
  BOOL _previewBusy;
  CMTime _capturePTS;
  BOOL _pending;
  uintptr_t _submitted;
  uintptr_t _retrySubmission;
  unsigned _retries;
  uint64_t _deadline;
  BOOL _waitingForDeadline;
}

- (void)dealloc {
  if (_lastPixelBuffer) {
    CVPixelBufferRelease(_lastPixelBuffer);
    _lastPixelBuffer = NULL;
  }
}

- (void)retryDroppedFrame:(uintptr_t)submission {
  if (self.retired || _retrySubmission == submission ||
      !canRetryFrame(submission, _submitted, _pending, _retries)) return;
  _retrySubmission = submission;
  __weak H264ScreenOutput *weakOutput = self;
  int64_t delay = retryDelayNs(self.encoder.fps, _retries);
  dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), self.encodeQueue, ^{
    H264ScreenOutput *out = weakOutput;
    if (!out) return;
    if (out->_retrySubmission == submission) out->_retrySubmission = 0;
    if (out.retired || !canRetryFrame(submission, out->_submitted, out->_pending, out->_retries)) return;
    if (out.encoder.submission != submission || (out.pausedFlag && atomic_load(out.pausedFlag))) return;
    out->_retries++;
    out->_capturePTS = CMClockGetTime(CMClockGetHostTimeClock());
    out->_pending = YES;
    [out encodePendingFrame];
  });
}

- (void)submitFrame:(CVPixelBufferRef)pixels pts:(CMTime)pts {
  if (_lastPixelBuffer != pixels) {
    if (_lastPixelBuffer) CVPixelBufferRelease(_lastPixelBuffer);
    _lastPixelBuffer = CVPixelBufferRetain(pixels);
  }
  _retries = 0;
  _retrySubmission = 0;
  _capturePTS = pts;
  _pending = YES;
  [self encodePendingFrame];
}

- (void)encodePendingFrame {
  if (!_lastPixelBuffer || !self.encoder || self.held || !_pending || self.retired) return;
  if (self.pausedFlag && atomic_load(self.pausedFlag)) return;
  if (self.writeBacklog && atomic_load(self.writeBacklog) >= 2) return;
  int32_t fps = self.encoder.fps;
  uint64_t now = clock_gettime_nsec_np(CLOCK_UPTIME_RAW);
  if (fps != 30 || [self.encoder hasPendingKeyframe] || _retries) _deadline = 0;
  if (_deadline > now + NSEC_PER_MSEC) {
    if (!_waitingForDeadline) {
      _waitingForDeadline = YES;
      __weak H264ScreenOutput *weakOutput = self;
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, _deadline - now), self.encodeQueue, ^{
        H264ScreenOutput *out = weakOutput;
        if (!out) return;
        out->_waitingForDeadline = NO;
        [out encodePendingFrame];
      });
    }
    return;
  }
  _deadline = fps == 30 ? nextFrameDeadline(now, _deadline) : 0;
  CMTime dur = CMTimeMake(1, fps);
  _pending = NO;
  if ([self.encoder encodePixelBuffer:_lastPixelBuffer pts:_capturePTS duration:dur]) {
    if (!self.emittedFirstFrame && self.onFirstFrame) self.onFirstFrame();
    self.emittedFirstFrame = YES;
  }
  _submitted = self.encoder.submission;
}

- (void)sendPreview:(H264PacketCallback)emit {
  if (_previewBusy || !_lastPixelBuffer || !self.emittedFirstFrame || self.retired ||
      (self.pausedFlag && atomic_load(self.pausedFlag))) return;
  _previewBusy = YES;
  CVPixelBufferRef pixels = CVPixelBufferRetain(_lastPixelBuffer);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    NSData *jpeg = encodeSnapshot(pixels);
    CVPixelBufferRelease(pixels);
    dispatch_async(self.encodeQueue, ^{
      self->_previewBusy = NO;
      if (jpeg.length && !self.retired && !(self.pausedFlag && atomic_load(self.pausedFlag))) {
        emit(jpeg, kFlagPreview, 1);
      }
    });
  });
}

- (void)refreshIdleFrame {
  if (!_lastPixelBuffer || _pending || self.held || self.retired || [self.encoder hasPendingKeyframe]) return;
  if (self.pausedFlag && atomic_load(self.pausedFlag)) return;
  if (self.writeBacklog && atomic_load(self.writeBacklog) != 0) return;
  CMTime now = CMClockGetTime(CMClockGetHostTimeClock());
  if (CMTimeCompare(CMTimeSubtract(now, _capturePTS), CMTimeMake(60, 1000)) < 0) return;
  _retries = 0;
  _retrySubmission = 0;
  _capturePTS = now;
  _pending = YES;
  [self encodePendingFrame];
}

- (void)reencodeCachedKeyframe {
  if (self.retired || ![self.encoder hasPendingKeyframe]) return;
  _retries = 0;
  _retrySubmission = 0;
  _capturePTS = CMClockGetTime(CMClockGetHostTimeClock());
  _pending = YES;
  [self encodePendingFrame];
}

static float clampAudioSample(float value) {
  if (!isfinite(value)) return 0.0f;
  if (value > 1.0f) return 1.0f;
  if (value < -1.0f) return -1.0f;
  return value;
}

static NSData *extractAudioPcm48kStereo(CMSampleBufferRef sampleBuffer) {
  if (!sampleBuffer || !CMSampleBufferIsValid(sampleBuffer) || !CMSampleBufferDataIsReady(sampleBuffer)) {
    return nil;
  }
  CMItemCount numSamples = CMSampleBufferGetNumSamples(sampleBuffer);
  if (numSamples <= 0 || numSamples > 48000) return nil;
  CMFormatDescriptionRef fmt = CMSampleBufferGetFormatDescription(sampleBuffer);
  const AudioStreamBasicDescription *asbd = fmt ? CMAudioFormatDescriptionGetStreamBasicDescription(fmt) : NULL;
  if (!asbd || asbd->mFormatID != kAudioFormatLinearPCM ||
      asbd->mChannelsPerFrame == 0 || asbd->mChannelsPerFrame > 64 ||
      !isfinite(asbd->mSampleRate) || asbd->mSampleRate < 8000.0 || asbd->mSampleRate > 384000.0 ||
      (asbd->mFormatFlags & kAudioFormatFlagIsBigEndian) != 0) {
    return nil;
  }

  size_t ablSize = 0;
  OSStatus sizeStatus = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sampleBuffer, &ablSize, NULL, 0, NULL, NULL, 0, NULL);
  if (sizeStatus != noErr || ablSize < sizeof(AudioBufferList) || ablSize > 65536) return nil;

  NSMutableData *ablStorage = [NSMutableData dataWithLength:ablSize];
  AudioBufferList *abl = (AudioBufferList *)ablStorage.mutableBytes;
  CMBlockBufferRef blockBuffer = NULL;
  OSStatus status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
      sampleBuffer, NULL, abl, ablSize, NULL, NULL,
      kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment, &blockBuffer);
  if (status != noErr || !blockBuffer || abl->mNumberBuffers == 0) {
    if (blockBuffer) CFRelease(blockBuffer);
    return nil;
  }

  BOOL isFloat = (asbd->mFormatFlags & kAudioFormatFlagIsFloat) != 0 && asbd->mBitsPerChannel == 32;
  BOOL isSignedInt16 = (asbd->mFormatFlags & kAudioFormatFlagIsSignedInteger) != 0 && asbd->mBitsPerChannel == 16;
  BOOL isNonInterleaved = (asbd->mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0;
  UInt32 channels = asbd->mChannelsPerFrame;
  size_t srcFrames = (size_t)numSamples;
  NSMutableData *stereoData = nil;

  if (isFloat || isSignedInt16) {
    stereoData = [NSMutableData dataWithLength:srcFrames * 2 * sizeof(float)];
    float *dst = (float *)stereoData.mutableBytes;
    if (isNonInterleaved) {
      if (abl->mNumberBuffers == 0 || !abl->mBuffers[0].mData) {
        stereoData = nil;
      } else {
        const void *ch0 = abl->mBuffers[0].mData;
        const void *ch1 = (abl->mNumberBuffers > 1 && abl->mBuffers[1].mData) ? abl->mBuffers[1].mData : ch0;
        size_t bytesNeeded = srcFrames * (isFloat ? sizeof(float) : sizeof(int16_t));
        if (abl->mBuffers[0].mDataByteSize < bytesNeeded ||
            (abl->mNumberBuffers > 1 && abl->mBuffers[1].mDataByteSize < bytesNeeded)) {
          stereoData = nil;
        } else if (isFloat) {
          const float *l = (const float *)ch0;
          const float *r = (const float *)ch1;
          for (size_t i = 0; i < srcFrames; i++) {
            dst[i * 2] = clampAudioSample(l[i]);
            dst[i * 2 + 1] = clampAudioSample(r[i]);
          }
        } else {
          const int16_t *l = (const int16_t *)ch0;
          const int16_t *r = (const int16_t *)ch1;
          for (size_t i = 0; i < srcFrames; i++) {
            dst[i * 2] = clampAudioSample((float)l[i] / 32768.0f);
            dst[i * 2 + 1] = clampAudioSample((float)r[i] / 32768.0f);
          }
        }
      }
    } else {
      const void *buf = abl->mBuffers[0].mData;
      size_t bytesNeeded = srcFrames * channels * (isFloat ? sizeof(float) : sizeof(int16_t));
      if (!buf || abl->mBuffers[0].mDataByteSize < bytesNeeded) {
        stereoData = nil;
      } else if (isFloat) {
        const float *src = (const float *)buf;
        for (size_t i = 0; i < srcFrames; i++) {
          size_t base = i * channels;
          dst[i * 2] = clampAudioSample(src[base]);
          dst[i * 2 + 1] = clampAudioSample(channels > 1 ? src[base + 1] : src[base]);
        }
      } else {
        const int16_t *src = (const int16_t *)buf;
        for (size_t i = 0; i < srcFrames; i++) {
          size_t base = i * channels;
          dst[i * 2] = clampAudioSample((float)src[base] / 32768.0f);
          dst[i * 2 + 1] = clampAudioSample((float)(channels > 1 ? src[base + 1] : src[base]) / 32768.0f);
        }
      }
    }
  }

  CFRelease(blockBuffer);
  if (!stereoData) return nil;

  if (fabs(asbd->mSampleRate - 48000.0) <= 1.0) {
    return stereoData;
  }

  long long roundedFrames = llround(((double)srcFrames * 48000.0) / asbd->mSampleRate);
  if (roundedFrames <= 0) roundedFrames = 1;
  if (roundedFrames > 96000) return nil;
  size_t dstFrames = (size_t)roundedFrames;
  NSMutableData *resampled = [NSMutableData dataWithLength:dstFrames * 2 * sizeof(float)];
  const float *src = (const float *)stereoData.bytes;
  float *out = (float *)resampled.mutableBytes;
  double step = asbd->mSampleRate / 48000.0;
  for (size_t i = 0; i < dstFrames; i++) {
    double pos = (double)i * step;
    size_t idx0 = (size_t)pos;
    if (idx0 >= srcFrames) idx0 = srcFrames - 1;
    size_t idx1 = idx0 + 1 < srcFrames ? idx0 + 1 : srcFrames - 1;
    float frac = (float)(pos - (double)idx0);
    out[i * 2] = src[idx0 * 2] + (src[idx1 * 2] - src[idx0 * 2]) * frac;
    out[i * 2 + 1] = src[idx0 * 2 + 1] + (src[idx1 * 2 + 1] - src[idx0 * 2 + 1]) * frac;
  }
  return resampled;
}

- (void)stream:(SCStream *)stream didOutputSampleBuffer:(CMSampleBufferRef)sampleBuffer ofType:(SCStreamOutputType)type {
  (void)stream;
  if (self.retired || !CMSampleBufferIsValid(sampleBuffer)) return;
  if (@available(macOS 13.0, *)) {
    if (type == SCStreamOutputTypeAudio) {
      void (^audioCallback)(NSData *, uint32_t) = self.onAudioPcm;
      if (!audioCallback) return;
      @autoreleasepool {
        NSData *pcm = extractAudioPcm48kStereo(sampleBuffer);
        if (pcm.length >= 8) {
          uint64_t frames = (uint64_t)(pcm.length / 8);
          uint32_t durationMs = (uint32_t)MAX((uint64_t)1, (frames * 1000ULL + 24000ULL) / 48000ULL);
          audioCallback(pcm, durationMs);
        }
      }
      return;
    }
  }
  if (type != SCStreamOutputTypeScreen) return;
  if (self.pausedFlag && atomic_load(self.pausedFlag)) return;

  @autoreleasepool {
    CFArrayRef attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, false);
    NSDictionary *info = (attachments && CFArrayGetCount(attachments) > 0)
        ? (__bridge NSDictionary *)CFArrayGetValueAtIndex(attachments, 0)
        : nil;

    NSNumber *statusNum = [info[SCStreamFrameInfoStatus] isKindOfClass:[NSNumber class]]
        ? info[SCStreamFrameInfoStatus]
        : nil;
    if (statusNum) {
      NSInteger st = statusNum.integerValue;
      // Skip stationary/idle frames unless a viewer explicitly requested an IDR keyframe (#15027).
      if (st == SCFrameStatusIdle || st == SCFrameStatusBlank || st == SCFrameStatusSuspended) {
        if (st == SCFrameStatusIdle && canRetryIdleKeyframe(_pending, _retrySubmission, _retries) &&
            [self.encoder hasPendingKeyframe] && _lastPixelBuffer) {
          _retries++;
          _capturePTS = CMClockGetTime(CMClockGetHostTimeClock());
          _pending = YES;
          [self encodePendingFrame];
        }
        return;
      }
      if (st == SCFrameStatusStopped) {
        if (self.onFrameStopped) self.onFrameStopped();
        else if (self.onStreamStopped) self.onStreamStopped(NO);
        return;
      }
    }

    // Even a Complete sample can report zero non-empty dirty rectangles.
    // Skip encoding once we have an initial frame and no IDR keyframe is pending.
    if (self.emittedFirstFrame && ![self.encoder hasPendingKeyframe]) {
      NSArray *dirtyRects = [info[SCStreamFrameInfoDirtyRects] isKindOfClass:[NSArray class]]
          ? info[SCStreamFrameInfoDirtyRects]
          : nil;
      if (dirtyRects && !dirtyRectArrayHasChanges(dirtyRects)) {
        return;
      }
    }

    CVPixelBufferRef pb = CMSampleBufferGetImageBuffer(sampleBuffer);
    if (!pb) return;
    if (!self.encoder) {
      void (^snapshot)(CVPixelBufferRef) = self.onSnapshot;
      self.onSnapshot = nil;
      if (snapshot) snapshot(pb);
      return;
    }
    [self submitFrame:pb pts:CMSampleBufferGetPresentationTimeStamp(sampleBuffer)];
  }
}

- (void)stream:(SCStream *)stream didStopWithError:(NSError *)error {
  (void)stream;
  BOOL userStopped = isUserStoppedStreamError(error);
  if (!userStopped && self.retired) return;
  if (self.onStreamStopped) self.onStreamStopped(userStopped);
}
@end

// ─── Self-Test (no TCC Screen Recording permission required) ──────────────────

@protocol H264ExcludedWindowIdentity <NSObject>
@property(nonatomic, readonly) CGWindowID windowID;
@end

static BOOL h264WindowPlacement(CGWindowID window, CGRect *boundsOut, BOOL *onScreenOut) {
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

static NSArray<NSNumber *> *parseH264ExcludedWindowIDs(NSString *excluded) {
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

static BOOL selectH264ExcludedWindows(
  NSArray<NSNumber *> *targetIDs,
  NSArray *shareableWindows,
  CGRect displayBounds,
  BOOL (^inspect)(CGWindowID, CGRect *, BOOL *),
  NSMutableArray *matchedOut
) {
  if (!targetIDs.count) return NO;
  NSMutableSet<NSNumber *> *remaining = [NSMutableSet setWithArray:targetIDs];
  for (id window in shareableWindows) {
    CGWindowID wid = [(id<H264ExcludedWindowIdentity>)window windowID];
    NSNumber *key = @(wid);
    if ([remaining containsObject:key]) {
      [matchedOut addObject:window];
      [remaining removeObject:key];
    }
  }
  for (NSNumber *missing in remaining) {
    if (CGRectIsNull(displayBounds) || CGRectIsEmpty(displayBounds)) return NO;
    CGRect bounds = CGRectNull;
    BOOL onScreen = NO;
    if (!inspect((CGWindowID)missing.unsignedIntValue, &bounds, &onScreen) ||
        !onScreen || CGRectIsNull(bounds) || CGRectIsEmpty(bounds) ||
        CGRectIntersectsRect(bounds, displayBounds)) {
      return NO;
    }
  }
  return YES;
}

@interface H264SelfTestWindow : NSObject <H264ExcludedWindowIdentity>
@property(nonatomic, readonly) CGWindowID windowID;
- (instancetype)initWithWindowID:(CGWindowID)windowID;
@end
@implementation H264SelfTestWindow
- (instancetype)initWithWindowID:(CGWindowID)windowID {
  if ((self = [super init])) _windowID = windowID;
  return self;
}
@end

static BOOL parseVideoControl(const char *line, int *bitrate, int *fps, int *held) {
  int end = 0;
  if (sscanf(line, "%8d,%2d,%1d%n", bitrate, fps, held, &end) != 3 ||
      line[end] != '\n' || line[end + 1] != 0) return NO;
  return *bitrate >= 250000 && *bitrate <= 40000000 && *fps >= 5 && *fps <= 60 &&
      (*held == 0 || *held == 1);
}

static BOOL testCaptureRecovery(void) {
  H264CaptureRecovery *recovery = [H264CaptureRecovery new];
  __block dispatch_block_t deadline = nil, retry = nil;
  __block int starts = 0, startupFailures = 0, streamFailures = 0, exhausted = 0;
  __block int contentAttempt = -1;
  __block uint64_t active = 0;
  recovery.schedule = ^(int64_t delay, dispatch_block_t action) {
    if (delay == kFirstFrameTimeoutNs) deadline = action;
    else retry = action;
  };
  recovery.start = ^(uint64_t generation, int attempt) {
    ++starts;
    active = generation;
    contentAttempt = attempt;
  };
  recovery.reset = ^(BOOL startup) {
    if (startup) ++startupFailures;
    else ++streamFailures;
  };
  recovery.exhausted = ^{ ++exhausted; };

  [recovery begin:0];
  if (!deadline || starts != 1) return NO;
  dispatch_block_t lateDeadline = deadline;
  [recovery retryContent:active attempt:contentAttempt];
  if (!retry) return NO;
  retry();
  retry = nil;
  lateDeadline();
  if (starts != 2 || contentAttempt != 1 || startupFailures) return NO;

  uint64_t failed = active;
  [recovery restart:failed];
  [recovery restart:failed];
  deadline();
  if (!retry || startupFailures != 1) return NO;
  retry();
  retry = nil;
  if (starts != 3 || contentAttempt != 0) return NO;
  [recovery firstFrame:failed];
  [recovery restart:failed];
  lateDeadline = deadline;
  recovery.suspended = YES;
  lateDeadline();
  recovery.suspended = NO;
  lateDeadline();
  if (startupFailures != 1 || retry) return NO;
  deadline();
  if (startupFailures != 2 || !retry) return NO;

  retry();
  retry = nil;
  [recovery firstFrame:active];
  deadline();
  if (retry || startupFailures != 2 || streamFailures) return NO;
  [recovery restart:active];
  if (!retry || streamFailures != 1) return NO;
  retry();
  retry = nil;
  deadline();
  deadline();
  if (exhausted != 1 || retry || starts != 2 + kStreamMaxRestarts) return NO;

  [recovery begin:0];
  [recovery retryContent:active attempt:contentAttempt];
  [recovery invalidate];
  retry();
  deadline();
  retry = deadline = nil;
  return starts == 3 + kStreamMaxRestarts && exhausted == 1;
}

static BOOL testUserStoppedStreamDetection(void) {
  if (isUserStoppedStreamError(nil)) return NO;
  if (@available(macOS 12.3, *)) {
    NSError *userStopped = [NSError errorWithDomain:SCStreamErrorDomain
                                               code:SCStreamErrorUserStopped
                                           userInfo:nil];
    NSError *wrapped = [NSError errorWithDomain:@"test.wrapper"
                                           code:1
                                       userInfo:@{NSUnderlyingErrorKey: userStopped}];
    NSError *internal = [NSError errorWithDomain:SCStreamErrorDomain
                                            code:SCStreamErrorInternalError
                                        userInfo:nil];
    NSError *otherDomain = [NSError errorWithDomain:@"other.domain"
                                               code:SCStreamErrorUserStopped
                                           userInfo:nil];
    if (!isUserStoppedStreamError(userStopped) || !isUserStoppedStreamError(wrapped) ||
        isUserStoppedStreamError(internal) || isUserStoppedStreamError(otherDomain)) {
      return NO;
    }
#if defined(__MAC_15_0) && __MAC_OS_X_VERSION_MAX_ALLOWED >= __MAC_15_0
    if (@available(macOS 15.0, *)) {
      NSError *systemStopped = [NSError errorWithDomain:SCStreamErrorDomain
                                                   code:SCStreamErrorSystemStoppedStream
                                               userInfo:nil];
      if (isUserStoppedStreamError(systemStopped)) return NO;
    }
#endif

    H264ScreenOutput *out = [H264ScreenOutput new];
    __block int userStops = 0, regularStops = 0, frameStops = 0;
    out.onStreamStopped = ^(BOOL stoppedByUser) {
      if (stoppedByUser) ++userStops;
      else ++regularStops;
    };
    out.onFrameStopped = ^{ ++frameStops; };
    [out stream:(SCStream *)nil didStopWithError:internal];
    out.retired = YES;
    [out stream:(SCStream *)nil didStopWithError:internal];
    [out stream:(SCStream *)nil didStopWithError:userStopped];
    out.onFrameStopped();
    if (regularStops != 1 || userStops != 1 || frameStops != 1) return NO;
  }
  return YES;
}

static BOOL testCaptureRecoveryStartInFlight(void) {
  H264CaptureRecovery *recovery = [H264CaptureRecovery new];
  __block dispatch_block_t deadline = nil, retry = nil;
  __block int starts = 0, resets = 0;
  __block uint64_t active = 0;
  recovery.schedule = ^(int64_t delay, dispatch_block_t action) {
    if (delay == kFirstFrameTimeoutNs) deadline = action;
    else retry = action;
  };
  recovery.start = ^(uint64_t generation, int attempt) {
    (void)attempt;
    ++starts;
    active = generation;
  };
  recovery.reset = ^(BOOL startup) {
    (void)startup;
    ++resets;
  };
  recovery.exhausted = ^{};

  [recovery begin:0];
  if (starts != 1 || !deadline) return NO;
  dispatch_block_t staleDeadline = deadline;
  deadline = nil;
  recovery.startInFlight = YES;
  staleDeadline();
  if (resets != 0 || retry || starts != 1) return NO;

  [recovery restart:active];
  if (resets != 1 || retry || starts != 1) return NO;
  [recovery begin:0];
  if (starts != 1) return NO;

  recovery.startInFlight = NO;
  if (!retry || starts != 1) return NO;
  retry();
  retry = nil;
  if (starts != 2 || !deadline) return NO;

  recovery.startInFlight = YES;
  [recovery restart:active];
  [recovery invalidate];
  recovery.startInFlight = NO;
  if (retry || starts != 2) return NO;
  return YES;
}

static BOOL testStartupPreview(void) {
  H264ScreenOutput *output = [H264ScreenOutput new];
  output.encodeQueue = dispatch_queue_create("cindy.preview.test", DISPATCH_QUEUE_SERIAL);
  output.encoder = [[CindyVTH264Encoder alloc] initWithWidth:1920 height:1080 fps:30
      bitrateBps:4000000 profile:CindyH264ProfileBaseline callback:^(NSData *data, uint8_t flags, uint32_t ms) {}];
  if (!output.encoder) return NO;
  CVPixelBufferRef pb = NULL;
  NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
  if (CVPixelBufferCreate(kCFAllocatorDefault, 1920, 1080, kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                          (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess) return NO;
  if (CVPixelBufferLockBaseAddress(pb, 0) != kCVReturnSuccess) {
    CVPixelBufferRelease(pb);
    return NO;
  }
  for (size_t plane = 0; plane < 2; plane++) {
    memset(CVPixelBufferGetBaseAddressOfPlane(pb, plane), 128,
           CVPixelBufferGetHeightOfPlane(pb, plane) * CVPixelBufferGetBytesPerRowOfPlane(pb, plane));
  }
  CVPixelBufferUnlockBaseAddress(pb, 0);
  dispatch_semaphore_t ready = dispatch_semaphore_create(0);
  __block BOOL valid = NO;
  dispatch_sync(output.encodeQueue, ^{
    [output submitFrame:pb pts:kCMTimeZero];
    [output sendPreview:^(NSData *data, uint8_t flags, uint32_t ms) {
      CGImageSourceRef source = CGImageSourceCreateWithData((__bridge CFDataRef)data, NULL);
      CGImageRef image = source ? CGImageSourceCreateImageAtIndex(source, 0, NULL) : NULL;
      valid = flags == kFlagPreview && data.length <= 180000 && image &&
          CGImageGetWidth(image) == 960 && CGImageGetHeight(image) == 540;
      if (image) CGImageRelease(image);
      if (source) CFRelease(source);
      dispatch_semaphore_signal(ready);
    }];
  });
  CVPixelBufferRelease(pb);
  BOOL received = dispatch_semaphore_wait(ready, dispatch_time(DISPATCH_TIME_NOW, 3 * NSEC_PER_SEC)) == 0;
  [output.encoder flushAndInvalidate];
  return received && valid;
}

static int runSelfTest(void) {
  if (!testStartupPreview()) return 34;
  if (!testCaptureRecovery()) return 15;
  if (!testCaptureRecoveryStartInFlight()) return 33;
  if (!testUserStoppedStreamDetection()) return 32;
  if (!isRecoverableEncodeStatus(kVTInvalidSessionErr) ||
      !isRecoverableEncodeStatus(kVTVideoEncoderMalfunctionErr) ||
      isRecoverableEncodeStatus(noErr) ||
      effectiveLowLatencyFPS(1920 * 1080, 1200000, 60) != 30 ||
      effectiveLowLatencyFPS(1920 * 1080, 1600000, 60) != 60 ||
      effectiveLowLatencyFPS(2560 * 1440, 2400000, 60) != 30 ||
      effectiveLowLatencyFPS(2560 * 1440, 3600000, 60) != 60 ||
      retryDelayNs(60, 0) != NSEC_PER_SEC / 60 ||
      retryDelayNs(60, 1) != (NSEC_PER_SEC / 60) * 2 ||
      retryDelayNs(60, 2) != (NSEC_PER_SEC / 60) * 4 ||
      boundedVideoBitrate(3840, 30, 40000000) != 24000000 ||
      boundedVideoBitrate(2560, 60, 40000000) != 20000000) return 14;
  int b = 0, f = 0, h = 0;
  if (!parseVideoControl("40000000,60,1\n", &b, &f, &h) || b != 40000000 || f != 60 || h != 1 ||
      parseVideoControl("40000001,60,1\n", &b, &f, &h) ||
      parseVideoControl("4000000,61,0\n", &b, &f, &h) ||
      parseVideoControl("4000000,30,2\n", &b, &f, &h) ||
      parseVideoControl("4000000,30,0k\n", &b, &f, &h)) return 9;
  __block NSUInteger packetCount = 0;
  __block NSUInteger elapsedMs = 0;
  __block NSUInteger keyframeCount = 0;
  __block BOOL sawAnnexB = NO;
  __block BOOL sawSpsAndIdr = NO;

  CindyVTH264Encoder *enc = [[CindyVTH264Encoder alloc]
      initWithWidth:320
             height:180
                fps:30
         bitrateBps:1500000
            profile:CindyH264ProfileBaseline
           callback:^(NSData *annexB, uint8_t flags, uint32_t durationMs) {
             elapsedMs += durationMs;
             packetCount += 1;
             if (flags & kFlagKeyframe) keyframeCount += 1;
             const uint8_t *b = annexB.bytes;
             if (annexB.length >= 5 && b[0] == 0 && b[1] == 0 && b[2] == 0 && b[3] == 1) {
               sawAnnexB = YES;
               BOOL hasSps = NO, hasIdr = NO;
               for (size_t i = 0; i + 4 < annexB.length; i++) {
                 if (b[i] == 0 && b[i + 1] == 0 && b[i + 2] == 0 && b[i + 3] == 1) {
                   uint8_t nalType = b[i + 4] & 0x1F;
                   if (nalType == 7 && i + 5 < annexB.length && b[i + 5] == 0x42) hasSps = YES;
                   if (nalType == 5) hasIdr = YES;
                 }
               }
               if (hasSps && hasIdr) sawSpsAndIdr = YES;
             }
           }];
  if (!enc) {
    fprintf(stderr, "VideoToolbox encoder init failed\n");
    return 1;
  }

  [enc applyBitrate:12000000 fps:60];
  if (enc.bitrateBps != 12000000 || enc.fps != 60) return 10;
  [enc applyBitrate:1500000 fps:30];
  if (enc.bitrateBps != 1500000 || enc.fps != 30) return 11;
  NSDictionary *emptyDict = CFBridgingRelease(CGRectCreateDictionaryRepresentation(CGRectZero));
  NSDictionary *nonEmptyDict = CFBridgingRelease(CGRectCreateDictionaryRepresentation(CGRectMake(10, 10, 40, 20)));
  if (dirtyRectArrayHasChanges(@[]) || dirtyRectArrayHasChanges(@[emptyDict])) {
    fprintf(stderr, "dirtyRectArrayHasChanges failed empty check\n");
    return 5;
  }
  if (!dirtyRectArrayHasChanges(@[emptyDict, nonEmptyDict]) || !dirtyRectArrayHasChanges(nil)) {
    fprintf(stderr, "dirtyRectArrayHasChanges failed changed check\n");
    return 6;
  }

  // Verify cursor PNG image cache hits without redundant PNG encodes (#15027).
  NSBitmapImageRep *rep = [[NSBitmapImageRep alloc]
      initWithBitmapDataPlanes:NULL
                    pixelsWide:16
                    pixelsHigh:16
                 bitsPerSample:8
               samplesPerPixel:4
                      hasAlpha:YES
                      isPlanar:NO
                colorSpaceName:NSCalibratedRGBColorSpace
                   bytesPerRow:0
                  bitsPerPixel:0];
  NSData *sampleTiff = rep.TIFFRepresentation;
  CindyCursorImageCache *cursorCache = [CindyCursorImageCache new];
  CindyCursorCacheEntry *c1 = [cursorCache entryForImageData:sampleTiff
                                                       image:nil
                                                        size:NSMakeSize(16, 16)
                                                     hotSpot:NSMakePoint(2, 2)
                                                       shape:@"default"];
  CindyCursorCacheEntry *c2 = [cursorCache entryForImageData:sampleTiff
                                                       image:nil
                                                        size:NSMakeSize(16, 16)
                                                     hotSpot:NSMakePoint(2, 2)
                                                       shape:@"default"];
  if (!c1 || !c2 || ![c1.pngBase64 isEqualToString:c2.pngBase64] || cursorCache.encodeCount != 1) {
    fprintf(stderr, "CindyCursorImageCache dedup self-test failed (encodes=%lu)\n",
            (unsigned long)cursorCache.encodeCount);
    return 7;
  }

  CGRect d1 = CGRectMake(0, 0, 1440, 900);
  CGRect d2 = CGRectMake(1440, 0, 1920, 1080);
  H264SelfTestWindow *w1 = [[H264SelfTestWindow alloc] initWithWindowID:101];
  H264SelfTestWindow *w2 = [[H264SelfTestWindow alloc] initWithWindowID:102];
  NSMutableArray *excludedMatched = [NSMutableArray array];
  if (![parseH264ExcludedWindowIDs(@"101,102,101") isEqualToArray:@[@101, @102]] ||
      parseH264ExcludedWindowIDs(@"0") != nil ||
      selectH264ExcludedWindows(@[@101, @102], @[w1], d2, ^BOOL(CGWindowID wid, CGRect *b, BOOL *on) {
        if (wid == 102) { *b = d2; *on = YES; return YES; }
        return NO;
      }, excludedMatched)) {
    fprintf(stderr, "Excluded window fail-closed self-test failed\n");
    return 9;
  }
  excludedMatched = [NSMutableArray array];
  if (!selectH264ExcludedWindows(@[@101, @102], @[w2], d2, ^BOOL(CGWindowID wid, CGRect *b, BOOL *on) {
        if (wid == 101) { *b = d1; *on = YES; return YES; }
        return NO;
      }, excludedMatched) || excludedMatched.count != 1) {
    fprintf(stderr, "Excluded window cross-display self-test failed\n");
    return 10;
  }

  __block uintptr_t dropped = 0;
  enc.onFrameDropped = ^(uintptr_t submission) { dropped = submission; };
  for (int i = 0; i < 6; i++) {
    if (i == 4) [enc requestKeyframe];
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{
      (__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{},
    };
    CVReturn cr = CVPixelBufferCreate(
        kCFAllocatorDefault, 320, 180, kCVPixelFormatType_32BGRA,
        (__bridge CFDictionaryRef)attrs, &pb);
    if (cr != kCVReturnSuccess || !pb) return 2;
    CVPixelBufferLockBaseAddress(pb, 0);
    uint8_t *base = CVPixelBufferGetBaseAddress(pb);
    size_t stride = CVPixelBufferGetBytesPerRow(pb);
    for (size_t y = 0; y < 180; y++) {
      uint8_t *row = base + y * stride;
      for (size_t x = 0; x < 320; x++) {
        row[x * 4 + 0] = (uint8_t)((x + i * 20) & 0xFF);
        row[x * 4 + 1] = (uint8_t)((y + i * 10) & 0xFF);
        row[x * 4 + 2] = 200;
        row[x * 4 + 3] = 255;
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
    if (i == 0 && encodeSnapshot(pb).length < 4) {
      CVPixelBufferRelease(pb);
      return 8;
    }
    BOOL ok = [enc encodePixelBuffer:pb pts:CMTimeMake(i, 30) duration:CMTimeMake(1, 30)];
    CVPixelBufferRelease(pb);
    if (!ok) return 3;
  }

  [enc flushAndInvalidate];
  if (packetCount < 6 || elapsedMs != 200 || keyframeCount < 2 || !sawAnnexB || !sawSpsAndIdr ||
      dropped != 0 || [enc hasPendingKeyframe]) {
    fprintf(stderr,
            "VideoToolbox self-test failed: packets=%lu keyframes=%lu annexB=%d spsIdr=%d\n",
            (unsigned long)packetCount, (unsigned long)keyframeCount, sawAnnexB, sawSpsAndIdr);
    return 4;
  }
  if (captureInterval(30).timescale != 31 || captureInterval(15).timescale != 15 || captureInterval(60).timescale != 60 ||
      nextFrameDeadline(NSEC_PER_SEC, 0) != NSEC_PER_SEC + NSEC_PER_SEC / 30 ||
      nextFrameDeadline(NSEC_PER_SEC + 1000, NSEC_PER_SEC) != NSEC_PER_SEC + NSEC_PER_SEC / 30) return 15;
  vtOutputCallback((__bridge void *)enc, (void *)2, noErr, kVTEncodeInfo_FrameDropped, NULL);
  if (dropped != 2 || [enc hasPendingKeyframe]) return 12;
  vtOutputCallback((__bridge void *)enc, (void *)3, noErr, kVTEncodeInfo_FrameDropped, NULL);
  if (dropped != 3 || ![enc hasPendingKeyframe]) return 13;
  if (!canRetryFrame(2, 2, NO, 0) || !canRetryFrame(2, 2, NO, 2) ||
      canRetryFrame(2, 4, NO, 0) || canRetryFrame(2, 2, YES, 0) || canRetryFrame(2, 2, NO, 3)) return 14;
  if (!canRetryIdleKeyframe(NO, 0, 0) || canRetryIdleKeyframe(NO, 2, 0) ||
      canRetryIdleKeyframe(YES, 0, 0) || canRetryIdleKeyframe(NO, 0, 3)) return 16;

  __block NSUInteger highPackets = 0;
  __block NSUInteger highKeyframes = 0;
  __block BOOL sawHighSps = NO;
  CindyVTH264Encoder *highEnc = [[CindyVTH264Encoder alloc]
      initWithWidth:320
             height:180
                fps:30
         bitrateBps:4000000
            profile:CindyH264ProfileHigh
           callback:^(NSData *annexB, uint8_t flags, uint32_t durationMs) {
             (void)durationMs;
             highPackets += 1;
             if (flags & kFlagKeyframe) highKeyframes += 1;
             const uint8_t *bytes = annexB.bytes;
             for (size_t i = 0; i + 5 < annexB.length; i++) {
               if (bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 0 && bytes[i + 3] == 1 &&
                   (bytes[i + 4] & 0x1F) == 7 && bytes[i + 5] == 0x64) {
                 sawHighSps = YES;
               }
             }
           }];
  if (!highEnc || !highEnc.highProfile) return 17;
  BOOL initialLowLatency = highEnc.lowLatency;
  for (int i = 0; i < 65; i++) {
    if (i == 10) {
      [highEnc applyBitrate:1200000 fps:30];
      if (highEnc.lowLatency != initialLowLatency || [highEnc hasPendingKeyframe]) {
        [highEnc flushAndInvalidate];
        return 18;
      }
    }
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    if (CVPixelBufferCreate(kCFAllocatorDefault, 320, 180, kCVPixelFormatType_32BGRA,
                            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess || !pb) {
      [highEnc flushAndInvalidate];
      return 19;
    }
    CVPixelBufferLockBaseAddress(pb, 0);
    uint8_t *base = CVPixelBufferGetBaseAddress(pb);
    size_t stride = CVPixelBufferGetBytesPerRow(pb);
    for (size_t y = 0; y < 180; y++) {
      uint8_t *row = base + y * stride;
      for (size_t x = 0; x < 320; x++) {
        row[x * 4 + 0] = (uint8_t)((x + i * 7) & 0xFF);
        row[x * 4 + 1] = (uint8_t)((y + i * 5) & 0xFF);
        row[x * 4 + 2] = 180;
        row[x * 4 + 3] = 255;
      }
    }
    CVPixelBufferUnlockBaseAddress(pb, 0);
    BOOL ok = [highEnc encodePixelBuffer:pb pts:CMTimeMake(i, 30) duration:CMTimeMake(1, 30)];
    CVPixelBufferRelease(pb);
    if (!ok) {
      [highEnc flushAndInvalidate];
      return 20;
    }
  }
  [highEnc flushAndInvalidate];
  if (highPackets < 65 || highKeyframes != 1 || !sawHighSps) {
    fprintf(stderr, "High/infinite-GOP self-test failed: packets=%lu keyframes=%lu highSps=%d\n",
            (unsigned long)highPackets, (unsigned long)highKeyframes, sawHighSps);
    return 21;
  }

  __block NSUInteger constrainedPackets = 0;
  __block BOOL sawConstrainedHighSps = NO;
  __block BOOL sawBaselineSps = NO;
  __block BOOL sawUnconstrainedHighSps = NO;
  CindyVTH264Encoder *constrainedEnc = [[CindyVTH264Encoder alloc]
      initWithWidth:320
             height:180
                fps:30
         bitrateBps:4000000
            profile:CindyH264ProfileConstrainedHigh
           callback:^(NSData *annexB, uint8_t flags, uint32_t durationMs) {
             (void)flags;
             (void)durationMs;
             constrainedPackets += 1;
             const uint8_t *bytes = annexB.bytes;
             for (size_t i = 0; i + 6 < annexB.length; i++) {
               if (bytes[i] == 0 && bytes[i + 1] == 0 && bytes[i + 2] == 0 && bytes[i + 3] == 1 &&
                   (bytes[i + 4] & 0x1F) == 7) {
                 uint8_t profileIdc = bytes[i + 5];
                 uint8_t profileIop = bytes[i + 6];
                 if (profileIdc == 0x64 && (profileIop & 0x0C) == 0x0C) {
                   sawConstrainedHighSps = YES;
                 } else if (profileIdc == 0x42) {
                   sawBaselineSps = YES;
                 } else if (profileIdc == 0x64) {
                   sawUnconstrainedHighSps = YES;
                 }
               }
             }
           }];
  if (!constrainedEnc || constrainedEnc.activeProfile == CindyH264ProfileHigh) return 22;
  {
    CVPixelBufferRef pb = NULL;
    NSDictionary *attrs = @{(__bridge NSString *)kCVPixelBufferIOSurfacePropertiesKey: @{}};
    if (CVPixelBufferCreate(kCFAllocatorDefault, 320, 180, kCVPixelFormatType_32BGRA,
                            (__bridge CFDictionaryRef)attrs, &pb) != kCVReturnSuccess || !pb) {
      [constrainedEnc flushAndInvalidate];
      return 23;
    }
    CVPixelBufferLockBaseAddress(pb, 0);
    memset(CVPixelBufferGetBaseAddress(pb), 128, CVPixelBufferGetBytesPerRow(pb) * 180);
    CVPixelBufferUnlockBaseAddress(pb, 0);
    BOOL ok = [constrainedEnc encodePixelBuffer:pb pts:CMTimeMake(0, 30) duration:CMTimeMake(1, 30)];
    CVPixelBufferRelease(pb);
    [constrainedEnc flushAndInvalidate];
    if (!ok || constrainedPackets == 0 || sawUnconstrainedHighSps) {
      fprintf(stderr, "ConstrainedHigh self-test failed: packets=%lu constrained=%d baseline=%d unconstrainedHigh=%d\n",
              (unsigned long)constrainedPackets, sawConstrainedHighSps, sawBaselineSps, sawUnconstrainedHighSps);
      return 24;
    }
    if (constrainedEnc.activeProfile == CindyH264ProfileConstrainedHigh && !sawConstrainedHighSps) {
      fprintf(stderr, "ConstrainedHigh active but SPS lacked constraint flags\n");
      return 25;
    }
    if (constrainedEnc.activeProfile == CindyH264ProfileBaseline && !sawBaselineSps) {
      fprintf(stderr, "ConstrainedHigh fallback active but SPS was not Baseline\n");
      return 26;
    }
  }

  {
    AudioStreamBasicDescription asbd = {0};
    asbd.mSampleRate = 48000.0;
    asbd.mFormatID = kAudioFormatLinearPCM;
    asbd.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked | kAudioFormatFlagIsNonInterleaved;
    asbd.mBitsPerChannel = 32;
    asbd.mChannelsPerFrame = 2;
    asbd.mFramesPerPacket = 1;
    asbd.mBytesPerFrame = 4;
    asbd.mBytesPerPacket = 4;
    CMAudioFormatDescriptionRef audioFmt = NULL;
    if (CMAudioFormatDescriptionCreate(kCFAllocatorDefault, &asbd, 0, NULL, 0, NULL, NULL, &audioFmt) != noErr || !audioFmt) {
      return 27;
    }
    const size_t n = 480;
    float planar[2 * n];
    for (size_t i = 0; i < n; i++) {
      planar[i] = 0.5f;
      planar[n + i] = -0.25f;
    }
    CMBlockBufferRef blockBuf = NULL;
    OSStatus bbStatus = CMBlockBufferCreateWithMemoryBlock(
        kCFAllocatorDefault, NULL, sizeof(planar), kCFAllocatorDefault, NULL, 0, sizeof(planar), 0, &blockBuf);
    if (bbStatus != noErr || !blockBuf ||
        CMBlockBufferReplaceDataBytes(planar, blockBuf, 0, sizeof(planar)) != noErr) {
      if (blockBuf) CFRelease(blockBuf);
      CFRelease(audioFmt);
      return 28;
    }
    CMSampleTimingInfo timing = {CMTimeMake(1, 48000), CMTimeMake(0, 48000), kCMTimeInvalid};
    CMSampleBufferRef audioSample = NULL;
    OSStatus sbStatus = CMSampleBufferCreate(
        kCFAllocatorDefault, blockBuf, YES, NULL, NULL, audioFmt, (CMItemCount)n, 1, &timing, 0, NULL, &audioSample);
    CFRelease(blockBuf);
    CFRelease(audioFmt);
    if (sbStatus != noErr || !audioSample) {
      if (audioSample) CFRelease(audioSample);
      return 29;
    }
    NSData *pcm = extractAudioPcm48kStereo(audioSample);
    CFRelease(audioSample);
    if (!pcm || pcm.length != n * 2 * sizeof(float)) return 30;
    const float *samples = (const float *)pcm.bytes;
    if (fabsf(samples[0] - 0.5f) > 1e-5f || fabsf(samples[1] + 0.25f) > 1e-5f ||
        fabsf(samples[(n - 1) * 2] - 0.5f) > 1e-5f || fabsf(samples[(n - 1) * 2 + 1] + 0.25f) > 1e-5f) {
      return 31;
    }
  }

  printf("{\"ok\":true,\"encoder\":\"VideoToolbox\",\"hardware\":%s,\"lowLatency\":%s,\"highProfile\":%s,\"constrainedHighProfile\":%s,\"packets\":%lu,\"keyframes\":%lu,\"cursorCacheEncodes\":%lu,\"dirtyRectSkipVerified\":true}\n",
         enc.hardware ? "true" : "false", enc.lowLatency ? "true" : "false",
         highEnc.highProfile ? "true" : "false",
         constrainedEnc.activeProfile == CindyH264ProfileConstrainedHigh ? "true" : "false",
         (unsigned long)packetCount, (unsigned long)keyframeCount, (unsigned long)cursorCache.encodeCount);
  return 0;
}

static int listDisplays(void) {
  CGDirectDisplayID mainDisplay = CGMainDisplayID();
  uint32_t count = 0;
  if (CGGetOnlineDisplayList(0, NULL, &count) != kCGErrorSuccess) return 1;
  NSMutableData *storage = [NSMutableData dataWithLength:count * sizeof(CGDirectDisplayID)];
  CGDirectDisplayID *displayIds = storage.mutableBytes;
  if (count > 0 && CGGetOnlineDisplayList(count, displayIds, &count) != kCGErrorSuccess) return 1;
  NSMutableData *candidateStorage = [NSMutableData dataWithLength:count * sizeof(H264DisplayCandidate)];
  H264DisplayCandidate *candidates = candidateStorage.mutableBytes;
  for (uint32_t index = 0; index < count; index++) {
    CGDirectDisplayID display = displayIds[index];
    candidates[index].displayID = display;
    candidates[index].bounds = CGDisplayBounds(display);
    candidates[index].mirrorsDisplayID = CGDisplayMirrorsDisplay(display);
  }
  NSArray<NSDictionary *> *displays = selectH264OnlineDisplays(candidates, count, mainDisplay);
  NSData *json = [NSJSONSerialization dataWithJSONObject:displays options:0 error:NULL];
  if (!json || fwrite(json.bytes, 1, json.length, stdout) != json.length) return 1;
  return 0;
}

static int runKeepAwake(void) {
  signal(SIGPIPE, SIG_IGN);
  signal(SIGTERM, SIG_IGN);
  signal(SIGINT, SIG_IGN);
  CGMainDisplayID();
  H264DisplayPowerOps ops = defaultH264DisplayPowerOps(kCGNullDirectDisplay, CFSTR("Cindy remote desktop session"));
  __block H264DisplayPowerSession powerSession;
  beginH264DisplayPowerSession(&powerSession, YES, YES, 0, 50, ops);
  static atomic_bool released;
  atomic_init(&released, false);
  dispatch_queue_t queue = dispatch_queue_create("cindy.h264.keepawake", DISPATCH_QUEUE_SERIAL);
  void (^finish)(int) = ^(int code) {
    if (atomic_exchange(&released, true)) return;
    endH264DisplayPowerSession(&powerSession, ops);
    _exit(code);
  };
  static dispatch_source_t sigterm;
  sigterm = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0, queue);
  dispatch_source_set_event_handler(sigterm, ^{ finish(0); });
  dispatch_resume(sigterm);
  static dispatch_source_t sigint;
  sigint = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0, queue);
  dispatch_source_set_event_handler(sigint, ^{ finish(0); });
  dispatch_resume(sigint);
  dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
    uint8_t buf[64];
    for (;;) {
      ssize_t n = read(STDIN_FILENO, buf, sizeof(buf));
      if (n > 0) continue;
      if (n < 0 && errno == EINTR) continue;
      break;
    }
    dispatch_async(queue, ^{ finish(0); });
  });
  dispatch_main();
}

int main(int argc, const char *argv[]) {
  @autoreleasepool {
    if (argc == 2 && strcmp(argv[1], "--check") == 0) {
      return CGPreflightScreenCaptureAccess() ? 0 : 3;
    }
    if (argc == 2 && strcmp(argv[1], "--supports-audio") == 0) {
      if (@available(macOS 13.0, *)) return 0;
      return 1;
    }
    if (argc == 2 && strcmp(argv[1], "--list-displays") == 0) {
      return listDisplays();
    }
    if (argc == 2 && strcmp(argv[1], "--keep-awake") == 0) {
      return runKeepAwake();
    }
    if (argc == 2 && strcmp(argv[1], "--self-test") == 0) {
      return runSelfTest();
    }
    BOOL snapshot = argc == 3 && strcmp(argv[1], "--snapshot") == 0;
    if (!snapshot && argc < 5) {
      fprintf(stderr, "Usage: cindy-macos-h264-capture --snapshot <displayId> | <displayId> <fps> <bitrateBps> <maxEdge> [excludedWindowIds] [--cursor-overlay] [--audio] [--high-profile|--constrained-high-profile] [--post-unlock-delay-ms <ms>]\n");
      return 2;
    }

    CGMainDisplayID();
    char *end = NULL;
    const char *displayArg = argv[snapshot ? 2 : 1];
    unsigned long displayVal = strtoul(displayArg, &end, 10);
    if (*displayArg < '0' || *displayArg > '9' || *end || !displayVal || displayVal > UINT32_MAX) {
      return 2;
    }

    CGDirectDisplayID display = (CGDirectDisplayID)displayVal;
    int32_t fps = snapshot ? 15 : atoi(argv[2]);
    int32_t bitrate = snapshot ? 0 : atoi(argv[3]);
    int32_t maxEdge = snapshot ? 960 : atoi(argv[4]);
    NSString *excluded = @"";
    BOOL cursorOverlay = NO;
    BOOL captureAudio = NO;
    CindyH264Profile requestedProfile = CindyH264ProfileBaseline;
    int postUnlockDelayMs = 0;

    for (int i = 5; i < argc; i++) {
      if (strcmp(argv[i], "--cursor-overlay") == 0) {
        cursorOverlay = YES;
      } else if (strcmp(argv[i], "--audio") == 0) {
        captureAudio = YES;
      } else if (strcmp(argv[i], "--high-profile") == 0) {
        requestedProfile = CindyH264ProfileHigh;
      } else if (strcmp(argv[i], "--constrained-high-profile") == 0) {
        requestedProfile = CindyH264ProfileConstrainedHigh;
      } else if (strcmp(argv[i], "--post-unlock-delay-ms") == 0 && i + 1 < argc) {
        int val = atoi(argv[++i]);
        postUnlockDelayMs = val < 0 ? 0 : (val > 3000 ? 3000 : val);
      } else if (argv[i][0] != '-') {
        excluded = [NSString stringWithUTF8String:argv[i]];
      }
    }
    NSArray<NSNumber *> *excludedIDs = excluded.length > 0 ? parseH264ExcludedWindowIDs(excluded) : @[];
    if (excluded.length > 0 && !excludedIDs.count) return 2;

    // Wait out post-unlock display wake settle BEFORE checking CGDisplayIsOnline / pixel geometry (#15027).
    if (postUnlockDelayMs > 0) {
      usleep((useconds_t)postUnlockDelayMs * 1000u);
    }
    if (!CGDisplayIsOnline(display)) {
      return 2;
    }
    if (!CGPreflightScreenCaptureAccess()) return 3;

    CFStringRef powerReason = snapshot
        ? CFSTR("Cindy remote desktop snapshot")
        : CFSTR("Cindy remote desktop H.264 stream");
    H264DisplayPowerOps powerOps = defaultH264DisplayPowerOps(display, powerReason);
    __block H264DisplayPowerSession powerSession;
    beginH264DisplayPowerSession(&powerSession, !snapshot, !snapshot, 1500, 50, powerOps);
    static atomic_bool powerReleased;
    atomic_init(&powerReleased, false);
    dispatch_block_t releasePowerAssertions = ^{
      if (atomic_exchange(&powerReleased, true)) return;
      endH264DisplayPowerSession(&powerSession, powerOps);
    };

    size_t width = CGDisplayPixelsWide(display);
    size_t height = CGDisplayPixelsHigh(display);
    if (!width || !height) {
      CGRect bounds = CGDisplayBounds(display);
      if (isValidH264DisplayBounds(bounds)) {
        width = (size_t)bounds.size.width;
        height = (size_t)bounds.size.height;
      }
    }
    CGDisplayModeRef mode = CGDisplayCopyDisplayMode(display);
    if (mode) {
      size_t pw = CGDisplayModeGetPixelWidth(mode), ph = CGDisplayModeGetPixelHeight(mode);
      CGDisplayModeRelease(mode);
      if (pw > width && ph > height) { width = pw; height = ph; }
    }
    if (maxEdge > 0 && MAX(width, height) > 0) {
      double scale = MIN(1.0, (double)maxEdge / (double)MAX(width, height));
      width = (size_t)(width * scale);
      height = (size_t)(height * scale);
    }
    width = MAX((size_t)2, width & ~(size_t)1);
    height = MAX((size_t)2, height & ~(size_t)1);

    signal(SIGPIPE, SIG_IGN);
    signal(SIGTERM, SIG_IGN);
    signal(SIGINT, SIG_IGN);
    dispatch_queue_attr_t serialAutoPool = dispatch_queue_attr_make_with_autorelease_frequency(
        dispatch_queue_attr_make_with_qos_class(DISPATCH_QUEUE_SERIAL, QOS_CLASS_USER_INTERACTIVE, 0),
        DISPATCH_AUTORELEASE_FREQUENCY_WORK_ITEM);
    dispatch_queue_t encodeQueue = dispatch_queue_create("cindy.h264.capture", serialAutoPool);
    dispatch_queue_t audioQueue = dispatch_queue_create("cindy.h264.audio", serialAutoPool);
    dispatch_queue_t writeQueue = dispatch_queue_create("cindy.h264.stdout", serialAutoPool);
    dispatch_queue_t controlQueue = dispatch_queue_create("cindy.h264.control", DISPATCH_QUEUE_SERIAL);

    static atomic_bool gPaused;
    atomic_init(&gPaused, false);
    __block atomic_bool stopping = false;
    __block SCStream *activeStream = nil;
    __block SCStreamConfiguration *activeConfig = nil;
    __block BOOL preferNV12 = !snapshot;
    __block int32_t targetFPS = MAX(5, MIN(60, fps));
    static atomic_uint writeBacklog;
    atomic_init(&writeBacklog, 0);
    static atomic_uint audioBacklog;
    atomic_init(&audioBacklog, 0);
    __block H264ScreenOutput *activeOutput = nil;
    static H264CaptureRecovery *recovery;
    recovery = [H264CaptureRecovery new];
    recovery.suspended = snapshot;
    __block BOOL videoHeld = NO;
    __block CindyVTH264Encoder *encoder = nil;
    __block dispatch_source_t cursorTimer = nil;
    dispatch_group_t draining = dispatch_group_create();
    static atomic_int pendingStarts;
    atomic_init(&pendingStarts, 0);
    __block dispatch_block_t retireStream = nil;
    dispatch_block_t retireCapture = ^{
      activeOutput.retired = YES;
      activeOutput = nil;
      activeConfig = nil;
      activeStream = nil;
      if (retireStream) retireStream();
      retireStream = nil;
    };

    __block atomic_int exitCode;
    atomic_init(&exitCode, -1);
    H264ShutdownWatchdog *shutdownWatchdog = [[H264ShutdownWatchdog alloc] initWithAction:^{
      releasePowerAssertions();
      _exit(atomic_load(&exitCode));
    }];
    void (^shutdown)(int) = ^(int code) {
      if (!recordH264ShutdownExitCode(&exitCode, code, kExitUserStopped)) return;
      atomic_store(&stopping, true);
      [shutdownWatchdog armWithTimeoutNs:h264ShutdownTimeoutNs(atomic_load(&pendingStarts), snapshot)];
      releasePowerAssertions();
      dispatch_async(controlQueue, ^{
        if (cursorTimer) {
          dispatch_source_cancel(cursorTimer);
          cursorTimer = nil;
        }
        [recovery invalidate];
        retireCapture();
        releasePowerAssertions();
        [shutdownWatchdog armWithTimeoutNs:h264ShutdownTimeoutNs(atomic_load(&pendingStarts), snapshot)];
        dispatch_group_notify(draining, encodeQueue, ^{
          [encoder flushAndInvalidate];
          _exit(atomic_load(&exitCode));
        });
      });
    };

    static dispatch_source_t sigtermSource;
    sigtermSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGTERM, 0,
                                           dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_event_handler(sigtermSource, ^{ shutdown(0); });
    dispatch_resume(sigtermSource);
    static dispatch_source_t sigintSource;
    sigintSource = dispatch_source_create(DISPATCH_SOURCE_TYPE_SIGNAL, SIGINT, 0,
                                          dispatch_get_global_queue(QOS_CLASS_UTILITY, 0));
    dispatch_source_set_event_handler(sigintSource, ^{ shutdown(0); });
    dispatch_resume(sigintSource);

    void (^emitPacket)(NSData *, uint8_t, uint32_t) = ^(NSData *data, uint8_t flags, uint32_t durMs) {
      BOOL isCursor = (flags & kFlagCursorJson) != 0;
      BOOL isAudio = (flags & kFlagAudioPcm) != 0;
      BOOL video = !isCursor && !isAudio && !(flags & kFlagPreview);
      if (isAudio) {
        if (atomic_load(&audioBacklog) >= 8) return;
        atomic_fetch_add(&audioBacklog, 1);
      } else if (video) {
        atomic_fetch_add(&writeBacklog, 1);
      }
      dispatch_async(writeQueue, ^{
        if (atomic_load(&stopping)) {
          if (isAudio) atomic_fetch_sub(&audioBacklog, 1);
          else if (video) atomic_fetch_sub(&writeBacklog, 1);
          return;
        }
        if (!writeFramedPacket(STDOUT_FILENO, data, flags, durMs)) {
          shutdown(0);
        }
        if (isAudio) {
          atomic_fetch_sub(&audioBacklog, 1);
        } else if (video && atomic_fetch_sub(&writeBacklog, 1) == 2) {
          dispatch_async(controlQueue, ^{
            H264ScreenOutput *out = activeOutput;
            dispatch_async(encodeQueue, ^{ [out encodePendingFrame]; });
          });
        }
      });
    };

    if (!snapshot) {
      for (int attempt = 0; attempt < 2; attempt++) {
        encoder = [[CindyVTH264Encoder alloc]
          initWithWidth:(int32_t)width
                 height:(int32_t)height
                    fps:fps
             bitrateBps:bitrate
                profile:requestedProfile
               callback:^(NSData *annexB, uint8_t flags, uint32_t durationMs) {
                 if (atomic_load(&stopping)) return;
                 emitPacket(annexB, flags, durationMs);
               }];
        if (encoder || MAX(width, height) <= 2560) break;
        double scale = 2560.0 / MAX(width, height);
        width = (size_t)(width * scale) & ~(size_t)1;
        height = (size_t)(height * scale) & ~(size_t)1;
      }
      if (!encoder) {
        releasePowerAssertions();
        return 4;
      }
      if (encoder.lowLatency) {
        int32_t initialFPS = effectiveLowLatencyFPS((int64_t)encoder.width * encoder.height, encoder.bitrateBps, targetFPS);
        if (initialFPS != targetFPS) {
          targetFPS = initialFPS;
          [encoder applyBitrate:encoder.bitrateBps fps:initialFPS];
        }
      }
    }

    void (^finishSnapshot)(CVPixelBufferRef) = ^(CVPixelBufferRef pixels) {
      if (atomic_load(&stopping)) return;
      NSData *jpeg = pixels ? encodeSnapshot(pixels) : nil;
      BOOL wrote = jpeg.length && fwrite(jpeg.bytes, 1, jpeg.length, stdout) == jpeg.length && fflush(stdout) == 0;
      shutdown(wrote ? 0 : 5);
    };
    __block BOOL triedScreenshot = NO;
    recovery.schedule = ^(int64_t delay, dispatch_block_t action) {
      dispatch_after(dispatch_time(DISPATCH_TIME_NOW, delay), controlQueue, ^{
        if (!atomic_load(&stopping)) action();
      });
    };
    recovery.exhausted = ^{ shutdown(5); };
    recovery.reset = ^(BOOL startupFailure) {
      if (startupFailure && activeStream) preferNV12 = NO;
      retireCapture();
      [encoder requestKeyframe];
    };
    recovery.start = ^(uint64_t thisGen, int contentAttempt) {
      if (atomic_load(&stopping)) return;
      [SCShareableContent getShareableContentExcludingDesktopWindows:NO
                                                   onScreenWindowsOnly:NO
                                                     completionHandler:^(SCShareableContent *content, NSError *error) {
        dispatch_async(controlQueue, ^{
          if (atomic_load(&stopping) || recovery.generation != thisGen) return;
          SCDisplay *target = nil;
          if (!error && content) {
            for (SCDisplay *cand in content.displays) {
              if (cand.displayID == display) { target = cand; break; }
            }
          }
          NSMutableArray<SCWindow *> *excludedWins = [NSMutableArray array];
          BOOL exclusionReady = YES;
          if (target && excludedIDs.count > 0) {
            exclusionReady = selectH264ExcludedWindows(
              excludedIDs,
              content.windows,
              CGDisplayBounds(target.displayID),
              ^BOOL(CGWindowID wid, CGRect *boundsOut, BOOL *onScreenOut) {
                return h264WindowPlacement(wid, boundsOut, onScreenOut);
              },
              excludedWins
            );
          }
          if (!target || !exclusionReady) {
            [recovery retryContent:thisGen attempt:contentAttempt];
            return;
          }

          SCContentFilter *filter = [[SCContentFilter alloc] initWithDisplay:target excludingWindows:excludedWins];
          SCStreamConfiguration *cfg = [SCStreamConfiguration new];
          cfg.width = width;
          cfg.height = height;
          cfg.minimumFrameInterval = captureInterval(targetFPS);
          cfg.showsCursor = !cursorOverlay;
          cfg.pixelFormat = preferNV12 ? kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange : kCVPixelFormatType_32BGRA;
          if (captureAudio && !snapshot) {
            if (@available(macOS 13.0, *)) {
              cfg.capturesAudio = YES;
              cfg.sampleRate = 48000;
              cfg.channelCount = 2;
              cfg.excludesCurrentProcessAudio = YES;
            }
          }
          activeConfig = cfg;
          cfg.queueDepth = MAX(width, height) > 2560 ? 4 : 3;

          if (@available(macOS 14.0, *)) {
            if (snapshot && !triedScreenshot) {
              triedScreenshot = YES;
              [SCScreenshotManager captureSampleBufferWithFilter:filter configuration:cfg
                completionHandler:^(CMSampleBufferRef sample, NSError *shotError) {
                  CVPixelBufferRef pixels = !shotError && sample && CMSampleBufferIsValid(sample)
                      ? CMSampleBufferGetImageBuffer(sample) : NULL;
                  if (pixels) {
                    finishSnapshot(pixels);
                    return;
                  }
                  dispatch_async(controlQueue, ^{
                    if (!atomic_load(&stopping) && recovery.generation == thisGen) [recovery begin:0];
                  });
                }];
              return;
            }
          }

          H264ScreenOutput *out = [H264ScreenOutput new];
          out.encoder = encoder;
          out.encodeQueue = encodeQueue;
          __weak H264ScreenOutput *weakOutput = out;
          encoder.onFrameDropped = ^(uintptr_t submission) {
            dispatch_async(encodeQueue, ^{ [weakOutput retryDroppedFrame:submission]; });
          };
          out.writeBacklog = &writeBacklog;
          if (snapshot) out.onSnapshot = finishSnapshot;
          if (captureAudio && !snapshot) {
            out.onAudioPcm = ^(NSData *pcmData, uint32_t durationMs) {
              if (!atomic_load(&stopping)) emitPacket(pcmData, kFlagAudioPcm, durationMs);
            };
          }
          out.pausedFlag = &gPaused;
          out.held = videoHeld;
          out.onFirstFrame = ^{
            dispatch_async(controlQueue, ^{ [recovery firstFrame:thisGen]; });
          };
          out.onStreamStopped = ^(BOOL userStopped) {
            dispatch_async(controlQueue, ^{
              if (userStopped) {
                shutdown(kExitUserStopped);
                return;
              }
              if (atomic_load(&stopping)) return;
              [recovery restart:thisGen];
            });
          };
          out.onFrameStopped = ^{
            dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 50 * NSEC_PER_MSEC), controlQueue, ^{
              H264ScreenOutput *strongOut = weakOutput;
              if (!atomic_load(&stopping) && strongOut && !strongOut.retired &&
                  recovery.generation == thisGen) {
                [recovery restart:thisGen];
              }
            });
          };

          SCStream *stream = [[SCStream alloc] initWithFilter:filter configuration:cfg delegate:out];
          NSError *addErr = nil;
          if (![stream addStreamOutput:out type:SCStreamOutputTypeScreen sampleHandlerQueue:encodeQueue error:&addErr]) {
            [recovery restart:thisGen];
            return;
          }
          if (captureAudio && !snapshot) {
            if (@available(macOS 13.0, *)) {
              NSError *audioErr = nil;
              [stream addStreamOutput:out type:SCStreamOutputTypeAudio sampleHandlerQueue:audioQueue error:&audioErr];
            }
          }
          if (@available(macOS 12.3, *)) {
            atomic_fetch_add(&pendingStarts, 1);
            if (atomic_load(&stopping) || recovery.generation != thisGen) {
              if (atomic_fetch_sub(&pendingStarts, 1) - 1 == 0 && atomic_load(&stopping)) {
                [shutdownWatchdog armWithTimeoutNs:kH264ShutdownDrainTimeoutNs];
              }
              return;
            }
            activeStream = stream;
            activeOutput = out;
            recovery.startInFlight = YES;
            retireStream = startH264StreamTracked(
              stream,
              controlQueue,
              draining,
              &pendingStarts,
              YES,
              ^(NSError *err) {
                if (out.onStreamStopped) out.onStreamStopped(isUserStoppedStreamError(err));
              },
              ^(NSError *err) {
                if (err && isUserStoppedStreamError(err)) shutdown(kExitUserStopped);
                if (atomic_load(&pendingStarts) == 0) {
                  recovery.startInFlight = NO;
                  if (atomic_load(&stopping)) {
                    [shutdownWatchdog armWithTimeoutNs:kH264ShutdownDrainTimeoutNs];
                  }
                }
              }
            );
          }
        });
      }];
    };
    dispatch_async(controlQueue, ^{ [recovery begin:0]; });

    if (cursorOverlay) {
      CindyCursorImageCache *cursorCache = [CindyCursorImageCache new];
      __block NSData *lastCursorJson = nil;
      __block BOOL cursorInFlight = NO;
      cursorTimer = dispatch_source_create(DISPATCH_SOURCE_TYPE_TIMER, 0, 0, controlQueue);
      dispatch_source_set_timer(cursorTimer, DISPATCH_TIME_NOW, NSEC_PER_SEC / 60, NSEC_PER_MSEC);
      dispatch_source_set_event_handler(cursorTimer, ^{
        if (atomic_load(&stopping) || atomic_load(&gPaused) || cursorInFlight) return;
        cursorInFlight = YES;
        CGRect bounds = CGDisplayBounds(display);
        dispatch_async(dispatch_get_main_queue(), ^{
          NSDictionary *cursorDict = readCursorForBounds(bounds, cursorCache);
          NSData *jsonData = cursorDict
              ? [NSJSONSerialization dataWithJSONObject:cursorDict options:0 error:nil]
              : [@"null" dataUsingEncoding:NSUTF8StringEncoding];
          dispatch_async(controlQueue, ^{
            cursorInFlight = NO;
            if (atomic_load(&stopping) || atomic_load(&gPaused) || !jsonData) return;
            if (!lastCursorJson || ![lastCursorJson isEqualToData:jsonData]) {
              lastCursorJson = jsonData;
              emitPacket(jsonData, kFlagCursorJson, 17);
            }
          });
        });
      });
      dispatch_resume(cursorTimer);
    }

    if (!snapshot) dispatch_async(dispatch_get_global_queue(QOS_CLASS_UTILITY, 0), ^{
      int cmd;
      while ((cmd = fgetc(stdin)) != EOF) {
        if (cmd == 'v') {
          char line[48];
          int rate, newFPS, held;
          if (!fgets(line, sizeof(line), stdin)) break;
          if (!parseVideoControl(line, &rate, &newFPS, &held)) continue;
          dispatch_async(controlQueue, ^{
            if (atomic_load(&stopping)) return;
            H264ScreenOutput *out = activeOutput;
            videoHeld = held != 0;
            recovery.suspended = videoHeld || atomic_load(&gPaused);
            int32_t appliedFPS = encoder.lowLatency
                ? effectiveLowLatencyFPS((int64_t)encoder.width * encoder.height, rate, newFPS)
                : MAX(5, MIN(60, newFPS));
            if (targetFPS != appliedFPS) {
              targetFPS = appliedFPS;
              activeConfig.minimumFrameInterval = captureInterval(appliedFPS);
              if (activeStream && activeConfig) {
                [activeStream updateConfiguration:activeConfig completionHandler:^(NSError *err) {
                  if (err && out.onStreamStopped) out.onStreamStopped(isUserStoppedStreamError(err));
                }];
              }
            }
            dispatch_async(encodeQueue, ^{
              [encoder applyBitrate:rate fps:appliedFPS];
              out.held = held != 0;
              [out encodePendingFrame];
            });
          });
        } else if (cmd == 'j') {
          dispatch_async(controlQueue, ^{
            if (atomic_load(&stopping)) return;
            H264ScreenOutput *out = activeOutput;
            if (out) dispatch_async(encodeQueue, ^{ [out sendPreview:emitPacket]; });
          });
        } else if (cmd == 'f') {
          dispatch_async(controlQueue, ^{
            if (atomic_load(&stopping)) return;
            H264ScreenOutput *out = activeOutput;
            if (out) dispatch_async(encodeQueue, ^{ [out refreshIdleFrame]; });
          });
        } else if (cmd == 'k') {
          [encoder requestKeyframe];
          dispatch_async(controlQueue, ^{
            H264ScreenOutput *out = activeOutput;
            if (out) {
              dispatch_async(encodeQueue, ^{ [out reencodeCachedKeyframe]; });
            }
          });
        } else if (cmd == 'p') {
          atomic_store(&gPaused, true);
          dispatch_async(controlQueue, ^{ recovery.suspended = YES; });
        } else if (cmd == 'r') {
          atomic_store(&gPaused, false);
          [encoder requestKeyframe];
          dispatch_async(controlQueue, ^{
            recovery.suspended = videoHeld;
            H264ScreenOutput *out = activeOutput;
            if (out) {
              dispatch_async(encodeQueue, ^{ [out reencodeCachedKeyframe]; });
            }
          });
        }
      }
      shutdown(0);
    });

    dispatch_main();
  }
}
