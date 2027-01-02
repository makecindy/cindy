#import "XdtAudioCapture.h"
#import <stdatomic.h>
#import <mach/mach_time.h>
#import <math.h>

// 4 MiB, allocated before engine.start. At a 10ms I/O period the ring tolerates
// 2.56s of consumer starvation. Overflow is an explicit incomplete-capture error.
enum { SlotCount = 256, MaxFrames = 4096 };
typedef struct { float samples[MaxFrames]; UInt32 frames; uint64_t hostTime; uint64_t muteState; bool crossesMute; } AudioSlot;
typedef struct {
  AudioSlot slots[SlotCount];
  _Atomic(uint32_t) written;
  _Atomic(uint32_t) read;
  _Atomic(bool) overflow;
  _Atomic(uint64_t) muteState;
  uint64_t capturedMuteState;
} AudioRing;
_Static_assert(ATOMIC_LLONG_LOCK_FREE == 2 && sizeof(uint64_t) == sizeof(long long), "Mute state must stay lock-free.");

static uint64_t PackMuteState(BOOL muted, int64_t round) { return ((uint64_t)round << 1) | (muted ? 1 : 0); }

static void ResetRing(AudioRing *ring) {
  atomic_store(&ring->written, 0);
  atomic_store(&ring->read, 0);
  atomic_store(&ring->overflow, false);
  ring->capturedMuteState = atomic_load(&ring->muteState);
}

static OSStatus Capture(AudioRing *ring, const AudioTimeStamp *time,
                        AVAudioFrameCount frames, const AudioBufferList *input) {
  UInt32 channels = 0;
  for (UInt32 b = 0; b < input->mNumberBuffers; b++) channels += input->mBuffers[b].mNumberChannels;
  if (channels == 0 || frames == 0) return noErr;
  uint32_t written = atomic_load_explicit(&ring->written, memory_order_relaxed);
  uint32_t read = atomic_load_explicit(&ring->read, memory_order_acquire);
  if (frames > MaxFrames || written - read >= SlotCount) {
    atomic_store_explicit(&ring->overflow, true, memory_order_release);
    return noErr;
  }
  AudioSlot *slot = &ring->slots[written % SlotCount];
  slot->muteState = atomic_load_explicit(&ring->muteState, memory_order_acquire);
  slot->crossesMute = slot->muteState != ring->capturedMuteState;
  ring->capturedMuteState = slot->muteState;
  for (UInt32 f = 0; f < frames; f++) {
    float sample = 0;
    for (UInt32 b = 0; b < input->mNumberBuffers; b++) {
      const AudioBuffer *buffer = &input->mBuffers[b];
      const float *data = buffer->mData;
      for (UInt32 c = 0; c < buffer->mNumberChannels; c++) {
        sample += data ? data[f * buffer->mNumberChannels + c] : 0;
      }
    }
    slot->samples[f] = sample / channels;
  }
  slot->frames = frames;
  slot->hostTime = (time->mFlags & kAudioTimeStampHostTimeValid) ? time->mHostTime : mach_absolute_time();
  atomic_store_explicit(&ring->written, written + 1, memory_order_release);
  return noErr;
}

static double CueGain(double t, double attack, double decayAt, double duration, double volume, double bodyVolume) {
  const double silent = 0.0001;
  if (t < attack) {
    double p = attack > 0 ? fmin(1.0, fmax(0.0, t / attack)) : 1.0;
    return silent * pow(volume / silent, p);
  }
  if (t < decayAt) {
    double p = (decayAt > attack) ? fmin(1.0, fmax(0.0, (t - attack) / (decayAt - attack))) : 1.0;
    return volume * pow(bodyVolume / volume, p);
  }
  double p = (duration > decayAt) ? fmin(1.0, fmax(0.0, (t - decayAt) / (duration - decayAt))) : 1.0;
  return bodyVolume * pow(silent / bodyVolume, p);
}

