import { afterEach, expect, it, vi } from 'vitest';
import { CaptureRecorder } from './captureRecorder';
import { finalizeMp4 } from './mp4Finalize';
import { GifEncoding, type GifRequest } from './gifEncoding';
import { GIFEncoder, quantize, applyPalette } from 'gifenc';

function box(type: string, parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const payload = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(8 + payload);
  new DataView(out.buffer).setUint32(0, out.length >>> 0);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  let at = 8;
  for (const part of parts) { out.set(part, at); at += part.length; }
  return out;
}

function fullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  return box(type, [new Uint8Array([version, (flags >>> 16) & 255, (flags >>> 8) & 255, flags & 255]), payload]);
}

function buildFragmentedMp4Fixture(options?: {
  videoCtos?: [number, number, number];
  audioInitialTfdt?: number;
}): Uint8Array<ArrayBuffer> {
  const ftypPayload = new Uint8Array(24);
  new DataView(ftypPayload.buffer).setUint32(4, 0x200);
  ftypPayload.set(new TextEncoder().encode('isom'), 0);
  ftypPayload.set(new TextEncoder().encode('isomiso6avc1mp41'), 8);
  const ftyp = box('ftyp', [ftypPayload]);

  const mvhdPayload = new Uint8Array(108);
  new DataView(mvhdPayload.buffer).setUint32(16, 1000);
  const mvhd = fullBox('mvhd', 1, 0, mvhdPayload);

  const makeTrack = (trackId: number, timescale: number, handler: string, headerType: string, stsdTag: string) => {
    const tkhdPayload = new Uint8Array(92);
    new DataView(tkhdPayload.buffer).setUint32(16, trackId);
    const tkhd = fullBox('tkhd', 1, 3, tkhdPayload);
    const mdhdPayload = new Uint8Array(32);
    new DataView(mdhdPayload.buffer).setUint32(16, timescale);
    const mdhd = fullBox('mdhd', 1, 0, mdhdPayload);
    const hdlrPayload = new Uint8Array(21);
    hdlrPayload.set(new TextEncoder().encode(handler), 4);
    const hdlr = fullBox('hdlr', 0, 0, hdlrPayload);
    const mediaHeader = fullBox(headerType, 0, 1, new Uint8Array(headerType === 'vmhd' ? 8 : 4));
    const dinf = box('dinf', [fullBox('dref', 0, 0, new Uint8Array(4))]);
    const stsdPayload = new Uint8Array(12);
    new DataView(stsdPayload.buffer).setUint32(0, 1);
    stsdPayload.set(new TextEncoder().encode(stsdTag), 4);
    const stbl = box('stbl', [fullBox('stsd', 0, 0, stsdPayload)]);
    return box('trak', [tkhd, box('mdia', [mdhd, hdlr, box('minf', [mediaHeader, dinf, stbl])])]);
  };

  const makeTrex = (trackId: number, defDur: number, defFlags: number) => {
    const p = new Uint8Array(20);
    const dv = new DataView(p.buffer);
    dv.setUint32(0, trackId);
    dv.setUint32(4, 1);
    dv.setUint32(8, defDur);
    dv.setUint32(16, defFlags);
    return fullBox('trex', 0, 0, p);
  };

  const moov = box('moov', [
    mvhd,
    makeTrack(1, 30000, 'vide', 'vmhd', 'avc1'),
    makeTrack(2, 48000, 'soun', 'smhd', 'mp4a'),
    box('mvex', [makeTrex(1, 1000, 0x01010000), makeTrex(2, 1024, 0x02000000)]),
  ]);

  const makeFragment = (
    seq: number,
    videoTfdt: number,
    videoFrames: Array<{ dur: number; data: Uint8Array; cto?: number }>,
    audioTfdt: number,
    audioFrames: Array<{ dur: number; data: Uint8Array }>,
  ) => {
    const mfhdPayload = new Uint8Array(4);
    new DataView(mfhdPayload.buffer).setUint32(0, seq);
    const mfhd = fullBox('mfhd', 0, 0, mfhdPayload);

    const buildTraf = (
      trackId: number,
      tfdtVal: number,
      frames: Array<{ dur: number; data: Uint8Array; cto?: number }>,
      firstFlags: number | null,
      dataOffset: number,
    ) => {
      const tfhdPayload = new Uint8Array(4);
      new DataView(tfhdPayload.buffer).setUint32(0, trackId);
      const tfhd = fullBox('tfhd', 0, 0x020000, tfhdPayload);
      const tfdtPayload = new Uint8Array(8);
      new DataView(tfdtPayload.buffer).setUint32(4, tfdtVal);
      const tfdt = fullBox('tfdt', 1, 0, tfdtPayload);
      const hasCto = frames.some((frame) => frame.cto !== undefined);
      const flags = 0x000301 | (firstFlags !== null ? 0x000004 : 0) | (hasCto ? 0x000800 : 0);
      const stride = hasCto ? 12 : 8;
      const trunPayload = new Uint8Array(8 + (firstFlags !== null ? 4 : 0) + frames.length * stride);
      const dv = new DataView(trunPayload.buffer);
      dv.setUint32(0, frames.length);
      dv.setInt32(4, dataOffset);
      let pos = 8;
      if (firstFlags !== null) { dv.setUint32(pos, firstFlags); pos += 4; }
      for (const frame of frames) {
        dv.setUint32(pos, frame.dur);
        dv.setUint32(pos + 4, frame.data.length);
        if (hasCto) dv.setInt32(pos + 8, frame.cto ?? 0);
        pos += stride;
      }
      return box('traf', [tfhd, tfdt, fullBox('trun', 1, flags, trunPayload)]);
    };

    const videoPayloadSize = videoFrames.reduce((sum, f) => sum + f.data.length, 0);
    const probeMoof = box('moof', [mfhd, buildTraf(1, videoTfdt, videoFrames, 0x02000000, 0), buildTraf(2, audioTfdt, audioFrames, null, 0)]);
    const mdatHeaderSize = 8;
    const realMoof = box('moof', [
      mfhd,
      buildTraf(1, videoTfdt, videoFrames, 0x02000000, probeMoof.length + mdatHeaderSize),
      buildTraf(2, audioTfdt, audioFrames, null, probeMoof.length + mdatHeaderSize + videoPayloadSize),
    ]);
    const mdat = box('mdat', [...videoFrames.map((f) => f.data), ...audioFrames.map((f) => f.data)]);
    return [realMoof, mdat];
  };

  const audioStart = options?.audioInitialTfdt ?? 0;
  const ctos = options?.videoCtos;
  const frag1 = makeFragment(
    1,
    0,
    [
      { dur: 1000, data: new Uint8Array([1, 2, 3]), ...(ctos ? { cto: ctos[0] } : {}) },
      { dur: 1000, data: new Uint8Array([4, 5]), ...(ctos ? { cto: ctos[1] } : {}) },
    ],
    audioStart,
    [{ dur: 1024, data: new Uint8Array([10, 11]) }, { dur: 1024, data: new Uint8Array([12, 13, 14]) }],
  );
  const frag2 = makeFragment(
    2,
    3000,
    [{ dur: 1000, data: new Uint8Array([6, 7, 8, 9]), ...(ctos ? { cto: ctos[2] } : {}) }],
    audioStart + 4096,
    [{ dur: 1024, data: new Uint8Array([15, 16]) }],
  );
  const parts = [ftyp, moov, ...frag1, ...frag2];
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

function readTopBoxes(bytes: Uint8Array): Array<{ type: string; start: number; end: number }> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const list: Array<{ type: string; start: number; end: number }> = [];
  let at = 0;
  while (at + 8 <= bytes.length) {
    const size = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    list.push({ type, start: at, end: at + size });
    at += size;
  }
  return list;
}

