import { Directory, File, Paths } from "expo-file-system";
import { Deflate } from "pako";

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

const DIAGNOSTIC_CHUNK_BYTES = 32 * 1024;
const MAX_RECORD_BYTES = 64 * 1024;

function createdAt(file: File): number {
  return Number(FILE_NAME.exec(file.name)![1]);
}

function assertNotCancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("diagnostic compression cancelled");
}

export async function compressMobileDebugRange(
  since: number,
  until: number,
  options: { signal?: AbortSignal; onChunk?: (bytes: Uint8Array) => void | Promise<void> } = {},
): Promise<number> {
  assertNotCancelled(options.signal);
  let size = 0;
  const output: Uint8Array[] = [];
  const deflate = new Deflate({ gzip: true, chunkSize: DIAGNOSTIC_CHUNK_BYTES });
  deflate.onData = (chunk: Uint8Array) => {
    size += chunk.byteLength;
    if (size > DEBUG_FILE_BYTES * DEBUG_FILE_COUNT) throw new Error("diagnostic archive too large");
    if (options.onChunk) output.push(chunk);
  };
  const push = async (bytes: Uint8Array, final = false) => {
    if (!deflate.push(bytes, final)) throw new Error("diagnostic compression failed");
    for (const chunk of output) {
      assertNotCancelled(options.signal);
      await options.onChunk?.(chunk);
    }
    output.length = 0;
  };
  const yieldToUi = async () => {
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    assertNotCancelled(options.signal);
  };
  const files = retainedFiles();
  const decoder = new TextDecoder();
  for (let index = 0; index < files.length; index++) {
    const next = files[index + 1];
    if (next && createdAt(next) < since) continue;
    assertNotCancelled(options.signal);
    const handle = files[index].open();
    try {
      const limit = handle.size ?? 0;
      let tail = new Uint8Array(0);
      let droppingOversizedLine = false;
      while ((handle.offset ?? 0) < limit) {
        const bytes = await handle.readBytes(Math.min(DIAGNOSTIC_CHUNK_BYTES, limit - (handle.offset ?? 0)));
        assertNotCancelled(options.signal);
        if (bytes.byteLength === 0) break;
        const combined = new Uint8Array(tail.byteLength + bytes.byteLength);
        combined.set(tail);
        combined.set(bytes, tail.byteLength);
        const selected = new Uint8Array(combined.byteLength);
        let used = 0;
        let start = 0;
        for (let end = combined.indexOf(10); end !== -1; end = combined.indexOf(10, start)) {
          const line = combined.subarray(start, end);
          if (!droppingOversizedLine && line.byteLength <= MAX_RECORD_BYTES) {
            try {
              const record = JSON.parse(decoder.decode(line));
              if (typeof record.at === "number" && record.at >= since && record.at <= until) {
                selected.set(combined.subarray(start, end + 1), used);
                used += end + 1 - start;
              }
            } catch { }
          }
          droppingOversizedLine = false;
          start = end + 1;
        }
        const rest = combined.subarray(start);
        if (rest.byteLength > MAX_RECORD_BYTES) droppingOversizedLine = true;
        tail = droppingOversizedLine ? new Uint8Array(0) : rest.slice();
        if (used) await push(selected.subarray(0, used));
        await yieldToUi();
      }
    } finally {
      handle.close();
    }
  }
  assertNotCancelled(options.signal);
  await push(new Uint8Array(0), true);
  return size;
}

const DIAGNOSTIC_ARCHIVE_NAME = /^cindy-mobile-debug-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.ndjson\.gz$/i;
function uploadDirectory(): Directory {
  return new Directory(Paths.cache, "cindy-phone-diagnostics");
}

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
