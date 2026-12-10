import { describe, expect, it, vi, afterEach } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({
  execFile: execFileMock,
}));

import { addKeyToAgent } from '../ssh-keys.js';

afterEach(() => {
  execFileMock.mockClear();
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
