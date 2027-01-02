#import <objc/runtime.h>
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

@interface FakeInput : NSObject
@property(nonatomic) BOOL isVoiceProcessingEnabled;
@property(nonatomic) AVAudioFormat *format;
@property(nonatomic) NSUInteger voiceProcessingCalls;
@property(nonatomic) BOOL ignoresVoiceProcessing;
@end
@implementation FakeInput
- (AVAudioFormat *)outputFormatForBus:(AVAudioNodeBus)bus { return self.format; }
- (AVAudioFormat *)inputFormatForBus:(AVAudioNodeBus)bus { return self.format; }
- (BOOL)setVoiceProcessingEnabled:(BOOL)enabled error:(NSError **)error {
  self.voiceProcessingCalls++;
  self.isVoiceProcessingEnabled = enabled && !self.ignoresVoiceProcessing;
  return YES;
}
@end

@interface FakeEngine : RunningEngine
@property(nonatomic) FakeInput *inputNode;
@property(nonatomic) NSUInteger starts;
@property(nonatomic) NSUInteger connections;
@end
@implementation FakeEngine
- (void)disconnectNodeInput:(id)node {}
- (void)attachNode:(id)node {}
- (void)detachNode:(id)node {}
- (id)mainMixerNode { return nil; }
- (void)prepare {}
- (void)stop { self.isRunning = NO; }
- (void)connect:(id)from to:(id)to format:(AVAudioFormat *)format { self.connections++; }
- (BOOL)startAndReturnError:(NSError **)error { self.starts++; self.isRunning = YES; return YES; }
@end

static FakeEngine *NextEngine;
static id NewFakeEngine(id cls, SEL selector) NS_RETURNS_RETAINED;
static id NewFakeEngine(id cls, SEL selector) { return NextEngine; }

@interface XdtAudioCapture (Fixture)
- (void)useEngine:(id)engine;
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
- (void)useEngine:(id)engine {
  _engine = engine;
  if (!_sink) {
    _sink = [[AVAudioSinkNode alloc] initWithReceiverBlock:^OSStatus(
      const AudioTimeStamp *time, AVAudioFrameCount frames, const AudioBufferList *data) { return noErr; }];
  }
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
    XCTAssertEqual([capture enqueuePlaybackItemId:itemId pcm16:pcm sampleRate:24000 done:isLast],
                   XdtPlaybackEnqueueResultQueued);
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

- (FakeEngine *)fakeEngineAtRate:(double)rate {
  FakeEngine *engine = [FakeEngine new];
  engine.inputNode = [FakeInput new];
  engine.inputNode.isVoiceProcessingEnabled = YES;
  engine.inputNode.format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate channels:1];
  return engine;
}

- (void)testRepeatedRestartsKeepTheEngineAndFollowTheNewFormat {
  XdtAudioCapture *capture = [self captureAtRate:48000 muted:NO round:0];
  FakeEngine *engine = [self fakeEngineAtRate:48000];
  [capture useEngine:engine];
  NSInteger lastIndex = -1;
  for (NSNumber *rate in @[@48000, @24000, @16000, @48000]) {
    engine.isRunning = NO;
    engine.inputNode.format = [[AVAudioFormat alloc] initStandardFormatWithSampleRate:rate.doubleValue channels:1];
    NSError *error = nil;
    XCTAssertTrue([capture restartAfterConfigurationChange:&error]);
    XCTAssertFalse(capture.receivedFrames);
    for (int i = 0; i < 4; i++) [capture feed:LiveLevel frames:rate.unsignedIntValue / 50 channels:1];
    XCTAssertTrue(capture.receivedFrames);
    NSArray *packets = [capture drain];
    XCTAssertEqual([self liveSamplesIn:packets round:0] / 16, lastIndex < 0 ? 50u : 80u);
    for (NSDictionary *packet in packets) {
      XCTAssertEqual([packet[@"chunkIndex"] integerValue], lastIndex + 1);
      lastIndex++;
    }
  }
  XCTAssertEqual((id)capture.engine, (id)engine);
  XCTAssertEqual(engine.starts, 4u);
  XCTAssertEqual(engine.inputNode.voiceProcessingCalls, 0u);
  XCTAssertTrue(capture.voiceProcessingActive);
  engine.inputNode.isVoiceProcessingEnabled = NO;
  XCTAssertTrue([capture restartAfterConfigurationChange:nil]);
  XCTAssertFalse(capture.voiceProcessingActive);
}

- (void)testRestartFailsWithoutAUsableMicrophoneFormat {
  XdtAudioCapture *capture = [self captureAtRate:48000 muted:NO round:0];
  FakeEngine *engine = [self fakeEngineAtRate:48000];
  engine.inputNode.format = nil;
  [capture useEngine:engine];
  NSError *error = nil;
  XCTAssertFalse([capture restartAfterConfigurationChange:&error]);
  XCTAssertNotNil(error);
  XCTAssertEqual(engine.starts, 0u);
}

