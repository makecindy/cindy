import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { statMock, realpathMock, openSessionMock } = vi.hoisted(() => ({
  statMock: vi.fn(),
  realpathMock: vi.fn(),
  openSessionMock: vi.fn(),
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const promises = { ...actual.promises, stat: statMock, realpath: realpathMock };
  return { ...actual, default: { ...actual, promises }, promises };
});

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  stat: statMock,
}));

import { checkRemoteWorkingDir } from '../../device-link/remote-workdir-guard.js';
import {
  createOrcaRemoteWorkerSessionOpener,
  validateOrcaRemoteWorkerWorkingDir,
} from '../orcaRemoteWorkerHost.js';

function fsError(code: string) {
  return Object.assign(new Error(code), { code });
}

function createOpener() {
  const opener = createOrcaRemoteWorkerSessionOpener({
    readLocalDraftDefault: () => undefined,
    readVisibleLocalModels: async () => [],
    discoverVisibleLocalModels: null,
    openSession: openSessionMock,
    insertSession: vi.fn(),
    bootstrapSession: vi.fn(),
    broadcastSessionCreated: vi.fn(),
  });
  return opener;
}

const request = {
  sessionId: 'worker-1',
  agentKind: 'claude-code' as const,
  model: 'model-1',
  providerId: 'provider-1',
  permissionMode: 'auto' as const,
  title: 'Worker',
  lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'dev' },
};
const lead = {
  leadDeviceId: 'lead-pc',
  leadDeviceName: 'Lead',
  leadSessionId: 'lead-1',
  leadTitle: 'Lead',
  workerLabel: 'dev',
};

beforeEach(() => {
  statMock.mockReset();
  realpathMock.mockReset();
  openSessionMock.mockReset();
  openSessionMock.mockImplementation(async (input: { id?: string; body?: { workingDir?: string } }) => ({
    row: {
      id: input.id ?? 'worker-1',
      workingDir: input.body?.workingDir ?? '',
      model: 'model-1',
      agentKind: 'cc',
      effort: null,
      fastMode: false,
      hiddenAt: null,
    },
    value: undefined,
  }));
});

