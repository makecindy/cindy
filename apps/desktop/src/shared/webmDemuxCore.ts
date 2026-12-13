export interface WebmVideoTrack {
  trackNumber: number;
  codecId: string;
  codec: string;
  width: number;
  height: number;
  defaultDurationNs?: number;
  codecPrivate?: Uint8Array;
}

export interface WebmAudioTrack {
  trackNumber: number;
  codecId: string;
  codec: string;
  sampleRate: number;
  channels: number;
  defaultDurationNs?: number;
  codecPrivate?: Uint8Array;
}

export interface WebmPacket {
  trackNumber: number;
  timestampUs: number;
  durationUs: number;
  isKey: boolean;
  data: Uint8Array;
}

export interface DemuxedWebm {
  durationUs: number;
  videoTrack: WebmVideoTrack | null;
  audioTrack: WebmAudioTrack | null;
  hasUnsupportedAudioTrack: boolean;
  videoPackets: WebmPacket[];
  audioPackets: WebmPacket[];
}

const ID_EBML = 0x1a45dfa3;
const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMESTAMP_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const ID_TRACKS = 0x1654ae6b;
const ID_TRACK_ENTRY = 0xae;
const ID_TRACK_NUMBER = 0xd7;
const ID_TRACK_TYPE = 0x83;
const ID_CODEC_ID = 0x86;
const ID_CODEC_PRIVATE = 0x63a2;
const ID_DEFAULT_DURATION = 0x23e383;
const ID_VIDEO = 0xe0;
const ID_PIXEL_WIDTH = 0xb0;
const ID_PIXEL_HEIGHT = 0xba;
const ID_AUDIO = 0xe1;
const ID_SAMPLING_FREQUENCY = 0xb5;
const ID_CHANNELS = 0x9f;
const ID_CLUSTER = 0x1f43b675;
const ID_CLUSTER_TIMESTAMP = 0xe7;
const ID_SIMPLE_BLOCK = 0xa3;
const ID_BLOCK_GROUP = 0xa0;
const ID_BLOCK = 0xa1;
const ID_BLOCK_DURATION = 0x9b;
const ID_REFERENCE_BLOCK = 0xfb;

const SEGMENT_LEVEL_IDS = new Set([
  0x114d9b74,
  ID_INFO,
  ID_TRACKS,
  ID_CLUSTER,
  0x1c53bb6b,
  0x1941a469,
  0x1043a770,
  0x1254c367,
]);

interface VintResult {
  value: number;
  length: number;
  unknown: boolean;
}

function readElementId(data: Uint8Array, offset: number, end: number): { id: number; length: number } | null {
  if (offset >= end) return null;
  const first = data[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 4 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 4 || offset + length > end) return null;
  let id = 0;
  for (let i = 0; i < length; i += 1) {
    id = id * 256 + data[offset + i];
  }
  return { id, length };
}

function readVint(data: Uint8Array, offset: number, end: number): VintResult | null {
  if (offset >= end) return null;
  const first = data[offset];
  if (first === 0) return null;
  let mask = 0x80;
  let length = 1;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length += 1;
  }
  if (length > 8 || offset + length > end) return null;
  const firstBits = first & (mask - 1);
  let value = firstBits;
  let allOnes = firstBits === mask - 1;
  for (let i = 1; i < length; i += 1) {
    const byte = data[offset + i];
    value = value * 256 + byte;
    if (byte !== 0xff) allOnes = false;
  }
  return { value, length, unknown: allOnes };
}

function readSignedVint(data: Uint8Array, offset: number, end: number): { value: number; length: number } | null {
  const vint = readVint(data, offset, end);
  if (!vint) return null;
  const bias = Math.pow(2, 7 * vint.length - 1) - 1;
  return { value: vint.value - bias, length: vint.length };
}

function readUint(data: Uint8Array, offset: number, size: number): number {
  let value = 0;
  for (let i = 0; i < size; i += 1) {
    value = value * 256 + data[offset + i];
  }
  return value;
}

function readFloat(data: Uint8Array, offset: number, size: number): number {
  const view = new DataView(data.buffer, data.byteOffset + offset, size);
  if (size === 4) return view.getFloat32(0, false);
  if (size === 8) return view.getFloat64(0, false);
  return 0;
}

function readAscii(data: Uint8Array, offset: number, size: number): string {
  let out = '';
  for (let i = 0; i < size; i += 1) {
    const byte = data[offset + i];
    if (byte === 0) break;
    out += String.fromCharCode(byte);
  }
  return out;
}

