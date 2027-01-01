import { describe, expect, it, vi, afterEach } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { renameSync, writeFileSync } from 'node:fs';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));

import { addKeyToAgent } from '../ssh-keys.js';

afterEach(() => {
  execFileMock.mockReset();
  vi.restoreAllMocks();
});

describe('addKeyToAgent temporary helper', () => {
  it.each(['success', 'failure', 'replacement'])('closes the writer before dispatch and only removes its own file on %s', async mode => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'helper-lifetime-'));
    try {
      const fixture = path.join(root, 'fixture');
      await fs.writeFile(fixture, 'inert');
      vi.spyOn(os, 'tmpdir').mockReturnValue(root);
      const open = fs.open;
      let writer: fs.FileHandle | undefined;
      vi.spyOn(fs, 'open').mockImplementation(async (file, flags, permissions) => {
        const handle = await open(file, flags, permissions);
        if (flags === 'wx') writer = handle;
        return handle;
      });
      let descriptor: number | undefined;
      let helper = '';
      execFileMock.mockImplementationOnce((_command, _args, options, done) => {
        descriptor = writer?.fd;
        helper = options.env.SSH_ASKPASS;
        if (mode === 'replacement') {
          renameSync(helper, path.join(root, 'original'));
          writeFileSync(helper, 'replacement');
        }
        done(mode === 'failure' ? new Error('fixture failure') : null, { stderr: '' });
      });
      const result = await addKeyToAgent({ privateKeyPath: fixture, passphrase: 'fixture' });
      expect(descriptor).toBe(-1);
      expect(result.success).toBe(mode !== 'failure');
      if (mode === 'replacement') expect(await fs.readFile(helper, 'utf8')).toBe('replacement');
      else await expect(fs.lstat(helper)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

describe('addKeyToAgent — missing private key path', () => {
  it.each([
    ['windows-drive', String.raw`C:\Users\someone\.ssh\id_ed25519`],
    ['with-space', String.raw`C:\Users\my name\Documents\ssh keys\id_ed25519`],
    ['chinese', String.raw`D:\密钥\我的密钥\id_ed25519`],
  ])('%s', async (_label, path) => {
    const result = await addKeyToAgent({ privateKeyPath: path });
    expect(result.success).toBe(false);
    expect(result.failureReason).toBe('no_such_file');
    expect(result.errorHint).toContain(path);
    expect(result.errorHint).toContain('not found');
  });

  it('classifies a missing path as no_such_file even with a passphrase', async () => {
    const missing = String.raw`C:\Users\someone\.ssh\id_ed25519`;
    const result = await addKeyToAgent({ privateKeyPath: missing, passphrase: 'secret' });
    expect(result.success).toBe(false);
    expect(result.failureReason).toBe('no_such_file');
    expect(result.errorHint).toContain(missing);
  });

  it('does not spawn ssh-add for a missing file (pre-check short-circuits)', async () => {
    const missing = String.raw`C:\Users\someone\.ssh\id_ed25519`;
    const result = await addKeyToAgent({ privateKeyPath: missing });
    expect(result.success).toBe(false);
    expect(result.failureReason).toBe('no_such_file');
    expect(execFileMock).not.toHaveBeenCalled();
  });
});
