import { fileURLToPath } from 'node:url';

import { CINDY_FILE_EXT } from '../../shared/ghost.js';

function normalizeArgvFilePath(arg: string): string | null {
  if (!arg || arg.startsWith('-')) return null;
  if (arg.toLowerCase().startsWith('file://')) {
    try {
      const url = new URL(arg);
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  return arg;
}

/**
 * 从启动参数里找双击关联而来的 .cindy 文件路径(双击装入)。
 *
 * Windows / Linux 双击已关联的 .cindy 时,OS 把文件路径(或 Linux .desktop %U 的
 * file:// URI)追加到 argv 末尾(冷启动进 process.argv,已运行则经单例锁转为
 * second-instance 的 argv)。从后往前找第一个以 .cindy 结尾、且不是 --flag 形态的
 * 参数;拒绝远程 host 的 file:// URI;找不到返回 null。
 * 纯函数,零 electron 依赖,单测直测。
 */
export function findCindyFileInArgv(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 1; i--) {
    const normalized = normalizeArgvFilePath(argv[i] ?? '');
    if (!normalized) continue;
    if (normalized.toLowerCase().endsWith(CINDY_FILE_EXT)) return normalized;
  }
  return null;
}
