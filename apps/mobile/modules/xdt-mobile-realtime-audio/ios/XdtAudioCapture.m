#import "XdtAudioCapture.h"
#import <stdatomic.h>
#import <mach/mach_time.h>
#import <math.h>
#import <string.h>

// 4 MiB, allocated before engine.start. At a 10ms I/O period the ring tolerates
// 2.56s of consumer starvation. Overflow is an explicit incomplete-capture error.
enum {
  SlotCount = 256,
  MaxFrames = 4096,
  MaxFilterHalfWidth = 256,
  MaxResampleHistory = 2 * MaxFilterHalfWidth + 4,
  ResampleBufCapacity = MaxResampleHistory + MaxFrames,
  ResampleLutResolution = 64,
  ResampleFilterLobes = 12
};
typedef struct { float samples[MaxFrames]; UInt32 frames; uint64_t hostTime; } AudioSlot;
typedef struct {
  AudioSlot slots[SlotCount];
  _Atomic(uint32_t) written;
  _Atomic(uint32_t) read;
  _Atomic(bool) overflow;
} AudioRing;

static bool BuildWindowedSincLut(double inputRate, double targetRate,
                                 int *outHalfWidth, float **outLut, int *outLutLength) {
  if (fabs(inputRate - targetRate) < 1e-6) {
    *outHalfWidth = 0;
    *outLut = NULL;
    *outLutLength = 0;
    return true;
  }
  const double ratio = inputRate / targetRate;
  int halfWidth = (int)ceil(ResampleFilterLobes * fmax(1.0, ratio));
  if (halfWidth < 1) halfWidth = 1;
  if (halfWidth > MaxFilterHalfWidth) halfWidth = MaxFilterHalfWidth;
  // Cutoff stays slightly below target Nyquist (0.43 / ratio for downsampling,
  // 0.45 for upsampling) so the Blackman transition band attenuates >55 dB
  // above Nyquist while keeping the 0-5 kHz speech band flat.
  const double cutoff = ratio > 1.0 ? (0.43 / ratio) : 0.45;
  const double radius = halfWidth + 0.5;
  const int lutLength = (int)ceil(radius * ResampleLutResolution) + 2;
  float *lut = calloc((size_t)lutLength, sizeof(float));
  if (!lut) return false;
  for (int i = 0; i < lutLength; i++) {
    const double x = (double)i / ResampleLutResolution;
    if (x >= radius) {
      lut[i] = 0.0f;
    } else {
      const double sinc = x < 1e-9 ? (2.0 * cutoff) : (sin(2.0 * M_PI * cutoff * x) / (M_PI * x));
      const double u = (x + radius) / (2.0 * radius);
      const double window = 0.42 - 0.5 * cos(2.0 * M_PI * u) + 0.08 * cos(4.0 * M_PI * u);
      lut[i] = (float)(sinc * window);
    }
  }
  *outHalfWidth = halfWidth;
  *outLut = lut;
  *outLutLength = lutLength;
  return true;
}

static inline double EvalSincLut(const float *lut, int lutLength, double x) {
  const double ax = fabs(x) * ResampleLutResolution;
  const int idx = (int)ax;
  if (idx + 1 >= lutLength) return 0.0;
  const double frac = ax - idx;
  return (double)lut[idx] + ((double)lut[idx + 1] - (double)lut[idx]) * frac;
}

static float ResampleAtPosition(const float *buf, uint64_t bufStart, UInt32 bufLength,
                                double pos, int halfWidth, const float *lut, int lutLength) {
  const int64_t center = (int64_t)llround(pos);
  if (halfWidth == 0) {
    if (center >= (int64_t)bufStart && center < (int64_t)(bufStart + bufLength)) {
      return buf[center - (int64_t)bufStart];
    }
    return 0.0f;
  }
  double acc = 0.0;
  double weightSum = 0.0;
  for (int k = -halfWidth; k <= halfWidth; k++) {
    const int64_t srcIdx = center + k;
    const double coeff = EvalSincLut(lut, lutLength, (double)srcIdx - pos);
    weightSum += coeff;
    if (srcIdx >= (int64_t)bufStart && srcIdx < (int64_t)(bufStart + bufLength)) {
      acc += (double)buf[srcIdx - (int64_t)bufStart] * coeff;
    }
  }
  return weightSum > 1e-9 ? (float)(acc / weightSum) : 0.0f;
}

