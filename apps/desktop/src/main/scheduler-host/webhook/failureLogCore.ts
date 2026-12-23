import type { WebhookLogger } from './scheduleWebhookCore.js';

const CONTROLLED_CODE = /^[A-Z][A-Z0-9_]{1,47}$/;

export function failureCode(error: unknown): string {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  return [code, message].find((value): value is string => typeof value === 'string' && CONTROLLED_CODE.test(value)) ?? 'UNEXPECTED';
}

export function createFailureStreakLog(logger: WebhookLogger, stage: string) {
  let failing = false;
  return {
    failed(error: unknown): void {
      if (!failing) logger.warn?.('[github-pr-events] failed, polling continues', { stage, code: failureCode(error) });
      failing = true;
    },
    recovered(): void {
      if (failing) logger.info?.('[github-pr-events] recovered', { stage });
      failing = false;
    },
  };
}
