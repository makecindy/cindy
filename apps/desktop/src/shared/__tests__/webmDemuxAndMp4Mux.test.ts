import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  demuxWebm,
  webCodecsAudioCodecFor,
  webCodecsVideoCodecFor,
} from '../webmDemuxCore.js';
import { muxFaststartMp4 } from '../mp4MuxCore.js';
import { transcodeWebmBytesToMp4 } from '../../capture-renderer/webmTranscode.js';

function vintLength(value: number): Uint8Array {
  if (value < 0x7f) return Uint8Array.of(0x80 | value);
  if (value < 0x3fff) return Uint8Array.of(0x40 | (value >> 8), value & 0xff);
  return Uint8Array.of(0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff);
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

function ebmlEl(idBytes: number[], payload: Uint8Array, unknownSize = false): Uint8Array {
  const id = Uint8Array.from(idBytes);
  const size = unknownSize
    ? Uint8Array.of(0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff)
    : vintLength(payload.byteLength);
  return concat(id, size, payload);
}

function asciiBytes(text: string): Uint8Array {
  return Uint8Array.from([...text].map((ch) => ch.charCodeAt(0)));
}

function uintBytes(value: number, bytes = 2): Uint8Array {
  const out = new Uint8Array(bytes);
  for (let i = bytes - 1; i >= 0; i -= 1) {
    out[i] = value & 0xff;
    value = Math.floor(value / 256);
  }
  return out;
}

function float32Bytes(value: number): Uint8Array {
  const buf = new Uint8Array(4);
  new DataView(buf.buffer).setFloat32(0, value, false);
  return buf;
}

function simpleBlockPayload(
  trackNumber: number,
  relTimecode: number,
  flags: number,
  body: Uint8Array,
): Uint8Array {
  const header = new Uint8Array(4);
  header[0] = 0x80 | trackNumber;
  new DataView(header.buffer).setInt16(1, relTimecode, false);
  header[3] = flags;
  return concat(header, body);
}

function buildSyntheticWebm(unknownSegmentAndCluster: boolean, withClusterVoid = false): Uint8Array {
  const ebmlHeader = ebmlEl(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebmlEl([0x42, 0x82], asciiBytes('webm')),
  );
  const info = ebmlEl(
    [0x15, 0x49, 0xa9, 0x66],
    concat(
      ebmlEl([0x2a, 0xd7, 0xb1], uintBytes(1_000_000, 4)),
      ebmlEl([0x44, 0x89], float32Bytes(200)),
    ),
  );
  const videoTrackEntry = ebmlEl(
    [0xae],
    concat(
      ebmlEl([0xd7], uintBytes(1, 1)),
      ebmlEl([0x83], uintBytes(1, 1)),
      ebmlEl([0x86], asciiBytes('V_VP8')),
      ebmlEl([0x23, 0xe3, 0x83], uintBytes(40_000_000, 4)),
      ebmlEl(
        [0xe0],
        concat(
          ebmlEl([0xb0], uintBytes(640, 2)),
          ebmlEl([0xba], uintBytes(360, 2)),
        ),
      ),
    ),
  );
  const audioTrackEntry = ebmlEl(
    [0xae],
    concat(
      ebmlEl([0xd7], uintBytes(2, 1)),
      ebmlEl([0x83], uintBytes(2, 1)),
      ebmlEl([0x86], asciiBytes('A_OPUS')),
      ebmlEl([0x63, 0xa2], asciiBytes('OpusHead')),
      ebmlEl(
        [0xe1],
        concat(
          ebmlEl([0xb5], float32Bytes(48_000)),
          ebmlEl([0x9f], uintBytes(2, 1)),
        ),
      ),
    ),
  );
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], concat(videoTrackEntry, audioTrackEntry));

  const fixedLacedAudio = simpleBlockPayload(
    2,
    0,
    0x04,
    concat(Uint8Array.of(1), Uint8Array.of(0xf8, 2, 3), Uint8Array.of(0xf8, 5, 6)),
  );
  const xiphLacedAudio = simpleBlockPayload(
    2,
    40,
    0x02,
    concat(Uint8Array.of(1, 2), Uint8Array.of(0xf8, 8), Uint8Array.of(0xf8, 10, 11)),
  );
  const blockGroup = ebmlEl(
    [0xa0],
    concat(
      ebmlEl([0xa1], simpleBlockPayload(1, 80, 0x00, Uint8Array.of(0xaa, 0xbb, 0xcc))),
      ebmlEl([0xfb], Uint8Array.of(0xd8)),
      ebmlEl([0x9b], uintBytes(50, 1)),
    ),
  );
  const cluster1 = ebmlEl(
    [0x1f, 0x43, 0xb6, 0x75],
    concat(
      ebmlEl([0xe7], uintBytes(0, 1)),
      ebmlEl([0xa3], simpleBlockPayload(1, 0, 0x80, Uint8Array.of(0x10, 0x20))),
      ...(withClusterVoid ? [ebmlEl([0xec], Uint8Array.of(0x00, 0x00, 0x00, 0x00))] : []),
      ebmlEl([0xa3], simpleBlockPayload(1, 40, 0x00, Uint8Array.of(0x30, 0x40))),
      blockGroup,
      ebmlEl([0xa3], fixedLacedAudio),
      ebmlEl([0xa3], xiphLacedAudio),
    ),
    unknownSegmentAndCluster,
  );
  const cluster2 = ebmlEl(
    [0x1f, 0x43, 0xb6, 0x75],
    concat(
      ebmlEl([0xe7], uintBytes(130, 1)),
      ebmlEl([0xa3], simpleBlockPayload(1, 0, 0x80, Uint8Array.of(0x50, 0x60))),
    ),
    unknownSegmentAndCluster,
  );
  const segment = ebmlEl(
    [0x18, 0x53, 0x80, 0x67],
    concat(info, tracks, cluster1, cluster2),
    unknownSegmentAndCluster,
  );
  return concat(ebmlHeader, segment);
}

