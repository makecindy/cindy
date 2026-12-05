import {
  RESUMABLE_FILE_MAX_BYTES,
  isValidSha256Hex,
  isValidTransferId,
  sanitizeTransferFileName,
} from "./resumableFileTransfer.js";

/** Opaque, lease-bound clipboard file handoff descriptor. Never carries remote absolute paths. */
export interface RemoteClipboardFileEntry {
  token: string;
  name: string;
  size: number;
  mimeType?: string;
  sha256?: string;
}

export const CLIPBOARD_MAX_FILES = 64;

/** Portable representations of one clipboard item. No remote paths or private formats. */
export interface RemoteClipboardContent {
  text?: string;
  html?: string;
  rtf?: string;
  url?: string;
  png?: string;
  /** Only negotiated when both peers advertise `clipboardFiles: true`. */
  files?: RemoteClipboardFileEntry[];
}
export const CLIPBOARD_CHUNK_CHARS = 64 * 1024;
export const CLIPBOARD_MAX_CHARS = 32 * 1024 * 1024;
export type ClipboardContentRequest = {
  sync?: boolean;
  version?: string;
  inline?: boolean;
  /** Controller opt-in for file-reference handoff; never sent to peers without `clipboardFiles`. */
  acceptFiles?: boolean;
} & (
  | { op: "clipboardContent"; lease: string; action: "copy" }
  | { op: "clipboardContent"; lease: string; action: "paste"; data: string }
  | { op: "clipboardContent"; lease: string; action: "begin"; length: number }
  | {
      op: "clipboardContent";
      lease: string;
      action: "read";
      id: string;
      offset: number;
    }
  | {
      op: "clipboardContent";
      lease: string;
      action: "write";
      id: string;
      offset: number;
      data: string;
    }
  | {
      op: "clipboardContent";
      lease: string;
      action: "commit" | "cancel";
      id: string;
    }
);