- (void)testRestartFinishesACompletedReplyOnceAndKeepsItsHeardPosition {
  NSError *error = nil;
  XdtAudioCapture *capture = [XdtAudioCapture new];
  AVAudioEngine *engine = [capture prepareOfflinePlaybackAtRate:24000 error:&error];
  XCTAssertNotNil(engine);
  NSMutableArray<NSString *> *finished = [NSMutableArray new];
  capture.onPlaybackFinished = ^(NSString *itemId, double playedMs) { [finished addObject:itemId]; };

  [self enqueueReply:@"reply" ms:1000 done:NO into:capture];
  [self renderEngine:engine ms:400];
  [capture drain];
  [engine stop];
  XCTAssertEqual([capture enqueuePlaybackItemId:@"reply" pcm16:[NSMutableData dataWithLength:4800]
                                     sampleRate:24000 done:NO], XdtPlaybackEnqueueResultEngineStopped);
  [capture useEngine:[self fakeEngineAtRate:48000]];
  XCTAssertTrue([capture restartAfterConfigurationChange:&error]);
  XCTAssertEqualWithAccuracy([[capture stopPlayback][@"playedMs"] doubleValue], 400, 25);

  XdtAudioCapture *completed = [XdtAudioCapture new];
  AVAudioEngine *completedEngine = [completed prepareOfflinePlaybackAtRate:24000 error:&error];
  completed.onPlaybackFinished = capture.onPlaybackFinished;
  [self enqueueReply:@"greeting" ms:300 done:YES into:completed];
  [completedEngine stop];
  [completed useEngine:[self fakeEngineAtRate:48000]];
  XCTAssertTrue([completed restartAfterConfigurationChange:&error]);
  [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.3]];
  XCTAssertEqualObjects(finished, @[@"greeting"]);
}

- (void)testStoppingAfterAConfigurationChangeDoesNotReportTheReplyAsFinished {
  NSError *error = nil;
  XdtAudioCapture *capture = [XdtAudioCapture new];
  AVAudioEngine *engine = [capture prepareOfflinePlaybackAtRate:24000 error:&error];
  XCTAssertNotNil(engine);
  __block NSUInteger finished = 0;
  capture.onPlaybackFinished = ^(NSString *itemId, double playedMs) { finished++; };
  [self enqueueReply:@"reply" ms:300 done:YES into:capture];
  [engine stop];
  [capture useEngine:[self fakeEngineAtRate:48000]];
  XCTAssertTrue([capture restartAfterConfigurationChange:&error]);
  [capture stop];
  [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
  XCTAssertEqual(finished, 0u);
}

- (BOOL)start:(XdtAudioCapture *)capture onEngine:(FakeEngine *)engine {
  Class meta = object_getClass(AVAudioEngine.class);
  IMP original = class_getMethodImplementation(meta, @selector(new));
  NextEngine = engine;
  class_replaceMethod(meta, @selector(new), (IMP)NewFakeEngine, "@@:");
  NSError *error = nil;
  const BOOL started = [capture startWithSampleRate:16000 voiceProcessing:YES playbackSampleRate:24000
                               allowCarRouteFallback:NO error:&error];
  class_replaceMethod(meta, @selector(new), original, "@@:");
  NextEngine = nil;
  return started;
}

- (void)testRebuildingAfterAFailedRestartFinishesTheDroppedReplyOnceUnlessCancelled {
  for (NSNumber *cancelled in @[@NO, @YES]) {
    NSError *error = nil;
    XdtAudioCapture *capture = [XdtAudioCapture new];
    AVAudioEngine *engine = [capture prepareOfflinePlaybackAtRate:24000 error:&error];
    XCTAssertNotNil(engine);
    NSMutableArray<NSString *> *finished = [NSMutableArray new];
    capture.onPlaybackFinished = ^(NSString *itemId, double playedMs) { [finished addObject:itemId]; };
    [self enqueueReply:@"reply" ms:300 done:YES into:capture];
    [engine stop];
    FakeEngine *broken = [self fakeEngineAtRate:48000];
    broken.inputNode.format = nil;
    [capture useEngine:broken];
    XCTAssertFalse([capture restartAfterConfigurationChange:&error]);
    [capture tearDownEngine];
    XCTAssertTrue([self start:capture onEngine:[self fakeEngineAtRate:48000]]);
    XCTAssertTrue(capture.hasUnfinishedPlayback);
    if (cancelled.boolValue) [capture stopPlayback];
    [NSRunLoop.mainRunLoop runUntilDate:[NSDate dateWithTimeIntervalSinceNow:0.2]];
    XCTAssertEqualObjects(finished, cancelled.boolValue ? @[] : @[@"reply"]);
    XCTAssertFalse(capture.hasUnfinishedPlayback);
    [capture stop];
  }
}

- (void)testStartReportsWhetherVoiceProcessingIsReallyOn {
  XdtAudioCapture *capture = [XdtAudioCapture new];
  FakeEngine *engine = [self fakeEngineAtRate:48000];
  XCTAssertTrue([self start:capture onEngine:engine]);
  XCTAssertTrue(capture.voiceProcessingActive);
  engine = [self fakeEngineAtRate:48000];
  engine.inputNode.isVoiceProcessingEnabled = NO;
  engine.inputNode.ignoresVoiceProcessing = YES;
  XCTAssertTrue([self start:capture onEngine:engine]);
  XCTAssertFalse(capture.voiceProcessingActive);
  [capture stop];
}
@end