interface BoxSpan {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

function readTopLevelBoxes(bytes: Uint8Array): BoxSpan[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const boxes: BoxSpan[] = [];
  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const size32 = view.getUint32(offset, false);
    const type = String.fromCharCode(
      bytes[offset + 4]!,
      bytes[offset + 5]!,
      bytes[offset + 6]!,
      bytes[offset + 7]!,
    );
    const headerSize = size32 === 1 ? 16 : 8;
    const size = size32 === 1 ? Number(view.getBigUint64(offset + 8, false)) : size32;
    boxes.push({ type, offset, size, headerSize });
    offset += size;
  }
  return boxes;
}

function findBoxBytes(container: Uint8Array, targetType: string): Uint8Array | null {
  const needle = asciiBytes(targetType);
  for (let i = 4; i + 4 <= container.byteLength; i += 1) {
    if (
      container[i] === needle[0] &&
      container[i + 1] === needle[1] &&
      container[i + 2] === needle[2] &&
      container[i + 3] === needle[3]
    ) {
      const size = new DataView(container.buffer, container.byteOffset + i - 4, 4).getUint32(0, false);
      if (size >= 8 && i - 4 + size <= container.byteLength) {
        return container.subarray(i - 4, i - 4 + size);
      }
    }
  }
  return null;
}