export function parseClipboardContentRequest(
  v: Record<string, unknown>,
  lease: string,
): ClipboardContentRequest {
  if (v.sync !== undefined && typeof v.sync !== "boolean")
    throw new Error("INVALID_REQUEST");
  if (
    v.version !== undefined &&
    (typeof v.version !== "string" || v.version.length > 128 || !v.version)
  )
    throw new Error("INVALID_REQUEST");
  if (v.acceptFiles !== undefined && typeof v.acceptFiles !== "boolean")
    throw new Error("INVALID_REQUEST");
  const request = parseTransferRequest(v, lease);
  if (v.inline !== undefined && typeof v.inline !== "boolean")
    throw new Error("INVALID_REQUEST");
  if (v.acceptFiles === true && request.action !== "copy")
    throw new Error("INVALID_REQUEST");
  if (
    (v.inline === true || v.action === "paste") &&
    (v.sync !== true || typeof v.version !== "string" || !v.version)
  )
    throw new Error("INVALID_REQUEST");
  return {
    ...request,
    ...(v.sync === true ? { sync: true } : {}),
    ...(typeof v.version === "string" ? { version: v.version } : {}),
    ...(v.inline === true ? { inline: true } : {}),
    ...(v.acceptFiles === true ? { acceptFiles: true } : {}),
  };
}
function parseTransferRequest(
  v: Record<string, unknown>,
  lease: string,
): ClipboardContentRequest {
  const op = "clipboardContent";
  if (v.action === "copy") return { op, lease, action: v.action };
  if (v.action === "paste") {
    if (
      typeof v.data !== "string" ||
      !v.data.length ||
      v.data.length > CLIPBOARD_CHUNK_CHARS
    )
      throw new Error("INVALID_REQUEST");
    parseClipboardContent(v.data);
    return { op, lease, action: "paste", data: v.data };
  }
  if (
    v.action === "begin" &&
    Number.isSafeInteger(v.length) &&
    Number(v.length) > 0 &&
    Number(v.length) <= CLIPBOARD_MAX_CHARS
  )
    return { op, lease, action: v.action, length: Number(v.length) };
  if (typeof v.id !== "string" || !/^[a-f0-9-]{36}$/.test(v.id))
    throw new Error("INVALID_REQUEST");
  if (v.action === "commit" || v.action === "cancel")
    return { op, lease, action: v.action, id: v.id };
  if (
    !Number.isSafeInteger(v.offset) ||
    Number(v.offset) < 0 ||
    Number(v.offset) >= CLIPBOARD_MAX_CHARS
  )
    throw new Error("INVALID_REQUEST");
  if (v.action === "read")
    return { op, lease, action: v.action, id: v.id, offset: Number(v.offset) };
  if (
    v.action === "write" &&
    typeof v.data === "string" &&
    v.data.length > 0 &&
    v.data.length <= CLIPBOARD_CHUNK_CHARS
  )
    return {
      op,
      lease,
      action: v.action,
      id: v.id,
      offset: Number(v.offset),
      data: v.data,
    };
  throw new Error("INVALID_REQUEST");
}
function parseClipboardFiles(raw: unknown): RemoteClipboardFileEntry[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > CLIPBOARD_MAX_FILES) {
    throw new Error("CLIPBOARD_UNSUPPORTED");
  }
  const files: RemoteClipboardFileEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      throw new Error("CLIPBOARD_UNSUPPORTED");
    }
    const entry = item as Record<string, unknown>;
    const name = sanitizeTransferFileName(entry.name);
    if (
      !isValidTransferId(entry.token) ||
      !name ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      entry.size > RESUMABLE_FILE_MAX_BYTES
    ) {
      throw new Error("CLIPBOARD_UNSUPPORTED");
    }
    if (
      entry.mimeType !== undefined &&
      (typeof entry.mimeType !== "string" ||
        entry.mimeType.length > 128 ||
        !/^[\w.+-]+\/[\w.+-]+$/.test(entry.mimeType))
    ) {
      throw new Error("CLIPBOARD_UNSUPPORTED");
    }
    if (entry.sha256 !== undefined && !isValidSha256Hex(entry.sha256)) {
      throw new Error("CLIPBOARD_UNSUPPORTED");
    }
    const unknownKey = Object.keys(entry).find(
      (k) => !["token", "name", "size", "mimeType", "sha256"].includes(k),
    );
    if (unknownKey) throw new Error("CLIPBOARD_UNSUPPORTED");
    files.push({
      token: entry.token,
      name,
      size: entry.size,
      ...(typeof entry.mimeType === "string" ? { mimeType: entry.mimeType } : {}),
      ...(typeof entry.sha256 === "string" ? { sha256: entry.sha256 } : {}),
    });
  }
  return files;
}

export function parseClipboardContent(
  json: string,
  options?: { allowFiles?: boolean },
): RemoteClipboardContent {
  if (json.length > CLIPBOARD_MAX_CHARS) throw new Error("CLIPBOARD_TOO_LONG");
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    throw new Error("CLIPBOARD_UNSUPPORTED");
  }
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("CLIPBOARD_UNSUPPORTED");
  const v = value as Record<string, unknown>;
  const entries = Object.entries(v);
  if (!entries.length) throw new Error("CLIPBOARD_UNSUPPORTED");
  const allowFiles = options?.allowFiles === true;
  const parsed: RemoteClipboardContent = {};
  for (const [k, x] of entries) {
    if (k === "files") {
      if (!allowFiles) throw new Error("CLIPBOARD_UNSUPPORTED");
      parsed.files = parseClipboardFiles(x);
      continue;
    }
    if (
      !["text", "html", "rtf", "url", "png"].includes(k) ||
      typeof x !== "string" ||
      !x
    ) {
      throw new Error("CLIPBOARD_UNSUPPORTED");
    }
    if (k === "url" && !/^https?:\/\//i.test(x))
      throw new Error("CLIPBOARD_UNSUPPORTED");
    if (
      k === "png" &&
      (!/^iVBORw0KGgo[A-Za-z0-9+/]*={0,2}$/.test(x) || x.length % 4 !== 0)
    )
      throw new Error("CLIPBOARD_UNSUPPORTED");
    parsed[k as "text" | "html" | "rtf" | "url" | "png"] = x;
  }
  return parsed;
}
