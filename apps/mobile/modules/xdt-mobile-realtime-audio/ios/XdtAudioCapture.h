#import <AVFoundation/AVFoundation.h>

NS_ASSUME_NONNULL_BEGIN
/// Single-producer audio ring + optional full-duplex voice-processing playback.
/// Only copy/downmix runs on the capture render thread; resampling, bridging, and
/// PCM playback scheduling run on the caller's serialized non-realtime queue.
@interface XdtAudioCapture : NSObject
@property(nonatomic, readonly) AVAudioEngine *engine;
@property(nonatomic, readonly) double inputSampleRate;
@property(nonatomic, readonly) BOOL overflowed;
@property(nonatomic, readonly) BOOL voiceProcessingActive;
@property(nonatomic, assign) BOOL captureMuted;
@property(nonatomic, assign) BOOL dictationStartCueEnabled;
@property(nonatomic, copy, nullable) void (^onPlaybackLevel)(NSString *itemId, double level, double playedMs);
@property(nonatomic, copy, nullable) void (^onPlaybackFinished)(NSString *itemId, double playedMs);

- (BOOL)startWithSampleRate:(double)sampleRate error:(NSError **)error;
- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
                      error:(NSError **)error;
- (BOOL)startWithSampleRate:(double)sampleRate
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
      allowCarRouteFallback:(BOOL)allowCarRouteFallback
                      error:(NSError **)error;
- (BOOL)startWithSampleRate:(double)sampleRate
                 fullDuplex:(BOOL)fullDuplex
            voiceProcessing:(BOOL)voiceProcessing
         playbackSampleRate:(double)playbackSampleRate
      allowCarRouteFallback:(BOOL)allowCarRouteFallback
                      error:(NSError **)error;
- (NSArray<NSDictionary *> *)drain;
- (BOOL)enqueuePlaybackItemId:(NSString *)itemId
                        pcm16:(NSData *)pcm16
                   sampleRate:(double)sampleRate
                         done:(BOOL)done;
- (NSDictionary *)stopPlayback;
- (BOOL)playDictationStartCue;
- (void)playCueKind:(NSString *)kind;
- (void)stop;
@end
NS_ASSUME_NONNULL_END