function hex2(value: number): string {
  return (value & 0xff).toString(16).padStart(2, '0');
}

function dec2(value: number): string {
  return String(Math.max(0, Math.min(99, Math.trunc(value)))).padStart(2, '0');
}

export function webCodecsVideoCodecFor(codecId: string, codecPrivate?: Uint8Array): string | null {
  if (codecId === 'V_VP8') return 'vp8';
  if (codecId === 'V_VP9') {
    let profile = 0;
    let level = 10;
    let bitDepth = 8;
    if (codecPrivate) {
      let pos = 0;
      while (pos + 2 <= codecPrivate.length) {
        const featureId = codecPrivate[pos];
        const featureLen = codecPrivate[pos + 1];
        pos += 2;
        if (pos + featureLen > codecPrivate.length) break;
        if (featureLen === 1) {
          if (featureId === 1) profile = codecPrivate[pos];
          else if (featureId === 2) level = codecPrivate[pos];
          else if (featureId === 3) bitDepth = codecPrivate[pos];
        }
        pos += featureLen;
      }
    }
    return `vp09.${dec2(profile)}.${dec2(level)}.${dec2(bitDepth)}`;
  }
  if (codecId === 'V_AV1') {
    if (codecPrivate && codecPrivate.length >= 4) {
      const profile = (codecPrivate[1] >> 5) & 0x07;
      const level = codecPrivate[1] & 0x1f;
      const tier = (codecPrivate[2] & 0x80) !== 0 ? 'H' : 'M';
      const highBitDepth = (codecPrivate[2] & 0x40) !== 0;
      const twelveBit = (codecPrivate[2] & 0x20) !== 0;
      const bitDepth = highBitDepth ? (twelveBit ? 12 : 10) : 8;
      return `av01.${profile}.${dec2(level)}${tier}.${dec2(bitDepth)}`;
    }
    return 'av01.0.04M.08';
  }
  if (codecId === 'V_MPEG4/ISO/AVC') {
    if (codecPrivate && codecPrivate.length >= 4) {
      return `avc1.${hex2(codecPrivate[1])}${hex2(codecPrivate[2])}${hex2(codecPrivate[3])}`;
    }
    return 'avc1.42001f';
  }
  return null;
}

export function webCodecsAudioCodecFor(codecId: string): string | null {
  if (codecId === 'A_OPUS') return 'opus';
  if (codecId === 'A_VORBIS') return 'vorbis';
  return null;
}

interface RawTrack {
  trackNumber: number;
  trackType: number;
  codecId: string;
  codecPrivate?: Uint8Array;
  defaultDurationNs?: number;
  width: number;
  height: number;
  sampleRate: number;
  channels: number;
}

function parseTrackEntry(data: Uint8Array, start: number, end: number): RawTrack | null {
  const track: RawTrack = {
    trackNumber: 0,
    trackType: 0,
    codecId: '',
    width: 0,
    height: 0,
    sampleRate: 0,
    channels: 0,
  };
  let pos = start;
  while (pos < end) {
    const idInfo = readElementId(data, pos, end);
    if (!idInfo) break;
    pos += idInfo.length;
    const sizeInfo = readVint(data, pos, end);
    if (!sizeInfo || sizeInfo.unknown) break;
    pos += sizeInfo.length;
    const childEnd = Math.min(end, pos + sizeInfo.value);
    if (idInfo.id === ID_TRACK_NUMBER) track.trackNumber = readUint(data, pos, childEnd - pos);
    else if (idInfo.id === ID_TRACK_TYPE) track.trackType = readUint(data, pos, childEnd - pos);
    else if (idInfo.id === ID_CODEC_ID) track.codecId = readAscii(data, pos, childEnd - pos);
    else if (idInfo.id === ID_CODEC_PRIVATE) track.codecPrivate = data.subarray(pos, childEnd);
    else if (idInfo.id === ID_DEFAULT_DURATION) track.defaultDurationNs = readUint(data, pos, childEnd - pos);
    else if (idInfo.id === ID_VIDEO) {
      let vp = pos;
      while (vp < childEnd) {
        const vId = readElementId(data, vp, childEnd);
        if (!vId) break;
        vp += vId.length;
        const vSize = readVint(data, vp, childEnd);
        if (!vSize || vSize.unknown) break;
        vp += vSize.length;
        const vEnd = Math.min(childEnd, vp + vSize.value);
        if (vId.id === ID_PIXEL_WIDTH) track.width = readUint(data, vp, vEnd - vp);
        else if (vId.id === ID_PIXEL_HEIGHT) track.height = readUint(data, vp, vEnd - vp);
        vp = vEnd;
      }
    } else if (idInfo.id === ID_AUDIO) {
      let ap = pos;
      while (ap < childEnd) {
        const aId = readElementId(data, ap, childEnd);
        if (!aId) break;
        ap += aId.length;
        const aSize = readVint(data, ap, childEnd);
        if (!aSize || aSize.unknown) break;
        ap += aSize.length;
        const aEnd = Math.min(childEnd, ap + aSize.value);
        if (aId.id === ID_SAMPLING_FREQUENCY) track.sampleRate = readFloat(data, ap, aEnd - ap);
        else if (aId.id === ID_CHANNELS) track.channels = readUint(data, ap, aEnd - ap);
        ap = aEnd;
      }
    }
    pos = childEnd;
  }
  if (!track.trackNumber || !track.codecId) return null;
  return track;
}

