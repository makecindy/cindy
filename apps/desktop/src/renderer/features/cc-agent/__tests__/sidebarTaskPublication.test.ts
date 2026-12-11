import { describe, expect, it, vi } from 'vitest';

import type { WorkLouderCodexPublishedTask } from '../../../../shared/workLouderCodex';
import {
  SIDEBAR_TASK_RETRY_MS,
  createSidebarTaskPublisher,
} from '../lib/sidebarTaskPublication';

const task = (title: string | null): WorkLouderCodexPublishedTask => ({
  id: 'session-1',
  title,
  pinnedAt: null,
  userSendAt: null,
});

describe('createSidebarTaskPublisher', () => {
  it('caps the published title at the device limit', () => {
    const publish = vi.fn().mockResolvedValue(undefined);
    const publisher = createSidebarTaskPublisher({ publish });

    publisher.publish([task('a'.repeat(600))]);

    expect(publish).toHaveBeenCalledTimes(1);
    const published = publish.mock.calls[0]![0] as WorkLouderCodexPublishedTask[];
    expect(published[0]!.title).toHaveLength(512);
  });

  it('does not resend the same content after a failed publish, and resends after the cooldown', async () => {
    const publish = vi.fn().mockRejectedValue(new Error('task title is too long'));
    let clock = 1_000;
    const publisher = createSidebarTaskPublisher({ publish, now: () => clock });

    publisher.publish([task('same')]);
    await Promise.resolve();
    await Promise.resolve();
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(1);

    clock += SIDEBAR_TASK_RETRY_MS;
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('publishes again as soon as the content changes', async () => {
    const publish = vi.fn().mockRejectedValue(new Error('task title is too long'));
    const publisher = createSidebarTaskPublisher({ publish });

    publisher.publish([task('first')]);
    await Promise.resolve();
    await Promise.resolve();
    publisher.publish([task('second')]);

    expect(publish).toHaveBeenCalledTimes(2);
  });

  it('does not resend the same content while a retry is still in flight', async () => {
    let clock = 1_000;
    let rejectPending!: (error: Error) => void;
    const publish = vi.fn(
      () => new Promise((_resolve, reject) => { rejectPending = reject; }),
    );
    const publisher = createSidebarTaskPublisher({ publish, now: () => clock });

    publisher.publish([task('same')]);
    rejectPending(new Error('task title is too long'));
    await Promise.resolve();
    await Promise.resolve();
    expect(publish).toHaveBeenCalledTimes(1);

    clock += SIDEBAR_TASK_RETRY_MS;
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(2);

    clock += SIDEBAR_TASK_RETRY_MS;
    publisher.publish([task('same')]);
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(2);

    rejectPending(new Error('task title is too long'));
    await Promise.resolve();
    await Promise.resolve();
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(2);

    clock += SIDEBAR_TASK_RETRY_MS;
    publisher.publish([task('same')]);
    expect(publish).toHaveBeenCalledTimes(3);
  });
});
