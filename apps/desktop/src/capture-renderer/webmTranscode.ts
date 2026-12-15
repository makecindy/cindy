import { demuxWebm, type WebmAudioTrack, type WebmPacket, type WebmVideoTrack } from '../shared/webmDemuxCore';
import { muxFaststartMp4, type Mp4AudioSample, type Mp4VideoSample } from '../shared/mp4MuxCore';

function pickH264LevelHex(width: number, height: number): string {
  const pixels = width * height;
  if (pixels <= 921_600) return '1f';
  if (pixels <= 2_097_152) return '28';
  if (pixels <= 4_194_304) return '32';
  return '33';
}

function estimateVideoBitrate(width: number, height: number): number {
  const pixels = width * height;
  if (pixels <= 409_920) return 1_200_000;
  if (pixels <= 921_600) return 2_500_000;
  if (pixels <= 2_097_152) return 4_500_000;
  return 8_000_000;
}

async function resolveH264EncoderConfig(width: number, height: number): Promise<VideoEncoderConfig> {
  const level = pickH264LevelHex(width, height);
  const bitrate = estimateVideoBitrate(width, height);
  const candidates = [
    `avc1.42e0${level}`,
    `avc1.4200${level}`,
    `avc1.4d40${level}`,
    `avc1.6400${level}`,
    'avc1.42001f',
    'avc1.420028',
    'avc1.640028',
  ];
  for (const codec of candidates) {
    const config: VideoEncoderConfig = {
      codec,
      width,
      height,
      bitrate,
      framerate: 30,
      latencyMode: 'realtime',
      avc: { format: 'avc' },
    };
    const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
    if (support?.supported) return config;
  }
  throw new Error('WEBCODECS_H264_UNSUPPORTED');
}

async function waitForQueue(
  getSize: () => number,
  limit: number,
  isStopped: () => boolean,
): Promise<void> {
  while (!isStopped() && getSize() > limit) {
    await new Promise<void>((resolve) => setTimeout(resolve, 4));
  }
}

function copyBufferSource(source: AllowSharedBufferSource): Uint8Array {
  const view = ArrayBuffer.isView(source)
    ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength)
    : new Uint8Array(source);
  const out = new Uint8Array(view.byteLength);
  out.set(view);
  return out;
}