static void MixCueTone(float *out, NSUInteger totalFrames, double sampleRate,
                       double delaySec, double fromHz, double toHz,
                       double rampAt, double duration, double volume, double bodyVolume,
                       double decayAt, double attack) {
  NSUInteger startFrame = (NSUInteger)llround(delaySec * sampleRate);
  NSUInteger durFrames = (NSUInteger)llround(duration * sampleRate);
  double phase = 0.0;
  for (NSUInteger i = 0; i < durFrames && startFrame + i < totalFrames; i++) {
    double t = (double)i / sampleRate;
    double freqP = rampAt > 0 ? fmin(1.0, t / rampAt) : 1.0;
    double hz = fromHz + (toHz - fromHz) * freqP;
    phase += 2.0 * M_PI * hz / sampleRate;
    double env = CueGain(t, attack, decayAt, duration, volume, bodyVolume);
    float s = (float)(sin(phase) * env);
    out[startFrame + i] = fmaxf(-1.0f, fminf(1.0f, out[startFrame + i] + s));
  }
}

static NSError *AudioCaptureExceptionError(NSException *exception) {
  NSString *reason = exception.reason.length > 0 ? exception.reason : exception.name;
  return [NSError errorWithDomain:@"XdtAudioCapture"
                             code:4
                         userInfo:@{
                           NSLocalizedDescriptionKey: reason ?: @"AVAudioEngine exception."
                         }];
}

static BOOL IsSupportedInputFormat(AVAudioFormat *format) {
  return format.commonFormat == AVAudioPCMFormatFloat32 && format.sampleRate > 0 && format.channelCount > 0;
}

static NSError *UnsupportedInputFormatError(void) {
  return [NSError errorWithDomain:@"XdtAudioCapture" code:1
    userInfo:@{NSLocalizedDescriptionKey: @"Microphone did not provide a supported PCM format."}];
}

@interface XdtPlayback : NSObject
@property(nonatomic, readonly) NSString *itemId;
@property(nonatomic, assign) BOOL done;
@property(nonatomic, readonly) BOOL settled;
@property(nonatomic, assign) double queuedMs;
@property(nonatomic, assign) double scheduledEndMs;
@property(nonatomic, assign) double heardMs;
- (instancetype)initWithItemId:(NSString *)itemId onFinished:(void (^)(NSString *, double))onFinished;
- (BOOL)settle;
- (void)recordHeardAtClock:(double)clock;
- (void)interrupt;
- (void)finishPlayedMs:(double)playedMs;
- (void)finishInterrupted;
@end

@implementation XdtPlayback {
  void (^_onFinished)(NSString *, double);
  atomic_bool _settled;
  atomic_bool _interrupted;
  double _interruptedHeardMs;
}
- (instancetype)initWithItemId:(NSString *)itemId onFinished:(void (^)(NSString *, double))onFinished {
  if ((self = [super init])) {
    _itemId = [itemId copy];
    _onFinished = [onFinished copy];
  }
  return self;
}
- (BOOL)settled { return atomic_load(&_settled); }
- (BOOL)settle { return !atomic_exchange(&_settled, true); }
- (void)recordHeardAtClock:(double)clock {
  if (self.settled || atomic_load(&_interrupted) || _queuedMs <= 0 || clock < 0) return;
  const double played = _queuedMs - fmax(0.0, _scheduledEndMs - clock);
  _heardMs = fmin(_queuedMs, fmax(0.0, played));
}
- (void)interrupt {
  if (!atomic_exchange(&_interrupted, true)) _interruptedHeardMs = _heardMs;
}
- (void)finishPlayedMs:(double)playedMs {
  dispatch_async(dispatch_get_main_queue(), ^{
    if (!atomic_load(&self->_interrupted)) [self reportPlayedMs:playedMs];
  });
}
- (void)finishInterrupted {
  if (!atomic_load(&_interrupted)) return;
  const double heardMs = _interruptedHeardMs;
  dispatch_async(dispatch_get_main_queue(), ^{ [self reportPlayedMs:heardMs]; });
}
- (void)reportPlayedMs:(double)playedMs {
  if ([self settle] && _onFinished) _onFinished(_itemId, playedMs);
}
@end