function parseTrackSampleTables(mp4: Uint8Array, trakSlice: Uint8Array) {
  const view = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength);
  const trakBoxes = readTopBoxes(trakSlice);
  const edtsBox = trakBoxes.find((item) => item.type === 'edts');
  const mdiaBox = trakBoxes.find((item) => item.type === 'mdia')!;
  const mdiaSlice = trakSlice.subarray(mdiaBox.start + 8, mdiaBox.end);
  const minfBox = readTopBoxes(mdiaSlice).find((item) => item.type === 'minf')!;
  const minfSlice = mdiaSlice.subarray(minfBox.start + 8, minfBox.end);
  const stblBox = readTopBoxes(minfSlice).find((item) => item.type === 'stbl')!;
  const stblSlice = minfSlice.subarray(stblBox.start + 8, stblBox.end);
  const stblBoxes = readTopBoxes(stblSlice);
  const subView = (item: { start: number; end: number }) =>
    new DataView(stblSlice.buffer, stblSlice.byteOffset + item.start, item.end - item.start);

  const stcoView = subView(stblBoxes.find((item) => item.type === 'stco')!);
  const chunkOffsets = Array.from({ length: stcoView.getUint32(12) }, (_, i) => stcoView.getUint32(16 + i * 4));

  const stscView = subView(stblBoxes.find((item) => item.type === 'stsc')!);
  const stscEntries = Array.from({ length: stscView.getUint32(12) }, (_, i) => ({
    firstChunk: stscView.getUint32(16 + i * 12),
    samplesPerChunk: stscView.getUint32(20 + i * 12),
  }));

  const stszView = subView(stblBoxes.find((item) => item.type === 'stsz')!);
  const sampleSizes = Array.from({ length: stszView.getUint32(16) }, (_, i) => stszView.getUint32(20 + i * 4));

  const samples: number[][] = [];
  let sampleIndex = 0;
  for (let chunkIdx = 0; chunkIdx < chunkOffsets.length; chunkIdx++) {
    const chunkNum = chunkIdx + 1;
    let count = stscEntries[0].samplesPerChunk;
    for (const entry of stscEntries) if (entry.firstChunk <= chunkNum) count = entry.samplesPerChunk;
    let cursor = chunkOffsets[chunkIdx];
    for (let s = 0; s < count; s++) {
      const size = sampleSizes[sampleIndex++];
      samples.push(Array.from(mp4.subarray(cursor, cursor + size)));
      cursor += size;
    }
  }
  expect(sampleIndex).toBe(sampleSizes.length);

  const sttsView = subView(stblBoxes.find((item) => item.type === 'stts')!);
  const stts = Array.from({ length: sttsView.getUint32(12) }, (_, i) => [
    sttsView.getUint32(16 + i * 8),
    sttsView.getUint32(20 + i * 8),
  ]);

  const stssItem = stblBoxes.find((item) => item.type === 'stss');
  const stss = stssItem
    ? Array.from({ length: subView(stssItem).getUint32(12) }, (_, i) => subView(stssItem).getUint32(16 + i * 4))
    : null;

  const cttsItem = stblBoxes.find((item) => item.type === 'ctts');
  const ctts = cttsItem
    ? {
        version: subView(cttsItem).getUint8(8),
        entries: Array.from({ length: subView(cttsItem).getUint32(12) }, (_, i) => [
          subView(cttsItem).getUint32(16 + i * 8),
          subView(cttsItem).getUint8(8) === 1
            ? subView(cttsItem).getInt32(20 + i * 8)
            : subView(cttsItem).getUint32(20 + i * 8),
        ]),
      }
    : null;

  let elst: Array<{ segmentDuration: number; mediaTime: number }> | null = null;
  if (edtsBox) {
    const edtsSlice = trakSlice.subarray(edtsBox.start + 8, edtsBox.end);
    const elstItem = readTopBoxes(edtsSlice).find((item) => item.type === 'elst')!;
    const elstView = new DataView(edtsSlice.buffer, edtsSlice.byteOffset + elstItem.start, elstItem.end - elstItem.start);
    const count = elstView.getUint32(12);
    elst = Array.from({ length: count }, (_, i) => ({
      segmentDuration: elstView.getUint32(16 + i * 12),
      mediaTime: elstView.getInt32(20 + i * 12),
    }));
  }

  return { samples, stts, stss, ctts, elst, mvhdView: view };
}