function splitLacedFrames(data: Uint8Array, offset: number, end: number, lacing: number): Uint8Array[] {
  if (lacing === 0) {
    return offset < end ? [data.subarray(offset, end)] : [];
  }
  if (offset >= end) return [];
  const frameCount = data[offset] + 1;
  let pos = offset + 1;
  if (lacing === 2) {
    const remaining = end - pos;
    if (remaining <= 0 || remaining % frameCount !== 0) return [];
    const frameSize = remaining / frameCount;
    const frames: Uint8Array[] = [];
    for (let i = 0; i < frameCount; i += 1) {
      frames.push(data.subarray(pos + i * frameSize, pos + (i + 1) * frameSize));
    }
    return frames;
  }
  const sizes: number[] = [];
  if (lacing === 1) {
    for (let i = 0; i < frameCount - 1; i += 1) {
      let size = 0;
      while (pos < end) {
        const byte = data[pos];
        pos += 1;
        size += byte;
        if (byte !== 255) break;
      }
      sizes.push(size);
    }
  } else if (lacing === 3) {
    const first = readVint(data, pos, end);
    if (!first) return [];
    pos += first.length;
    let prev = first.value;
    sizes.push(prev);
    for (let i = 1; i < frameCount - 1; i += 1) {
      const delta = readSignedVint(data, pos, end);
      if (!delta) return [];
      pos += delta.length;
      prev += delta.value;
      if (prev < 0) return [];
      sizes.push(prev);
    }
  } else {
    return [];
  }
  const frames: Uint8Array[] = [];
  let cursor = pos;
  for (const size of sizes) {
    if (cursor + size > end) return [];
    frames.push(data.subarray(cursor, cursor + size));
    cursor += size;
  }
  if (cursor <= end) frames.push(data.subarray(cursor, end));
  return frames;
}

interface RawBlock {
  trackNumber: number;
  relativeTs: number;
  isKey: boolean;
  frames: Uint8Array[];
}

function parseBlockPayload(data: Uint8Array, start: number, end: number, simple: boolean): RawBlock | null {
  const track = readVint(data, start, end);
  if (!track) return null;
  const headerPos = start + track.length;
  if (headerPos + 3 > end) return null;
  const relRaw = (data[headerPos] << 8) | data[headerPos + 1];
  const relativeTs = relRaw >= 0x8000 ? relRaw - 0x10000 : relRaw;
  const flags = data[headerPos + 2];
  const isKey = simple ? (flags & 0x80) !== 0 : false;
  const lacing = (flags >> 1) & 0x03;
  const frames = splitLacedFrames(data, headerPos + 3, end, lacing);
  if (!frames.length) return null;
  return { trackNumber: track.value, relativeTs, isKey, frames };
}

function normalizeInitialTimestamp(videoPackets: WebmPacket[], audioPackets: WebmPacket[]): void {
  let minTs = Number.POSITIVE_INFINITY;
  for (const packet of videoPackets) {
    if (packet.timestampUs < minTs) minTs = packet.timestampUs;
  }
  for (const packet of audioPackets) {
    if (packet.timestampUs < minTs) minTs = packet.timestampUs;
  }
  if (!Number.isFinite(minTs) || minTs === 0) return;
  for (const packet of videoPackets) packet.timestampUs -= minTs;
  for (const packet of audioPackets) packet.timestampUs -= minTs;
}

