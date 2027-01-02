import { DeviceLinkError } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';
import { nextMoveCheck, packingMayRecover, sendingMayRecover, TargetAnswerError, targetFinishedTrying } from '../moveRetryCore';

describe('recovering a task move', () => {
  it('asks less and less often and sends the project again only once', () => {
    const seen: Array<[number, string]> = [];
    let checks = { at: 0, count: 0 };
    for (let now = 0; now <= 60 * 60_000; now += 10_000) {
      const check = nextMoveCheck(checks, now);
      if (!check) continue;
      seen.push([(now - checks.at) / 1000, check]);
      checks = { at: now, count: checks.count + 1 };
    }
    expect(seen).toEqual([
      [30, 'receipt'], [60, 'receipt'], [120, 'resend'], [240, 'receipt'], [480, 'receipt'],
      [600, 'receipt'], [600, 'receipt'], [600, 'receipt'], [600, 'receipt'],
    ]);
    expect(nextMoveCheck(undefined, 0)).toBe('receipt');
  });

  it('retries what may pass and reports what will not', () => {
    expect(sendingMayRecover(new DeviceLinkError('PEER_RESET', 'peer reset'))).toBe(true);
    expect(sendingMayRecover(new Error('fetch failed'))).toBe(true);
    expect(sendingMayRecover(new DeviceLinkError('REMOTE_DISABLED', 'off'))).toBe(false);
    expect(sendingMayRecover(new Error('MIGRATION_NO_SPACE'))).toBe(false);
    expect(packingMayRecover(new Error('MIGRATION_WORKSPACE_CHANGED'))).toBe(true);
    expect(packingMayRecover(Object.assign(new Error('gone'), { code: 'ENOENT' }))).toBe(true);
    expect(packingMayRecover(new Error('MIGRATION_TOO_MANY_FILES'))).toBe(false);
  });

  it('treats silence as the other computer possibly still receiving', () => {
    expect(targetFinishedTrying(new DeviceLinkError('PEER_RESET', 'peer reset'))).toBe(false);
    expect(targetFinishedTrying(new Error('MIGRATION_TIMEOUT'))).toBe(false);
    expect(targetFinishedTrying(new TargetAnswerError('MIGRATION_TARGET_BUSY'))).toBe(false);
    expect(targetFinishedTrying(new TargetAnswerError('MIGRATION_FAILED'))).toBe(true);
  });
});