function buildCustomWebm(options: { audioCodecId?: string | null }): Uint8Array {
  const ebmlHeader = ebmlEl(
    [0x1a, 0x45, 0xdf, 0xa3],
    ebmlEl([0x42, 0x82], asciiBytes('webm')),
  );
  const info = ebmlEl(
    [0x15, 0x49, 0xa9, 0x66],
    ebmlEl([0x2a, 0xd7, 0xb1], uintBytes(1_000_000, 4)),
  );
  const videoTrack = ebmlEl(
    [0xae],
    concat(
      ebmlEl([0xd7], uintBytes(1, 1)),
      ebmlEl([0x83], uintBytes(1, 1)),
      ebmlEl([0x86], asciiBytes('V_VP8')),
      ebmlEl([0xe0], concat(ebmlEl([0xb0], uintBytes(320, 2)), ebmlEl([0xba], uintBytes(240, 2)))),
    ),
  );
  const trackEntries: Uint8Array[] = [videoTrack];
  if (options.audioCodecId) {
    trackEntries.push(
      ebmlEl(
        [0xae],
        concat(
          ebmlEl([0xd7], uintBytes(2, 1)),
          ebmlEl([0x83], uintBytes(2, 1)),
          ebmlEl([0x86], asciiBytes(options.audioCodecId)),
          ebmlEl([0xe1], concat(ebmlEl([0xb5], float32Bytes(48_000)), ebmlEl([0x9f], uintBytes(2, 1)))),
        ),
      ),
    );
  }
  const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], concat(...trackEntries));
  const blocks: Uint8Array[] = [
    ebmlEl([0xe7], uintBytes(0, 2)),
    ebmlEl([0xa3], simpleBlockPayload(1, 0, 0x80, Uint8Array.of(0x10, 0x20))),
  ];
  if (options.audioCodecId) {
    blocks.push(ebmlEl([0xa3], simpleBlockPayload(2, 0, 0x80, Uint8Array.of(0x01, 0x02))));
  }
  const cluster = ebmlEl([0x1f, 0x43, 0xb6, 0x75], concat(...blocks));
  const segment = ebmlEl([0x18, 0x53, 0x80, 0x67], concat(info, tracks, cluster));
  return concat(ebmlHeader, segment);
}

function readChildBoxes(container: Uint8Array, headerSize = 8): Array<{ type: string; bytes: Uint8Array }> {
  const payload = container.subarray(headerSize);
  return readTopLevelBoxes(payload).map((span) => ({
    type: span.type,
    bytes: payload.subarray(span.offset, span.offset + span.size),
  }));
}