function opusPacketDurationUs(frame: Uint8Array): number {
  if (frame.byteLength < 1) return 0;
  const toc = frame[0];
  const config = toc >> 3;
  let frameUs: number;
  if (config < 12) {
    frameUs = [10_000, 20_000, 40_000, 60_000][config & 3];
  } else if (config < 16) {
    frameUs = [10_000, 20_000][config & 1];
  } else {
    frameUs = [2_500, 5_000, 10_000, 20_000][config & 3];
  }
  const code = toc & 0x03;
  let count = 1;
  if (code === 1) {
    if ((frame.byteLength - 1) % 2 !== 0) return 0;
    count = 2;
  } else if (code === 2) {
    if (frame.byteLength < 2) return 0;
    count = 2;
  } else if (code === 3) {
    if (frame.byteLength < 2) return 0;
    const header = frame[1];
    count = header & 0x3f;
    if (count === 0) return 0;
    const isVbr = (header & 0x80) !== 0;
    const hasPadding = (header & 0x40) !== 0;
    if (!isVbr && !hasPadding && (frame.byteLength - 2) % count !== 0) return 0;
  }
  const totalUs = frameUs * count;
  return totalUs <= 120_000 ? totalUs : 0;
}

function codecAudioFrameDurationUs(track: WebmAudioTrack, frame: Uint8Array): number {
  if (track.codecId === 'A_OPUS') return opusPacketDurationUs(frame);
  if (track.codecId === 'A_AAC' && track.sampleRate > 0) {
    return Math.max(1, Math.round((1024 * 1_000_000) / track.sampleRate));
  }
  return 0;
}

function finalizeTrackPackets(packets: WebmPacket[], defaultDurationUs: number): void {
  if (!packets.length) return;
  let lastFrameDurationUs = 0;
  let i = 0;
  while (i < packets.length) {
    if (packets[i].durationUs > 0) {
      lastFrameDurationUs = packets[i].durationUs;
      i += 1;
      continue;
    }
    const baseTs = packets[i].timestampUs;
    let j = i + 1;
    while (j < packets.length && packets[j].durationUs === 0 && packets[j].timestampUs === baseTs) {
      j += 1;
    }
    const count = j - i;
    const nextDelta = j < packets.length ? packets[j].timestampUs - baseTs : 0;
    const fallbackFrameUs = lastFrameDurationUs > 0 ? lastFrameDurationUs : defaultDurationUs;
    const groupSpanUs = nextDelta > 0 ? nextDelta : fallbackFrameUs * count;
    for (let m = 0; m < count; m += 1) {
      const startOffset = Math.round((m * groupSpanUs) / count);
      const endOffset = Math.round(((m + 1) * groupSpanUs) / count);
      const dur = Math.max(1, endOffset - startOffset);
      packets[i + m].timestampUs = baseTs + startOffset;
      packets[i + m].durationUs = dur;
      lastFrameDurationUs = dur;
    }
    i = j;
  }
}

