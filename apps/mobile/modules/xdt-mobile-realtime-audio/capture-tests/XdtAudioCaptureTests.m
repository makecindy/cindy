#import <XCTest/XCTest.h>
#include "../ios/XdtAudioCapture.m"

static const float MutedLevel = 0.25f;
static const float LiveLevel = 0.5f;

@interface RunningEngine : NSObject
@property(nonatomic) BOOL isRunning;
- (void)stop;
@end
@implementation RunningEngine
- (void)stop { self.isRunning = NO; }
@end

@interface XdtAudioCapture (Fixture)
- (void)prepareAtRate:(double)rate;
- (AVAudioEngine *)prepareOfflinePlaybackAtRate:(double)rate error:(NSError **)error;
- (void)feed:(float)level frames:(UInt32)frames channels:(UInt32)channels;
- (void)stopEngine;
- (double)wallTimeForFeed:(NSUInteger)index;
@end
@implementation XdtAudioCapture (Fixture)
- (void)prepareAtRate:(double)rate {
  RunningEngine *engine = [RunningEngine new];
  engine.isRunning = YES;
  _engine = (AVAudioEngine *)engine;
  _inputSampleRate = rate;
  _targetRate = 16000;
  _sourceFrames = _outputFrames = 0;
  _chunkIndex = 0;
  _pending = [NSMutableData new];
  _hostAnchor = 1000;
  _wallAnchor = 5000;
  ResetRing(_ring);
}
- (AVAudioEngine *)prepareOfflinePlaybackAtRate:(double)rate error:(NSError **)error {
  AVAudioFormat *format = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                           sampleRate:rate
                                                             channels:1
                                                          interleaved:NO];
  AVAudioEngine *engine = [AVAudioEngine new];
  if (![engine enableManualRenderingMode:AVAudioEngineManualRenderingModeOffline
                                  format:format
                       maximumFrameCount:480
                                   error:error]) {
    return nil;
  }
  AVAudioPlayerNode *player = [AVAudioPlayerNode new];
  [engine attachNode:player];
  [engine connect:player to:engine.mainMixerNode format:format];
  if (![engine startAndReturnError:error]) return nil;
  _engine = engine;
  _player = player;
  _playbackFormat = format;
  _playbackRate = rate;
  _activePlaybackItemId = nil;
  _activePlaybackStartMs = 0;
  _activePlaybackQueuedMs = 0;
  _scheduledEndMs = 0;
  return engine;
}
- (void)feed:(float)level frames:(UInt32)frames channels:(UInt32)channels {
  float samples[MaxFrames];
  for (UInt32 i = 0; i < MaxFrames; i++) samples[i] = level;
  AudioBufferList input = {1, {{channels, (UInt32)(frames * sizeof(float)), samples}}};
  AudioTimeStamp time = {0};
  time.mFlags = kAudioTimeStampHostTimeValid;
  time.mHostTime = _hostAnchor + (uint64_t)((atomic_load(&_ring->written) * 20.0) / _hostTicksToMs);
  Capture(_ring, &time, frames, &input);
}
- (void)stopEngine { [_engine stop]; }
- (double)wallTimeForFeed:(NSUInteger)index { return _wallAnchor + index * 20.0; }
@end

@interface XdtAudioCaptureTests : XCTestCase
@end
@implementation XdtAudioCaptureTests

- (XdtAudioCapture *)captureAtRate:(double)rate muted:(BOOL)muted round:(int64_t)round {
  XdtAudioCapture *capture = [XdtAudioCapture new];
  [capture resetCaptureMuted:muted round:round];
  [capture prepareAtRate:rate];
  return capture;
}

- (NSUInteger)liveSamplesIn:(NSArray<NSDictionary *> *)packets round:(int64_t)round {
  NSUInteger count = 0;
  for (NSDictionary *packet in packets) {
    XCTAssertEqualObjects(packet[@"captureRound"], @(round));
    NSData *pcm = [[NSData alloc] initWithBase64EncodedString:packet[@"base64Pcm16"] options:0];
    const int16_t *samples = pcm.bytes;
    for (NSUInteger i = 0; i < pcm.length / sizeof(int16_t); i++) {
      XCTAssertEqual(samples[i], (int16_t)(LiveLevel * INT16_MAX));
      count++;
    }
  }
  return count;
}

