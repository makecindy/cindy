/**
 * skillhub/folderHash.ts — 跨平台 folderHash 算法 (F-pub-4)
 *
 * 算法：
 *   1. 递归遍历目录，排除明确高风险 / 平台噪声路径
 *   2. 每个常规文件：计算 POSIX 相对路径 + 文件内容 sha256（流式，不读入内存字符串）
 *   3. 拼成 "relPath:fileHash" 行，字典序排序后拼接换行
 *   4. 再 sha256 整体 → 最终 folderHash
 *
 * 跨平台一致性保证：
 *   - path.relative() 结果通过 split(path.sep).join('/') 归一化为 POSIX 正斜杠
 *   - fs.createReadStream() 以二进制读取，不做任何行尾转换
 *   - 以上确保 Win/macOS/Linux 对同内容目录产出完全相同的 hash
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isIgnoredSkillPackagePath } from './packageIgnore';

// ── sha256 辅助 ──────────────────────────────────────────────────────────────

async function streamSha256(filePath: string, strict: boolean): Promise<string> {
  const handle = strict ? await fs.promises.open(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)) : undefined;
  try {
    const stream = handle ? handle.createReadStream({ autoClose: false }) : fs.createReadStream(filePath);
    const hash = crypto.createHash('sha256');
    for await (const chunk of stream) hash.update(chunk);
    return hash.digest('hex');
  } finally {
    await handle?.close();
  }
}

// ── walk 递归 ────────────────────────────────────────────────────────────────

async function entryStamp(file: string, directory: boolean): Promise<string> {
  const stat = await fs.promises.lstat(file, { bigint: true });
  if ((directory ? !stat.isDirectory() : !stat.isFile()) || await fs.promises.realpath(file) !== file) {
    throw new Error('Skill entry changed during hashing');
  }
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

async function walk(dir: string, rootDir: string, lines: string[], strict: boolean): Promise<void> {
  const directoryStamp = strict ? await entryStamp(dir, true) : null;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (strict) throw error;
    // 无法读取目录（权限不足等）时跳过
    return;
  }

  for (const e of entries) {
    const fullPath = path.join(dir, e.name);
    const rel = path.relative(rootDir, fullPath).split(path.sep).join('/');
    if (isIgnoredSkillPackagePath(rel)) continue;

    if (e.isDirectory()) {
      await walk(fullPath, rootDir, lines, strict);
      continue;
    }

    if (!e.isFile()) continue; // 跳过 symlink / socket

    const fileStamp = strict ? await entryStamp(fullPath, false) : null;
    const contentHash = await streamSha256(fullPath, strict);
    if (fileStamp !== null && await entryStamp(fullPath, false) !== fileStamp) throw new Error('Skill file changed during hashing');
    lines.push(`${rel}:${contentHash}`);
  }
  if (directoryStamp !== null && await entryStamp(dir, true) !== directoryStamp) throw new Error('Skill directory changed during hashing');
}

// ── 公开 API ─────────────────────────────────────────────────────────────────

export interface FolderHashEntry {
  /** POSIX 相对路径(相对 absolutePath) */
  path: string;
  /** 文件内容 sha256 hex */
  sha256: string;
}

export interface FolderHashDetailed {
  hash: string;
  manifest: FolderHashEntry[];
}

function hashLines(lines: string[]): string {
  return crypto.createHash('sha256').update(lines.sort().join('\n')).digest('hex');
}

export function hashFolderManifest(files: readonly FolderHashEntry[]): string {
  return hashLines(files.map(file => `${file.path}:${file.sha256}`));
}

/**
 * 详细版:同时返回 hash + 参与计算的文件清单。
 * 用于 dirty 排查——把清单透传到 renderer 直接列出来,避免 main/renderer 控制台
 * 来回切。
 */
export async function computeFolderHashDetailed(
  absolutePath: string,
  { strict = false }: { strict?: boolean } = {},
): Promise<FolderHashDetailed> {
  const lines: string[] = [];
  const root = strict ? await fs.promises.realpath(absolutePath) : absolutePath;
  await walk(root, root, lines, strict);
  const finalHash = hashLines(lines);

  const manifest: FolderHashEntry[] = lines.map((l) => {
    // 行格式:"relPath:fileHash" — 文件名理论上不含 ':',但 sha256 固定 64 位,
    // 从右数 65 字符切开是最稳的拆分方式。
    const colonIdx = l.length - 65;
    return { path: l.slice(0, colonIdx), sha256: l.slice(colonIdx + 1) };
  });

  return { hash: finalHash, manifest };
}

export async function computeFolderHash(absolutePath: string, options?: { strict?: boolean }): Promise<string> {
  const { hash } = await computeFolderHashDetailed(absolutePath, options);
  return hash;
}
