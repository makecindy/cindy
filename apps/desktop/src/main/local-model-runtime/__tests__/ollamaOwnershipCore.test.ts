import { expect, it, vi } from 'vitest';
import {
  checkpointSaveErrorCode,
  decideAbortPullFailure,
  shouldDiscardPausedOnAbort,
  shouldSaveFailedPullCheckpoint,
} from '../ollamaOwnershipCore.js';

it('reads a known error code through nested causes and returns UNKNOWN otherwise', () => {
  const known = Object.assign(new Error('inner'), { code: 'EACCES' });
  expect(checkpointSaveErrorCode(new Error('outer', { cause: known }))).toBe('EACCES');
  expect(checkpointSaveErrorCode('plain')).toBe('UNKNOWN');
  expect(checkpointSaveErrorCode({ get code() { throw new Error('boom'); } })).toBe('UNKNOWN');
  let deep: unknown = known;
  for (let i = 0; i < 5; i += 1) deep = new Error('wrap', { cause: deep });
  expect(checkpointSaveErrorCode(deep)).toBe('UNKNOWN');
});

it('saves a failed pull checkpoint only when armed, still owned, and active', () => {
  const active = vi.fn(() => true);
  expect(shouldSaveFailedPullCheckpoint({ checkpointArmed: true, ownerChanged: false, ownerStillActive: active })).toBe(true);
  expect(active).toHaveBeenCalledTimes(1);
  const skipped = vi.fn(() => true);
  expect(shouldSaveFailedPullCheckpoint({ checkpointArmed: false, ownerChanged: false, ownerStillActive: skipped })).toBe(false);
  expect(shouldSaveFailedPullCheckpoint({ checkpointArmed: true, ownerChanged: true, ownerStillActive: skipped })).toBe(false);
  expect(skipped).not.toHaveBeenCalled();
  expect(shouldSaveFailedPullCheckpoint({ checkpointArmed: true, ownerChanged: false, ownerStillActive: () => false })).toBe(false);
  expect(shouldSaveFailedPullCheckpoint({ checkpointArmed: true, ownerChanged: false })).toBe(true);
});

it('discards a paused checkpoint only for cancel without an active pull', () => {
  const hasPaused = vi.fn(() => true);
  expect(shouldDiscardPausedOnAbort('cancel', hasPaused)).toBe(true);
  expect(hasPaused).toHaveBeenCalledTimes(1);
  const pauseCheck = vi.fn(() => true);
  expect(shouldDiscardPausedOnAbort('pause', pauseCheck)).toBe(false);
  expect(pauseCheck).not.toHaveBeenCalled();
  expect(shouldDiscardPausedOnAbort('cancel', () => false)).toBe(false);
});

it('decides abort cleanup from ownership, stop reason, and paused checkpoint', () => {
  const paused = vi.fn(() => true);
  expect(decideAbortPullFailure({ ownerChanged: true, aborted: true, reason: 'cancel', hasPaused: paused })).toBe('rethrow');
  expect(decideAbortPullFailure({ ownerChanged: false, aborted: true, reason: 'cancel', hasPaused: paused })).toBe('cleanup');
  expect(paused).not.toHaveBeenCalled();
  expect(decideAbortPullFailure({ ownerChanged: false, aborted: false, reason: 'cancel', hasPaused: () => true })).toBe('cleanup');
  expect(decideAbortPullFailure({ ownerChanged: false, aborted: false, reason: 'cancel', hasPaused: () => false })).toBe('rethrow');
  expect(decideAbortPullFailure({ ownerChanged: false, aborted: true, reason: 'pause', hasPaused: () => true })).toBe('ok');
  expect(decideAbortPullFailure({ ownerChanged: false, aborted: false, reason: 'pause', hasPaused: () => true })).toBe('rethrow');
});
