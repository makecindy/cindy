// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { CloudHostUpdateStatusResult } from '../../../../../shared/cloudComputer';
import { cloudHostUpdateStore, readCloudHostUpdate, requestCloudHostUpdate } from '../cloudHostUpdates';
import { LATEST } from './fakeFleet';

const COMPUTER = '00000000-0000-4000-8000-000000000001';
const RECENT = { maxAgeMs: 60_000 };
const offered: CloudHostUpdateStatusResult = {
  supported: true, available: true, reason: null, latest: { version: LATEST }, operation: null,
};
const known = () => cloudHostUpdateStore.getSnapshot().get(COMPUTER);

describe('update status of cloud hosts', () => {
  const read = vi.fn<(id: string) => Promise<CloudHostUpdateStatusResult>>();
  const install = vi.fn<(request: unknown) => Promise<{ id: string }>>();
  let generation = 500;

  beforeEach(() => {
    vi.useFakeTimers({ now: Date.parse('2026-12-25T08:00:00Z') });
    vi.stubGlobal('electronAPI', {
      deviceLink: { cloudComputerHostUpdateStatus: read, cloudComputerHostUpdate: install },
    });
    setDataOwnerGeneration('account-a', (generation += 1));
  });

  afterEach(() => {
    cloudHostUpdateStore.resetForTest();
    setDataOwnerGeneration(null, (generation += 1));
    vi.unstubAllGlobals();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it('asks once for readers at the same time and answers from memory for a while', async () => {
    read.mockResolvedValue(offered);
    await Promise.all([readCloudHostUpdate(COMPUTER, RECENT), readCloudHostUpdate(COMPUTER, RECENT)]);
    await readCloudHostUpdate(COMPUTER, RECENT);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(RECENT.maxAgeMs);
    await readCloudHostUpdate(COMPUTER, RECENT);
    await readCloudHostUpdate(COMPUTER);
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('settles a failed first read and asks again after a short pause', async () => {
    read.mockRejectedValueOnce(new Error('offline')).mockResolvedValue(offered);
    expect(known()).toBeUndefined();
    await readCloudHostUpdate(COMPUTER, RECENT);
    expect(known()).toBeNull();
    await readCloudHostUpdate(COMPUTER, RECENT);
    expect(read).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(15_000);
    await readCloudHostUpdate(COMPUTER, RECENT);
    expect(known()).toEqual(offered);
  });

  it('keeps the last answer when a later read fails', async () => {
    read.mockResolvedValueOnce(offered).mockRejectedValue(new Error('offline'));
    await readCloudHostUpdate(COMPUTER);
    await expect(readCloudHostUpdate(COMPUTER)).resolves.toBeNull();
    expect(known()).toEqual(offered);
  });

  it.each(['UNSUPPORTED_CAPABILITY', 'NOT_FOUND'])('takes %s as a host without remote updates', async (code) => {
    read.mockRejectedValue(new Error(`[${code}] no`));
    await readCloudHostUpdate(COMPUTER);
    expect(known()).toMatchObject({ supported: false, available: false });
  });

  it('drops an answer that belongs to the previous account', async () => {
    const answer = Promise.withResolvers<CloudHostUpdateStatusResult>();
    read.mockReturnValue(answer.promise);
    const reading = readCloudHostUpdate(COMPUTER);
    setDataOwnerGeneration('account-b', (generation += 1));
    answer.resolve(offered);
    await expect(reading).resolves.toBeNull();
    expect(cloudHostUpdateStore.getSnapshot().size).toBe(0);
  });

  it.each([
    ['CLOUD_COMPUTER_STATE_CHANGED', 'changed'],
    ['RESULT_UNKNOWN', 'unknown'],
    ['INTERNAL', 'failed'],
  ])('reports a refused update (%s)', async (code, expected) => {
    const request = { computerId: COMPUTER, version: LATEST, operationId: 'op', force: false };
    install.mockRejectedValue(new Error(`[${code}] no`));
    await expect(requestCloudHostUpdate(request)).resolves.toEqual({ ok: false, code: expected });
    install.mockResolvedValue({ id: 'accepted' });
    await expect(requestCloudHostUpdate(request)).resolves.toEqual({ ok: true, operationId: 'accepted' });
  });
});
