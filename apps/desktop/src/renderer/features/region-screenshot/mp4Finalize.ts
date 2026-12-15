interface Mp4Box {
  type: string;
  start: number;
  data: number;
  end: number;
}

interface TrexDefaults {
  duration: number;
  size: number;
  flags: number;
}

interface SampleEntry {
  size: number;
  duration: number;
  cto: number;
  sync: boolean;
}

interface ChunkEntry {
  sourceStart: number;
  byteLength: number;
  sampleCount: number;
  mdatOffset: number;
}

interface TrackState {
  id: number;
  tkhd: Uint8Array;
  mdhd: Uint8Array;
  hdlr: Uint8Array;
  handler: string;
  mediaHeaders: Uint8Array[];
  stsd: Uint8Array;
  timescale: number;
  samples: SampleEntry[];
  chunks: ChunkEntry[];
  mediaTime: number;
  initialDecodeTime: number | null;
}

function readAscii(bytes: Uint8Array, offset: number, length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += String.fromCharCode(bytes[offset + i]);
  return out;
}

function writeAscii(target: Uint8Array, offset: number, value: string): void {
  for (let i = 0; i < value.length; i++) target[offset + i] = value.charCodeAt(i);
}

function readUint64(view: DataView, offset: number): number {
  const high = view.getUint32(offset);
  const low = view.getUint32(offset + 4);
  const value = high * 0x100000000 + low;
  if (!Number.isSafeInteger(value)) throw new Error('Invalid MP4 metadata');
  return value;
}

function writeUint64(view: DataView, offset: number, value: number): void {
  const safe = Math.max(0, Math.round(value));
  view.setUint32(offset, Math.floor(safe / 0x100000000) >>> 0);
  view.setUint32(offset + 4, safe >>> 0);
}

function parseBoxes(bytes: Uint8Array, view: DataView, start: number, limit: number): Mp4Box[] {
  const boxes: Mp4Box[] = [];
  let offset = start;
  while (offset < limit) {
    if (offset + 8 > limit) throw new Error('Invalid MP4 metadata');
    const rawSize = view.getUint32(offset);
    const type = readAscii(bytes, offset + 4, 4);
    let data = offset + 8;
    let size = rawSize;
    if (rawSize === 1) {
      if (offset + 16 > limit) throw new Error('Invalid MP4 metadata');
      size = readUint64(view, offset + 8);
      data = offset + 16;
    } else if (rawSize === 0) {
      size = limit - offset;
    }
    const end = offset + size;
    if (size < data - offset || end > limit || end <= offset) throw new Error('Invalid MP4 metadata');
    boxes.push({ type, start: offset, data, end });
    offset = end;
  }
  return boxes;
}

function makeBox(type: string, parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let payloadSize = 0;
  for (const part of parts) payloadSize += part.length;
  const out = new Uint8Array(8 + payloadSize);
  new DataView(out.buffer).setUint32(0, out.length >>> 0);
  writeAscii(out, 4, type);
  let offset = 8;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function makeFullBox(type: string, version: number, flags: number, payload: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + payload.length);
  new DataView(out.buffer).setUint32(0, out.length >>> 0);
  writeAscii(out, 4, type);
  out[8] = version & 0xff;
  out[9] = (flags >>> 16) & 0xff;
  out[10] = (flags >>> 8) & 0xff;
  out[11] = flags & 0xff;
  out.set(payload, 12);
  return out;
}

function buildFtyp(): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(24);
  const view = new DataView(payload.buffer);
  writeAscii(payload, 0, 'isom');
  view.setUint32(4, 0x200);
  writeAscii(payload, 8, 'isom');
  writeAscii(payload, 12, 'iso2');
  writeAscii(payload, 16, 'avc1');
  writeAscii(payload, 20, 'mp41');
  return makeBox('ftyp', [payload]);
}

function patchFullBoxDuration(raw: Uint8Array, durationOffsetV0: number, durationOffsetV1: number, duration: number): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(raw.length);
  copy.set(raw);
  const view = new DataView(copy.buffer);
  const version = copy[8];
  if (version === 0) {
    if (durationOffsetV0 + 4 > copy.length) throw new Error('Invalid MP4 metadata');
    view.setUint32(durationOffsetV0, Math.min(0xffffffff, Math.max(0, Math.round(duration))) >>> 0);
  } else if (version === 1) {
    if (durationOffsetV1 + 8 > copy.length) throw new Error('Invalid MP4 metadata');
    writeUint64(view, durationOffsetV1, duration);
  } else {
    throw new Error('Invalid MP4 metadata');
  }
  return copy;
}

