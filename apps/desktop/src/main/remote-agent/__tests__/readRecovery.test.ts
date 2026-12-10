import { describe, expect, it, vi } from 'vitest';

import { CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT, syntheticTriggerKind } from '@cindy/maker-shared/synthetic-trigger';
import { createRemoteRunReader } from '../controller/readRecovery';

const runId = '12345678-1234-4234-8234-123456789012';
const checkpoint = {
  runId,
  cursor: 23,
  deviceId: 'share:example',
  nativeId: 'native-conversation',
  target: 'original-shared-host',
};
const item = (row: unknown, from = checkpoint.cursor) => {
  const bytes = Buffer.from(JSON.stringify(row) + '\n');
  return { runId, from, cursor: from + bytes.length, data: bytes.toString('base64') };
};

describe('reading the original run after a controller restart', () => {
  it('keeps the original cursor through a failed read, then recognizes a finished turn', async () => {
    const done = item({ t: 'event', event: { type: 'done' } });
    const poll = vi.fn().mockRejectedValueOnce(new Error('DEVICE_OFFLINE'))
      .mockResolvedValueOnce({ runs: [] })
      .mockResolvedValueOnce({ runs: [done] });
    const read = createRemoteRunReader(checkpoint);
    await expect(read(poll)).rejects.toThrow('DEVICE_OFFLINE');
    await expect(read(poll)).resolves.toBe('pending');
    await expect(read(poll)).resolves.toBe('completed');
    expect(poll).toHaveBeenNthCalledWith(3, [{ op: 'poll', runs: [{ runId, cursor: checkpoint.cursor }], waitMs: 0 }]);
  });

  it.each(['missing', 'controller-gone'] as const)('allows a new continuation only after the old run ends (%s)', async reason => {
    const original = item({ t: 'event', event: { type: 'text', data: 'more output' } });
    const final = reason === 'missing' ? { runId, cursor: original.cursor, missing: true }
      : item({ t: 'closed', reason }, original.cursor);
    const poll = vi.fn().mockResolvedValueOnce({ runs: [original] }).mockResolvedValueOnce({ runs: [final] });
    const read = createRemoteRunReader(checkpoint);
    await expect(read(poll)).resolves.toBe('pending');
    await expect(read(poll)).resolves.toBe('ended');
    expect(poll).toHaveBeenNthCalledWith(2, [{ op: 'poll', runs: [{ runId, cursor: original.cursor }], waitMs: 0 }]);
    expect(syntheticTriggerKind(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT)).toBe('continue');
    expect(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT).toContain('may or may not have completed');
    expect(CONTINUE_AFTER_REMOTE_RUN_ENDED_PROMPT).toContain('Do not repeat steps that already completed');
  });

  it('leaves a revoked run for manual recovery', async () => {
    const read = createRemoteRunReader(checkpoint);
    const poll = vi.fn().mockResolvedValue({ runs: [item({ t: 'closed', reason: 'access-revoked' })] });
    await expect(read(poll)).resolves.toBe('invalid');
  });
});