describe('webmDemuxCore', () => {
  it('maps WebM video and audio codec IDs to WebCodecs strings', () => {
    expect(webCodecsVideoCodecFor('V_VP8')).toBe('vp8');
    expect(webCodecsVideoCodecFor('V_VP9')).toBe('vp09.00.10.08');
    expect(webCodecsVideoCodecFor('V_AV1')).toBe('av01.0.04M.08');
    expect(webCodecsVideoCodecFor('V_MPEG4/ISO/AVC', Uint8Array.of(1, 0x42, 0xe0, 0x1f))).toBe('avc1.42e01f');
    expect(webCodecsVideoCodecFor('V_UNKNOWN')).toBeNull();
    expect(webCodecsAudioCodecFor('A_OPUS')).toBe('opus');
    expect(webCodecsAudioCodecFor('A_VORBIS')).toBe('vorbis');
    expect(webCodecsAudioCodecFor('A_UNKNOWN')).toBeNull();
  });

  it.each([false, true])(
    'demuxes video/audio tracks, BlockGroup references, and lacing (unknownSize=%s)',
    (unknownSize) => {
      const parsed = demuxWebm(buildSyntheticWebm(unknownSize));
      expect(parsed.videoTrack).toMatchObject({
        trackNumber: 1,
        codecId: 'V_VP8',
        codec: 'vp8',
        width: 640,
        height: 360,
      });
      expect(parsed.audioTrack).toMatchObject({
        trackNumber: 2,
        codecId: 'A_OPUS',
        codec: 'opus',
        sampleRate: 48_000,
        channels: 2,
      });
      expect(parsed.videoPackets.map((p) => ({
        ts: p.timestampUs,
        dur: p.durationUs,
        key: p.isKey,
        bytes: [...p.data],
      }))).toEqual([
        { ts: 0, dur: 40_000, key: true, bytes: [0x10, 0x20] },
        { ts: 40_000, dur: 40_000, key: false, bytes: [0x30, 0x40] },
        { ts: 80_000, dur: 50_000, key: false, bytes: [0xaa, 0xbb, 0xcc] },
        { ts: 130_000, dur: 40_000, key: true, bytes: [0x50, 0x60] },
      ]);
      expect(parsed.audioPackets.map((p) => ({
        ts: p.timestampUs,
        dur: p.durationUs,
        bytes: [...p.data],
      }))).toEqual([
        { ts: 0, dur: 20_000, bytes: [0xf8, 2, 3] },
        { ts: 20_000, dur: 20_000, bytes: [0xf8, 5, 6] },
        { ts: 40_000, dur: 20_000, bytes: [0xf8, 8] },
        { ts: 60_000, dur: 20_000, bytes: [0xf8, 10, 11] },
      ]);
      expect(parsed.durationUs).toBe(200_000);
      expect(parsed.hasUnsupportedAudioTrack).toBe(false);
    },
  );

  it('skips Void padding elements inside unknown-sized clusters without dropping remaining blocks', () => {
    const parsed = demuxWebm(buildSyntheticWebm(true, true));
    expect(parsed.videoPackets).toHaveLength(4);
    expect(parsed.audioPackets).toHaveLength(4);
    expect(parsed.audioPackets.map((p) => p.timestampUs)).toEqual([0, 20_000, 40_000, 60_000]);
  });

  it('resolves per-frame timestamps for both Opus variable-duration laces and Vorbis laces without BlockDuration', () => {
    const ebmlHeader = ebmlEl(
      [0x1a, 0x45, 0xdf, 0xa3],
      ebmlEl([0x42, 0x82], asciiBytes('webm')),
    );
    const info = ebmlEl(
      [0x15, 0x49, 0xa9, 0x66],
      ebmlEl([0x2a, 0xd7, 0xb1], uintBytes(1_000_000, 4)),
    );
    const videoEntry = ebmlEl(
      [0xae],
      concat(
        ebmlEl([0xd7], uintBytes(1, 1)),
        ebmlEl([0x83], uintBytes(1, 1)),
        ebmlEl([0x86], asciiBytes('V_VP8')),
        ebmlEl([0xe0], concat(ebmlEl([0xb0], uintBytes(320, 2)), ebmlEl([0xba], uintBytes(240, 2)))),
      ),
    );
    const buildWithAudio = (codecId: string, block1: Uint8Array, block2: Uint8Array) => {
      const audioEntry = ebmlEl(
        [0xae],
        concat(
          ebmlEl([0xd7], uintBytes(2, 1)),
          ebmlEl([0x83], uintBytes(2, 1)),
          ebmlEl([0x86], asciiBytes(codecId)),
          ebmlEl([0xe1], concat(ebmlEl([0xb5], float32Bytes(48_000)), ebmlEl([0x9f], uintBytes(2, 1)))),
        ),
      );
      const tracks = ebmlEl([0x16, 0x54, 0xae, 0x6b], concat(videoEntry, audioEntry));
      const cluster = ebmlEl(
        [0x1f, 0x43, 0xb6, 0x75],
        concat(
          ebmlEl([0xe7], uintBytes(0, 1)),
          ebmlEl([0xa3], simpleBlockPayload(1, 0, 0x80, Uint8Array.of(0x10, 0x20))),
          ebmlEl([0xa3], block1),
          ebmlEl([0xa3], block2),
        ),
      );
      return concat(ebmlHeader, ebmlEl([0x18, 0x53, 0x80, 0x67], concat(info, tracks, cluster)));
    };

    const opusParsed = demuxWebm(
      buildWithAudio(
        'A_OPUS',
        simpleBlockPayload(2, 0, 0x04, concat(Uint8Array.of(1), Uint8Array.of(0xf0, 1), Uint8Array.of(0xf8, 2))),
        simpleBlockPayload(2, 30, 0x00, Uint8Array.of(0xf8, 3)),
      ),
    );
    expect(opusParsed.audioPackets.map((p) => ({ ts: p.timestampUs, dur: p.durationUs }))).toEqual([
      { ts: 0, dur: 10_000 },
      { ts: 10_000, dur: 20_000 },
      { ts: 30_000, dur: 20_000 },
    ]);

    const vorbisParsed = demuxWebm(
      buildWithAudio(
        'A_VORBIS',
        simpleBlockPayload(2, 0, 0x04, concat(Uint8Array.of(1), Uint8Array.of(1, 2), Uint8Array.of(3, 4))),
        simpleBlockPayload(2, 40, 0x04, concat(Uint8Array.of(1), Uint8Array.of(5, 6), Uint8Array.of(7, 8))),
      ),
    );
    expect(vorbisParsed.audioPackets.map((p) => ({ ts: p.timestampUs, dur: p.durationUs }))).toEqual([
      { ts: 0, dur: 20_000 },
      { ts: 20_000, dur: 20_000 },
      { ts: 40_000, dur: 20_000 },
      { ts: 60_000, dur: 20_000 },
    ]);
  });

  it('flags unsupported audio codecs without treating them as silent video', () => {
    const unsupported = demuxWebm(buildCustomWebm({ audioCodecId: 'A_FLAC' }));
    expect(unsupported.audioTrack).toBeNull();
    expect(unsupported.hasUnsupportedAudioTrack).toBe(true);

    const silent = demuxWebm(buildCustomWebm({ audioCodecId: null }));
    expect(silent.audioTrack).toBeNull();
    expect(silent.hasUnsupportedAudioTrack).toBe(false);
  });
});

