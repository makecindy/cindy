import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export async function writePrivateFileAtomic(
  file: string,
  contents: string,
  options: { createDir: boolean },
): Promise<void> {
  if (options.createDir) await fs.promises.mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temp, contents, { mode: 0o600, flag: 'wx' });
    await fs.promises.rename(temp, file);
  } finally {
    await fs.promises.rm(temp, { force: true }).catch(() => undefined);
  }
}

export async function readPrivateFile(file: string): Promise<{ text: string } | 'missing' | 'unreadable'> {
  try {
    if (!(await fs.promises.lstat(file)).isFile()) return 'unreadable';
    return { text: await fs.promises.readFile(file, 'utf8') };
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}

export async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(dir)).isDirectory();
  } catch {
    return false;
  }
}
