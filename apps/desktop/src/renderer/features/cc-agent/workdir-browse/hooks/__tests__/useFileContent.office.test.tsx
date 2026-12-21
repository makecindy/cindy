// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setCachedFileContent } from '../../lib/fileContentCache';

const { readFile, fetchRemote, cachePut, subscribe } = vi.hoisted(() => ({
  readFile: vi.fn(),
  fetchRemote: vi.fn(),
  cachePut: vi.fn(),
  subscribe: vi.fn(),
}));
vi.mock('@/lib/fileBrowserTransport', () => ({
  fileBrowserApiFor: () => ({ readFile }),
  onFileTreeEventFor: subscribe,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
import { useFileContent } from '../useFileContent';

const docx = {
  content: '<w:document/>',
  relPath: 'report.docx',
  size: 11,
  mtimeMs: 1,
  truncated: false,
};
let onChange: (event: { workdir: string; relPath: string; type: 'change' }) => void;

beforeEach(() => {
  vi.clearAllMocks();
  readFile.mockResolvedValue({ ok: true, data: docx });
  fetchRemote.mockResolvedValue({ ok: true, cachePath: '/cache/docx-copy' });
  subscribe.mockImplementation((_device, listener) => {
    onChange = listener;
    return () => {};
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      fileBrowser: {
        fetchRemote,
        cachePut,
        onTransferProgress: () => () => {},
      },
    },
  });
});
afterEach(cleanup);

describe('remote DOCX routing', () => {
  it('fetches an authorized copy instead of reusing a cached XML text entry', async () => {
    setCachedFileContent('ssh:ssh-host|/repo', docx);
    const { result } = renderHook(() => useFileContent('/repo', 'report.docx', 'ssh-host'));
    await waitFor(() => expect(result.current.content.kind).toBe('cached'));
    expect(fetchRemote).toHaveBeenCalledWith(
      expect.objectContaining({ workdir: '/repo', relPath: 'report.docx', remoteHostId: 'ssh-host', size: 11, mtimeMs: 1 }),
    );
    expect(cachePut).not.toHaveBeenCalled();
  });

  it.each([
    { remoteHostId: 'ssh-host', deviceId: null as string | null },
    { remoteHostId: null as string | null, deviceId: 'peer-device' },
  ])('refetches the copy when the file changes: $remoteHostId / $deviceId', async ({ remoteHostId, deviceId }) => {
    const { result } = renderHook(() => useFileContent('/repo', 'report.docx', remoteHostId, deviceId));
    await waitFor(() => expect(result.current.content).toMatchObject({ kind: 'cached', cachePath: '/cache/docx-copy' }));
    readFile.mockResolvedValueOnce({ ok: true, data: { ...docx, mtimeMs: 2 } });
    fetchRemote.mockResolvedValueOnce({ ok: true, cachePath: '/cache/updated-copy' });
    act(() => onChange({ workdir: '/repo', relPath: 'report.docx', type: 'change' }));
    await waitFor(() =>
      expect(result.current.content).toMatchObject({
        kind: 'cached',
        stat: { mtimeMs: 2 },
        cachePath: '/cache/updated-copy',
      }),
    );
  });

  it('keeps ordinary remote text inline', async () => {
    readFile.mockResolvedValueOnce({ ok: true, data: { ...docx, relPath: 'note.txt' } });
    const { result } = renderHook(() => useFileContent('/repo', 'note.txt', 'ssh-host'));
    await waitFor(() => expect(result.current.content).toMatchObject({ kind: 'text', relPath: 'note.txt' }));
    expect(fetchRemote).not.toHaveBeenCalled();
    expect(cachePut).toHaveBeenCalledTimes(1);
  });
});
