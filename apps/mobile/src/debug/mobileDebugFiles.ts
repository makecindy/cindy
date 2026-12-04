import { Directory, File, Paths } from "expo-file-system";

export const DEBUG_FILE_BYTES = 1024 * 1024;
export const DEBUG_FILE_COUNT = 8;
export const DEBUG_RETENTION_MS = 7 * 86400_000;
const FILE_NAME = /^mobile-debug-(\d{13})-(\d+)\.ndjson$/;
let sequence = 0;

function directory(): Directory {
  return new Directory(Paths.document, "cindy-debug");
}

function retainedFiles(now = Date.now()): File[] {
  const dir = directory();
  if (!dir.exists) return [];
  const files = dir
    .list()
    .filter(
      (file): file is File => file instanceof File && FILE_NAME.test(file.name),
    )
    .sort((a, b) => {
      const aa = FILE_NAME.exec(a.name)!;
      const bb = FILE_NAME.exec(b.name)!;
      return Number(aa[1]) - Number(bb[1]) || Number(aa[2]) - Number(bb[2]);
    });
  return files.filter((file, index) => {
    const created = Number(FILE_NAME.exec(file.name)![1]);
    if (
      created < now - DEBUG_RETENTION_MS ||
      created > now ||
      file.size > DEBUG_FILE_BYTES ||
      index < files.length - DEBUG_FILE_COUNT
    ) {
      file.delete();
      return false;
    }
    return true;
  });
}

export function pruneMobileDebugFiles(): void {
  retainedFiles();
}

/** Batch append, bounded rotation. No disk access at import time; caller serializes flush/clear/export. */
export function appendMobileDebugFile(batch: string): void {
  const files = retainedFiles();
  if (!batch) return;
  const bytes = new TextEncoder().encode(batch).byteLength;
  if (bytes > DEBUG_FILE_BYTES) throw new Error("debug batch too large");
  const dir = directory();
  dir.create({ intermediates: true, idempotent: true });
  let file = files.at(-1);
  if (!file || file.size + bytes > DEBUG_FILE_BYTES) {
    do {
      file = new File(dir, `mobile-debug-${Date.now()}-${sequence++}.ndjson`);
    } while (file.exists);
    file.create();
    // Enforce the total cap before appending another file.
    if (files.length >= DEBUG_FILE_COUNT) files[0].delete();
  }
  file.writeSync(batch, { append: true });
}

export function clearMobileDebugFiles(): void {
  const dir = directory();
  if (!dir.exists) return;
  for (const file of dir.list())
    if (file instanceof File && FILE_NAME.test(file.name)) file.delete();
}

/** Copy bounded chunks, not the whole journal into JS memory. Export is the detailed local log. */
export function copyMobileDebugFiles(destination: File): void {
  destination.create();
  for (const file of retainedFiles()) {
    const handle = file.open();
    try {
      while ((handle.offset ?? 0) < (handle.size ?? 0)) {
        destination.writeSync(handle.readBytesSync(64 * 1024), { append: true });
      }
    } finally {
      handle.close();
    }
  }
}

/** Read only existing sanitized NDJSON records, preserving their line boundaries. */
export async function readMobileDebugRange(since: number, until: number): Promise<string> {
  const chunks: string[] = [];
  for (const file of retainedFiles()) {
    const contents = await file.text();
    for (const line of contents.split("\n")) {
      if (!line) continue;
      try {
        const record = JSON.parse(line);
        if (typeof record.at === "number" && record.at >= since && record.at <= until) chunks.push(line + "\n");
      } catch { /* Ignore an incomplete record rather than exporting arbitrary data. */ }
    }
  }
  return chunks.join("");
}

const DIAGNOSTIC_ARCHIVE_NAME = /^cindy-mobile-debug-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.ndjson\.gz$/i;
function uploadDirectory(): Directory {
  return new Directory(Paths.cache, "cindy-phone-diagnostics");
}

/** Cold-start cleanup is restricted to temporary archives owned by this feature. */
export function clearInterruptedDiagnosticUploads(): void {
  const dir = uploadDirectory();
  if (!dir.exists) return;
  for (const file of dir.list()) {
    if (file instanceof File && DIAGNOSTIC_ARCHIVE_NAME.test(file.name)) file.delete();
  }
}

export function createDiagnosticUploadFile(requestId: string): File {
  const name = `cindy-mobile-debug-${requestId}.ndjson.gz`;
  if (!DIAGNOSTIC_ARCHIVE_NAME.test(name)) throw new Error("invalid diagnostic request");
  const dir = uploadDirectory();
  dir.create({ intermediates: true, idempotent: true });
  const file = new File(dir, name);
  if (file.exists) file.delete();
  file.create();
  return file;
}