function buildEdts(delayMovieUnits: number, trackDuration: number): Uint8Array<ArrayBuffer> {
  const useV1 = delayMovieUnits > 0xffffffff || trackDuration > 0xffffffff;
  const entrySize = useV1 ? 20 : 12;
  const payload = new Uint8Array(4 + entrySize * 2);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 2);
  if (useV1) {
    writeUint64(view, 4, delayMovieUnits);
    view.setUint32(12, 0xffffffff);
    view.setUint32(16, 0xffffffff);
    view.setUint16(20, 1);
    writeUint64(view, 24, trackDuration);
    writeUint64(view, 32, 0);
    view.setUint16(40, 1);
  } else {
    view.setUint32(4, delayMovieUnits >>> 0);
    view.setInt32(8, -1);
    view.setUint16(12, 1);
    view.setUint32(16, trackDuration >>> 0);
    view.setInt32(20, 0);
    view.setUint16(24, 1);
  }
  return makeBox('edts', [makeFullBox('elst', useV1 ? 1 : 0, 0, payload)]);
}

function buildStts(samples: readonly SampleEntry[]): Uint8Array<ArrayBuffer> {
  const runs: Array<{ count: number; delta: number }> = [];
  for (const sample of samples) {
    const delta = Math.max(1, Math.round(sample.duration));
    const prev = runs[runs.length - 1];
    if (prev && prev.delta === delta) prev.count++;
    else runs.push({ count: 1, delta });
  }
  const payload = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, runs.length >>> 0);
  let offset = 4;
  for (const run of runs) {
    view.setUint32(offset, run.count >>> 0);
    view.setUint32(offset + 4, run.delta >>> 0);
    offset += 8;
  }
  return makeFullBox('stts', 0, 0, payload);
}

function buildCtts(samples: readonly SampleEntry[]): Uint8Array<ArrayBuffer> | null {
  let hasNonZero = false;
  let hasNegative = false;
  for (const sample of samples) {
    if (sample.cto !== 0) hasNonZero = true;
    if (sample.cto < 0) hasNegative = true;
  }
  if (!hasNonZero) return null;
  const runs: Array<{ count: number; cto: number }> = [];
  for (const sample of samples) {
    const prev = runs[runs.length - 1];
    if (prev && prev.cto === sample.cto) prev.count++;
    else runs.push({ count: 1, cto: sample.cto });
  }
  const payload = new Uint8Array(4 + runs.length * 8);
  const view = new DataView(payload.buffer);
  view.setUint32(0, runs.length >>> 0);
  let offset = 4;
  for (const run of runs) {
    view.setUint32(offset, run.count >>> 0);
    if (hasNegative) view.setInt32(offset + 4, run.cto | 0);
    else view.setUint32(offset + 4, run.cto >>> 0);
    offset += 8;
  }
  return makeFullBox('ctts', hasNegative ? 1 : 0, 0, payload);
}

function buildStss(samples: readonly SampleEntry[], handler: string): Uint8Array<ArrayBuffer> | null {
  if (handler !== 'vide') return null;
  const syncIndices: number[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (samples[i].sync) syncIndices.push(i + 1);
  }
  if (!syncIndices.length || syncIndices.length === samples.length) return null;
  const payload = new Uint8Array(4 + syncIndices.length * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, syncIndices.length >>> 0);
  for (let i = 0; i < syncIndices.length; i++) view.setUint32(4 + i * 4, syncIndices[i] >>> 0);
  return makeFullBox('stss', 0, 0, payload);
}

