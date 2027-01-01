import { describe, expect, it, vi } from 'vitest';
import { listSkillFolderFiles } from '../botSkillFiles';

const read = vi.hoisted(() => vi.fn(() => [Buffer.from('body')]));

vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return {
    ...fs,
    createReadStream: read,
    promises: {
      ...fs.promises,
      readdir: async () => [{ name: 'note.md', isDirectory: () => false, isFile: () => true }],
      stat: async () => ({ size: 4, mtimeMs: 1, mode: 0o644 }),
      open: async () => ({
        read: async () => ({ buffer: Buffer.from('bo'), bytesRead: 2 }),
        close: async () => {},
      }),
    },
  };
});

describe('skill file hash cache', () => {
  it('reuses hashes across folders and evicts the least recently used path at capacity', async () => {
    const first = await listSkillFolderFiles('one');
    await listSkillFolderFiles('two');
    for (let i = 0; i < 4094; i++) await listSkillFolderFiles('other-' + i);
    expect(read).toHaveBeenCalledTimes(4096);
    expect(await listSkillFolderFiles('one')).toEqual(first);
    expect(read).toHaveBeenCalledTimes(4096);
    await listSkillFolderFiles('new');
    expect(await listSkillFolderFiles('one')).toEqual(first);
    expect(read).toHaveBeenCalledTimes(4097);
    await listSkillFolderFiles('two');
    expect(read).toHaveBeenCalledTimes(4098);
  });
});
