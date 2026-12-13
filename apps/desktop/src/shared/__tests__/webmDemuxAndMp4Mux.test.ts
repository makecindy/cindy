import { describe, expect, it } from 'vitest';
import {
  demuxWebm,
  webCodecsAudioCodecFor,
  webCodecsVideoCodecFor,
} from '../webmDemuxCore.js';
import { muxFaststartMp4 } from '../mp4MuxCore.js';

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

function buildSyntheticWebm(unknownSegmentAndCluster: boolean): Uint8Array {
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
    concat(Uint8Array.of(1), Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)),
  );
  const xiphLacedAudio = simpleBlockPayload(
    2,
    40,
    0x02,
    concat(Uint8Array.of(1, 2), Uint8Array.of(7, 8), Uint8Array.of(9, 10, 11)),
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
      expect(parsed.audioPackets.map((p) => [...p.data])).toEqual([
        [1, 2, 3],
        [4, 5, 6],
        [7, 8],
        [9, 10, 11],
      ]);
      expect(parsed.durationUs).toBe(200_000);
    },
  );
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