function buildStsc(chunks: readonly ChunkEntry[]): Uint8Array<ArrayBuffer> {
  const entries: Array<{ firstChunk: number; count: number }> = [];
  for (let i = 0; i < chunks.length; i++) {
    const count = chunks[i].sampleCount;
    const prev = entries[entries.length - 1];
    if (!prev || prev.count !== count) entries.push({ firstChunk: i + 1, count });
  }
  const payload = new Uint8Array(4 + entries.length * 12);
  const view = new DataView(payload.buffer);
  view.setUint32(0, entries.length >>> 0);
  let offset = 4;
  for (const entry of entries) {
    view.setUint32(offset, entry.firstChunk >>> 0);
    view.setUint32(offset + 4, entry.count >>> 0);
    view.setUint32(offset + 8, 1);
    offset += 12;
  }
  return makeFullBox('stsc', 0, 0, payload);
}

function buildStsz(samples: readonly SampleEntry[]): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(8 + samples.length * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, 0);
  view.setUint32(4, samples.length >>> 0);
  for (let i = 0; i < samples.length; i++) view.setUint32(8 + i * 4, samples[i].size >>> 0);
  return makeFullBox('stsz', 0, 0, payload);
}

function buildStco(chunks: readonly ChunkEntry[]): Uint8Array<ArrayBuffer> {
  const payload = new Uint8Array(4 + chunks.length * 4);
  const view = new DataView(payload.buffer);
  view.setUint32(0, chunks.length >>> 0);
  for (let i = 0; i < chunks.length; i++) {
    view.setUint32(4 + i * 4, chunks[i].mdatOffset >>> 0);
  }
  return makeFullBox('stco', 0, 0, payload);
}

function shiftStcoOffsets(moov: Uint8Array<ArrayBuffer>, delta: number): void {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  for (const trak of parseBoxes(moov, view, 8, moov.length)) {
    if (trak.type !== 'trak') continue;
    const mdia = parseBoxes(moov, view, trak.data, trak.end).find((b) => b.type === 'mdia');
    if (!mdia) continue;
    const minf = parseBoxes(moov, view, mdia.data, mdia.end).find((b) => b.type === 'minf');
    if (!minf) continue;
    const stbl = parseBoxes(moov, view, minf.data, minf.end).find((b) => b.type === 'stbl');
    if (!stbl) continue;
    const stco = parseBoxes(moov, view, stbl.data, stbl.end).find((b) => b.type === 'stco');
    if (!stco) continue;
    const count = view.getUint32(stco.data + 4);
    for (let i = 0; i < count; i++) {
      const at = stco.data + 8 + i * 4;
      view.setUint32(at, (view.getUint32(at) + delta) >>> 0);
    }
  }
}