it('flattens fragmented MP4 into fast-start standard MP4 with accurate durations and intact samples', () => {
  const fragmented = buildFragmentedMp4Fixture();
  const result = finalizeMp4(fragmented);
  const top = readTopBoxes(result);
  expect(top.map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat']);
  const moov = top[1];
  const moovSlice = result.subarray(moov.start + 8, moov.end);
  const moovBoxes = readTopBoxes(moovSlice);
  expect(moovBoxes.map((item) => item.type)).toEqual(['mvhd', 'trak', 'trak']);
  const mvhdOffset = moov.start + 8 + moovBoxes[0].start;
  const view = new DataView(result.buffer);
  const movieDuration = view.getUint32(mvhdOffset + 32) * 0x100000000 + view.getUint32(mvhdOffset + 36);
  expect(movieDuration).toBe(133);
  const videoTrack = parseTrackSampleTables(result, moovSlice.subarray(moovBoxes[1].start + 8, moovBoxes[1].end));
  const audioTrack = parseTrackSampleTables(result, moovSlice.subarray(moovBoxes[2].start + 8, moovBoxes[2].end));
  expect(videoTrack.samples).toEqual([[1, 2, 3], [4, 5], [6, 7, 8, 9]]);
  expect(audioTrack.samples).toEqual([[10, 11], [12, 13, 14], [15, 16]]);
  expect(videoTrack.stss).toEqual([1, 3]);
  expect(videoTrack.stts).toEqual([[1, 1000], [1, 2000], [1, 1000]]);
  expect(audioTrack.stss).toBeNull();
  expect(videoTrack.ctts).toBeNull();
  expect(audioTrack.elst).toBeNull();
  expect(finalizeMp4(result)).toBe(result);
  expect(() => finalizeMp4(fragmented.subarray(0, 12))).toThrow('Invalid MP4 metadata');
});

it('preserves signed composition offsets and track start delays in ctts and elst', () => {
  const fragmented = buildFragmentedMp4Fixture({ videoCtos: [500, -250, 0], audioInitialTfdt: 4800 });
  const result = finalizeMp4(fragmented);
  const top = readTopBoxes(result);
  const moovSlice = result.subarray(top[1].start + 8, top[1].end);
  const moovBoxes = readTopBoxes(moovSlice);
  const videoTrack = parseTrackSampleTables(result, moovSlice.subarray(moovBoxes[1].start + 8, moovBoxes[1].end));
  const audioTrack = parseTrackSampleTables(result, moovSlice.subarray(moovBoxes[2].start + 8, moovBoxes[2].end));
  expect(videoTrack.ctts).toEqual({ version: 1, entries: [[1, 500], [1, -250], [1, 0]] });
  expect(videoTrack.elst).toBeNull();
  expect(audioTrack.elst).toEqual([
    { segmentDuration: 100, mediaTime: -1 },
    { segmentDuration: 107, mediaTime: 0 },
  ]);
  expect(audioTrack.samples).toEqual([[10, 11], [12, 13, 14], [15, 16]]);
});

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('lets a final first frame wait for MP4 startup before stopping', async () => {
  let started: (() => void) | undefined;
  class Recorder {
    static isTypeSupported() { return true; }
    start() { started = () => this.onstart?.(); }
    onstart?: () => void;
    stop() {}
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  const track = { stop: vi.fn(), requestFrame: vi.fn() };
  const canvas = { captureStream: () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) } as unknown as HTMLCanvasElement;
  const recorder = new CaptureRecorder(canvas, 'mp4', () => {});
  const ready = vi.fn();
  const adding = recorder.add(0, true).then(ready);
  try {
    await Promise.resolve();
    expect(track.requestFrame).toHaveBeenCalledOnce();
    expect(ready).not.toHaveBeenCalled();
    started?.();
    await adding;
    expect(ready).toHaveBeenCalledOnce();
  } finally {
    recorder.dispose();
  }
});

it('rejects a recording when the browser stops without encoded frames', async () => {
  class EmptyRecorder {
    static isTypeSupported() { return true; }
    state = 'recording';
    onstop: (() => void) | null = null;
    start() {}
    stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
  }
  vi.stubGlobal('MediaRecorder', EmptyRecorder);
  const track = { stop: vi.fn(), requestFrame: vi.fn() };
  const canvas = { captureStream: () => ({ getTracks: () => [track], getVideoTracks: () => [track] }) } as unknown as HTMLCanvasElement;
  const recorder = new CaptureRecorder(canvas, 'mp4', () => {});
  await recorder.add(0);
  await expect(recorder.finish(1)).rejects.toThrow('No video frames were encoded');
  expect(track.stop).toHaveBeenCalled();
});

it('encodes MP4 audio with video and releases both tracks after pause/resume and finish', async () => {
  const video = { stop: vi.fn(), requestFrame: vi.fn() };
  const audio = { stop: vi.fn() } as unknown as MediaStreamTrack;
  const tracks = [video];
  const stream = { getTracks: () => tracks, getVideoTracks: () => [video], addTrack: (track: any) => tracks.push(track) };
  const instances: any[] = [];
  class Recorder {
    static isTypeSupported = (type: string) => type === 'video/mp4;codecs=avc1.4d002a,mp4a.40.2';
    state = 'inactive';
    ondataavailable!: (event: { data: Blob }) => void;
    onstop!: () => void;
    constructor(readonly stream: unknown, readonly options: unknown) { instances.push(this); }
    start() { this.state = 'recording'; }
    pause() { this.state = 'paused'; }
    resume() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable({ data: new Blob([buildFragmentedMp4Fixture()], { type: 'video/mp4' }) });
      queueMicrotask(() => this.onstop?.());
    }
  }
  vi.stubGlobal('MediaRecorder', Recorder);
  const recorder = new CaptureRecorder({ captureStream: () => stream } as unknown as HTMLCanvasElement, 'mp4', () => {}, undefined, audio);
  expect(instances[0].stream.getTracks()).toEqual([video, audio]);
  expect(instances[0].options.mimeType).toBe('video/mp4;codecs=avc1.4d002a,mp4a.40.2');
  recorder.pause(100); expect(instances[0].state).toBe('paused');
  recorder.resume(); expect(instances[0].state).toBe('recording');
  const finished = await recorder.finish(200);
  expect(readTopBoxes(finished).map((item) => item.type)).toEqual(['ftyp', 'moov', 'mdat']);
  expect(audio.stop).toHaveBeenCalled(); expect(video.stop).toHaveBeenCalled();
});