export function demuxWebm(bytes: Uint8Array): DemuxedWebm {
  let pos = 0;
  const end = bytes.length;
  let segmentStart = -1;
  let segmentEnd = end;

  while (pos < end) {
    const idInfo = readElementId(bytes, pos, end);
    if (!idInfo) break;
    pos += idInfo.length;
    const sizeInfo = readVint(bytes, pos, end);
    if (!sizeInfo) break;
    pos += sizeInfo.length;
    if (idInfo.id === ID_SEGMENT) {
      segmentStart = pos;
      segmentEnd = sizeInfo.unknown ? end : Math.min(end, pos + sizeInfo.value);
      break;
    }
    if (idInfo.id !== ID_EBML && sizeInfo.unknown) break;
    pos = sizeInfo.unknown ? end : Math.min(end, pos + sizeInfo.value);
  }

  if (segmentStart < 0) {
    throw new Error('WEBM_MISSING_SEGMENT');
  }

  let timestampScaleNs = 1_000_000;
  let infoDurationUnits = 0;
  let videoTrack: WebmVideoTrack | null = null;
  let audioTrack: WebmAudioTrack | null = null;
  let sawUnsupportedAudioTrack = false;
  const videoPackets: WebmPacket[] = [];
  const audioPackets: WebmPacket[] = [];

  const pushBlock = (
    block: RawBlock,
    clusterTs: number,
    isKey: boolean,
    blockDurationUnits?: number,
  ) => {
    const isVideo = videoTrack !== null && block.trackNumber === videoTrack.trackNumber;
    const isAudio = audioTrack !== null && block.trackNumber === audioTrack.trackNumber;
    if (!isVideo && !isAudio) return;
    const baseTsUs = Math.round(((clusterTs + block.relativeTs) * timestampScaleNs) / 1000);
    const totalDurationUs =
      blockDurationUnits !== undefined && blockDurationUnits > 0
        ? Math.round((blockDurationUnits * timestampScaleNs) / 1000)
        : 0;
    const defaultUs = isVideo
      ? Math.round((videoTrack!.defaultDurationNs ?? 0) / 1000)
      : Math.round((audioTrack!.defaultDurationNs ?? 0) / 1000);
    const target = isVideo ? videoPackets : audioPackets;
    const frameCount = block.frames.length;
    if (totalDurationUs > 0) {
      for (let i = 0; i < frameCount; i += 1) {
        const startOffset = Math.round((i * totalDurationUs) / frameCount);
        const endOffset = Math.round(((i + 1) * totalDurationUs) / frameCount);
        target.push({
          trackNumber: block.trackNumber,
          timestampUs: baseTsUs + startOffset,
          durationUs: Math.max(1, endOffset - startOffset),
          isKey: i === 0 && isKey,
          data: block.frames[i],
        });
      }
      return;
    }
    if (defaultUs > 0) {
      for (let i = 0; i < frameCount; i += 1) {
        target.push({
          trackNumber: block.trackNumber,
          timestampUs: baseTsUs + i * defaultUs,
          durationUs: defaultUs,
          isKey: i === 0 && isKey,
          data: block.frames[i],
        });
      }
      return;
    }
    if (isAudio && audioTrack) {
      const codecDurations = block.frames.map((frame) => codecAudioFrameDurationUs(audioTrack!, frame));
      if (codecDurations.every((dur) => dur > 0)) {
        let offsetUs = 0;
        for (let i = 0; i < frameCount; i += 1) {
          target.push({
            trackNumber: block.trackNumber,
            timestampUs: baseTsUs + offsetUs,
            durationUs: codecDurations[i],
            isKey: i === 0 && isKey,
            data: block.frames[i],
          });
          offsetUs += codecDurations[i];
        }
        return;
      }
    }
    for (let i = 0; i < frameCount; i += 1) {
      target.push({
        trackNumber: block.trackNumber,
        timestampUs: baseTsUs,
        durationUs: 0,
        isKey: i === 0 && isKey,
        data: block.frames[i],
      });
    }
  };

  pos = segmentStart;
  while (pos < segmentEnd) {
    const idInfo = readElementId(bytes, pos, segmentEnd);
    if (!idInfo) break;
    pos += idInfo.length;
    const sizeInfo = readVint(bytes, pos, segmentEnd);
    if (!sizeInfo) break;
    pos += sizeInfo.length;

    if (idInfo.id === ID_INFO) {
      const childEnd = sizeInfo.unknown ? segmentEnd : Math.min(segmentEnd, pos + sizeInfo.value);
      let ip = pos;
      while (ip < childEnd) {
        const subId = readElementId(bytes, ip, childEnd);
        if (!subId) break;
        ip += subId.length;
        const subSize = readVint(bytes, ip, childEnd);
        if (!subSize || subSize.unknown) break;
        ip += subSize.length;
        const subEnd = Math.min(childEnd, ip + subSize.value);
        if (subId.id === ID_TIMESTAMP_SCALE) {
          const parsedScale = readUint(bytes, ip, subEnd - ip);
          if (parsedScale > 0) timestampScaleNs = parsedScale;
        } else if (subId.id === ID_DURATION) {
          infoDurationUnits = readFloat(bytes, ip, subEnd - ip);
        }
        ip = subEnd;
      }
      pos = childEnd;
      continue;
    }

    if (idInfo.id === ID_TRACKS) {
      const childEnd = sizeInfo.unknown ? segmentEnd : Math.min(segmentEnd, pos + sizeInfo.value);
      let tp = pos;
      while (tp < childEnd) {
        const subId = readElementId(bytes, tp, childEnd);
        if (!subId) break;
        tp += subId.length;
        const subSize = readVint(bytes, tp, childEnd);
        if (!subSize || subSize.unknown) break;
        tp += subSize.length;
        const subEnd = Math.min(childEnd, tp + subSize.value);
        if (subId.id === ID_TRACK_ENTRY) {
          const parsed = parseTrackEntry(bytes, tp, subEnd);
          if (parsed) {
            if (parsed.trackType === 1 && !videoTrack) {
              const codec = webCodecsVideoCodecFor(parsed.codecId, parsed.codecPrivate);
              if (codec) {
                videoTrack = {
                  trackNumber: parsed.trackNumber,
                  codecId: parsed.codecId,
                  codec,
                  width: parsed.width,
                  height: parsed.height,
                  ...(parsed.defaultDurationNs ? { defaultDurationNs: parsed.defaultDurationNs } : {}),
                  ...(parsed.codecPrivate ? { codecPrivate: parsed.codecPrivate } : {}),
                };
              }
            } else if (parsed.trackType === 2 && !audioTrack) {
              const codec = webCodecsAudioCodecFor(parsed.codecId);
              if (codec) {
                audioTrack = {
                  trackNumber: parsed.trackNumber,
                  codecId: parsed.codecId,
                  codec,
                  sampleRate: Math.round(parsed.sampleRate || (parsed.codecId === 'A_OPUS' ? 48000 : 44100)),
                  channels: parsed.channels || 2,
                  ...(parsed.defaultDurationNs ? { defaultDurationNs: parsed.defaultDurationNs } : {}),
                  ...(parsed.codecPrivate ? { codecPrivate: parsed.codecPrivate } : {}),
                };
              } else {
                sawUnsupportedAudioTrack = true;
              }
            }
          }
        }
        tp = subEnd;
      }
      pos = childEnd;
      continue;
    }

    if (idInfo.id === ID_CLUSTER) {
      const clusterEnd = sizeInfo.unknown ? segmentEnd : Math.min(segmentEnd, pos + sizeInfo.value);
      let cp = pos;
      let clusterTs = 0;
      while (cp < clusterEnd) {
        const peekId = readElementId(bytes, cp, clusterEnd);
        if (!peekId) break;
        if (sizeInfo.unknown && SEGMENT_LEVEL_IDS.has(peekId.id)) {
          break;
        }
        cp += peekId.length;
        const subSize = readVint(bytes, cp, clusterEnd);
        if (!subSize || subSize.unknown) break;
        cp += subSize.length;
        const subEnd = Math.min(clusterEnd, cp + subSize.value);
        if (peekId.id === ID_CLUSTER_TIMESTAMP) {
          clusterTs = readUint(bytes, cp, subEnd - cp);
        } else if (peekId.id === ID_SIMPLE_BLOCK) {
          const parsed = parseBlockPayload(bytes, cp, subEnd, true);
          if (parsed) pushBlock(parsed, clusterTs, parsed.isKey);
        } else if (peekId.id === ID_BLOCK_GROUP) {
          let gp = cp;
          let block: RawBlock | null = null;
          let hasReference = false;
          let blockDuration: number | undefined;
          while (gp < subEnd) {
            const gId = readElementId(bytes, gp, subEnd);
            if (!gId) break;
            gp += gId.length;
            const gSize = readVint(bytes, gp, subEnd);
            if (!gSize || gSize.unknown) break;
            gp += gSize.length;
            const gEnd = Math.min(subEnd, gp + gSize.value);
            if (gId.id === ID_BLOCK) block = parseBlockPayload(bytes, gp, gEnd, false);
            else if (gId.id === ID_REFERENCE_BLOCK) hasReference = true;
            else if (gId.id === ID_BLOCK_DURATION) blockDuration = readUint(bytes, gp, gEnd - gp);
            gp = gEnd;
          }
          if (block) pushBlock(block, clusterTs, !hasReference, blockDuration);
        }
        cp = subEnd;
      }
      pos = sizeInfo.unknown ? cp : clusterEnd;
      continue;
    }

    if (sizeInfo.unknown) break;
    pos = Math.min(segmentEnd, pos + sizeInfo.value);
  }

  normalizeInitialTimestamp(videoPackets, audioPackets);
  finalizeTrackPackets(videoPackets, 33_333);
  finalizeTrackPackets(audioPackets, 20_000);

  let durationUs = infoDurationUnits > 0 ? Math.round((infoDurationUnits * timestampScaleNs) / 1000) : 0;
  const lastVideo = videoPackets[videoPackets.length - 1];
  if (lastVideo) durationUs = Math.max(durationUs, lastVideo.timestampUs + lastVideo.durationUs);
  const lastAudio = audioPackets[audioPackets.length - 1];
  if (lastAudio) durationUs = Math.max(durationUs, lastAudio.timestampUs + lastAudio.durationUs);

  return {
    durationUs,
    videoTrack,
    audioTrack,
    hasUnsupportedAudioTrack: !audioTrack && sawUnsupportedAudioTrack,
    videoPackets,
    audioPackets,
  };
}