async function transcodeVideoTrack(
  track: WebmVideoTrack,
  packets: readonly WebmPacket[],
): Promise<{ width: number; height: number; avcC: Uint8Array; samples: Mp4VideoSample[] }> {
  const decoderConfig: VideoDecoderConfig = {
    codec: track.codec,
    ...(track.width > 0 ? { codedWidth: track.width } : {}),
    ...(track.height > 0 ? { codedHeight: track.height } : {}),
    ...(track.codecPrivate && track.codecId !== 'V_VP8' && track.codecId !== 'V_VP9'
      ? { description: track.codecPrivate }
      : {}),
  };
  const decodeSupport = await VideoDecoder.isConfigSupported(decoderConfig);
  if (!decodeSupport.supported) throw new Error(`WEBCODECS_VIDEO_DECODE_UNSUPPORTED:${track.codec}`);

  let encoder: VideoEncoder | null = null;
  let encoderWidth = 0;
  let encoderHeight = 0;
  let avcC: Uint8Array | null = null;
  const samples: Mp4VideoSample[] = [];
  let fatalError: Error | null = null;
  let disposed = false;
  let pendingFrames = 0;
  let frameIndex = 0;
  let padCanvas: OffscreenCanvas | null = null;
  let padCtx: OffscreenCanvasRenderingContext2D | null = null;
  let encodeChain = Promise.resolve();

  const ensureEncoder = async (frameWidth: number, frameHeight: number): Promise<VideoEncoder> => {
    if (disposed || fatalError) throw fatalError ?? new Error('WEBCODECS_DISPOSED');
    if (encoder) return encoder;
    encoderWidth = Math.max(2, frameWidth + (frameWidth % 2));
    encoderHeight = Math.max(2, frameHeight + (frameHeight % 2));
    const config = await resolveH264EncoderConfig(encoderWidth, encoderHeight);
    if (disposed || fatalError) throw fatalError ?? new Error('WEBCODECS_DISPOSED');
    encoder = new VideoEncoder({
      output: (chunk, metadata) => {
        if (!avcC && metadata?.decoderConfig?.description) {
          avcC = copyBufferSource(metadata.decoderConfig.description);
        }
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        samples.push({
          data: bytes,
          timestampUs: Math.max(0, chunk.timestamp),
          durationUs: Math.max(0, chunk.duration ?? 0),
          isKey: chunk.type === 'key',
        });
      },
      error: (err) => {
        fatalError ??= err instanceof Error ? err : new Error(String(err));
      },
    });
    encoder.configure(config);
    return encoder;
  };

  const decoder = new VideoDecoder({
    output: (frame) => {
      if (disposed || fatalError) {
        try { frame.close(); } catch {}
        return;
      }
      pendingFrames += 1;
      encodeChain = encodeChain.then(async () => {
        try {
          if (disposed || fatalError) return;
          const activeEncoder = await ensureEncoder(frame.displayWidth || frame.codedWidth, frame.displayHeight || frame.codedHeight);
          if (disposed || fatalError) return;
          const needsPad = frame.codedWidth !== encoderWidth || frame.codedHeight !== encoderHeight;
          const keyFrame = frameIndex === 0 || frameIndex % 60 === 0;
          frameIndex += 1;
          if (needsPad) {
            if (!padCanvas) {
              padCanvas = new OffscreenCanvas(encoderWidth, encoderHeight);
              padCtx = padCanvas.getContext('2d');
            }
            if (!padCtx) throw new Error('WEBCODECS_CANVAS_UNAVAILABLE');
            padCtx.fillStyle = '#000000';
            padCtx.fillRect(0, 0, encoderWidth, encoderHeight);
            padCtx.drawImage(
              frame,
              0,
              0,
              frame.displayWidth || frame.codedWidth,
              frame.displayHeight || frame.codedHeight,
            );
            const padded = new VideoFrame(padCanvas, {
              timestamp: frame.timestamp,
              duration: frame.duration ?? undefined,
            });
            try {
              activeEncoder.encode(padded, { keyFrame });
            } finally {
              padded.close();
            }
          } else {
            activeEncoder.encode(frame, { keyFrame });
          }
        } catch (err) {
          fatalError ??= err instanceof Error ? err : new Error(String(err));
        } finally {
          pendingFrames -= 1;
          try { frame.close(); } catch {}
        }
      });
    },
    error: (err) => {
      fatalError ??= err instanceof Error ? err : new Error(String(err));
    },
  });

  try {
    decoder.configure(decoderConfig);
    let sawKey = false;
    for (const packet of packets) {
      if (fatalError) throw fatalError;
      if (!sawKey) {
        if (!packet.isKey) continue;
        sawKey = true;
      }
      await waitForQueue(
        () => Math.max(decoder.decodeQueueSize, pendingFrames, encoder?.encodeQueueSize ?? 0),
        8,
        () => disposed || fatalError !== null,
      );
      if (fatalError) throw fatalError;
      decoder.decode(
        new EncodedVideoChunk({
          type: packet.isKey ? 'key' : 'delta',
          timestamp: packet.timestampUs,
          duration: packet.durationUs > 0 ? packet.durationUs : undefined,
          data: packet.data,
        }),
      );
    }
    await decoder.flush();
    await encodeChain;
    if (fatalError) throw fatalError;
    if (!encoder) throw new Error('WEBCODECS_NO_VIDEO_FRAMES');
    await (encoder as VideoEncoder).flush();
    if (fatalError) throw fatalError;
    if (!avcC || !samples.length) throw new Error('WEBCODECS_EMPTY_H264_OUTPUT');
    return { width: encoderWidth, height: encoderHeight, avcC, samples };
  } finally {
    disposed = true;
    try { decoder.close(); } catch {}
    await encodeChain.catch(() => undefined);
    try { (encoder as VideoEncoder | null)?.close(); } catch {}
    const canvas = padCanvas as OffscreenCanvas | null;
    if (canvas) {
      canvas.width = 0;
      canvas.height = 0;
      padCanvas = null;
      padCtx = null;
    }
  }
}

