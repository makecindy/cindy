// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ackErrorAlertHandled } from '@/lib/errorAlertAck';
import { clearSessionAttention } from '@/lib/sessionAttentionStore';

vi.mock('@/lib/sessionAttentionStore', () => ({
  clearSessionAttention: vi.fn(() => true),
}));

const clearSessionAttentionMock = vi.mocked(clearSessionAttention);
const ipcClearMock = vi.fn(() => Promise.resolve());

describe('ackErrorAlertHandled', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('clears the store with explicit intent (store guarantees the IPC bridge)', () => {
    ackErrorAlertHandled('s1');
    expect(clearSessionAttentionMock).toHaveBeenCalledWith('s1', { intent: 'explicit' });
  });

  it('exposes no display-dwell ack path', async () => {
    const mod = await import('@/lib/errorAlertAck');
    expect(Object.keys(mod)).toEqual(['ackErrorAlertHandled']);
  });
});
