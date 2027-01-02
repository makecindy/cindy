import fs from "node:fs/promises";
import path from "node:path";

import { WECOM_MAX_MEDIA_BYTES } from "../outboundLimits.js";
import type { IMHostFileStaging } from "../types.js";

export const MAX_MEDIA_BYTES = WECOM_MAX_MEDIA_BYTES;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_FILENAME_CHARS = 160;
const MAX_FILENAME_BYTES = 255;
const PRESERVED_EXTENSION_RE = /\.[a-z0-9]{1,16}$/i;
const WINDOWS_RESERVED_FILENAME_STEMS = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  "COM1",
  "COM2",
  "COM3",
  "COM4",
  "COM5",
  "COM6",
  "COM7",
  "COM8",
  "COM9",
  "LPT1",
  "LPT2",
  "LPT3",
  "LPT4",
  "LPT5",
  "LPT6",
  "LPT7",
  "LPT8",
  "LPT9",
]);

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".gif": "image/gif",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".json": "application/json",
  ".csv": "text/csv",
  ".zip": "application/zip",
  ".mp4": "video/mp4",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
};

function isPathWithin(base: string, target: string): boolean {
  const normalize = (value: string): string => {
    const resolved = path.resolve(value);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const relative = path.relative(normalize(base), normalize(target));
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
}

export async function resolveAllowedWecomOutboundFile(
  absPath: string,
  allowedRoots: readonly string[],
  realpath: (target: string) => Promise<string> = fs.realpath,
): Promise<string | null> {
  const targetAbs = path.resolve(absPath);
  for (const root of allowedRoots) {
    if (!root.trim()) continue;
    const rootAbs = path.resolve(root);
    if (!isPathWithin(rootAbs, targetAbs)) continue;
    try {
      const [rootReal, targetReal] = await Promise.all([
        realpath(rootAbs),
        realpath(targetAbs),
      ]);
      if (isPathWithin(rootReal, targetReal)) return targetReal;
    } catch {
    }
  }
  return null;
}

export function mimeTypeForFilename(filename: string | undefined): string {
  const extension = path.extname(filename ?? "").toLowerCase();
  return MIME_BY_EXTENSION[extension] ?? "application/octet-stream";
}

export function normalizeWecomFilename(
  filename: string | undefined,
  fallbackExtension = "",
): string {
  const sanitized = path
    .basename(filename?.trim() || `attachment${fallbackExtension}`)
    // eslint-disable-next-line no-control-regex -- filenames must strip ASCII control characters
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "_");
  let end = sanitized.length;
  while (
    end > 0 &&
    (sanitized.charCodeAt(end - 1) === 0x2e ||
      sanitized.charCodeAt(end - 1) === 0x20)
  ) {
    end -= 1;
  }
  return sanitized.slice(0, end) || `attachment${fallbackExtension}`;
}

function shortenWecomFilename(cleaned: string): string {
  const chars = Array.from(cleaned);
  if (
    chars.length <= MAX_FILENAME_CHARS &&
    Buffer.byteLength(cleaned) <= MAX_FILENAME_BYTES
  ) {
    return cleaned;
  }
  const matchedExt = PRESERVED_EXTENSION_RE.exec(cleaned)?.[0] ?? "";
  const extension = matchedExt.length < cleaned.length ? matchedExt : "";
  const stemSource = extension ? cleaned.slice(0, -extension.length) : cleaned;
  let stem = "";
  let charCount = extension.length;
  let byteCount = Buffer.byteLength(extension);
  for (const char of stemSource) {
    const nextBytes = byteCount + Buffer.byteLength(char);
    if (charCount + 1 > MAX_FILENAME_CHARS || nextBytes > MAX_FILENAME_BYTES) {
      break;
    }
    stem += char;
    charCount += 1;
    byteCount = nextBytes;
  }
  return (stem.replace(/[. ]+$/, "") || "attachment") + extension;
}

export function safeWecomFilename(
  filename: string | undefined,
  fallbackExtension = "",
): string {
  const base = normalizeWecomFilename(filename, fallbackExtension);
  const stemEnd = base.indexOf(".");
  const stem = (stemEnd === -1 ? base : base.slice(0, stemEnd)).toUpperCase();
  const prefixed = WINDOWS_RESERVED_FILENAME_STEMS.has(stem)
    ? `_${base}`
    : base;
  return shortenWecomFilename(prefixed);
}

export async function stageWecomDownload(args: {
  files: IMHostFileStaging;
  buffer: Buffer;
  filename?: string;
  fallbackExtension?: string;
  shouldKeep?: () => boolean;
}): Promise<{
  absPath: string;
  originalName: string;
  mimeType: string;
  discard: () => Promise<void>;
}> {
  if (args.buffer.length === 0) throw new Error("WECOM_MEDIA_EMPTY");
  if (args.buffer.length > MAX_MEDIA_BYTES)
    throw new Error("WECOM_MEDIA_TOO_LARGE");

  const normalizedName = normalizeWecomFilename(
    args.filename,
    args.fallbackExtension,
  );
  const originalName = safeWecomFilename(args.filename, args.fallbackExtension);
  if (args.shouldKeep?.() === false) throw new Error("WECOM_MEDIA_STALE");
  const staged = await args.files.stage({
    integration: "wecom",
    buffer: args.buffer,
    fileName: originalName,
  });
  if (args.shouldKeep?.() === false) {
    await staged.discard().catch(() => undefined);
    throw new Error("WECOM_MEDIA_STALE");
  }
  return {
    absPath: staged.absPath,
    originalName,
    mimeType: mimeTypeForFilename(normalizedName),
    discard: staged.discard,
  };
}

export async function readWecomOutboundFile(
  absPath: string,
  displayName?: string,
): Promise<{
  buffer: Buffer;
  filename: string;
  mediaType: "file" | "image" | "voice" | "video";
}> {
  const stat = await fs.stat(absPath);
  if (!stat.isFile()) throw new Error("WECOM_FILE_NOT_FOUND");
  if (stat.size === 0) throw new Error("WECOM_FILE_EMPTY");
  if (stat.size > MAX_MEDIA_BYTES) throw new Error("WECOM_FILE_TOO_LARGE");

  const rawName = displayName || path.basename(absPath);
  const normalizedName = normalizeWecomFilename(rawName);
  const filename = safeWecomFilename(rawName);
  const mimeType = mimeTypeForFilename(normalizedName);
  const mediaType =
    mimeType.startsWith("image/") && stat.size <= MAX_IMAGE_BYTES
      ? "image"
      : mimeType.startsWith("video/")
        ? "video"
        : mimeType.startsWith("audio/")
          ? "voice"
          : "file";
  return {
    buffer: await fs.readFile(absPath),
    filename,
    mediaType,
  };
}
