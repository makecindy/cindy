export const WEBM_HEADER_PEEK_BYTES = 64 * 1024;

export interface WebmAudioInspectionOptions {
  allowPartialSegment?: boolean;
}

interface EbmlElement {
  id: number;
  data: number;
  end: number;
}

function readEbmlElement(
  bytes: Uint8Array,
  start: number,
  limit: number,
  allowPartialSegment = false,
): EbmlElement | undefined {
  let offset = start;
  function readVint(maxWidth: number, isSize: boolean): number | undefined {
    if (offset >= limit) return undefined;
    const first = bytes[offset];
    let marker = 0x80;
    let width = 1;
    while (marker && !(first & marker)) {
      marker >>= 1;
      width++;
    }
    if (width > maxWidth || offset + width > limit) return undefined;
    let value = isSize ? first & (marker - 1) : first;
    let unknown = isSize && value === marker - 1;
    for (let i = 1; i < width; i++) {
      const next = bytes[offset + i];
      value = value * 256 + next;
      unknown = unknown && next === 0xff;
    }
    offset += width;
    return unknown ? Infinity : value;
  }
  const id = readVint(4, false);
  const size = readVint(8, true);
  if (id === undefined || size === undefined) return undefined;
  if (size === Infinity) {
    return id === 0x18538067 ? { id, data: offset, end: limit } : undefined;
  }
  if (size > limit - offset) {
    if (allowPartialSegment && id === 0x18538067) {
      return { id, data: offset, end: limit };
    }
    return undefined;
  }
  return { id, data: offset, end: offset + size };
}

function hasWebmDocType(bytes: Uint8Array, start: number, end: number): boolean {
  let docType: string | undefined;
  for (let offset = start; offset < end;) {
    const child = readEbmlElement(bytes, offset, end);
    if (!child) return false;
    offset = child.end;
    if (child.id === 0x4282) {
      let length = child.end - child.data;
      while (length > 0 && bytes[child.data + length - 1] === 0) length--;
      docType = String.fromCharCode(...bytes.subarray(child.data, child.data + length));
    }
  }
  return docType === 'webm';
}

export function isAudioOnlyWebm(
  bytes: Uint8Array,
  options?: WebmAudioInspectionOptions,
): boolean {
  const header = readEbmlElement(bytes, 0, bytes.length);
  if (header?.id !== 0x1a45dfa3) return false;
  if (!hasWebmDocType(bytes, header.data, header.end)) return false;

  const allowPartialSegment = options?.allowPartialSegment === true;
  let segment = readEbmlElement(bytes, header.end, bytes.length, allowPartialSegment);
  while (segment?.id === 0xec) {
    segment = readEbmlElement(bytes, segment.end, bytes.length, allowPartialSegment);
  }
  if (segment?.id !== 0x18538067) return false;

  for (let offset = segment.data; offset < segment.end;) {
    const child = readEbmlElement(bytes, offset, segment.end);
    if (!child || child.id === 0x1f43b675) return false;
    offset = child.end;
    if (child.id !== 0x1654ae6b) continue;
    let hasAudio = false;
    for (let entryOffset = child.data; entryOffset < child.end;) {
      const entry = readEbmlElement(bytes, entryOffset, child.end);
      if (!entry) return false;
      entryOffset = entry.end;
      if (entry.id !== 0xae) continue;
      let audioTrack = false;
      for (let fieldOffset = entry.data; fieldOffset < entry.end;) {
        const field = readEbmlElement(bytes, fieldOffset, entry.end);
        if (!field) return false;
        fieldOffset = field.end;
        if (field.id !== 0x83) continue;
        if (audioTrack || field.end - field.data !== 1 || bytes[field.data] !== 2) return false;
        audioTrack = true;
      }
      if (!audioTrack) return false;
      hasAudio = true;
    }
    return hasAudio;
  }
  return false;
}
