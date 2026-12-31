import { constants } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

const maxBytes = 32 * 1024;
const maxSearchDepth = 64;
export const sharedContextSchema = z.object({
  isGitRepo: z.boolean(), canRequestWrite: z.boolean(),
  documents: z.array(z.object({ source: z.string().max(4096), text: z.string().max(maxBytes) }).strict()).max(24),
}).strict().refine(value => value.documents.reduce((n, doc) => n + Buffer.byteLength(doc.text), 0) <= maxBytes);

async function direct(file: string) {
  const stat = await lstat(file, { bigint: true });
  if (!stat.isSymbolicLink() && await realpath(file) === file) return stat;
}

export async function readSharedProjectContext(root: string, cwd: string, signal: AbortSignal) {
  const relative = path.relative(root, cwd);
  if (path.isAbsolute(relative) || relative.split(path.sep).includes('..') ||
    !(await direct(root))?.isDirectory() || !(await direct(cwd))?.isDirectory()) throw Error('DEVICE_SHARE_DENIED');
  const documents: { source: string; text: string }[] = [];
  let remaining = maxBytes;
  async function collect(file: string) {
    signal.throwIfAborted();
    if (!remaining || documents.length >= 24) return;
    try {
      const info = await direct(file);
      if (!info?.isFile() || info.nlink !== 1n || !info.size || info.size > remaining) return;
      const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
      try {
        const current = await handle.stat({ bigint: true });
        if (!current.isFile() || current.dev !== info.dev || current.ino !== info.ino || await realpath(file) !== file) return;
        const data = Buffer.alloc(Number(info.size));
        if ((await handle.read(data)).bytesRead !== data.length || data.includes(0)) return;
        const text = new TextDecoder('utf-8', { fatal: true }).decode(data);
        documents.push({ source: path.relative(root, file), text });
        remaining -= data.length;
      } finally { await handle.close(); }
    } catch { return; }
  }
  const dirs: string[] = [];
  let isGitRepo = false;
  let current = cwd;
  let depth = 0;
  for (; depth < maxSearchDepth; depth++) {
    signal.throwIfAborted();
    if (dirs[0] !== root) dirs.unshift(current);
    try {
      const git = await direct(path.join(current, '.git'));
      isGitRepo = !!(git?.isFile() || git?.isDirectory());
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') break;
    }
    const parent = path.dirname(current);
    if (parent === current || (current === root && process.platform === 'linux')) break;
    current = parent;
  }
  if (depth === maxSearchDepth && dirs[0] !== root) throw Error('DEVICE_SHARE_DENIED');
  for (const dir of dirs) {
    signal.throwIfAborted();
    await collect(path.join(dir, 'AGENTS.md'));
    await collect(path.join(dir, 'CLAUDE.md'));
  }
  const skills = path.join(dirs[0], '.agents', 'skills');
  if ((await direct(skills).catch(() => undefined))?.isDirectory()) {
    const entries = await opendir(skills);
    let count = 0;
    for await (const entry of entries) {
      if (++count > 64 || !remaining || documents.length >= 24) break;
      if (entry.isDirectory()) await collect(path.join(skills, entry.name, 'SKILL.md'));
    }
  }
  signal.throwIfAborted();
  return { isGitRepo, documents };
}
