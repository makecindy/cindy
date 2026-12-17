export interface Mp4VideoSample {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
  isKey: boolean;
}

export interface Mp4AudioSample {
  data: Uint8Array;
  timestampUs: number;
  durationUs: number;
}

export interface Mp4MuxInput {
  video: {
    width: number;
    height: number;
    avcC: Uint8Array;
    samples: Mp4VideoSample[];
  };
  audio?: {
    sampleRate: number;
    channels: number;
    audioSpecificConfig?: Uint8Array;
    samples: Mp4AudioSample[];
  };
}

const VIDEO_TIMESCALE = 90_000;
const MOVIE_TIMESCALE = 1_000;
const AAC_SAMPLE_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
] as const;

function ascii(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
  return bytes;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function u16(value: number): Uint8Array {
  const buf = new Uint8Array(2);
  new DataView(buf.buffer).setUint16(0, value >>> 0, false);
  return buf;
}

function u32(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setUint32(0, value >>> 0, false);
  return buf;
}

function u64(value: number): Uint8Array {
  const buf = new Uint8Array(8);
  const view = new DataView(buf.buffer);
  const high = Math.floor(value / 0x100000000);
  const low = value >>> 0;
  view.setUint32(0, high >>> 0, false);
  view.setUint32(4, low, false);
  return buf;
}

function box(type: string, ...payload: Uint8Array[]): Uint8Array {
  let size = 8;
  for (const part of payload) size += part.byteLength;
  const out = new Uint8Array(size);
  new DataView(out.buffer).setUint32(0, size >>> 0, false);
  out.set(ascii(type), 4);
  let offset = 8;
  for (const part of payload) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function fullBox(type: string, version: number, flags: number, ...payload: Uint8Array[]): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = version & 0xff;
  header[1] = (flags >>> 16) & 0xff;
  header[2] = (flags >>> 8) & 0xff;
  header[3] = flags & 0xff;
  return box(type, header, ...payload);
}

function unityMatrix(): Uint8Array {
  return concatBytes([
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
  ]);
}

function defaultAacSpecificConfig(sampleRate: number, channels: number): Uint8Array {
  let freqIdx = AAC_SAMPLE_RATES.indexOf(sampleRate as (typeof AAC_SAMPLE_RATES)[number]);
  if (freqIdx < 0) freqIdx = 3;
  const channelCfg = Math.max(1, Math.min(7, channels));
  const value = (2 << 11) | (freqIdx << 7) | (channelCfg << 3);
  return u16(value);
}

function encodeDescriptor(tag: number, payload: Uint8Array): Uint8Array {
  const len = payload.byteLength;
  const sizeBytes: number[] = [];
  let remaining = len;
  do {
    sizeBytes.unshift(remaining & 0x7f);
    remaining >>>= 7;
  } while (remaining > 0);
  for (let i = 0; i < sizeBytes.length - 1; i += 1) {
    sizeBytes[i] |= 0x80;
  }
  const out = new Uint8Array(1 + sizeBytes.length + len);
  out[0] = tag;
  for (let i = 0; i < sizeBytes.length; i += 1) out[1 + i] = sizeBytes[i];
  out.set(payload, 1 + sizeBytes.length);
  return out;
}

function buildEsdsBox(audioSpecificConfig: Uint8Array): Uint8Array {
  const dsi = encodeDescriptor(0x05, audioSpecificConfig);
  const decConfigPayload = concatBytes([
    new Uint8Array([0x40, 0x15, 0x00, 0x00, 0x00]),
    u32(128_000),
    u32(128_000),
    dsi,
  ]);
  const decConfig = encodeDescriptor(0x04, decConfigPayload);
  const slConfig = encodeDescriptor(0x06, new Uint8Array([0x02]));
  const esDescPayload = concatBytes([u16(2), new Uint8Array([0x00]), decConfig, slConfig]);
  const esDesc = encodeDescriptor(0x03, esDescPayload);
  return fullBox('esds', 0, 0, esDesc);
}

interface SampleTiming {
  startOffsetUs: number;
  deltas: number[];
  totalTicks: number;
}

function computeTrackTiming(
  samples: ReadonlyArray<{ timestampUs: number; durationUs: number }>,
  timescale: number,
  fallbackDurationUs: number,
): SampleTiming {
  const startOffsetUs = Math.max(0, samples[0]?.timestampUs ?? 0);
  const deltas: number[] = [];
  let cursorTicks = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const relStartUs = Math.max(0, samples[i].timestampUs - startOffsetUs);
    const relEndUs =
      i + 1 < samples.length && samples[i + 1].timestampUs > samples[i].timestampUs
        ? Math.max(relStartUs, samples[i + 1].timestampUs - startOffsetUs)
        : relStartUs + (samples[i].durationUs > 0 ? samples[i].durationUs : fallbackDurationUs);
    const targetTicks = Math.round((relEndUs * timescale) / 1_000_000);
    const delta = Math.max(1, targetTicks - cursorTicks);
    deltas.push(delta);
    cursorTicks += delta;
  }
  return { startOffsetUs, deltas, totalTicks: Math.max(1, cursorTicks) };
}