async function transcodeAudioTrack(
  track: WebmAudioTrack,
  packets: readonly WebmPacket[],
): Promise<{ sampleRate: number; channels: number; audioSpecificConfig?: Uint8Array; samples: Mp4AudioSample[] }> {
  if (typeof AudioDecoder !== 'function' || typeof AudioEncoder !== 'function') {
    throw new Error('WEBCODECS_AUDIO_UNAVAILABLE');
  }
  const decoderConfig: AudioDecoderConfig = {
    codec: track.codec,
    sampleRate: track.sampleRate,
    numberOfChannels: track.channels,
    ...(track.codecPrivate ? { description: track.codecPrivate } : {}),
  };
  const decodeSupport = await AudioDecoder.isConfigSupported(decoderConfig).catch(() => null);
  if (!decodeSupport?.supported) {
    throw new Error(`WEBCODECS_AUDIO_DECODE_UNSUPPORTED:${track.codec}`);
  }

  let encoder: AudioEncoder | null = null;
  let actualSampleRate = track.sampleRate;
  let actualChannels = track.channels;
  let audioSpecificConfig: Uint8Array | undefined;
  const samples: Mp4AudioSample[] = [];
  let fatalError: Error | null = null;
  let disposed = false;
  let pendingAudio = 0;
  let encodeChain = Promise.resolve();

  const ensureEncoder = async (sampleRate: number, channels: number): Promise<AudioEncoder> => {
    if (disposed || fatalError) throw fatalError ?? new Error('WEBCODECS_DISPOSED');
    if (encoder) return encoder;
    actualSampleRate = sampleRate;
    actualChannels = channels;
    const config: AudioEncoderConfig = {
      codec: 'mp4a.40.2',
      sampleRate,
      numberOfChannels: channels,
      bitrate: channels === 1 ? 96_000 : 128_000,
    };
    const support = await AudioEncoder.isConfigSupported(config).catch(() => null);
    if (disposed || fatalError) throw fatalError ?? new Error('WEBCODECS_DISPOSED');
    if (!support?.supported) throw new Error('WEBCODECS_AAC_UNSUPPORTED');
    encoder = new AudioEncoder({
      output: (chunk, metadata) => {
        if (!audioSpecificConfig && metadata?.decoderConfig?.description) {
          audioSpecificConfig = copyBufferSource(metadata.decoderConfig.description);
        }
        const bytes = new Uint8Array(chunk.byteLength);
        chunk.copyTo(bytes);
        samples.push({
          data: bytes,
          timestampUs: Math.max(0, chunk.timestamp),
          durationUs: Math.max(0, chunk.duration ?? 0),
        });
      },
      error: (err) => {
        fatalError ??= err instanceof Error ? err : new Error(String(err));
      },
    });
    encoder.configure(config);
    return encoder;
  };

  const decoder = new AudioDecoder({
    output: (audioData) => {
      if (disposed || fatalError) {
        try { audioData.close(); } catch {}
        return;
      }
      pendingAudio += 1;
      encodeChain = encodeChain.then(async () => {
        try {
          if (disposed || fatalError) return;
          const activeEncoder = await ensureEncoder(audioData.sampleRate, audioData.numberOfChannels);
          if (disposed || fatalError) return;
          activeEncoder.encode(audioData);
        } catch (err) {
          fatalError ??= err instanceof Error ? err : new Error(String(err));
        } finally {
          pendingAudio -= 1;
          try { audioData.close(); } catch {}
        }
      });
    },
    error: (err) => {
      fatalError ??= err instanceof Error ? err : new Error(String(err));
    },
  });

  try {
    decoder.configure(decoderConfig);
    for (const packet of packets) {
      if (fatalError) throw fatalError;
      await waitForQueue(
        () => Math.max(decoder.decodeQueueSize, pendingAudio, encoder?.encodeQueueSize ?? 0),
        16,
        () => disposed || fatalError !== null,
      );
      if (fatalError) throw fatalError;
      decoder.decode(
        new EncodedAudioChunk({
          type: 'key',
          timestamp: packet.timestampUs,
          duration: packet.durationUs > 0 ? packet.durationUs : undefined,
          data: packet.data,
        }),
      );
    }
    await decoder.flush();
    await encodeChain;
    if (fatalError) throw fatalError;
    if (!encoder) throw new Error('WEBCODECS_NO_AUDIO_FRAMES');
    await (encoder as AudioEncoder).flush();
    if (fatalError) throw fatalError;
    if (!samples.length) throw new Error('WEBCODECS_EMPTY_AAC_OUTPUT');
    return {
      sampleRate: actualSampleRate,
      channels: actualChannels,
      ...(audioSpecificConfig ? { audioSpecificConfig } : {}),
      samples,
    };
  } finally {
    disposed = true;
    try { decoder.close(); } catch {}
    await encodeChain.catch(() => undefined);
    try { (encoder as AudioEncoder | null)?.close(); } catch {}
  }
}

export async function transcodeWebmBytesToMp4(inputBytes: Uint8Array): Promise<Uint8Array> {
  if (typeof VideoDecoder !== 'function' || typeof VideoEncoder !== 'function') {
    throw new Error('WEBCODECS_UNAVAILABLE');
  }
  const demuxed = demuxWebm(inputBytes);
  if (!demuxed.videoTrack || !demuxed.videoPackets.length) {
    throw new Error('WEBM_NO_VIDEO_TRACK');
  }
  if (demuxed.hasUnsupportedAudioTrack) {
    throw new Error('WEBCODECS_AUDIO_DECODE_UNSUPPORTED');
  }
  const video = await transcodeVideoTrack(demuxed.videoTrack, demuxed.videoPackets);
  const audio =
    demuxed.audioTrack && demuxed.audioPackets.length > 0
      ? await transcodeAudioTrack(demuxed.audioTrack, demuxed.audioPackets)
      : undefined;
  return muxFaststartMp4({ video, ...(audio ? { audio } : {}) });
}
