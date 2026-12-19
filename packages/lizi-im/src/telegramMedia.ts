import { mp4Metadata } from './mp4Metadata.js';

function match(bytes: Uint8Array, at: number, text: string) {
  for (let i = 0; i < text.length; i++) if (bytes[at + i] !== text.charCodeAt(i)) return false;
  return true;
}

function opusInfo(bytes: Uint8Array) {
  if (!match(bytes, 0, 'OggS') || bytes.length < 47 || !bytes[26]) return;
  const head = 27 + bytes[26];
  if (head + 19 > bytes.length || !match(bytes, head, 'OpusHead')) return;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const skip = view.getUint16(head + 10, true);
  for (let i = bytes.length - 27; i >= Math.max(0, bytes.length - 65536); i--) {
    if (!match(bytes, i, 'OggS') || !(bytes[i + 5] & 4) || view.getUint32(i + 14) !== view.getUint32(14)) continue;
    const samples = Number(view.getBigUint64(i + 6, true)) - skip;
    if (samples > 0 && samples < 48000 * 86400 * 24) return { durationMs: Math.round(samples / 48) };
  }
  return {};
}

function mp3Duration(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let pos = 0;
  if (match(bytes, 0, 'ID3') && bytes.length >= 10) {
    for (let i = 6; i < 10; i++) pos = pos * 128 + (bytes[i] & 127);
    pos += 10;
  }
  let seconds = 0;
  for (let count = 0; count < 200000 && pos + 4 <= bytes.length; count++) {
    const word = view.getUint32(pos);
    if ((word >>> 21) !== 2047 || ((word >>> 17) & 3) !== 1) break;
    const version = (word >>> 19) & 3;
    const rate = [44100, 48000, 32000][(word >>> 10) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4);
    const kbps = (version === 3
      ? [0,32,40,48,56,64,80,96,112,128,160,192,224,256,320]
      : [0,8,16,24,32,40,48,56,64,80,96,112,128,144,160])[(word >>> 12) & 15];
    if (!rate || !kbps || version === 1) break;
    const samples = version === 3 ? 1152 : 576;
    const size = Math.floor(samples * kbps * 125 / rate) + ((word >>> 9) & 1);
    if (pos + size > bytes.length) return;
    if (!count) {
      const mono = ((word >>> 6) & 3) === 3;
      const xing = pos + 4 + (version === 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
      if (xing + 12 <= pos + size && (match(bytes, xing, 'Xing') || match(bytes, xing, 'Info')) &&
          (view.getUint32(xing + 4) & 1)) {
        const frames = view.getUint32(xing + 8);
        if (frames && frames <= bytes.length / 24) return Math.round(frames * samples * 1000 / rate);
      }
    }
    seconds += samples / rate;
    pos += size;
  }
  if (seconds && (pos === bytes.length || match(bytes, pos, 'TAG') || match(bytes, pos, 'APETAGEX'))) {
    return Math.round(seconds * 1000);
  }
}

export function telegramKind(mime: string, bytes: Uint8Array) {
  switch (mime.toLowerCase().split(';')[0].trim()) {
    case 'image/gif': return 'animation';
    case 'image/jpeg': case 'image/png': case 'image/webp': return bytes.length <= 10 * 1024 * 1024 ? 'photo' : 'document';
    case 'video/mp4': return 'video';
    case 'audio/mp4': case 'audio/x-m4a': case 'audio/mpeg': return 'audio';
    case 'audio/ogg': case 'audio/opus': return opusInfo(bytes) ? 'voice' : 'document';
    default: return 'document';
  }
}

export function telegramMediaFields(kind: string, bytes: Uint8Array): Record<string, string> {
  const fields: Record<string, string> = {};
  let durationMs: number | undefined;
  if (kind === 'animation' && bytes.length >= 10 && (match(bytes, 0, 'GIF89a') || match(bytes, 0, 'GIF87a'))) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const width = view.getUint16(6, true), height = view.getUint16(8, true);
    if (width && height) return { width: String(width), height: String(height) };
  } else if (kind === 'video' || kind === 'animation' || kind === 'video_note') {
    const info = mp4Metadata(bytes);
    if (info?.width && info.height) {
      if (kind === 'video_note') {
        if (info.width === info.height) fields.length = String(info.width);
      } else {
        fields.width = String(info.width);
        fields.height = String(info.height);
      }
    }
    durationMs = info?.durationMs;
  } else if (kind === 'audio' || kind === 'voice') {
    durationMs = opusInfo(bytes)?.durationMs ?? mp4Metadata(bytes)?.durationMs ?? mp3Duration(bytes);
  }
  if (durationMs) fields.duration = String(Math.max(1, Math.round(durationMs / 1000)));
  return fields;
}