- (void)testUnmuteKeepsOnlyBuffersRecordedAfterTheBoundary {
  for (NSNumber *rate in @[@44100, @48000]) {
    const UInt32 frames = rate.unsignedIntValue / 50;
    XdtAudioCapture *capture = [self captureAtRate:rate.doubleValue muted:YES round:1];
    [capture feed:MutedLevel frames:frames channels:1];
    XCTAssertTrue([capture updateCaptureMuted:NO round:2]);
    [capture feed:MutedLevel frames:frames channels:1];
    for (NSUInteger i = 0; i < 4; i++) [capture feed:LiveLevel frames:frames channels:1];
    NSMutableArray *packets = [[capture drain] mutableCopy];
    XCTAssertEqualWithAccuracy([packets.firstObject[@"capturedAt"] doubleValue], [capture wallTimeForFeed:2], 0.1);
    [capture stopEngine];
    [packets addObjectsFromArray:[capture drain]];
    XCTAssertEqual([self liveSamplesIn:packets round:2], 1280u);
  }
}

- (void)testMuteCycleBetweenDrainsNeverJoinsTwoRounds {
  XdtAudioCapture *capture = [self captureAtRate:16000 muted:NO round:0];
  [capture feed:MutedLevel frames:320 channels:1];
  [capture drain];
  XCTAssertTrue([capture updateCaptureMuted:YES round:1]);
  XCTAssertTrue([capture updateCaptureMuted:NO round:2]);
  XCTAssertEqual([capture drain].count, 0u);
  [capture feed:MutedLevel frames:320 channels:1];
  [capture feed:LiveLevel frames:640 channels:1];
  XCTAssertEqual([self liveSamplesIn:[capture drain] round:2], 640u);
}

- (void)testStoppedCaptureDropsATailFromAnEarlierRound {
  XdtAudioCapture *capture = [self captureAtRate:16000 muted:NO round:0];
  [capture feed:MutedLevel frames:320 channels:1];
  [capture drain];
  [capture updateCaptureMuted:YES round:1];
  [capture updateCaptureMuted:NO round:2];
  [capture stopEngine];
  XCTAssertEqual([capture drain].count, 0u);
}

- (void)testEmptyCallbacksDoNotConsumeTheBoundaryBuffer {
  XdtAudioCapture *capture = [self captureAtRate:16000 muted:YES round:1];
  [capture updateCaptureMuted:NO round:2];
  [capture feed:MutedLevel frames:0 channels:1];
  [capture feed:MutedLevel frames:320 channels:0];
  [capture feed:MutedLevel frames:320 channels:1];
  [capture feed:LiveLevel frames:640 channels:1];
  [capture stopEngine];
  XCTAssertEqual([self liveSamplesIn:[capture drain] round:2], 640u);
}

- (void)testRestartInheritsTheLatestStateAndANewCaptureClearsIt {
  XdtAudioCapture *capture = [self captureAtRate:16000 muted:NO round:0];
  [capture updateCaptureMuted:YES round:1];
  [capture prepareAtRate:16000];
  [capture feed:MutedLevel frames:640 channels:1];
  XCTAssertEqual([capture drain].count, 0u);
  [capture updateCaptureMuted:NO round:2];
  [capture prepareAtRate:16000];
  [capture feed:LiveLevel frames:640 channels:1];
  [capture stopEngine];
  XCTAssertEqual([self liveSamplesIn:[capture drain] round:2], 640u);
  [capture resetCaptureMuted:NO round:0];
  [capture prepareAtRate:16000];
  [capture feed:LiveLevel frames:640 channels:1];
  [capture stopEngine];
  XCTAssertEqual([self liveSamplesIn:[capture drain] round:0], 640u);
}

- (void)testRepeatedAndOutdatedRequests {
  XdtAudioCapture *capture = [self captureAtRate:16000 muted:NO round:4];
  XCTAssertTrue([capture updateCaptureMuted:NO round:4]);
  [capture feed:LiveLevel frames:640 channels:1];
  XCTAssertFalse([capture updateCaptureMuted:YES round:4]);
  XCTAssertFalse([capture updateCaptureMuted:YES round:3]);
  XCTAssertFalse(capture.captureMuted);
  XCTAssertEqual(capture.captureRound, 4);
  [capture stopEngine];
  XCTAssertEqual([self liveSamplesIn:[capture drain] round:4], 640u);
}