@implementation XdtAudioCapture {
  AudioRing *_ring;
  AVAudioSinkNode *_sink;
  AVAudioPlayerNode *_player;
  AVAudioPlayerNode *_cuePlayer;
  AVAudioFormat *_playbackFormat;
  double _targetRate;
  double _playbackRate;
  double _hostTicksToMs;
  double _wallAnchor;
  uint64_t _hostAnchor;
  uint64_t _sourceFrames;
  uint64_t _outputFrames;
  NSMutableData *_pending;
  double _pendingCapturedAt;
  uint64_t _pendingMuteState;
  NSInteger _chunkIndex;
  _Atomic(NSUInteger) _playbackGeneration;
  NSString *_activePlaybackItemId;
  double _activePlaybackStartMs;
  double _activePlaybackQueuedMs;
  double _activePlaybackHeardMs;
  NSMutableArray<XdtPlayback *> *_playbacks;
  double _scheduledEndMs;
  double _lastLevelEmitMs;
}

- (instancetype)init {
  if ((self = [super init])) {
    _ring = calloc(1, sizeof(AudioRing));
    if (!_ring) return nil;
    _engine = [AVAudioEngine new];
    mach_timebase_info_data_t info;
    mach_timebase_info(&info);
    _hostTicksToMs = (double)info.numer / info.denom / 1e6;
    _playbackRate = 24000.0;
  }
  return self;
}

- (void)dealloc {
  [self stop];
  free(_ring);
}

- (BOOL)overflowed { return atomic_load_explicit(&_ring->overflow, memory_order_acquire); }
- (BOOL)receivedFrames { return atomic_load_explicit(&_ring->written, memory_order_acquire) > 0; }
- (BOOL)captureMuted { return atomic_load_explicit(&_ring->muteState, memory_order_acquire) & 1; }
- (int64_t)captureRound { return (int64_t)(atomic_load_explicit(&_ring->muteState, memory_order_acquire) >> 1); }

- (void)resetCaptureMuted:(BOOL)muted round:(int64_t)round {
  atomic_store_explicit(&_ring->muteState, PackMuteState(muted, round), memory_order_release);
}

- (BOOL)updateCaptureMuted:(BOOL)muted round:(int64_t)round {
  const uint64_t current = atomic_load_explicit(&_ring->muteState, memory_order_acquire);
  const uint64_t next = PackMuteState(muted, round);
  if (next == current) return YES;
  if (round <= (int64_t)(current >> 1)) return NO;
  atomic_store_explicit(&_ring->muteState, next, memory_order_release);
  return YES;
}

- (BOOL)startWithSampleRate:(double)sampleRate error:(NSError **)error {
  return [self startWithSampleRate:sampleRate
                   voiceProcessing:NO
                playbackSampleRate:24000.0
                             error:error];
}

- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
                      error:(NSError **)error {
  return [self startWithSampleRate:sampleRate
                   voiceProcessing:voiceProcessing
                playbackSampleRate:playbackSampleRate
             allowCarRouteFallback:NO
                             error:error];
}

- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
      allowCarRouteFallback:(BOOL)allowCarRouteFallback
                      error:(NSError **)error {
  if (!voiceProcessing) {
    if (self.dictationStartCueEnabled) {
      NSError *cueGraphError = nil;
      if ([self startEngineWithSampleRate:sampleRate fullDuplex:NO enableVoiceProcessing:NO
                        playbackSampleRate:playbackSampleRate error:&cueGraphError]) return YES;
      self.dictationStartCueEnabled = NO;
    }
    return [self startEngineWithSampleRate:sampleRate
                                fullDuplex:NO
                     enableVoiceProcessing:NO
                        playbackSampleRate:playbackSampleRate
                                     error:error];
  }
  NSError *vpStartError = nil;
  if ([self startEngineWithSampleRate:sampleRate
                           fullDuplex:YES
                enableVoiceProcessing:YES
                   playbackSampleRate:playbackSampleRate
                                error:&vpStartError]) {
    return YES;
  }
  if (!allowCarRouteFallback) {
    if (error) *error = vpStartError;
    return NO;
  }
  // External CarPlay / CarAudio routes can reject VoiceProcessingIO during
  // format negotiation or StartIO; fall back to standard full-duplex capture and
  // playback only on CarAudio routes (head units provide hardware AEC).
  return [self startEngineWithSampleRate:sampleRate
                              fullDuplex:YES
                   enableVoiceProcessing:NO
                      playbackSampleRate:playbackSampleRate
                                   error:error];
}