describe('mp4MuxCore', () => {
  it('writes a faststart ISO BMFF MP4 with moov before mdat and valid stco sample offsets', () => {
    const v0 = Uint8Array.of(0x00, 0x00, 0x00, 0x02, 0x65, 0x88);
    const v1 = Uint8Array.of(0x00, 0x00, 0x00, 0x02, 0x41, 0x9a);
    const a0 = Uint8Array.of(0x21, 0x10, 0x04, 0x60);
    const avcC = Uint8Array.of(
      0x01, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1f,
      0x01, 0x00, 0x02, 0x68, 0xce,
    );
    const mp4 = muxFaststartMp4({
      video: {
        width: 640,
        height: 360,
        avcC,
        samples: [
          { data: v0, timestampUs: 0, durationUs: 40_000, isKey: true },
          { data: v1, timestampUs: 40_000, durationUs: 40_000, isKey: false },
        ],
      },
      audio: {
        sampleRate: 48_000,
        channels: 2,
        samples: [
          { data: a0, timestampUs: 20_000, durationUs: 21_333 },
        ],
      },
    });

    const boxes = readTopLevelBoxes(mp4);
    expect(boxes.map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
    const moov = boxes[1]!;
    const mdat = boxes[2]!;
    expect(moov.offset).toBeLessThan(mdat.offset);
    expect(mdat.size - mdat.headerSize).toBe(v0.byteLength + a0.byteLength + v1.byteLength);

    const moovSlice = mp4.subarray(moov.offset, moov.offset + moov.size);
    expect(findBoxBytes(moovSlice, 'avcC')).not.toBeNull();
    expect(findBoxBytes(moovSlice, 'esds')).not.toBeNull();
    const stco = findBoxBytes(moovSlice, 'stco');
    expect(stco).not.toBeNull();
    const stcoView = new DataView(stco!.buffer, stco!.byteOffset, stco!.byteLength);
    const entryCount = stcoView.getUint32(12, false);
    expect(entryCount).toBe(2);
    const firstVideoOffset = stcoView.getUint32(16, false);
    const secondVideoOffset = stcoView.getUint32(20, false);
    expect([...mp4.subarray(firstVideoOffset, firstVideoOffset + v0.byteLength)]).toEqual([...v0]);
    expect([...mp4.subarray(secondVideoOffset, secondVideoOffset + v1.byteLength)]).toEqual([...v1]);
  });

  it('separates non-zero track start offsets into edts/elst without bloating sample stts deltas', () => {
    const avcC = Uint8Array.of(
      0x01, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1f,
      0x01, 0x00, 0x02, 0x68, 0xce,
    );
    const delayedAudioMp4 = muxFaststartMp4({
      video: {
        width: 640,
        height: 360,
        avcC,
        samples: [
          { data: Uint8Array.of(1, 2), timestampUs: 0, durationUs: 40_000, isKey: true },
          { data: Uint8Array.of(3, 4), timestampUs: 40_000, durationUs: 40_000, isKey: false },
        ],
      },
      audio: {
        sampleRate: 48_000,
        channels: 2,
        samples: [
          { data: Uint8Array.of(5, 6), timestampUs: 1_000_000, durationUs: 20_000 },
          { data: Uint8Array.of(7, 8), timestampUs: 1_020_000, durationUs: 20_000 },
        ],
      },
    });

    const moovSpan = readTopLevelBoxes(delayedAudioMp4)[1]!;
    const moovBytes = delayedAudioMp4.subarray(moovSpan.offset, moovSpan.offset + moovSpan.size);
    const moovChildren = readChildBoxes(moovBytes);
    const mvhd = moovChildren.find((c) => c.type === 'mvhd')!.bytes;
    expect(new DataView(mvhd.buffer, mvhd.byteOffset, mvhd.byteLength).getUint32(24, false)).toBe(1040);

    const traks = moovChildren.filter((c) => c.type === 'trak').map((c) => c.bytes);
    expect(traks).toHaveLength(2);
    const videoChildren = readChildBoxes(traks[0]!);
    expect(videoChildren.find((c) => c.type === 'edts')).toBeUndefined();

    const audioChildren = readChildBoxes(traks[1]!);
    const audioTkhd = audioChildren.find((c) => c.type === 'tkhd')!.bytes;
    expect(new DataView(audioTkhd.buffer, audioTkhd.byteOffset, audioTkhd.byteLength).getUint32(28, false)).toBe(1040);
    const audioEdts = audioChildren.find((c) => c.type === 'edts')?.bytes;
    expect(audioEdts).toBeDefined();
    const elst = findBoxBytes(audioEdts!, 'elst')!;
    const elstView = new DataView(elst.buffer, elst.byteOffset, elst.byteLength);
    expect(elstView.getUint32(12, false)).toBe(2);
    expect(elstView.getUint32(16, false)).toBe(1000);
    expect(elstView.getInt32(20, false)).toBe(-1);
    expect(elstView.getUint32(28, false)).toBe(40);
    expect(elstView.getInt32(32, false)).toBe(0);

    const audioMdhd = findBoxBytes(traks[1]!, 'mdhd')!;
    expect(new DataView(audioMdhd.buffer, audioMdhd.byteOffset, audioMdhd.byteLength).getUint32(24, false)).toBe(1920);
    const audioStts = findBoxBytes(traks[1]!, 'stts')!;
    const sttsView = new DataView(audioStts.buffer, audioStts.byteOffset, audioStts.byteLength);
    expect(sttsView.getUint32(12, false)).toBe(1);
    expect(sttsView.getUint32(16, false)).toBe(2);
    expect(sttsView.getUint32(20, false)).toBe(960);

    const delayedVideoMp4 = muxFaststartMp4({
      video: {
        width: 640,
        height: 360,
        avcC,
        samples: [
          { data: Uint8Array.of(1, 2), timestampUs: 500_000, durationUs: 40_000, isKey: true },
          { data: Uint8Array.of(3, 4), timestampUs: 540_000, durationUs: 40_000, isKey: false },
        ],
      },
      audio: {
        sampleRate: 48_000,
        channels: 2,
        samples: [
          { data: Uint8Array.of(5, 6), timestampUs: 0, durationUs: 20_000 },
        ],
      },
    });
    const moov2Span = readTopLevelBoxes(delayedVideoMp4)[1]!;
    const traks2 = readChildBoxes(delayedVideoMp4.subarray(moov2Span.offset, moov2Span.offset + moov2Span.size))
      .filter((c) => c.type === 'trak')
      .map((c) => c.bytes);
    const video2Edts = readChildBoxes(traks2[0]!).find((c) => c.type === 'edts')?.bytes;
    expect(video2Edts).toBeDefined();
    const video2Elst = findBoxBytes(video2Edts!, 'elst')!;
    const video2ElstView = new DataView(video2Elst.buffer, video2Elst.byteOffset, video2Elst.byteLength);
    expect(video2ElstView.getUint32(16, false)).toBe(500);
    expect(video2ElstView.getInt32(20, false)).toBe(-1);
    expect(video2ElstView.getUint32(28, false)).toBe(80);
    expect(readChildBoxes(traks2[1]!).find((c) => c.type === 'edts')).toBeUndefined();
  });

  it('rejects empty video sample lists', () => {
    expect(() =>
      muxFaststartMp4({
        video: {
          width: 640,
          height: 360,
          avcC: Uint8Array.of(1, 0x42, 0xe0, 0x1f),
          samples: [],
        },
      }),
    ).toThrow('MP4_NO_VIDEO_SAMPLES');
  });
});

describe('webmTranscode audio fidelity guard', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubMockVideoWebCodecs(): void {
    const avcC = Uint8Array.of(
      0x01, 0x42, 0xe0, 0x1f, 0xff, 0xe1, 0x00, 0x04, 0x67, 0x42, 0xe0, 0x1f,
      0x01, 0x00, 0x02, 0x68, 0xce,
    );
    class MockEncodedVideoChunk {
      type: string;
      timestamp: number;
      duration?: number;
      data: Uint8Array;
      constructor(init: { type: string; timestamp: number; duration?: number; data: Uint8Array }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.duration = init.duration;
        this.data = init.data;
      }
    }
    class MockVideoDecoder {
      decodeQueueSize = 0;
      private readonly onOutput: (frame: unknown) => void;
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor(init: { output: (frame: unknown) => void }) {
        this.onOutput = init.output;
      }
      configure() {}
      decode(chunk: MockEncodedVideoChunk) {
        this.onOutput({
          codedWidth: 320,
          codedHeight: 240,
          displayWidth: 320,
          displayHeight: 240,
          timestamp: chunk.timestamp,
          duration: chunk.duration ?? 40_000,
          close() {},
        });
      }
      async flush() {}
      close() {}
    }
    class MockVideoEncoder {
      encodeQueueSize = 0;
      private readonly onOutput: (chunk: unknown, metadata?: unknown) => void;
      static async isConfigSupported() {
        return { supported: true };
      }
      constructor(init: { output: (chunk: unknown, metadata?: unknown) => void }) {
        this.onOutput = init.output;
      }
      configure() {}
      encode(frame: { timestamp: number; duration?: number }, opts?: { keyFrame?: boolean }) {
        const bytes = Uint8Array.of(0x00, 0x00, 0x00, 0x02, 0x65, 0x88);
        this.onOutput(
          {
            type: opts?.keyFrame ? 'key' : 'delta',
            timestamp: frame.timestamp,
            duration: frame.duration ?? 40_000,
            byteLength: bytes.byteLength,
            copyTo: (dest: Uint8Array) => dest.set(bytes),
          },
          { decoderConfig: { description: avcC } },
        );
      }
      async flush() {}
      close() {}
    }
    vi.stubGlobal('EncodedVideoChunk', MockEncodedVideoChunk);
    vi.stubGlobal('VideoDecoder', MockVideoDecoder);
    vi.stubGlobal('VideoEncoder', MockVideoEncoder);
  }

  it('rejects transcoding instead of silently producing a muted MP4 when audio decode/encode fails', async () => {
    stubMockVideoWebCodecs();
    vi.stubGlobal('AudioDecoder', class {
      static async isConfigSupported() {
        return { supported: false };
      }
    });
    vi.stubGlobal('AudioEncoder', class {
      static async isConfigSupported() {
        return { supported: true };
      }
    });

    await expect(transcodeWebmBytesToMp4(buildCustomWebm({ audioCodecId: 'A_OPUS' }))).rejects.toThrow(
      'WEBCODECS_AUDIO_DECODE_UNSUPPORTED',
    );
    await expect(transcodeWebmBytesToMp4(buildCustomWebm({ audioCodecId: 'A_FLAC' }))).rejects.toThrow(
      'WEBCODECS_AUDIO_DECODE_UNSUPPORTED',
    );
  });

  it('succeeds for genuinely silent video-only WebM sources', async () => {
    stubMockVideoWebCodecs();
    const mp4 = await transcodeWebmBytesToMp4(buildCustomWebm({ audioCodecId: null }));
    expect(readTopLevelBoxes(mp4).map((b) => b.type)).toEqual(['ftyp', 'moov', 'mdat']);
  });
});
