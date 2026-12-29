export interface MovieMetadata {
  width?: number;
  height?: number;
  durationMs?: number;
  hasVideo: boolean;
}

function tag(view: DataView, offset: number) {
  return String.fromCharCode(...new Uint8Array(view.buffer, view.byteOffset + offset, 4));
}

export function boxHeader(view: DataView, offset: number, remaining: number) {
  if (offset + 8 > view.byteLength) return;
  let size = view.getUint32(offset);
  const header = size === 1 ? 16 : 8;
  if (size === 1) {
    if (offset + header > view.byteLength) return;
    size = Number(view.getBigUint64(offset + 8));
  } else if (size === 0) {
    size = remaining;
  }
  if (size < header || size > remaining) return;
  return { type: tag(view, offset + 4), size, header };
}

function* children(view: DataView, type: string) {
  let offset = 0;
  for (let i = 0; i < 1024 && offset < view.byteLength; i++) {
    const box = boxHeader(view, offset, view.byteLength - offset);
    if (!box) return;
    if (box.type === type) {
      yield new DataView(view.buffer, view.byteOffset + offset + box.header, box.size - box.header);
    }
    offset += box.size;
  }
}

function first(view: DataView, type: string): DataView | undefined {
  return children(view, type).next().value || undefined;
}

function duration(header?: DataView) {
  if (!header?.byteLength || header.getUint8(0) > 1) return;
  const long = header.getUint8(0) === 1;
  const scaleOffset = long ? 20 : 12;
  if (header.byteLength < scaleOffset + (long ? 12 : 8)) return;
  const scale = header.getUint32(scaleOffset);
  const ticks = long ? Number(header.getBigUint64(scaleOffset + 4)) : header.getUint32(scaleOffset + 4);
  if (!scale || !Number.isSafeInteger(ticks) || (!long && ticks === 0xffffffff)) return;
  const ms = Math.round(1000 * ticks / scale);
  return ms > 0 && ms <= 0x7fffffff ? ms : undefined;
}

function dimensions(header: DataView) {
  if (!header.byteLength || header.getUint8(0) > 1) return;
  const matrix = header.getUint8(0) === 1 ? 52 : 40;
  if (header.byteLength < matrix + 44) return;
  const width = Math.round(header.getUint32(matrix + 36) / 65536);
  const height = Math.round(header.getUint32(matrix + 40) / 65536);
  if (!width || !height) return;
  const a = header.getInt32(matrix);
  const b = header.getInt32(matrix + 4);
  const c = header.getInt32(matrix + 12);
  const d = header.getInt32(matrix + 16);
  if (header.getInt32(matrix + 8) || header.getInt32(matrix + 20) || header.getInt32(matrix + 32) !== 1 << 30) return;
  const unit = (value: number) => Math.abs(value) === 65536;
  if (!a && !d && unit(b) && unit(c)) return { width: height, height: width };
  if (!b && !c && unit(a) && unit(d)) return { width, height };
}

export function mp4Metadata(bytes: Uint8Array): MovieMetadata | undefined {
  const movie = first(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), 'moov');
  if (!movie) return;
  const durationMs = duration(first(movie, 'mvhd'));
  let selected: MovieMetadata | undefined;
  let hasVideo = false;
  let hasAudio = false;
  for (const track of children(movie, 'trak')) {
    const media = first(track, 'mdia');
    const handler = media && first(media, 'hdlr');
    if (!media || !handler || handler.byteLength < 12) continue;
    const kind = tag(handler, 8);
    if (kind === 'soun') hasAudio = true;
    if (kind !== 'vide') continue;
    hasVideo = true;
    const header = first(track, 'tkhd');
    if (!header || header.byteLength < 4 || !(header.getUint8(3) & 1)) continue;
    if (selected) return { hasVideo, durationMs };
    selected = { hasVideo, ...dimensions(header), durationMs: durationMs ?? duration(first(media, 'mdhd')) };
  }
  return selected ?? (hasVideo || hasAudio ? { hasVideo, durationMs } : undefined);
}
