import { setTimeout as pause } from 'node:timers/promises';
import { isDeterministicRemoteRefusalError } from '@cindy/device-link';
import { migrationErrorCode } from './windowCore.js';

export const MOVE_RETRY_DELAYS_MS: readonly number[] = [2_000, 10_000, 30_000];
export const RESUME_INTERRUPTED_AFTER_MS = 10_000;
export const QUEUE_QUIET_MS = 20_000;
const CONFIRM_INTERVAL_MS = 30_000;
const CONFIRM_INTERVAL_MAX_MS = 10 * 60_000;
const RESEND_AFTER_CHECKS = 2;

const CONNECTION_LOST = new Set(['DEVICE_OFFLINE', 'DEVICE_LINK_DEVICE_OFFLINE', 'MIGRATION_TIMEOUT']);

export type MoveCheck = 'receipt' | 'resend';
export interface MoveChecks {
  moveId?: string;
  at: number;
  count: number;
}

export function nextMoveCheck(checks: MoveChecks | undefined, now: number): MoveCheck | null {
  if (!checks) return 'receipt';
  const interval = Math.min(CONFIRM_INTERVAL_MS * 2 ** checks.count, CONFIRM_INTERVAL_MAX_MS);
  if (now - checks.at < interval) return null;
  return checks.count === RESEND_AFTER_CHECKS ? 'resend' : 'receipt';
}

export function packingMayRecover(error: unknown): boolean {
  const code = migrationErrorCode(error);
  return (
    code === 'MIGRATION_SOURCE_CHANGED' ||
    code === 'MIGRATION_WORKSPACE_CHANGED' ||
    (error as NodeJS.ErrnoException)?.code === 'ENOENT'
  );
}

export function sendingMayRecover(error: unknown): boolean {
  const code = migrationErrorCode(error);
  return (
    CONNECTION_LOST.has(code) ||
    code === 'MIGRATION_TRANSFER_FAILED' ||
    (code === 'MIGRATION_FAILED' && !isDeterministicRemoteRefusalError(error))
  );
}

export class TargetAnswerError extends Error {}

export function targetFinishedTrying(error: unknown): boolean {
  return error instanceof TargetAnswerError && error.message !== 'MIGRATION_TARGET_BUSY';
}

export async function withMoveRetries<T>(
  step: () => Promise<T>,
  options: {
    delays: readonly number[];
    signal: AbortSignal;
    assertCurrent(): void;
    mayRecover(error: unknown): boolean;
    retrying(error: unknown, attempt: number): void;
  },
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const delay = options.delays[attempt];
      options.assertCurrent();
      if (delay === undefined || !options.mayRecover(error)) throw error;
      options.retrying(error, attempt + 1);
      await pause(delay, undefined, { signal: options.signal }).catch(() => undefined);
      options.assertCurrent();
    }
  }
}