function buildEdts(startOffsetMs: number, mediaDurationMs: number): Uint8Array | null {
  if (startOffsetMs <= 0) return null;
  const elst = fullBox(
    'elst',
    0,
    0,
    u32(2),
    u32(startOffsetMs),
    u32(0xffffffff),
    u16(1),
    u16(0),
    u32(mediaDurationMs),
    u32(0),
    u16(1),
    u16(0),
  );
  return box('edts', elst);
}

function buildStts(deltas: readonly number[]): Uint8Array {
  const entries: Array<{ count: number; delta: number }> = [];
  for (const delta of deltas) {
    const last = entries[entries.length - 1];
    if (last && last.delta === delta) last.count += 1;
    else entries.push({ count: 1, delta });
  }
  const parts: Uint8Array[] = [u32(entries.length)];
  for (const entry of entries) {
    parts.push(u32(entry.count), u32(entry.delta));
  }
  return fullBox('stts', 0, 0, ...parts);
}

function buildStss(samples: ReadonlyArray<{ isKey: boolean }>): Uint8Array {
  const indices: number[] = [];
  for (let i = 0; i < samples.length; i += 1) {
    if (samples[i].isKey || i === 0) indices.push(i + 1);
  }
  const parts: Uint8Array[] = [u32(indices.length)];
  for (const index of indices) parts.push(u32(index));
  return fullBox('stss', 0, 0, ...parts);
}

function buildStsc(): Uint8Array {
  return fullBox('stsc', 0, 0, u32(1), u32(1), u32(1), u32(1));
}

function buildStsz(samples: ReadonlyArray<{ data: Uint8Array }>): Uint8Array {
  const parts: Uint8Array[] = [u32(0), u32(samples.length)];
  for (const sample of samples) parts.push(u32(sample.data.byteLength));
  return fullBox('stsz', 0, 0, ...parts);
}

function buildChunkOffsets(offsets: readonly number[], useCo64: boolean): Uint8Array {
  const parts: Uint8Array[] = [u32(offsets.length)];
  for (const offset of offsets) {
    parts.push(useCo64 ? u64(offset) : u32(offset));
  }
  return fullBox(useCo64 ? 'co64' : 'stco', 0, 0, ...parts);
}

function buildDinf(): Uint8Array {
  return box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
}

function buildVideoTrack(
  width: number,
  height: number,
  avcC: Uint8Array,
  samples: readonly Mp4VideoSample[],
  timing: SampleTiming,
  startOffsetMs: number,
  mediaDurationMs: number,
  offsets: readonly number[],
  useCo64: boolean,
): Uint8Array {
  const trackDurationMs = startOffsetMs + mediaDurationMs;
  const tkhd = fullBox(
    'tkhd',
    0,
    0x000003,
    u32(0),
    u32(0),
    u32(1),
    u32(0),
    u32(trackDurationMs),
    new Uint8Array(8),
    u16(0),
    u16(0),
    u16(0),
    u16(0),
    unityMatrix(),
    u32((width & 0xffff) << 16),
    u32((height & 0xffff) << 16),
  );
  const mdhd = fullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(VIDEO_TIMESCALE),
    u32(timing.totalTicks),
    u16(0x55c4),
    u16(0),
  );
  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    u32(0),
    ascii('vide'),
    new Uint8Array(12),
    ascii('VideoHandler\0'),
  );
  const vmhd = fullBox('vmhd', 0, 1, new Uint8Array(8));
  const avc1 = box(
    'avc1',
    new Uint8Array(6),
    u16(1),
    new Uint8Array(16),
    u16(width),
    u16(height),
    u32(0x00480000),
    u32(0x00480000),
    u32(0),
    u16(1),
    new Uint8Array(32),
    u16(0x0018),
    u16(0xffff),
    box('avcC', avcC),
  );
  const stsd = fullBox('stsd', 0, 0, u32(1), avc1);
  const stbl = box(
    'stbl',
    stsd,
    buildStts(timing.deltas),
    buildStss(samples),
    buildStsc(),
    buildStsz(samples),
    buildChunkOffsets(offsets, useCo64),
  );
  const minf = box('minf', vmhd, buildDinf(), stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const edts = buildEdts(startOffsetMs, mediaDurationMs);
  return edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);
}

