import { homedir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openExternal: vi.fn<(...args: unknown[]) => Promise<void>>(() => Promise.resolve()),
  opendir: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
}));

vi.mock('electron', () => ({
  shell: { openExternal: mocks.openExternal },
}));

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  opendir: mocks.opendir,
}));

import {
  beginProtectedFolderCheck,
  detectProtectedFolderEperm,
  detectProtectedFolderEperms,
  endProtectedFolderCheck,
  markEpermGuidanceShown,
  openFolderPrivacySettings,
  probeProtectedFolderAccess,
  releaseEpermGuidance,
  resetEpermGuidanceForTest,
} from '../permissions.js';

function fsError(code: string): NodeJS.ErrnoException {
  const error = new Error(`${code}: simulated`) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

beforeEach(() => {
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue(undefined);
  mocks.read.mockReset().mockResolvedValue(null);
  mocks.close.mockReset().mockResolvedValue(undefined);
  mocks.opendir.mockReset().mockResolvedValue({ read: mocks.read, close: mocks.close });
  resetEpermGuidanceForTest();
});

afterEach(() => {
  resetEpermGuidanceForTest();
});

describe('protected folder permission guidance', () => {
  it.each([
    ['Desktop', 'Desktop'],
    ['Documents', 'Documents'],
    ['Downloads', 'Downloads'],
  ] as const)('detects macOS EPERM for %s', (folderName, expected) => {
    expect(
      detectProtectedFolderEperm(
        `Error: EPERM: operation not permitted, open '${path.join(homedir(), folderName, 'blocked.txt')}'`,
        'darwin',
      ),
    ).toBe(expected);
  });

  it('detects an exact protected folder path followed by a quote', () => {
    expect(
      detectProtectedFolderEperm(
        `Error: EPERM: operation not permitted, scandir '${path.join(homedir(), 'Desktop')}'`,
        'darwin',
      ),
    ).toBe('Desktop');
  });

  it.each([
    ['ls colon', 'Desktop', `ls: ${path.join(homedir(), 'Desktop')}: Operation not permitted`],
    ['find colon', 'Documents', `find: ${path.join(homedir(), 'Documents')}: Operation not permitted`],
    ['rg colon', 'Downloads', `rg: ${path.join(homedir(), 'Downloads')}: Operation not permitted (os error 1)`],
    ['go open colon', 'Desktop', `open ${path.join(homedir(), 'Desktop')}: operation not permitted`],
    ['zsh newline', 'Desktop', `zsh: operation not permitted: ${path.join(homedir(), 'Desktop')}\nexit code 1`],
    ['backtick quote', 'Documents', `EPERM: operation not permitted on \`${path.join(homedir(), 'Documents')}\``],
    ['closing paren', 'Downloads', `opendir(${path.join(homedir(), 'Downloads')}): Operation not permitted`],
    ['firmlink path', 'Documents', `ls: /System/Volumes/Data${path.join(homedir(), 'Documents')}: Operation not permitted`],
    ['lowercase macOS path', 'Desktop', `ls: ${path.join(homedir(), 'desktop')}: Operation not permitted`],
  ] as const)('detects CLI macOS EPERM output (%s -> %s)', (_label, expected, output) => {
    expect(detectProtectedFolderEperm(output, 'darwin')).toBe(expected);
  });

  it.each([
    ['cat file', `cat: ${path.join(homedir(), 'Desktop', 'secret.txt')}: Permission denied`],
    ['ls folder', `ls: ${path.join(homedir(), 'Downloads')}: Permission denied`],
    ['node EACCES', `Error: EACCES: permission denied, open '${path.join(homedir(), 'Documents', 'secret.txt')}'`],
  ])('does not misclassify ordinary POSIX permission denied output (%s)', (_label, output) => {
    expect(detectProtectedFolderEperm(output, 'darwin')).toBeNull();
  });

  it('prefers the protected folder on the EPERM line over an earlier unrelated folder mention', () => {
    const output = [
      `Scanning ${path.join(homedir(), 'Desktop')}:`,
      `EPERM: operation not permitted, scandir '${path.join(homedir(), 'Documents')}'`,
    ].join('\n');
    expect(detectProtectedFolderEperm(output, 'darwin')).toBe('Documents');
    expect(detectProtectedFolderEperms(output, 'darwin')).toEqual(['Documents', 'Desktop']);

    const wrappedCopy = [
      `copy from '${path.join(homedir(), 'Desktop', 'a')}'`,
      `  to '${path.join(homedir(), 'Documents', 'b')}': Operation not permitted`,
    ].join('\n');
    expect(detectProtectedFolderEperms(wrappedCopy, 'darwin')).toEqual(['Documents', 'Desktop']);
  });

  it('returns all candidate protected folders when multiple folders fail or share an EPERM line', () => {
    const multiLine = [
      `ls: ${path.join(homedir(), 'Desktop')}: Operation not permitted`,
      `ls: ${path.join(homedir(), 'Documents')}: Operation not permitted`,
    ].join('\n');
    expect(detectProtectedFolderEperms(multiLine, 'darwin')).toEqual(['Desktop', 'Documents']);

    const sameLine = `cp ${path.join(homedir(), 'Desktop', 'a.txt')} ${path.join(homedir(), 'Documents', 'b.txt')}: Operation not permitted`;
    expect(detectProtectedFolderEperms(sameLine, 'darwin')).toEqual(['Documents', 'Desktop']);
  });

  it('still matches a wrapped cross-line EPERM when the error line itself has no protected path', () => {
    const output = [
      'Error: EPERM: operation not permitted',
      `  path: ${path.join(homedir(), 'Documents', 'blocked.txt')}`,
    ].join('\n');
    expect(detectProtectedFolderEperm(output, 'darwin')).toBe('Documents');
  });

  it.each(['DesktopBackup', 'Documents (Archive)', 'Downloads-old'])(
    'does not classify a similarly prefixed folder: %s',
    (folderName) => {
      expect(
        detectProtectedFolderEperm(
          `Error: EPERM: operation not permitted, open '${path.join(homedir(), folderName, 'blocked.txt')}'`,
          'darwin',
        ),
      ).toBeNull();
      expect(
        detectProtectedFolderEperm(
          `ls: ${path.join(homedir(), folderName)}: Operation not permitted`,
          'darwin',
        ),
      ).toBeNull();
    },
  );

  it('does not classify non-macOS or unrelated failures', () => {
    const failure = `Error: EPERM: operation not permitted, open '${path.join(homedir(), 'Desktop', 'blocked.txt')}'`;
    const cliFailure = `ls: ${path.join(homedir(), 'Desktop')}: Operation not permitted`;
    expect(detectProtectedFolderEperm(failure, 'linux')).toBeNull();
    expect(detectProtectedFolderEperm(failure, 'win32')).toBeNull();
    expect(detectProtectedFolderEperm(cliFailure, 'linux')).toBeNull();
    expect(detectProtectedFolderEperm(cliFailure, 'win32')).toBeNull();
    expect(
      detectProtectedFolderEperm(
        `ENOENT: '${path.join(homedir(), 'Desktop', 'missing.txt')}'`,
        'darwin',
      ),
    ).toBeNull();
    expect(
      detectProtectedFolderEperm(
        `EPERM: '${path.join(homedir(), 'Pictures', 'blocked.txt')}'`,
        'darwin',
      ),
    ).toBeNull();
  });

  it('requires the denial phrase and the protected path to be near each other', () => {
    const blocked = path.join(homedir(), 'Documents', 'blocked.txt');
    const sourceFileRead = [
      "const EPERM_PATTERNS = /operation not permitted|eperm/i;",
      'x'.repeat(600),
      `matched at '${blocked}'`,
    ].join('\n');
    expect(detectProtectedFolderEperm(sourceFileRead, 'darwin')).toBeNull();

    expect(
      detectProtectedFolderEperm(
        `Error: EPERM: operation not permitted, open '${blocked}'`,
        'darwin',
      ),
    ).toBe('Documents');
  });

  it('finds a near pair even when unrelated far-apart occurrences come first', () => {
    const blocked = path.join(homedir(), 'Desktop', 'blocked.txt');
    const text = [
      'EPERM appears here first, with no path nearby',
      'y'.repeat(400),
      `unrelated mention of '${blocked}' far from the phrase above`,
      'z'.repeat(400),
      `Error: EPERM: operation not permitted, scandir '${blocked}'`,
    ].join('\n');
    expect(detectProtectedFolderEperm(text, 'darwin')).toBe('Desktop');
  });

  it('reports granted when the main process can read the folder', async () => {
    await expect(probeProtectedFolderAccess('Documents', 'darwin')).resolves.toBe('granted');
    expect(mocks.opendir).toHaveBeenCalledWith(path.join(homedir(), 'Documents'), { bufferSize: 1 });
    expect(mocks.read).toHaveBeenCalledOnce();
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it.each(['EPERM', 'EACCES'])('reports denied when macOS rejects the read: %s', async (code) => {
    mocks.read.mockRejectedValue(fsError(code));
    await expect(probeProtectedFolderAccess('Desktop', 'darwin')).resolves.toBe('denied');
    expect(mocks.close).toHaveBeenCalledOnce();
  });

  it('reports unknown for failures unrelated to TCC', async () => {
    mocks.read.mockRejectedValue(fsError('ENOENT'));
    await expect(probeProtectedFolderAccess('Downloads', 'darwin')).resolves.toBe('unknown');
  });

  it('does not probe on other platforms', async () => {
    await expect(probeProtectedFolderAccess('Desktop', 'linux')).resolves.toBe('granted');
    expect(mocks.opendir).not.toHaveBeenCalled();
  });

  it('serializes probes process-wide and only consumes the slot once guidance is shown', () => {
    expect(beginProtectedFolderCheck('Desktop')).toBe(true);
    expect(beginProtectedFolderCheck('Desktop')).toBe(false);
    expect(beginProtectedFolderCheck('Documents')).toBe(false);
    endProtectedFolderCheck('Documents');
    expect(beginProtectedFolderCheck('Documents')).toBe(false);

    endProtectedFolderCheck('Desktop');
    expect(beginProtectedFolderCheck('Desktop')).toBe(true);

    markEpermGuidanceShown('Desktop');
    endProtectedFolderCheck('Desktop');
    expect(beginProtectedFolderCheck('Desktop')).toBe(false);

    releaseEpermGuidance('Desktop');
    expect(beginProtectedFolderCheck('Desktop')).toBe(true);
  });

  it('opens the matching macOS privacy pane only on macOS', async () => {
    await openFolderPrivacySettings('Desktop', 'darwin');
    expect(mocks.openExternal).toHaveBeenCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_FilesAndFolders',
    );

    mocks.openExternal.mockClear();
    await openFolderPrivacySettings('Desktop', 'linux');
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });
});