function frameDelays(bytes: Uint8Array): number[] {
  let at = 13 + (bytes[10] & 128 ? 3 * 2 ** ((bytes[10] & 7) + 1) : 0);
  const delays: number[] = [];
  let delay = 0;
  const skipBlocks = () => { while (bytes[at]) { at += bytes[at] + 1; } at++; };
  while (bytes[at] !== 0x3b && at < bytes.length) {
    const block = bytes[at++];
    if (block === 0x21) {
      const label = bytes[at++];
      if (label === 0xf9) delay = (bytes[at + 2] | (bytes[at + 3] << 8)) * 10;
      skipBlocks();
    } else if (block === 0x2c) {
      const packed = bytes[at + 8];
      at += 9 + (packed & 128 ? 3 * 2 ** ((packed & 7) + 1) : 0);
      at++;
      skipBlocks();
      delays.push(delay);
    } else throw new Error(`Unexpected GIF block ${block}`);
  }
  expect(bytes[at]).toBe(0x3b);
  return delays;
}

it('coalesces identical GIF frames without losing elapsed time or changes after resume', async () => {
  const pixels = new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255]);
  const canvas = { width: 2, height: 1, getContext: () => ({
    getImageData: () => ({ data: pixels.slice() }),
  }) } as unknown as HTMLCanvasElement;
  const recorder = new CaptureRecorder(canvas, 'gif', () => {}, () => new TestGifWorker() as unknown as Worker);
  await recorder.add(0);
  await recorder.add(100);
  await recorder.add(200);
  pixels.set([0, 0, 255, 255], 4);
  await recorder.add(300);
  recorder.pause(400);
  recorder.resume();
  await recorder.add(400);
  await recorder.add(500);
  const bytes = await recorder.finish(600);
  expect(frameDelays(bytes)).toEqual([300, 100, 200]);
  recorder.dispose();
});

