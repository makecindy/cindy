import fs from "node:fs";
import path from "node:path";

import {
  detectImageMime,
  MAX_DINGTALK_FILE_BYTES,
  MAX_DINGTALK_VOICE_BYTES,
} from "./api.js";

const MAX_VOICE_DURATION_MS = 60_000;
const MAX_FILENAME_CHARS = 120;
const AMR_HEADER = "#!AMR\n";
const AMR_FRAME_BYTES = [12, 13, 15, 17, 19, 20, 26, 31, 5, 0, 0, 0, 0, 0, 0, 0];

export type DingTalkOutboundFileKind = "image" | "video" | "voice" | "file";

export interface DingTalkOutboundFile {
  bytes: Uint8Array;
  filename: string;
  fileType: string;
  kind: DingTalkOutboundFileKind;
  mimeType: string;
  durationMs: number | null;
}

export class DingTalkFileError extends Error {
  constructor(readonly code: "NOT_FOUND" | "EMPTY" | "TOO_LARGE") {
    super(`DINGTALK_FILE_${code}`);
  }
}

export async function readDingTalkOutboundFile(
  absPath: string,
  displayName?: string,
): Promise<DingTalkOutboundFile> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    throw new DingTalkFileError("NOT_FOUND");
  }
  if (!stat.isFile()) throw new DingTalkFileError("NOT_FOUND");
  if (stat.size === 0) throw new DingTalkFileError("EMPTY");
  if (stat.size > MAX_DINGTALK_FILE_BYTES) throw new DingTalkFileError("TOO_LARGE");
  const bytes = new Uint8Array(await fs.promises.readFile(absPath));
  if (bytes.byteLength === 0) throw new DingTalkFileError("EMPTY");
  if (bytes.byteLength > MAX_DINGTALK_FILE_BYTES) throw new DingTalkFileError("TOO_LARGE");
  const cleaned = sanitizeFilename(displayName?.trim() || path.basename(absPath));
  const filename = shortenFilename(cleaned);
  const extension = path.extname(cleaned).slice(1).toLowerCase();
  const fileType = /^[a-z0-9]{1,16}$/.test(extension) ? extension : "file";
  return { bytes, filename, fileType, ...classify(bytes, extension) };
}

function classify(bytes: Uint8Array, extension: string): Pick<DingTalkOutboundFile, "kind" | "mimeType" | "durationMs"> {
  const imageMime = detectImageMime(bytes);
  if (imageMime) return { kind: "image", mimeType: imageMime, durationMs: null };
  if (extension === "mp4") {
    const durationMs = mp4DurationMs(bytes);
    if (durationMs !== null) return { kind: "video", mimeType: "video/mp4", durationMs };
  }
  if (bytes.byteLength <= MAX_DINGTALK_VOICE_BYTES) {
    const voice = extension === "amr" ? { mimeType: "audio/amr", durationMs: amrDurationMs(bytes) }
      : extension === "wav" ? { mimeType: "audio/wav", durationMs: wavDurationMs(bytes) }
      : null;
    if (voice?.durationMs && voice.durationMs <= MAX_VOICE_DURATION_MS) {
      return { kind: "voice", mimeType: voice.mimeType, durationMs: voice.durationMs };
    }
  }
  return { kind: "file", mimeType: "application/octet-stream", durationMs: null };
}

export function mp4DurationMs(bytes: Uint8Array): number | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const index = indexOfAscii(bytes, "mvhd");
  if (index < 4 || index + 24 > bytes.byteLength) return null;
  const version = bytes[index + 4];
  let timescale: number;
  let duration: number;
  if (version === 0) {
    timescale = view.getUint32(index + 16);
    duration = view.getUint32(index + 20);
  } else if (version === 1) {
    if (index + 36 > bytes.byteLength) return null;
    timescale = view.getUint32(index + 24);
    duration = Number(view.getBigUint64(index + 28));
  } else {
    return null;
  }
  if (!timescale || !Number.isFinite(duration) || duration <= 0) return null;
  const ms = Math.round((duration / timescale) * 1_000);
  return ms > 0 ? ms : null;
}

export function wavDurationMs(bytes: Uint8Array): number | null {
  if (bytes.byteLength < 44 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WAVE") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let byteRate = 0;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = ascii(bytes, offset, 4);
    const size = view.getUint32(offset + 4, true);
    if (id === "fmt " && offset + 16 <= bytes.byteLength) byteRate = view.getUint32(offset + 16, true);
    if (id === "data") {
      if (!byteRate) return null;
      const dataBytes = Math.min(size, bytes.byteLength - offset - 8);
      const ms = Math.round((dataBytes / byteRate) * 1_000);
      return ms > 0 ? ms : null;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

export function amrDurationMs(bytes: Uint8Array): number | null {
  if (ascii(bytes, 0, AMR_HEADER.length) !== AMR_HEADER) return null;
  let offset = AMR_HEADER.length;
  let frames = 0;
  while (offset < bytes.byteLength) {
    const size = AMR_FRAME_BYTES[(bytes[offset]! >> 3) & 0x0f]!;
    offset += size + 1;
    frames += 1;
  }
  return frames > 0 ? frames * 20 : null;
}

function indexOfAscii(bytes: Uint8Array, needle: string): number {
  const codes = Array.from(needle, (char) => char.charCodeAt(0));
  outer: for (let index = 0; index + codes.length <= bytes.byteLength; index += 1) {
    for (let offset = 0; offset < codes.length; offset += 1) {
      if (bytes[index + offset] !== codes[offset]) continue outer;
    }
    return index;
  }
  return -1;
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  return String.fromCharCode(...bytes.subarray(start, start + length));
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name.replace(/\\/g, "/"));
  return Array.from(base)
    .map((char) => (char.charCodeAt(0) < 0x20 || '<>:"/\\|?*'.includes(char) ? "_" : char))
    .join("")
    .trim() || "file";
}

function shortenFilename(cleaned: string): string {
  const chars = Array.from(cleaned);
  if (chars.length <= MAX_FILENAME_CHARS) return cleaned;
  const extension = /\.[a-z0-9]{1,16}$/i.exec(cleaned)?.[0] ?? "";
  const stem = chars.slice(0, MAX_FILENAME_CHARS - extension.length).join("").replace(/[. ]+$/, "");
  return (stem || "file") + extension;
}