- (BOOL)startEngineWithSampleRate:(double)sampleRate
                       fullDuplex:(BOOL)fullDuplex
            enableVoiceProcessing:(BOOL)enableVoiceProcessing
               playbackSampleRate:(double)playbackSampleRate
                            error:(NSError **)error {
  [self tearDownEngine];
  @try {
    _engine = [AVAudioEngine new];
    AVAudioInputNode *input = _engine.inputNode;
    _voiceProcessingActive = NO;
    if (enableVoiceProcessing) {
      NSError *vpError = nil;
      if ([input setVoiceProcessingEnabled:YES error:&vpError]) {
        _voiceProcessingActive = YES;
      }
    }
    AVAudioFormat *format = [input outputFormatForBus:0];
    if (!IsSupportedInputFormat(format) || !isfinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
      if (error) *error = UnsupportedInputFormatError();
      [self tearDownEngine];
      return NO;
    }
    ResetRing(_ring);
    _inputSampleRate = format.sampleRate;
    _targetRate = sampleRate;
    _playbackRate = (isfinite(playbackSampleRate) && playbackSampleRate >= 8000 && playbackSampleRate <= 48000)
      ? playbackSampleRate : 24000.0;
    _sourceFrames = _outputFrames = 0;
    _chunkIndex = 0;
    _pending = [NSMutableData new];
    _hostAnchor = mach_absolute_time();
    _wallAnchor = NSDate.date.timeIntervalSince1970 * 1000;
    _activePlaybackItemId = nil;
    _activePlaybackStartMs = 0;
    _activePlaybackQueuedMs = 0;
    _scheduledEndMs = 0;
    _lastLevelEmitMs = 0;
    atomic_fetch_add(&_playbackGeneration, 1);

    AudioRing *ring = _ring;
    _sink = [[AVAudioSinkNode alloc] initWithReceiverBlock:^OSStatus(
      const AudioTimeStamp *time, AVAudioFrameCount frames, const AudioBufferList *data) {
        return Capture(ring, time, frames, data);
    }];
    [_engine attachNode:_sink];
    [_engine connect:input to:_sink format:format];

    if (fullDuplex || self.dictationStartCueEnabled) {
      _playbackFormat = [[AVAudioFormat alloc] initWithCommonFormat:AVAudioPCMFormatFloat32
                                                         sampleRate:_playbackRate
                                                           channels:1
                                                        interleaved:NO];
      if (fullDuplex) _player = [AVAudioPlayerNode new];
      _cuePlayer = [AVAudioPlayerNode new];
      if (_player) [_engine attachNode:_player];
      [_engine attachNode:_cuePlayer];
      if (_player) [_engine connect:_player to:_engine.mainMixerNode format:_playbackFormat];
      [_engine connect:_cuePlayer to:_engine.mainMixerNode format:_playbackFormat];
    }

    [_engine prepare];
    if ([_engine startAndReturnError:error]) {
      _voiceProcessingActive = enableVoiceProcessing && input.isVoiceProcessingEnabled;
      return YES;
    }
    [self tearDownEngine];
    return NO;
  } @catch (NSException *exception) {
    if (error) *error = AudioCaptureExceptionError(exception);
    [self tearDownEngine];
    return NO;
  }
}

