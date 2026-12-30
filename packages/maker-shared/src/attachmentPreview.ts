import {
  basenameRemotePath,
  extractRemoteFileExt,
  isHtmlFilePreviewCandidate,
  remoteFilePreviewKind,
} from "./filePreview.js";

export type PreviewKind =
  | "image"
  | "video"
  | "audio"
  | "pdf"
  | "text"
  | "markdown"
  | "html"
  | "diagram"
  | "model"
  | "file";
export interface PreviewItem {
  id: string;
  name: string;
  source: string;
  kind: PreviewKind;
  mimeType?: string;
  size?: number;
}
export function previewAdjacentIndex(
  index: number,
  delta: number,
  count: number,
): number {
  return Math.max(0, Math.min(Math.max(0, count - 1), index + delta));
}

export function hasVideoCover(url: string): boolean {
  if (!url.startsWith("xdt-file://")) return false;
  const params = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  return !params.has("remoteHostId") && attachmentPreviewKind(params.get("path") ?? "") === "video";
}

export function attachmentPreviewKind(
  name: string,
  mimeType?: string,
): PreviewKind {
  const ext = extractRemoteFileExt(basenameRemotePath(name));
  const normalizedMimeType = mimeType?.trim().toLowerCase();
  if (
    remoteFilePreviewKind(name) === "drawio" ||
    ext === ".mmd" ||
    ext === ".mermaid"
  )
    return "diagram";
  if (
    [
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".webp",
      ".svg",
      ".avif",
      ".bmp",
      ".ico",
      ".heic",
      ".heif",
    ].includes(ext)
  )
    return "image";
  if (ext === ".webm" && normalizedMimeType?.startsWith("audio/")) {
    return "audio";
  }
  if ([".mp4", ".m4v", ".mov", ".webm", ".ogv", ".mkv"].includes(ext))
    return "video";
  if (
    [".mp3", ".m4a", ".wav", ".ogg", ".oga", ".aac", ".flac", ".opus"].includes(
      ext,
    )
  )
    return "audio";
  if (ext === ".pdf") return "pdf";
  if (ext === ".glb" || ext === ".gltf") return "model";
  if (isHtmlFilePreviewCandidate(name)) return "html";
  if (ext === ".md" || ext === ".markdown") return "markdown";
  if (remoteFilePreviewKind(name) === "text") return "text";
  if (!ext && normalizedMimeType?.startsWith("image/")) return "image";
  if (!ext && normalizedMimeType?.startsWith("video/")) return "video";
  if (!ext && normalizedMimeType?.startsWith("audio/")) return "audio";
  return "file";
}

function decodeRemoteName(name: string): string {
  return name.replace(/(?:%[0-9A-Fa-f]{2})+/g, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      return run;
    }
  });
}

export function previewSourceName(source: string, fallback: string): string {
  if (/^(data|blob):/i.test(source)) return fallback;
  try {
    const url = new URL(source);
    if (["xdt-file:", "xdt-audio:"].includes(url.protocol)) {
      return basenameRemotePath(url.searchParams.get("path") ?? "") || fallback;
    }
    const name = basenameRemotePath(url.pathname);
    return decodeRemoteName(name) || fallback;
  } catch {
    return basenameRemotePath(source) || fallback;
  }
}