export function finalizeMp4(bytes: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  if (bytes.byteLength < 16) throw new Error('Invalid MP4 metadata');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const topBoxes = parseBoxes(bytes, view, 0, bytes.byteLength);
  const ftyp = topBoxes.find((box) => box.type === 'ftyp');
  const moov = topBoxes.find((box) => box.type === 'moov');
  if (!ftyp || !moov) throw new Error('Invalid MP4 metadata');
  const moofs = topBoxes.filter((box) => box.type === 'moof');
  if (!moofs.length) return bytes;

  const moovChildren = parseBoxes(bytes, view, moov.data, moov.end);
  const mvhdBox = moovChildren.find((box) => box.type === 'mvhd');
  if (!mvhdBox || mvhdBox.end - mvhdBox.data < 20) throw new Error('Invalid MP4 metadata');
  const mvhdVersion = bytes[mvhdBox.data];
  const mvhdTimescaleOffset = mvhdVersion === 0 ? mvhdBox.data + 12 : mvhdBox.data + 20;
  if (mvhdVersion !== 0 && mvhdVersion !== 1) throw new Error('Invalid MP4 metadata');
  if (mvhdTimescaleOffset + 4 > mvhdBox.end) throw new Error('Invalid MP4 metadata');
  const mvhdTimescale = view.getUint32(mvhdTimescaleOffset);
  if (!(mvhdTimescale > 0)) throw new Error('Invalid MP4 metadata');
  const rawMvhd = bytes.subarray(mvhdBox.start, mvhdBox.end);

  const trexByTrack = new Map<number, TrexDefaults>();
  const mvexBox = moovChildren.find((box) => box.type === 'mvex');
  if (mvexBox) {
    for (const child of parseBoxes(bytes, view, mvexBox.data, mvexBox.end)) {
      if (child.type !== 'trex' || child.end - child.data < 24) continue;
      trexByTrack.set(view.getUint32(child.data + 4), {
        duration: view.getUint32(child.data + 12),
        size: view.getUint32(child.data + 16),
        flags: view.getUint32(child.data + 20),
      });
    }
  }

  const tracks = new Map<number, TrackState>();
  const trackOrder: TrackState[] = [];
  for (const trakBox of moovChildren) {
    if (trakBox.type !== 'trak') continue;
    const trakChildren = parseBoxes(bytes, view, trakBox.data, trakBox.end);
    const tkhdBox = trakChildren.find((box) => box.type === 'tkhd');
    const mdiaBox = trakChildren.find((box) => box.type === 'mdia');
    if (!tkhdBox || !mdiaBox || tkhdBox.end - tkhdBox.data < 24) throw new Error('Invalid MP4 metadata');
    const tkhdVersion = bytes[tkhdBox.data];
    if (tkhdVersion !== 0 && tkhdVersion !== 1) throw new Error('Invalid MP4 metadata');
    const trackId = view.getUint32(tkhdVersion === 0 ? tkhdBox.data + 12 : tkhdBox.data + 20);
    const mdiaChildren = parseBoxes(bytes, view, mdiaBox.data, mdiaBox.end);
    const mdhdBox = mdiaChildren.find((box) => box.type === 'mdhd');
    const hdlrBox = mdiaChildren.find((box) => box.type === 'hdlr');
    const minfBox = mdiaChildren.find((box) => box.type === 'minf');
    if (!mdhdBox || !hdlrBox || !minfBox || mdhdBox.end - mdhdBox.data < 20 || hdlrBox.end - hdlrBox.data < 12) {
      throw new Error('Invalid MP4 metadata');
    }
    const mdhdVersion = bytes[mdhdBox.data];
    if (mdhdVersion !== 0 && mdhdVersion !== 1) throw new Error('Invalid MP4 metadata');
    const timescale = view.getUint32(mdhdVersion === 0 ? mdhdBox.data + 12 : mdhdBox.data + 20);
    if (!(timescale > 0)) throw new Error('Invalid MP4 metadata');
    const minfChildren = parseBoxes(bytes, view, minfBox.data, minfBox.end);
    const stblBox = minfChildren.find((box) => box.type === 'stbl');
    if (!stblBox) throw new Error('Invalid MP4 metadata');
    const stsdBox = parseBoxes(bytes, view, stblBox.data, stblBox.end).find((box) => box.type === 'stsd');
    if (!stsdBox) throw new Error('Invalid MP4 metadata');
    const track: TrackState = {
      id: trackId,
      tkhd: bytes.subarray(tkhdBox.start, tkhdBox.end),
      mdhd: bytes.subarray(mdhdBox.start, mdhdBox.end),
      hdlr: bytes.subarray(hdlrBox.start, hdlrBox.end),
      handler: readAscii(bytes, hdlrBox.data + 8, 4),
      mediaHeaders: minfChildren.filter((box) => box.type !== 'stbl').map((box) => bytes.subarray(box.start, box.end)),
      stsd: bytes.subarray(stsdBox.start, stsdBox.end),
      timescale,
      samples: [],
      chunks: [],
      mediaTime: 0,
      initialDecodeTime: null,
    };
    tracks.set(trackId, track);
    trackOrder.push(track);
  }

  const allChunks: ChunkEntry[] = [];
  let totalMdatPayload = 0;

  for (const moof of moofs) {
    const moofChildren = parseBoxes(bytes, view, moof.data, moof.end);
    let implicitBase = moof.start;
    for (const traf of moofChildren) {
      if (traf.type !== 'traf') continue;
      const trafChildren = parseBoxes(bytes, view, traf.data, traf.end);
      const tfhd = trafChildren.find((box) => box.type === 'tfhd');
      if (!tfhd || tfhd.end - tfhd.data < 8) throw new Error('Invalid MP4 metadata');
      const tfhdFlags = (bytes[tfhd.data + 1] << 16) | (bytes[tfhd.data + 2] << 8) | bytes[tfhd.data + 3];
      const trackId = view.getUint32(tfhd.data + 4);
      const track = tracks.get(trackId);
      const defaults = trexByTrack.get(trackId);
      let cursor = tfhd.data + 8;
      let baseOffset = tfhdFlags & 0x020000 ? moof.start : implicitBase;
      if (tfhdFlags & 0x000001) {
        if (cursor + 8 > tfhd.end) throw new Error('Invalid MP4 metadata');
        baseOffset = readUint64(view, cursor);
        cursor += 8;
      }
      if (tfhdFlags & 0x000002) cursor += 4;
      let defDuration = defaults?.duration ?? 0;
      let defSize = defaults?.size ?? 0;
      let defFlags = defaults?.flags ?? 0;
      if (tfhdFlags & 0x000008) {
        if (cursor + 4 > tfhd.end) throw new Error('Invalid MP4 metadata');
        defDuration = view.getUint32(cursor);
        cursor += 4;
      }
      if (tfhdFlags & 0x000010) {
        if (cursor + 4 > tfhd.end) throw new Error('Invalid MP4 metadata');
        defSize = view.getUint32(cursor);
        cursor += 4;
      }
      if (tfhdFlags & 0x000020) {
        if (cursor + 4 > tfhd.end) throw new Error('Invalid MP4 metadata');
        defFlags = view.getUint32(cursor);
        cursor += 4;
      }
      if (cursor > tfhd.end || !track) continue;

      const tfdt = trafChildren.find((box) => box.type === 'tfdt');
      let decodeTime: number | null = null;
      if (tfdt && tfdt.end - tfdt.data >= 8) {
        const tfdtVersion = bytes[tfdt.data];
        if (tfdtVersion === 0) decodeTime = view.getUint32(tfdt.data + 4);
        else if (tfdtVersion === 1 && tfdt.end - tfdt.data >= 12) decodeTime = readUint64(view, tfdt.data + 4);
      }

      let dataCursor = baseOffset;
      let alignedFirstRun = false;
      for (const trun of trafChildren) {
        if (trun.type !== 'trun') continue;
        if (trun.end - trun.data < 8) throw new Error('Invalid MP4 metadata');
        const trunVersion = bytes[trun.data];
        const trunFlags = (bytes[trun.data + 1] << 16) | (bytes[trun.data + 2] << 8) | bytes[trun.data + 3];
        const sampleCount = view.getUint32(trun.data + 4);
        let pos = trun.data + 8;
        if (trunFlags & 0x000001) {
          if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
          dataCursor = baseOffset + view.getInt32(pos);
          pos += 4;
        }
        const hasFirstFlags = (trunFlags & 0x000004) !== 0;
        let firstFlags = defFlags;
        if (hasFirstFlags) {
          if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
          firstFlags = view.getUint32(pos);
          pos += 4;
        }
        if (!sampleCount) continue;

        if (!alignedFirstRun && decodeTime !== null) {
          alignedFirstRun = true;
          if (track.samples.length === 0) {
            track.initialDecodeTime = decodeTime;
            track.mediaTime = decodeTime;
          } else if (decodeTime > track.mediaTime) {
            track.samples[track.samples.length - 1].duration += decodeTime - track.mediaTime;
            track.mediaTime = decodeTime;
          }
        }

        const chunkSourceStart = dataCursor;
        const chunkMdatOffset = totalMdatPayload;
        let chunkByteLength = 0;
        for (let i = 0; i < sampleCount; i++) {
          let duration = defDuration;
          let size = defSize;
          let flags = i === 0 && hasFirstFlags ? firstFlags : defFlags;
          let cto = 0;
          if (trunFlags & 0x000100) {
            if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
            duration = view.getUint32(pos);
            pos += 4;
          }
          if (trunFlags & 0x000200) {
            if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
            size = view.getUint32(pos);
            pos += 4;
          }
          if (trunFlags & 0x000400) {
            if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
            flags = view.getUint32(pos);
            pos += 4;
          }
          if (trunFlags & 0x000800) {
            if (pos + 4 > trun.end) throw new Error('Invalid MP4 metadata');
            cto = trunVersion === 0 ? view.getUint32(pos) : view.getInt32(pos);
            pos += 4;
          }
          if (dataCursor < 0 || dataCursor + size > bytes.byteLength) throw new Error('Invalid MP4 metadata');
          const safeDuration = Math.max(1, duration);
          track.samples.push({
            size,
            duration: safeDuration,
            cto,
            sync: (flags & 0x00010000) === 0,
          });
          track.mediaTime += safeDuration;
          dataCursor += size;
          chunkByteLength += size;
        }
        totalMdatPayload += chunkByteLength;
        const chunk: ChunkEntry = {
          sourceStart: chunkSourceStart,
          byteLength: chunkByteLength,
          sampleCount,
          mdatOffset: chunkMdatOffset,
        };
        track.chunks.push(chunk);
        allChunks.push(chunk);
      }
      implicitBase = dataCursor;
    }
  }

  const activeTracks = trackOrder.filter((track) => track.samples.length > 0);
  if (!activeTracks.length || !totalMdatPayload) throw new Error('No video frames were encoded');

  let minStartSeconds = Infinity;
  for (const track of activeTracks) {
    const startSec = (track.initialDecodeTime ?? 0) / track.timescale;
    if (startSec < minStartSeconds) minStartSeconds = startSec;
  }
  if (!Number.isFinite(minStartSeconds)) minStartSeconds = 0;

  let movieDuration = 0;
  const trackMeta = activeTracks.map((track) => {
    let mediaDuration = 0;
    for (const sample of track.samples) mediaDuration += sample.duration;
    const delaySeconds = Math.max(0, (track.initialDecodeTime ?? 0) / track.timescale - minStartSeconds);
    const delayMovieUnits = Math.round(delaySeconds * mvhdTimescale);
    const activeMovieUnits = Math.max(1, Math.round((mediaDuration * mvhdTimescale) / track.timescale));
    const trackDuration = delayMovieUnits + activeMovieUnits;
    if (trackDuration > movieDuration) movieDuration = trackDuration;
    return { track, mediaDuration, delayMovieUnits, activeMovieUnits, trackDuration };
  });

  const outFtyp = buildFtyp();
  const mvhd = patchFullBoxDuration(rawMvhd, 24, 32, movieDuration);
  const trakBoxes = trackMeta.map(({ track, mediaDuration, delayMovieUnits, activeMovieUnits, trackDuration }) => {
    const tkhd = patchFullBoxDuration(track.tkhd, 28, 36, trackDuration);
    const mdhd = patchFullBoxDuration(track.mdhd, 24, 32, mediaDuration);
    const stblParts: Uint8Array[] = [track.stsd, buildStts(track.samples)];
    const ctts = buildCtts(track.samples);
    if (ctts) stblParts.push(ctts);
    const stss = buildStss(track.samples, track.handler);
    if (stss) stblParts.push(stss);
    stblParts.push(buildStsc(track.chunks), buildStsz(track.samples), buildStco(track.chunks));
    const minf = makeBox('minf', [...track.mediaHeaders, makeBox('stbl', stblParts)]);
    const mdia = makeBox('mdia', [mdhd, track.hdlr, minf]);
    const trakParts: Uint8Array[] = [tkhd];
    if (delayMovieUnits > 0) trakParts.push(buildEdts(delayMovieUnits, activeMovieUnits));
    trakParts.push(mdia);
    return makeBox('trak', trakParts);
  });
  const outMoov = makeBox('moov', [mvhd, ...trakBoxes]);
  const mdatDataStart = outFtyp.length + outMoov.length + 8;
  const mdatTotalSize = 8 + totalMdatPayload;
  if (mdatDataStart + totalMdatPayload > 0xffffffff) throw new Error('Recording size limit');
  shiftStcoOffsets(outMoov, mdatDataStart);

  const out = new Uint8Array(mdatDataStart + totalMdatPayload);
  out.set(outFtyp, 0);
  out.set(outMoov, outFtyp.length);
  const outView = new DataView(out.buffer);
  outView.setUint32(outFtyp.length + outMoov.length, mdatTotalSize >>> 0);
  writeAscii(out, outFtyp.length + outMoov.length + 4, 'mdat');

  let writeAt = mdatDataStart;
  for (const chunk of allChunks) {
    if (!chunk.byteLength) continue;
    out.set(bytes.subarray(chunk.sourceStart, chunk.sourceStart + chunk.byteLength), writeAt);
    writeAt += chunk.byteLength;
  }
  return out;
}