- (void)enqueueReply:(NSString *)itemId ms:(int)ms done:(BOOL)done into:(XdtAudioCapture *)capture {
  const int chunkFrames = 2400;
  NSMutableData *pcm = [NSMutableData dataWithLength:chunkFrames * sizeof(int16_t)];
  int16_t *samples = pcm.mutableBytes;
  for (int i = 0; i < chunkFrames; i++) samples[i] = 8000;
  for (int elapsed = 0; elapsed < ms; elapsed += 100) {
    const BOOL isLast = done && elapsed + 100 >= ms;
    XCTAssertTrue([capture enqueuePlaybackItemId:itemId pcm16:pcm sampleRate:24000 done:isLast]);
  }
}

- (void)renderEngine:(AVAudioEngine *)engine ms:(int)ms {
  AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:engine.manualRenderingFormat
                                                           frameCapacity:480];
  for (int remaining = ms * 24; remaining > 0; remaining -= 480) {
    NSError *error = nil;
    const AVAudioFrameCount frames = (AVAudioFrameCount)MIN(remaining, 480);
    const AVAudioEngineManualRenderingStatus status = [engine renderOffline:frames toBuffer:buffer error:&error];
    XCTAssertEqual(status, AVAudioEngineManualRenderingStatusSuccess);
    XCTAssertNil(error);
  }
}

- (void)testStopPlaybackAfterCompletedReplyReportsCurrentReplyDuration {
  NSError *error = nil;
  XdtAudioCapture *capture = [XdtAudioCapture new];
  AVAudioEngine *engine = [capture prepareOfflinePlaybackAtRate:24000 error:&error];
  XCTAssertNotNil(engine);
  XCTAssertNil(error);

  [self enqueueReply:@"greeting" ms:2000 done:YES into:capture];
  [self renderEngine:engine ms:6000];
  [self enqueueReply:@"reply-1" ms:6000 done:YES into:capture];
  [self renderEngine:engine ms:1000];

  NSDictionary *stopped = [capture stopPlayback];
  XCTAssertEqualObjects(stopped[@"itemId"], @"reply-1");
  XCTAssertEqual([stopped[@"playedMs"] integerValue], 1000);

  [self enqueueReply:@"reply-2" ms:6000 done:YES into:capture];
  [self renderEngine:engine ms:1000];

  NSDictionary *afterInterrupt = [capture stopPlayback];
  XCTAssertEqualObjects(afterInterrupt[@"itemId"], @"reply-2");
  XCTAssertEqual([afterInterrupt[@"playedMs"] integerValue], 1000);
  [capture stop];
}

- (void)testStopPlaybackAfterLongIdleAndMidStreamStallReportsActualPlayedDuration {
  NSError *error = nil;
  XdtAudioCapture *first = [XdtAudioCapture new];
  AVAudioEngine *firstEngine = [first prepareOfflinePlaybackAtRate:24000 error:&error];
  XCTAssertNotNil(firstEngine);
  XCTAssertNil(error);

  [self enqueueReply:@"r1" ms:3000 done:YES into:first];
  [self renderEngine:firstEngine ms:9000];
  [self enqueueReply:@"r2" ms:20000 done:YES into:first];
  [self renderEngine:firstEngine ms:2000];

  NSDictionary *secondStopped = [first stopPlayback];
  XCTAssertEqualObjects(secondStopped[@"itemId"], @"r2");
  XCTAssertEqual([secondStopped[@"playedMs"] integerValue], 2000);
  [first stop];

  XdtAudioCapture *stalled = [XdtAudioCapture new];
  AVAudioEngine *stalledEngine = [stalled prepareOfflinePlaybackAtRate:24000 error:&error];
  XCTAssertNotNil(stalledEngine);
  XCTAssertNil(error);

  [self enqueueReply:@"r3" ms:1000 done:NO into:stalled];
  [self renderEngine:stalledEngine ms:3000];
  [self enqueueReply:@"r3" ms:5000 done:YES into:stalled];
  [self renderEngine:stalledEngine ms:500];

  NSDictionary *stalledStopped = [stalled stopPlayback];
  XCTAssertEqualObjects(stalledStopped[@"itemId"], @"r3");
  XCTAssertEqual([stalledStopped[@"playedMs"] integerValue], 1500);
  [stalled stop];
}
@end