describe('remote Worker trailing-space directory selection', () => {
  it('leaves a directory without trailing spaces untouched without querying the disk', async () => {
    const opener = createOpener();
    await opener({ ...request, workingDir: '/work/Interview' }, lead);
    expect(statMock).not.toHaveBeenCalled();
    expect(openSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ workingDir: '/work/Interview' }) }),
      expect.any(Function),
    );
  });

  it('uses a directory ending with spaces when it exists', async () => {
    statMock.mockImplementation(async (target: string) => {
      if (target === '/work/Interview ') return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    const opener = createOpener();
    await opener({ ...request, workingDir: '/work/Interview ' }, lead);
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(openSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ workingDir: '/work/Interview ' }) }),
      expect.any(Function),
    );
  });

  it('falls back to the trimmed directory when the spaced path is ENOENT and the trimmed path is a directory', async () => {
    statMock.mockImplementation(async (target: string) => {
      if (target === '/work/Interview') return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    const opener = createOpener();
    await opener({ ...request, workingDir: '/work/Interview ' }, lead);
    expect(statMock.mock.calls.map(([target]) => target)).toEqual(['/work/Interview ', '/work/Interview']);
    expect(openSessionMock).toHaveBeenCalledWith(
      expect.objectContaining({ body: expect.objectContaining({ workingDir: '/work/Interview' }) }),
      expect.any(Function),
    );
  });

  it.each([
    { label: '.. 折叠', raw: '/work/Interview\t/x/.. ', stripped: '/work/Interview\t/x/..', collapsed: '/work/Interview\t' },
    { label: '重复斜杠折叠', raw: '/work/Interview\t// ', stripped: '/work/Interview\t//', collapsed: '/work/Interview\t' },
  ])('refuses fallback when $label exposes trailing Tab whitespace (r3 会错误放行)', async ({ raw, stripped, collapsed }) => {
    statMock.mockImplementation(async (target: string) => {
      if (target === raw) throw fsError('ENOENT');
      if (target === stripped || target === collapsed) return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    await expect(createOpener()({ ...request, workingDir: raw }, lead))
      .rejects.toThrow(/INVALID_PARAMS.*不存在或不可访问/);
    expect(statMock.mock.calls.map(([target]) => target)).toEqual([raw]);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it.each(['original', 'fallback'])('times out when the %s post-guard stat stalls', async (phase) => {
    const directory = '/work/Interview ';
    statMock.mockResolvedValueOnce({ isDirectory: () => true });
    await expect(checkRemoteWorkingDir(directory)).resolves.toMatchObject({ allowed: true });
    statMock.mockClear();
    vi.useFakeTimers();
    const { promise: stalled, resolve: releaseStat } = Promise.withResolvers<{ isDirectory(): boolean }>();
    if (phase === 'fallback') statMock.mockRejectedValueOnce(fsError('ENOENT'));
    statMock.mockReturnValue(stalled);
    const outcome = vi.fn();
    const opening = createOpener()({ ...request, workingDir: directory }, lead).then(
      () => outcome('opened'),
      (error: Error) => outcome(error.message),
    );
    try {
      await vi.advanceTimersByTimeAsync(4_999);
      expect(outcome).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/REMOTE_WORKDIR_UNAVAILABLE.*Remote working directory check timed out/),
      );
      expect(statMock.mock.calls.map(([target]) => target)).toEqual(
        phase === 'original' ? [directory] : [directory, directory.trimEnd()],
      );
      expect(openSessionMock).not.toHaveBeenCalled();
    } finally {
      releaseStat({ isDirectory: () => true });
      await opening;
      vi.useRealTimers();
    }
  });

  it('refuses a permission error without falling back', async () => {
    statMock.mockRejectedValue(fsError('EACCES'));
    const opener = createOpener();
    await expect(opener({ ...request, workingDir: '/work/Interview ' }, lead))
      .rejects.toThrow(/INVALID_PARAMS.*不存在或不可访问/);
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it('refuses a disk read error without falling back', async () => {
    statMock.mockRejectedValue(fsError('EIO'));
    const opener = createOpener();
    await expect(opener({ ...request, workingDir: '/work/Interview ' }, lead))
      .rejects.toThrow(/INVALID_PARAMS.*不存在或不可访问/);
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it('refuses a file at the spaced path without falling back', async () => {
    statMock.mockImplementation(async (target: string) => {
      if (target === '/work/Interview ') return { isDirectory: () => false };
      if (target === '/work/Interview') return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    const opener = createOpener();
    await expect(opener({ ...request, workingDir: '/work/Interview ' }, lead))
      .rejects.toThrow(/INVALID_PARAMS.*不存在或不可访问/);
    expect(statMock.mock.calls.map(([target]) => target)).toEqual(['/work/Interview ']);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it('refuses when neither the spaced nor the trimmed path exists', async () => {
    statMock.mockRejectedValue(fsError('ENOENT'));
    const opener = createOpener();
    await expect(opener({ ...request, workingDir: '/work/Interview ' }, lead))
      .rejects.toThrow(/INVALID_PARAMS.*不存在或不可访问/);
    expect(statMock.mock.calls.map(([target]) => target)).toEqual(['/work/Interview ', '/work/Interview']);
    expect(openSessionMock).not.toHaveBeenCalled();
  });

  it('validates a trailing-space directory once for the Host', async () => {
    const spaced = path.resolve('/work/Interview ');
    statMock.mockImplementation(async (target: string) => {
      if (target === spaced) return { isDirectory: () => true };
      throw fsError('ENOENT');
    });
    realpathMock.mockImplementation(async (target: string) => target);
    await expect(validateOrcaRemoteWorkerWorkingDir(spaced)).resolves.toEqual({
      ok: true,
      dir: spaced,
    });
    expect(statMock).toHaveBeenCalledTimes(1);
    expect(realpathMock).toHaveBeenCalledWith(spaced);
  });
});
