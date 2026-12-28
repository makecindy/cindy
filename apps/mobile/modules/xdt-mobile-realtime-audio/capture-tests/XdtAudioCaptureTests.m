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
@end