function buildAudioTrack(
  sampleRate: number,
  channels: number,
  audioSpecificConfig: Uint8Array,
  samples: readonly Mp4AudioSample[],
  timing: SampleTiming,
  startOffsetMs: number,
  mediaDurationMs: number,
  offsets: readonly number[],
  useCo64: boolean,
): Uint8Array {
  const trackDurationMs = startOffsetMs + mediaDurationMs;
  const tkhd = fullBox(
    'tkhd',
    0,
    0x000003,
    u32(0),
    u32(0),
    u32(2),
    u32(0),
    u32(trackDurationMs),
    new Uint8Array(8),
    u16(0),
    u16(0),
    u16(0x0100),
    u16(0),
    unityMatrix(),
    u32(0),
    u32(0),
  );
  const mdhd = fullBox(
    'mdhd',
    0,
    0,
    u32(0),
    u32(0),
    u32(sampleRate),
    u32(timing.totalTicks),
    u16(0x55c4),
    u16(0),
  );
  const hdlr = fullBox(
    'hdlr',
    0,
    0,
    u32(0),
    ascii('soun'),
    new Uint8Array(12),
    ascii('SoundHandler\0'),
  );
  const smhd = fullBox('smhd', 0, 0, new Uint8Array(4));
  const mp4a = box(
    'mp4a',
    new Uint8Array(6),
    u16(1),
    new Uint8Array(8),
    u16(channels),
    u16(16),
    u16(0),
    u16(0),
    u32((sampleRate & 0xffff) << 16),
    buildEsdsBox(audioSpecificConfig),
  );
  const stsd = fullBox('stsd', 0, 0, u32(1), mp4a);
  const stbl = box(
    'stbl',
    stsd,
    buildStts(timing.deltas),
    buildStsc(),
    buildStsz(samples),
    buildChunkOffsets(offsets, useCo64),
  );
  const minf = box('minf', smhd, buildDinf(), stbl);
  const mdia = box('mdia', mdhd, hdlr, minf);
  const edts = buildEdts(startOffsetMs, mediaDurationMs);
  return edts ? box('trak', tkhd, edts, mdia) : box('trak', tkhd, mdia);
}

