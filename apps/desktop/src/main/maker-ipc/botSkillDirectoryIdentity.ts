import { promises as fs } from 'node:fs';
import path from 'node:path';
import { botSkillRootDir, botSkillsDir } from './botSkillStore.js';

export async function isSeparateSkillDirectory(userDataDir: string, botId: string, deleted: string, live: string): Promise<boolean> {
  const identify = async (file: string) => {
    try { await fs.lstat(file, { bigint: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    await fs.readdir(file);
    return { real: await fs.realpath(file), stat: await fs.stat(file, { bigint: true }) };
  };
  const olds: Array<NonNullable<Awaited<ReturnType<typeof identify>>>> = [];
  const lives: typeof olds = [];
  for (const dir of [botSkillsDir(userDataDir, botId), path.join(botSkillRootDir(userDataDir, botId), 'disabled-skills')]) {
    const old = await identify(path.join(dir, deleted));
    const next = await identify(path.join(dir, live));
    if (!old && !next) continue;
    if (!old || !next) return false;
    const entries = await fs.readdir(dir);
    if (!entries.includes(deleted) || !entries.includes(live)) return false;
    olds.push(old);
    lives.push(next);
  }
  return olds.length > 0 && olds.every(old => lives.every(next => old.real !== next.real && !!old.stat.ino && !!next.stat.ino
    && (old.stat.dev !== next.stat.dev || old.stat.ino !== next.stat.ino)));
}
