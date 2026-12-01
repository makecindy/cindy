/**
 * 扩展加载失败的写盘诊断。
 *
 * Pi 用 jiti 加载 `.ts` 扩展：转译结果默认写进 `<os.tmpdir()>/jiti` 的**文件
 * 缓存**。系统临时目录常是带用户配额的 tmpfs（挂载参数 `usrquota`），写满时
 * `write` 返回 `EDQUOT`/`ENOSPC`，Pi 只能报
 * `Failed to load extension: EDQUOT: unknown error, write` 后退出 code=1，
 * 任务侧只看到「回复未完成」，看不到真正的写入位置与剩余空间。
 *
 * 这里在扩展加载因写盘失败时补一段可自查的诊断：临时目录、jiti 缓存目录、
 * 该卷剩余空间、以及一次真实写入探针的结果，让下一次复现不必再从外部猜路径。
 *
 * 诊断只含路径、字节数与 errno —— 不含任何凭据或用户内容。
 */

import { closeSync, openSync, statfsSync, unlinkSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

/** jiti 的文件缓存目录（jiti 内部固定为 `<os.tmpdir()>/jiti`）。 */
export function jitiCacheDir(): string {
  return path.join(tmpdir(), 'jiti');
}

/**
 * 扩展加载失败是否由写盘（配额/空间）引起。
 *
 * Pi 的扩展加载错误统一包成 `Failed to load extension: <原因>`；配额与空间不足
 * 是其中唯一会导致「Pi 直接退出、任务无法开始」的一类，值得单独补充上下文。
 */
export function isExtensionLoadWriteFailure(startupStderr: string): boolean {
  if (!/Failed to load extension/i.test(startupStderr)) return false;
  return /EDQUOT|ENOSPC|quota exceeded|No space left/i.test(startupStderr);
}

/** 一次写入探针的结果（4KB 临时文件）。 */
export interface ExtensionWriteProbe {
  ok: boolean;
  /** 失败时的错误码（如 EDQUOT / ENOSPC / EACCES）。 */
  code?: string;
}

export interface ExtensionTempDiagnostics {
  tempDir: string;
  jitiCacheDir: string;
  /** 该卷剩余字节数；取不到时为 undefined。 */
  freeBytes?: number;
  /** 该卷总字节数；取不到时为 undefined。 */
  totalBytes?: number;
  probe: ExtensionWriteProbe;
}

/** 探测当前临时目录是否还能写入（4KB 探针文件，写完即删）。 */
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
        // 关闭失败不影响诊断结论。
      }
    }
    try {
      unlinkSync(probePath);
    } catch {
      // 探针文件可能根本没建成；忽略。
    }
  }
}

/** 采集临时目录相关的现场信息（同步；只在失败路径调用）。 */
export function collectExtensionTempDiagnostics(tempDir: string = tmpdir()): ExtensionTempDiagnostics {
  let freeBytes: number | undefined;
  let totalBytes: number | undefined;
  try {
    const stats = statfsSync(tempDir);
    // bavail * bsize 才是普通用户真正可用的量（不含 root 保留块）。
    freeBytes = Number(stats.bavail) * Number(stats.bsize);
    totalBytes = Number(stats.blocks) * Number(stats.bsize);
  } catch {
    // 取不到就留空，不让诊断本身变成新的失败点。
  }
  return { tempDir, jitiCacheDir: jitiCacheDir(), freeBytes, totalBytes, probe: probeTempDirWrite(tempDir) };
}

/** 把现场信息格式化成可读的一段（附在 Pi 启动错误后面）。 */
export function formatExtensionTempDiagnostics(diagnostics: ExtensionTempDiagnostics): string {
  const lines = ['Pi extension load failed while writing to the system temp dir:'];
  lines.push(`- temp dir: ${diagnostics.tempDir}`);
  lines.push(`- jiti cache dir: ${diagnostics.jitiCacheDir}`);
  if (diagnostics.freeBytes !== undefined) {
    lines.push(`- free space on that volume: ${formatBytes(diagnostics.freeBytes)}`);
  }
  lines.push(`- write probe: ${diagnostics.probe.ok ? 'ok' : `failed (${diagnostics.probe.code ?? 'UNKNOWN'})`}`);
  lines.push('- hint: Pi transpiles .ts extensions into a file cache under the system temp dir; '
    + 'a per-user quota on that volume makes startup fail with EDQUOT/ENOSPC.');
  return lines.join('\n');
}

/**
 * 启动 stderr 命中「扩展加载因写盘失败」时，追加一段现场诊断。
 *
 * 不命中时返回 null —— 调用方保持原错误文案不变。
 */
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