- (BOOL)restartAfterConfigurationChange:(NSError **)error {
  if (!_sink) {
    if (error) *error = UnsupportedInputFormatError();
    return NO;
  }
  [self interruptPlayback];
  @try {
    [_player stop];
    [_cuePlayer stop];
    AVAudioInputNode *input = _engine.inputNode;
    AVAudioFormat *format = [input outputFormatForBus:0];
    AVAudioFormat *hardware = [input inputFormatForBus:0];
    if (!IsSupportedInputFormat(format) || hardware.sampleRate <= 0 || hardware.channelCount == 0) {
      if (error) *error = UnsupportedInputFormatError();
      return NO;
    }
    if (![format isEqual:[_sink inputFormatForBus:0]]) {
      [_engine disconnectNodeInput:_sink];
      [_engine connect:input to:_sink format:format];
    }
    ResetRing(_ring);
    _inputSampleRate = format.sampleRate;
    _sourceFrames = _outputFrames = 0;
    [_pending setLength:0];
    if (![_engine startAndReturnError:error]) return NO;
    _voiceProcessingActive = input.isVoiceProcessingEnabled;
    return YES;
  } @catch (NSException *exception) {
    if (error) *error = AudioCaptureExceptionError(exception);
    return NO;
  }
}

- (void)interruptPlayback {
  [self rememberHeardPosition];
  atomic_fetch_add(&_playbackGeneration, 1);
  for (XdtPlayback *playback in _playbacks) {
    if (playback.done) {
      [playback interrupt];
    } else if (!playback.settled) {
      playback.queuedMs = playback.heardMs;
      playback.scheduledEndMs = 0;
    }
  }
  _activePlaybackQueuedMs = _activePlaybackHeardMs;
  _activePlaybackStartMs = NSDate.date.timeIntervalSince1970 * 1000.0 - _activePlaybackHeardMs;
  _scheduledEndMs = 0;
}

- (void)finishInterruptedPlayback {
  for (XdtPlayback *playback in _playbacks) [playback finishInterrupted];
}

- (XdtPlayback *)playbackForItemId:(NSString *)itemId {
  XdtPlayback *last = _playbacks.lastObject;
  if (last && !last.done && !last.settled) {
    if ([last.itemId isEqualToString:itemId]) return last;
    [last settle];
  }
  NSMutableArray<XdtPlayback *> *playbacks = [NSMutableArray new];
  for (XdtPlayback *playback in _playbacks) {
    if (!playback.settled) [playbacks addObject:playback];
  }
  XdtPlayback *playback = [[XdtPlayback alloc] initWithItemId:itemId onFinished:self.onPlaybackFinished];
  [playbacks addObject:playback];
  _playbacks = playbacks;
  return playback;
}

- (BOOL)hasUnfinishedPlayback {
  for (XdtPlayback *playback in _playbacks) {
    if (!playback.settled) return YES;
  }
  return NO;
}

- (void)endDroppedPlayback:(NSString *)itemId {
  if (itemId.length == 0) return;
  BOOL found = NO;
  for (XdtPlayback *playback in _playbacks) {
    if (playback.settled || ![playback.itemId isEqualToString:itemId]) continue;
    playback.done = YES;
    [playback interrupt];
    found = YES;
  }
  if (!found) {
    XdtPlayback *playback = [self playbackForItemId:itemId];
    playback.done = YES;
    [playback interrupt];
  }
}

- (void)cancelPlayback {
  for (XdtPlayback *playback in _playbacks) [playback settle];
  _playbacks = nil;
}

- (XdtPlaybackEnqueueResult)playbackFailureResult {
  return _engine.isRunning ? XdtPlaybackEnqueueResultFailed : XdtPlaybackEnqueueResultInterrupted;
}