static OSStatus Capture(AudioRing *ring, const AudioTimeStamp *time,
                        AVAudioFrameCount frames, const AudioBufferList *input) {
  uint32_t written = atomic_load_explicit(&ring->written, memory_order_relaxed);
  uint32_t read = atomic_load_explicit(&ring->read, memory_order_acquire);
  if (frames > MaxFrames || written - read >= SlotCount) {
    atomic_store_explicit(&ring->overflow, true, memory_order_release);
    return noErr;
  }
  AudioSlot *slot = &ring->slots[written % SlotCount];
  UInt32 channels = 0;
  for (UInt32 b = 0; b < input->mNumberBuffers; b++) channels += input->mBuffers[b].mNumberChannels;
  if (channels == 0) return noErr;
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

@implementation XdtAudioCapture {
  AudioRing *_ring;
  AVAudioSinkNode *_sink;
  float *_resampleBuf;
  float *_kernelLut;
  int _filterHalfWidth;
  int _kernelLutLength;
  uint64_t _bufStartFrame;
  UInt32 _bufLength;
  double _targetRate;
  double _hostTicksToMs;
  double _wallAnchor;
  uint64_t _hostAnchor;
  uint64_t _sourceFrames;
  uint64_t _outputFrames;
  double _lastSlotWallMs;
  uint64_t _lastSlotStartFrame;
  BOOL _hasSlotTimestamp;
  NSMutableData *_pending;
  double _pendingCapturedAt;
  NSInteger _chunkIndex;
}

- (instancetype)init {
  if ((self = [super init])) {
    _ring = calloc(1, sizeof(AudioRing));
    _resampleBuf = calloc(ResampleBufCapacity, sizeof(float));
    if (!_ring || !_resampleBuf) {
      free(_ring);
      free(_resampleBuf);
      _ring = NULL;
      _resampleBuf = NULL;
      return nil;
    }
    _engine = [AVAudioEngine new];
    mach_timebase_info_data_t info;
    mach_timebase_info(&info);
    _hostTicksToMs = (double)info.numer / info.denom / 1e6;
  }
  return self;
}

- (void)dealloc {
  [self stop];
  free(_kernelLut);
  free(_resampleBuf);
  free(_ring);
}

- (BOOL)overflowed { return atomic_load_explicit(&_ring->overflow, memory_order_acquire); }

- (BOOL)startWithSampleRate:(double)sampleRate error:(NSError **)error {
  [self stop];
  // A graph whose input unit survived session deactivation can accept start()
  // yet deliver no frames after a route/configuration change. Create it only
  // after the caller has activated the current session.
  _engine = [AVAudioEngine new];
  AVAudioInputNode *input = _engine.inputNode;
  AVAudioFormat *format = [input outputFormatForBus:0];
  if (format.commonFormat != AVAudioPCMFormatFloat32 || format.sampleRate <= 0 || format.channelCount == 0 ||
      !isfinite(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    if (error) *error = [NSError errorWithDomain:@"XdtAudioCapture" code:1
      userInfo:@{NSLocalizedDescriptionKey: @"Microphone did not provide a supported PCM format."}];
    return NO;
  }
  free(_kernelLut);
  _kernelLut = NULL;
  _filterHalfWidth = 0;
  _kernelLutLength = 0;
  if (!BuildWindowedSincLut(format.sampleRate, sampleRate, &_filterHalfWidth, &_kernelLut, &_kernelLutLength)) {
    if (error) *error = [NSError errorWithDomain:@"XdtAudioCapture" code:2
      userInfo:@{NSLocalizedDescriptionKey: @"Failed to initialize audio resampler."}];
    return NO;
  }
  atomic_store(&_ring->written, 0);
  atomic_store(&_ring->read, 0);
  atomic_store(&_ring->overflow, false);
  _inputSampleRate = format.sampleRate;
  _targetRate = sampleRate;
  _sourceFrames = _outputFrames = 0;
  _bufStartFrame = 0;
  _bufLength = 0;
  _lastSlotWallMs = 0;
  _lastSlotStartFrame = 0;
  _hasSlotTimestamp = NO;
  _chunkIndex = 0;
  _pending = [NSMutableData new];
  _hostAnchor = mach_absolute_time();
  _wallAnchor = NSDate.date.timeIntervalSince1970 * 1000;
  AudioRing *ring = _ring;
  // No ObjC/Swift calls, allocation, dispatch or locks in this receiver.
  _sink = [[AVAudioSinkNode alloc] initWithReceiverBlock:^OSStatus(
    const AudioTimeStamp *time, AVAudioFrameCount frames, const AudioBufferList *data) {
      return Capture(ring, time, frames, data);
  }];
  [_engine attachNode:_sink];
  [_engine connect:input to:_sink format:format];
  [_engine prepare];
  if ([_engine startAndReturnError:error]) return YES;
  [self stop];
  return NO;
}

- (NSDictionary *)takePending {
  NSUInteger frames = _pending.length / sizeof(int16_t);
  NSDictionary *packet = @{
    @"base64Pcm16": [_pending base64EncodedStringWithOptions:0],
    @"capturedAt": @(_pendingCapturedAt), @"chunkIndex": @(_chunkIndex++),
    @"sampleRate": @(_targetRate), @"durationMs": @(frames / _targetRate * 1000)
  };
  [_pending setLength:0];
  return packet;
}

- (void)emitOutputFrameAtWallMs:(double)slotWallMs
                 slotStartFrame:(uint64_t)slotStartFrame
                    intoPackets:(NSMutableArray *)packets {
  const double pos = (double)_outputFrames * _inputSampleRate / _targetRate;
  if (_pending.length == 0) {
    _pendingCapturedAt = slotWallMs + (pos - (double)slotStartFrame) / _inputSampleRate * 1000.0;
  }
  const float raw = ResampleAtPosition(_resampleBuf, _bufStartFrame, _bufLength, pos,
                                       _filterHalfWidth, _kernelLut, _kernelLutLength);
  const float value = fmaxf(-1.0f, fminf(1.0f, raw));
  const int16_t sample = (int16_t)lrintf(value * INT16_MAX);
  [_pending appendBytes:&sample length:sizeof(sample)];
  // First packet 10ms, subsequent packets 40ms: hardware latency is
  // independent of ASR network packet frequency.
  const NSUInteger framesPerPacket = (NSUInteger)llround(_targetRate * (_chunkIndex == 0 ? .010 : .040));
  if (_pending.length / sizeof(int16_t) >= framesPerPacket) [packets addObject:[self takePending]];
  _outputFrames++;
}

- (NSArray<NSDictionary *> *)drain {
  if (_inputSampleRate <= 0 || _targetRate <= 0) return @[];
  NSMutableArray *packets = [NSMutableArray new];
  uint32_t read = atomic_load_explicit(&_ring->read, memory_order_relaxed);
  const uint32_t written = atomic_load_explicit(&_ring->written, memory_order_acquire);
  while (read != written) {
    const AudioSlot *slot = &_ring->slots[read % SlotCount];
    if (slot->frames > 0) {
      uint64_t keepFrom = _sourceFrames;
      if (_filterHalfWidth > 0) {
        const double nextPos = (double)_outputFrames * _inputSampleRate / _targetRate;
        const int64_t nextCenter = (int64_t)llround(nextPos);
        const int64_t minNeeded = nextCenter - _filterHalfWidth;
        keepFrom = minNeeded > 0 ? (uint64_t)minNeeded : 0;
        if (keepFrom < _bufStartFrame) keepFrom = _bufStartFrame;
        if (keepFrom > _sourceFrames) keepFrom = _sourceFrames;
        if (_sourceFrames - keepFrom > MaxResampleHistory) {
          keepFrom = _sourceFrames - MaxResampleHistory;
        }
      }
      const UInt32 keepCount = (UInt32)(_sourceFrames - keepFrom);
      if (keepCount > 0 && keepFrom > _bufStartFrame) {
        memmove(_resampleBuf, _resampleBuf + (keepFrom - _bufStartFrame), keepCount * sizeof(float));
      }
      _bufStartFrame = keepFrom;
      _bufLength = keepCount;
      memcpy(_resampleBuf + _bufLength, slot->samples, slot->frames * sizeof(float));
      _bufLength += slot->frames;

      const uint64_t slotStart = _sourceFrames;
      _sourceFrames += slot->frames;
      // Subtract as signed: input timestamps can predate engine.start.
      const double slotWallMs = _wallAnchor + ((int64_t)(slot->hostTime - _hostAnchor)) * _hostTicksToMs;
      _lastSlotWallMs = slotWallMs;
      _lastSlotStartFrame = slotStart;
      _hasSlotTimestamp = YES;

      const uint64_t outputLimit = (uint64_t)ceil((double)_sourceFrames * _targetRate / _inputSampleRate);
      while (_outputFrames < outputLimit) {
        if (_filterHalfWidth > 0) {
          const int64_t center = (int64_t)llround((double)_outputFrames * _inputSampleRate / _targetRate);
          if (center + _filterHalfWidth >= (int64_t)_sourceFrames) break;
        }
        [self emitOutputFrameAtWallMs:slotWallMs slotStartFrame:slotStart intoPackets:packets];
      }
    }
    read++;
    atomic_store_explicit(&_ring->read, read, memory_order_release);
  }
  if (!_engine.isRunning) {
    if (_hasSlotTimestamp) {
      const uint64_t finalOutputEnd = (uint64_t)ceil((double)_sourceFrames * _targetRate / _inputSampleRate);
      while (_outputFrames < finalOutputEnd) {
        [self emitOutputFrameAtWallMs:_lastSlotWallMs slotStartFrame:_lastSlotStartFrame intoPackets:packets];
      }
    }
    if (_pending.length) [packets addObject:[self takePending]];
  }
  return packets;
}

- (void)stop {
  [_engine stop];
  if (_sink) {
    [_engine disconnectNodeInput:_sink];
    [_engine detachNode:_sink];
    _sink = nil;
  }
}
@end
