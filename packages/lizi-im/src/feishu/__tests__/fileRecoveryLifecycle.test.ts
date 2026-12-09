import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IMHost } from '../../types.js';
import { FeishuIM } from '../index.js';
import * as outbound from '../outbound.js';

vi.mock('../outbound.js', () => ({
  recoverReplyFiles: vi.fn(),
  sendReplyFile: vi.fn(async () => ({ ok: false, reason: 'UPLOAD_FAIL' })),
}));

afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

describe('attachment recovery lifecycle', () => {
  it.each(['settled', 'rejected', 'stopped'] as const)('retains a kick while the active pass is %s', async outcome => {
    vi.useFakeTimers();
    let resolve!: (pending: boolean) => void;
    let reject!: (error: Error) => void;
    const active = new Promise<boolean>((done, fail) => { resolve = done; reject = fail; });
    const recover = vi.mocked(outbound.recoverReplyFiles).mockReset()
      .mockReturnValueOnce(active).mockResolvedValue(false);
    const im = new FeishuIM({ paths: { feishuMediaDir: '' } } as IMHost, { ipc: false });
    vi.spyOn(im, 'getStatus').mockReturnValue({ kind: 'connected', appId: 'cli_recovery' });
    const stop = im.startReplyFileRecovery(async () => true);
    try {
      await vi.advanceTimersByTimeAsync(2000);
      expect(recover).toHaveBeenCalledTimes(1);
      await im.sendReplyFile('owner', '/file', '/', 'task', undefined, () => true);
      await im.sendReplyFile('owner', '/file2', '/', 'task', undefined, () => true);
      await vi.advanceTimersByTimeAsync(30000);
      expect(recover).toHaveBeenCalledTimes(1);
      if (outcome === 'stopped') stop();
      if (outcome === 'rejected') reject(new Error('temporarily unavailable'));
      else resolve(false);
      await vi.advanceTimersByTimeAsync(30000);
      expect(recover).toHaveBeenCalledTimes(outcome === 'stopped' ? 1 : 2);
      await vi.advanceTimersByTimeAsync(30000);
      expect(recover).toHaveBeenCalledTimes(outcome === 'stopped' ? 1 : 2);
    } finally { stop(); }
  });

  it('keeps the existing five-pass bound without new kicks', async () => {
    vi.useFakeTimers();
    const recover = vi.mocked(outbound.recoverReplyFiles).mockReset().mockResolvedValue(true);
    const im = new FeishuIM({ paths: { feishuMediaDir: '' } } as IMHost, { ipc: false });
    vi.spyOn(im, 'getStatus').mockReturnValue({ kind: 'connected', appId: 'cli_recovery' });
    const stop = im.startReplyFileRecovery(async () => true);
    try {
      await vi.advanceTimersByTimeAsync(300000);
      expect(recover).toHaveBeenCalledTimes(5);
    } finally { stop(); }
  });
});