class TestGifWorker {
  onmessage: Worker['onmessage'] = null;
  onerror: Worker['onerror'] = null;
  onmessageerror: Worker['onmessageerror'] = null;
  terminated = false;
  messages: GifRequest[] = [];
  private encoder: GifEncoding | null = null;
  constructor(private readonly automatic = true) {}
  postMessage(message: GifRequest, transfer: Transferable[] = []) {
    this.messages.push(structuredClone(message, { transfer }));
    if (this.automatic) queueMicrotask(() => this.deliver());
  }
  deliver() {
    if (this.terminated) return;
    for (const data of this.messages.splice(0)) {
      if (data.kind === 'init') this.encoder = new GifEncoding(data.width, data.height);
      else if (data.kind === 'pause') this.encoder!.pause(data.at);
      else {
        const response = data.kind === 'add'
          ? { kind: 'added', id: data.id, limit: this.encoder!.add(data.pixels, data.at) }
          : { kind: 'finished', id: data.id, bytes: this.encoder!.finish(data.at) };
        this.onmessage?.call(this as unknown as Worker, { data: response } as MessageEvent);
      }
    }
  }
  terminate() { this.terminated = true; }
}

const gifCanvas = () => ({ width: 2, height: 1, getContext: () => ({
  getImageData: () => ({ data: new Uint8ClampedArray([255, 0, 0, 255, 0, 0, 255, 255]) }),
}) }) as unknown as HTMLCanvasElement;