- (XdtPlaybackEnqueueResult)enqueuePlaybackItemId:(NSString *)itemId
                                            pcm16:(NSData *)pcm16
                                       sampleRate:(double)sampleRate
                                             done:(BOOL)done {
  if (!_player || !_playbackFormat || _player.engine != _engine || itemId.length == 0) {
    return XdtPlaybackEnqueueResultFailed;
  }
  XdtPlayback *playback = [self playbackForItemId:itemId];
  if (!_engine.isRunning) return XdtPlaybackEnqueueResultEngineStopped;
  if (done) playback.done = YES;
  const double effectiveRate = (isfinite(sampleRate) && sampleRate >= 8000 && sampleRate <= 48000)
    ? sampleRate : _playbackRate;
  const NSUInteger inputFrames = pcm16.length / sizeof(int16_t);
  const double nowMs = NSDate.date.timeIntervalSince1970 * 1000.0;
  if (![_activePlaybackItemId isEqualToString:itemId]) {
    [self rememberHeardPosition];
    _activePlaybackItemId = [itemId copy];
    _activePlaybackStartMs = nowMs;
    _activePlaybackQueuedMs = 0;
    _activePlaybackHeardMs = 0;
  }
  const NSUInteger generation = atomic_load(&_playbackGeneration);
  __weak AVAudioEngine *weakEngine = _engine;

  if (inputFrames > 0) {
    const int16_t *src = (const int16_t *)pcm16.bytes;
    const NSUInteger outputFrames = (effectiveRate == _playbackRate)
      ? inputFrames
      : MAX((NSUInteger)1, (NSUInteger)llround((double)inputFrames * _playbackRate / effectiveRate));
    AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_playbackFormat
                                                             frameCapacity:(AVAudioFrameCount)outputFrames];
    if (!buffer) return XdtPlaybackEnqueueResultFailed;
    buffer.frameLength = (AVAudioFrameCount)outputFrames;
    float *dst = buffer.floatChannelData[0];
    double sumSq = 0.0;
    for (NSUInteger i = 0; i < outputFrames; i++) {
      NSUInteger srcIdx = (effectiveRate == _playbackRate)
        ? i
        : MIN(inputFrames - 1, (NSUInteger)floor((double)i * effectiveRate / _playbackRate));
      float sample = (float)src[srcIdx] / 32768.0f;
      dst[i] = sample;
      sumSq += (double)sample * (double)sample;
    }
    const double chunkMs = (double)outputFrames / _playbackRate * 1000.0;
    _activePlaybackQueuedMs += chunkMs;
    const double clock = [self playerClockMs];
    _scheduledEndMs = fmax(_scheduledEndMs, clock) + chunkMs;
    playback.queuedMs += chunkMs;
    playback.scheduledEndMs = _scheduledEndMs;
    const double rms = sqrt(sumSq / (double)outputFrames);
    const double level = fmin(1.0, rms * 3.5);
    const double playedMs = [self playedMsAtClock:clock];
    const double queuedMs = _activePlaybackQueuedMs;

    if (self.onPlaybackLevel && (nowMs - _lastLevelEmitMs >= 50.0)) {
      _lastLevelEmitMs = nowMs;
      void (^levelCb)(NSString *, double, double) = self.onPlaybackLevel;
      NSString *capturedItem = [itemId copy];
      __weak typeof(self) weakSelf = self;
      dispatch_async(dispatch_get_main_queue(), ^{
        __strong typeof(self) strongSelf = weakSelf;
        if (!strongSelf || atomic_load(&strongSelf->_playbackGeneration) != generation) return;
        levelCb(capturedItem, level, playedMs);
      });
    }

    @try {
      [_player scheduleBuffer:buffer
            completionCallbackType:AVAudioPlayerNodeCompletionDataPlayedBack
                 completionHandler:^(AVAudioPlayerNodeCompletionCallbackType callbackType) {
        (void)callbackType;
        if (done && weakEngine.isRunning) [playback finishPlayedMs:queuedMs];
      }];
      if (!_player.isPlaying) {
        [_player play];
      }
    } @catch (NSException *exception) {
      (void)exception;
      return [self playbackFailureResult];
    }
  } else if (done) {
    AVAudioPCMBuffer *marker = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_playbackFormat frameCapacity:1];
    if (!marker) return XdtPlaybackEnqueueResultFailed;
    marker.frameLength = 1;
    marker.floatChannelData[0][0] = 0.0f;
    const double queuedMs = _activePlaybackQueuedMs;
    @try {
      [_player scheduleBuffer:marker
            completionCallbackType:AVAudioPlayerNodeCompletionDataPlayedBack
                 completionHandler:^(AVAudioPlayerNodeCompletionCallbackType callbackType) {
        (void)callbackType;
        if (weakEngine.isRunning) [playback finishPlayedMs:queuedMs];
      }];
      if (!_player.isPlaying) {
        [_player play];
      }
    } @catch (NSException *exception) {
      (void)exception;
      return [self playbackFailureResult];
    }
  }
  return XdtPlaybackEnqueueResultQueued;
}