export function muxFaststartMp4(input: Mp4MuxInput): Uint8Array {
  const { video, audio } = input;
  if (!video.samples.length) throw new Error('MP4_NO_VIDEO_SAMPLES');
  if (!video.avcC.byteLength) throw new Error('MP4_MISSING_AVCC');

  const hasAudio = Boolean(audio && audio.samples.length > 0);
  const videoTiming = computeTrackTiming(video.samples, VIDEO_TIMESCALE, 33_333);
  const videoStartOffsetMs = Math.round((videoTiming.startOffsetUs * MOVIE_TIMESCALE) / 1_000_000);
  const videoMediaDurationMs = Math.max(1, Math.round((videoTiming.totalTicks * MOVIE_TIMESCALE) / VIDEO_TIMESCALE));
  const videoTrackDurationMs = videoStartOffsetMs + videoMediaDurationMs;

  const audioSampleRate = hasAudio ? Math.max(8000, Math.round(audio!.sampleRate)) : 48000;
  const audioChannels = hasAudio ? Math.max(1, Math.min(8, Math.round(audio!.channels))) : 2;
  const audioTiming = hasAudio
    ? computeTrackTiming(audio!.samples, audioSampleRate, Math.round((1024 * 1_000_000) / audioSampleRate))
    : null;
  const audioStartOffsetMs = audioTiming ? Math.round((audioTiming.startOffsetUs * MOVIE_TIMESCALE) / 1_000_000) : 0;
  const audioMediaDurationMs = audioTiming
    ? Math.max(1, Math.round((audioTiming.totalTicks * MOVIE_TIMESCALE) / audioSampleRate))
    : 0;
  const audioTrackDurationMs = audioTiming ? audioStartOffsetMs + audioMediaDurationMs : 0;
  const movieDurationMs = Math.max(videoTrackDurationMs, audioTrackDurationMs);
  const audioConfig = hasAudio
    ? (audio!.audioSpecificConfig && audio!.audioSpecificConfig.byteLength > 0
      ? audio!.audioSpecificConfig
      : defaultAacSpecificConfig(audioSampleRate, audioChannels))
    : null;

  interface InterleavedItem {
    kind: 'video' | 'audio';
    index: number;
    timestampUs: number;
    data: Uint8Array;
  }
  const interleaved: InterleavedItem[] = [];
  for (let i = 0; i < video.samples.length; i += 1) {
    interleaved.push({
      kind: 'video',
      index: i,
      timestampUs: video.samples[i].timestampUs,
      data: video.samples[i].data,
    });
  }
  if (hasAudio) {
    for (let i = 0; i < audio!.samples.length; i += 1) {
      interleaved.push({
        kind: 'audio',
        index: i,
        timestampUs: audio!.samples[i].timestampUs,
        data: audio!.samples[i].data,
      });
    }
  }
  interleaved.sort((a, b) => a.timestampUs - b.timestampUs);

  const videoRelOffsets = new Array<number>(video.samples.length).fill(0);
  const audioRelOffsets = hasAudio ? new Array<number>(audio!.samples.length).fill(0) : [];
  let mdatPayloadSize = 0;
  for (const item of interleaved) {
    if (item.kind === 'video') videoRelOffsets[item.index] = mdatPayloadSize;
    else audioRelOffsets[item.index] = mdatPayloadSize;
    mdatPayloadSize += item.data.byteLength;
  }

  const ftyp = box('ftyp', ascii('isom'), u32(0x00000200), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));
  const buildMoov = (videoOffsets: readonly number[], audioOffsets: readonly number[], useCo64: boolean): Uint8Array => {
    const mvhd = fullBox(
      'mvhd',
      0,
      0,
      u32(0),
      u32(0),
      u32(MOVIE_TIMESCALE),
      u32(movieDurationMs),
      u32(0x00010000),
      u16(0x0100),
      new Uint8Array(10),
      unityMatrix(),
      new Uint8Array(24),
      u32(hasAudio ? 3 : 2),
    );
    const tracks: Uint8Array[] = [
      buildVideoTrack(
        video.width,
        video.height,
        video.avcC,
        video.samples,
        videoTiming,
        videoStartOffsetMs,
        videoMediaDurationMs,
        videoOffsets,
        useCo64,
      ),
    ];
    if (hasAudio && audioTiming && audioConfig) {
      tracks.push(
        buildAudioTrack(
          audioSampleRate,
          audioChannels,
          audioConfig,
          audio!.samples,
          audioTiming,
          audioStartOffsetMs,
          audioMediaDurationMs,
          audioOffsets,
          useCo64,
        ),
      );
    }
    return box('moov', mvhd, ...tracks);
  };

  const probeMoov = buildMoov(videoRelOffsets, audioRelOffsets, false);
  const useCo64 = ftyp.byteLength + probeMoov.byteLength + 16 + mdatPayloadSize > 0xffffffff;
  const placeholderMoov = useCo64 ? buildMoov(videoRelOffsets, audioRelOffsets, true) : probeMoov;
  const mdatTotal32 = mdatPayloadSize + 8;
  const mdatHeaderSize = mdatTotal32 > 0xffffffff ? 16 : 8;
  const mdatDataStart = ftyp.byteLength + placeholderMoov.byteLength + mdatHeaderSize;

  const videoOffsets = videoRelOffsets.map((rel) => mdatDataStart + rel);
  const audioOffsets = audioRelOffsets.map((rel) => mdatDataStart + rel);
  const moov = buildMoov(videoOffsets, audioOffsets, useCo64);
  if (moov.byteLength !== placeholderMoov.byteLength) {
    throw new Error('MP4_MOOV_SIZE_MISMATCH');
  }

  const mdatHeader =
    mdatHeaderSize === 16
      ? concatBytes([u32(1), ascii('mdat'), u64(mdatPayloadSize + 16)])
      : concatBytes([u32(mdatTotal32), ascii('mdat')]);

  const totalBytes = mdatDataStart + mdatPayloadSize;
  const output = new Uint8Array(totalBytes);
  let cursor = 0;
  output.set(ftyp, cursor);
  cursor += ftyp.byteLength;
  output.set(moov, cursor);
  cursor += moov.byteLength;
  output.set(mdatHeader, cursor);
  cursor += mdatHeader.byteLength;
  for (const item of interleaved) {
    output.set(item.data, cursor);
    cursor += item.data.byteLength;
  }
  return output;
}