it('preserves every GIF byte for moved colors, same-bin color changes and resume', () => {
  const encoder = new GifEncoding(32, 16), reference = GIFEncoder();
  const original = new Uint8ClampedArray(32 * 16 * 4);
  for (let i = 0; i < original.length; i += 4) {
    original[i] = (i * 13) % 256; original[i + 1] = (i >>> 2) % 256;
    original[i + 2] = (i >>> 4) % 256; original[i + 3] = 255;
  }
  const moved = new Uint8ClampedArray(original.length);
  moved.set(original.subarray(4)); moved.set(original.subarray(0, 4), moved.length - 4);
  const changed = moved.slice(); changed[0] += 1;
  const alpha = changed.slice(); alpha[3] = 120;
  const frames = [original, moved, changed, alpha, original];
  frames.forEach((pixels, i) => {
    encoder.add(pixels, i * 100);
    if (i === 2) encoder.pause((i + 1) * 100);
    const palette = quantize(pixels, 256, { format: 'rgb444' });
    reference.writeFrame(applyPalette(pixels, palette, 'rgb444'), 32, 16, { palette, delay: 100, repeat: 0 });
  });
  reference.finish();
  expect(encoder.finish(500)).toEqual(reference.bytes());
});

it('orders pause and finish behind an in-flight GIF frame and bounds the queue', async () => {
  const worker = new TestGifWorker(false);
  const recorder = new CaptureRecorder(gifCanvas(), 'gif', () => {}, () => worker as unknown as Worker);
  const adding = recorder.add(0);
  await expect(recorder.add(100)).rejects.toThrow('still in flight');
  recorder.pause(200);
  const finishing = recorder.finish(300);
  worker.deliver();
  await adding;
  worker.deliver();
  expect(frameDelays(await finishing)).toEqual([200]);
  expect(worker.terminated).toBe(true);
  await expect(recorder.finish(400)).rejects.toThrow('already stopped');
});

it.each(['cancel', 'error', 'messageerror', 'timeout'] as const)('settles a pending GIF frame on %s and releases its worker', async (cause) => {
  vi.useFakeTimers();
  const worker = new TestGifWorker(false);
  const recorder = new CaptureRecorder(gifCanvas(), 'gif', () => {}, () => worker as unknown as Worker);
  const rejected = expect(recorder.add(0)).rejects.toThrow(/disposed|failed|timed out/);
  if (cause === 'cancel') recorder.dispose();
  else if (cause === 'error') worker.onerror?.call(worker as unknown as Worker, {} as ErrorEvent);
  else if (cause === 'messageerror') worker.onmessageerror?.call(worker as unknown as Worker, {} as MessageEvent);
  else await vi.advanceTimersByTimeAsync(15_000);
  await rejected;
  expect(worker.terminated).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  recorder.dispose();
});