- (double)playerClockMs {
  @try {
    AVAudioTime *nodeTime = _player.lastRenderTime;
    AVAudioTime *playerTime = nodeTime ? [_player playerTimeForNodeTime:nodeTime] : nil;
    if (playerTime && playerTime.sampleRate > 0 && playerTime.sampleTime >= 0) {
      return ((double)playerTime.sampleTime / playerTime.sampleRate) * 1000.0;
    }
  } @catch (NSException *exception) {
    (void)exception;
  }
  return -1.0;
}

- (double)playedMsAtClock:(double)clock {
  if (!_player || !_activePlaybackItemId) return 0.0;
  const double played = clock >= 0.0
    ? _activePlaybackQueuedMs - fmax(0.0, _scheduledEndMs - clock)
    : (NSDate.date.timeIntervalSince1970 * 1000.0) - _activePlaybackStartMs;
  return fmin(_activePlaybackQueuedMs, fmax(0.0, played));
}

- (NSDictionary *)stopPlayback {
  NSString *itemId = _activePlaybackItemId;
  double playedMs = [self playedMsAtClock:[self playerClockMs]];
  atomic_fetch_add(&_playbackGeneration, 1);
  _activePlaybackItemId = nil;
  _activePlaybackStartMs = 0;
  _activePlaybackQueuedMs = 0;
  _activePlaybackHeardMs = 0;
  [self cancelPlayback];
  _scheduledEndMs = 0;
  if (_player) {
    @try {
      [_player stop];
      [_player reset];
    } @catch (NSException *exception) {
      (void)exception;
    }
  }
  if (itemId) {
    return @{ @"itemId": itemId, @"playedMs": @(floor(playedMs)) };
  }
  return @{ @"itemId": [NSNull null], @"playedMs": @(0) };
}

- (BOOL)scheduleCueKind:(NSString *)kind {
  if (!_cuePlayer || !_playbackFormat || !_engine.isRunning || _cuePlayer.engine != _engine) return NO;
  const BOOL isDisconnect = [kind isEqualToString:@"disconnect"];
  const double totalSec = isDisconnect ? 0.36 : 0.16;
  const NSUInteger totalFrames = (NSUInteger)ceil(totalSec * _playbackRate);
  AVAudioPCMBuffer *buffer = [[AVAudioPCMBuffer alloc] initWithPCMFormat:_playbackFormat
                                                           frameCapacity:(AVAudioFrameCount)totalFrames];
  if (!buffer) return NO;
  buffer.frameLength = (AVAudioFrameCount)totalFrames;
  float *samples = buffer.floatChannelData[0];
  memset(samples, 0, totalFrames * sizeof(float));
  if (isDisconnect) {
    MixCueTone(samples, totalFrames, _playbackRate, 0.0, 740.0, 659.25, 0.032, 0.11, 0.22, 0.08, 0.04, 0.008);
    MixCueTone(samples, totalFrames, _playbackRate, 0.14, 587.33, 523.25, 0.032, 0.13, 0.22, 0.08, 0.04, 0.008);
  } else {
    MixCueTone(samples, totalFrames, _playbackRate, 0.0, 880.0, 987.77, 0.032, 0.11, 0.18, 0.065, 0.04, 0.008);
  }
  @try {
    [_cuePlayer stop];
    [_cuePlayer scheduleBuffer:buffer completionHandler:nil];
    [_cuePlayer play];
    return YES;
  } @catch (NSException *exception) {
    (void)exception;
    return NO;
  }
}

- (BOOL)playDictationStartCue {
  return self.dictationStartCueEnabled && [self scheduleCueKind:@"connected"];
}

- (void)playCueKind:(NSString *)kind {
  [self scheduleCueKind:kind];
}

- (NSDictionary *)takePending {
  NSUInteger frames = _pending.length / sizeof(int16_t);
  NSDictionary *packet = @{
    @"base64Pcm16": [_pending base64EncodedStringWithOptions:0],
    @"capturedAt": @(_pendingCapturedAt), @"chunkIndex": @(_chunkIndex++),
    @"sampleRate": @(_targetRate), @"durationMs": @(frames / _targetRate * 1000),
    @"captureRound": @((int64_t)(_pendingMuteState >> 1))
  };
  [_pending setLength:0];
  return packet;
}

