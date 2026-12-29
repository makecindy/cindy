import { closeSync, openSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export function jitiCacheDir(): string {
  return path.join(tmpdir(), 'jiti');
}

export function isExtensionLoadWriteFailure(startupStderr: string): boolean {
  if (!/Failed to load extension/i.test(startupStderr)) return false;
  return /EDQUOT|ENOSPC|quota exceeded|No space left|\bUnknown system error -122, write\b/i.test(startupStderr);
}

export interface ExtensionWriteProbe {
  ok: boolean;
  code?: string;
}

export interface ExtensionTempDiagnostics {
  tempDir: string;
  jitiCacheDir: string;
  freeBytes?: number;
  totalBytes?: number;
  probe: ExtensionWriteProbe;
}

export function probeTempDirWrite(tempDir: string = tmpdir()): ExtensionWriteProbe {
  const probePath = path.join(tempDir, `.cindy-write-probe-${process.pid}`);
  let fd: number | undefined;
  try {
    fd = openSync(probePath, 'wx');
    writeSync(fd, Buffer.alloc(4096, 0));
    return { ok: true };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return { ok: false, code: code ?? 'UNKNOWN' };
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
      }
    }
    if (fd !== undefined) {
      try {
        unlinkSync(probePath);
      } catch {
      }
    }
  }
}

export function collectExtensionTempDiagnostics(tempDir: string = tmpdir()): ExtensionTempDiagnostics {
  let freeBytes: number | undefined;
  let totalBytes: number | undefined;
  try {
    const stats = statfsSync(tempDir);
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
    totalBytes = Number(stats.blocks) * Number(stats.bsize);
  } catch {
  }
  return { tempDir, jitiCacheDir: jitiCacheDir(), freeBytes, totalBytes, probe: probeTempDirWrite(tempDir) };
}

export function formatExtensionTempDiagnostics(diagnostics: ExtensionTempDiagnostics): string {
  const lines = ['Pi extension load reported a space or quota error; the failing location is unknown.'];
  lines.push('- Local system temp directory diagnostics (for reference):');
  if (diagnostics.freeBytes !== undefined) {
    lines.push(`- free space on that volume: ${formatBytes(diagnostics.freeBytes)}`);
  }
  lines.push(`- write probe: ${diagnostics.probe.ok ? 'ok' : `failed (${diagnostics.probe.code ?? 'UNKNOWN'})`}`);
  lines.push('- JITI_FS_CACHE=0 disables jiti filesystem caching for this Pi session; '
    + 'extensions may still write to other locations. Volume free space does not reflect per-user quotas.');
  return lines.join('\n');
}

export function describeExtensionLoadFailure(startupStderr: string): string | null {
  if (!isExtensionLoadWriteFailure(startupStderr)) return null;
  try {
    return formatExtensionTempDiagnostics(collectExtensionTempDiagnostics());
  } catch {
    return null;
  }
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`;
  return `${bytes} B`;
}