- (void)rememberHeardPosition {
  if (!self.hasUnfinishedPlayback) return;
  const double clock = [self playerClockMs];
  if (clock < 0) return;
  _activePlaybackHeardMs = [self playedMsAtClock:clock];
  for (XdtPlayback *playback in _playbacks) [playback recordHeardAtClock:clock];
}

- (NSArray<NSDictionary *> *)drain {
  [self rememberHeardPosition];
  NSMutableArray *packets = [NSMutableArray new];
  uint32_t read = atomic_load_explicit(&_ring->read, memory_order_relaxed);
  const uint32_t written = atomic_load_explicit(&_ring->written, memory_order_acquire);
  const uint64_t muteState = atomic_load_explicit(&_ring->muteState, memory_order_acquire);
  const BOOL muted = muteState & 1;
  if (muteState != _pendingMuteState) [_pending setLength:0];
  _pendingMuteState = muteState;
  while (read != written) {
    const AudioSlot *slot = &_ring->slots[read % SlotCount];
    const BOOL keep = !muted && !slot->crossesMute && slot->muteState == muteState;
    uint64_t end = _sourceFrames + slot->frames;
    uint64_t outputEnd = (uint64_t)ceil(end * _targetRate / _inputSampleRate);
    for (; _outputFrames < outputEnd; _outputFrames++) {
      uint64_t source = (uint64_t)floor(_outputFrames * _inputSampleRate / _targetRate);
      UInt32 offset = (UInt32)(source - _sourceFrames);
      if (_pending.length == 0) {
        // Subtract as signed: input timestamps can predate engine.start.
        _pendingCapturedAt = _wallAnchor + ((int64_t)(slot->hostTime - _hostAnchor)) * _hostTicksToMs
          + offset / _inputSampleRate * 1000;
      }
      if (keep) {
        float value = fmaxf(-1, fminf(1, slot->samples[MIN(offset, slot->frames - 1)]));
        int16_t sample = (int16_t)(value * INT16_MAX);
        [_pending appendBytes:&sample length:sizeof(sample)];
        // First packet 10ms, subsequent packets 40ms: hardware latency is
        // independent of ASR network packet frequency.
        NSUInteger framesPerPacket = (NSUInteger)llround(_targetRate * (_chunkIndex == 0 ? .010 : .040));
        if (_pending.length / sizeof(int16_t) >= framesPerPacket) [packets addObject:[self takePending]];
      }
    }
    _sourceFrames = end;
    read++;
    atomic_store_explicit(&_ring->read, read, memory_order_release);
  }
  if (!_engine.isRunning && _pending.length) [packets addObject:[self takePending]];
  return packets;
}

- (void)stop {
  [self cancelPlayback];
  [self tearDownEngine];
}

- (void)tearDownEngine {
  [self interruptPlayback];
  _activePlaybackItemId = nil;
  _activePlaybackStartMs = 0;
  _activePlaybackQueuedMs = 0;
  _activePlaybackHeardMs = 0;
  _scheduledEndMs = 0;
  _voiceProcessingActive = NO;
  @try {
    [_player stop];
  } @catch (NSException *exception) {
    (void)exception;
  }
  @try {
    [_cuePlayer stop];
  } @catch (NSException *exception) {
    (void)exception;
  }
  @try {
    [_engine stop];
  } @catch (NSException *exception) {
    (void)exception;
  }
  if (_sink) {
    @try {
      [_engine disconnectNodeInput:_sink];
      [_engine detachNode:_sink];
    } @catch (NSException *exception) {
      (void)exception;
    }
    _sink = nil;
  }
  if (_player) {
    @try {
      [_engine detachNode:_player];
    } @catch (NSException *exception) {
      (void)exception;
    }
    _player = nil;
  }
  if (_cuePlayer) {
    @try {
      [_engine detachNode:_cuePlayer];
    } @catch (NSException *exception) {
      (void)exception;
    }
    _cuePlayer = nil;
  }
  _playbackFormat = nil;
}
@end
