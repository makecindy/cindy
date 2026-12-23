import type {
  WecomAppRegistrationBeginResult,
  WecomAppRegistrationPollResult,
  WecomAppRegistrationSuccessResult,
} from '@cindy/im';

import type {
  BotImWecomRegistrationBeginResult,
  BotImWecomRegistrationStatus,
} from '../../../shared/botImConnection';

export interface WecomConnectionRegistrationOptions {
  validate?(): Promise<void>;
  request: () => Promise<WecomAppRegistrationBeginResult>;
  poll: (scode: string) => Promise<WecomAppRegistrationPollResult>;
  commit: (success: WecomAppRegistrationSuccessResult, isCurrent: () => boolean) => Promise<void>;
  isCurrent: () => boolean;
  onStatus: (status: BotImWecomRegistrationStatus) => void;
}

interface ActiveSession {
  id: number;
  onStatus: (status: BotImWecomRegistrationStatus) => void;
}

let nextRunId = 0;
let active: ActiveSession | null = null;

export function cancelWecomConnectionRegistration(runId?: number): void {
  const cancelled = active;
  if (!cancelled || (runId !== undefined && cancelled.id !== runId)) return;
  active = null;
  cancelled.onStatus({ status: 'cancelled', runId: cancelled.id });
}

export async function startWecomConnectionRegistration(
  options: WecomConnectionRegistrationOptions,
  onAllocated?: (runId: number) => void,
): Promise<BotImWecomRegistrationBeginResult> {
  cancelWecomConnectionRegistration();
  const id = ++nextRunId;
  active = { id, onStatus: options.onStatus };
  onAllocated?.(id);
  const isCurrent = () => active?.id === id && options.isCurrent();

  if (options.validate) {
    try {
      await options.validate();
    } catch (error) {
      if (active?.id === id) active = null;
      throw error;
    }
    if (!isCurrent()) return { ok: false, error: 'CANCELLED' };
  }

  let begin: WecomAppRegistrationBeginResult;
  try {
    begin = await options.request();
  } catch (err) {
    const error = messageOf(err);
    if (active?.id === id) {
      active = null;
      options.onStatus({ status: 'error', runId: id, error });
    }
    return { ok: false, error };
  }
  if (!isCurrent()) return { ok: false, error: 'CANCELLED' };

  void poll(id, isCurrent, options, begin);
  return {
    ok: true,
    scode: begin.scode,
    verificationUrl: begin.verificationUrl,
    qrPageUrl: begin.qrPageUrl,
    expiresIn: begin.expiresIn,
    runId: id,
  };
}

async function poll(
  id: number,
  isCurrent: () => boolean,
  options: WecomConnectionRegistrationOptions,
  begin: WecomAppRegistrationBeginResult,
): Promise<void> {
  const finish = (status: BotImWecomRegistrationStatus) => {
    const stillCurrent = isCurrent();
    if (active?.id === id) active = null;
    if (stillCurrent) options.onStatus(status);
  };

  const deadline = Date.now() + begin.expiresIn * 1000;
  const intervalMs = Math.max(begin.interval, 1) * 1000;

  while (Date.now() < deadline && isCurrent()) {
    await delay(intervalMs);
    if (!isCurrent()) return;

    let result: WecomAppRegistrationPollResult;
    try {
      result = await options.poll(begin.scode);
    } catch (err) {
      finish({ status: 'error', runId: id, error: messageOf(err) });
      return;
    }
    if (!isCurrent()) return;

    if (result.status === 'pending') {
      options.onStatus({ status: 'pending', runId: id });
      continue;
    }
    if (result.status === 'scanned') {
      options.onStatus({ status: 'scanned', runId: id });
      continue;
    }
    if (result.status === 'success') {
      if (!result.result.botId || !result.result.secret) {
        options.onStatus({ status: 'pending', runId: id });
        continue;
      }
      try {
        await options.commit(result.result, isCurrent);
      } catch (err) {
        finish({ status: 'error', runId: id, error: messageOf(err) });
        return;
      }
      finish({ status: 'success', runId: id });
      return;
    }
    if (result.status === 'expired') {
      finish({ status: 'expired', runId: id, error: result.message });
      return;
    }
    finish({ status: 'error', runId: id, error: result.message });
    return;
  }

  finish({ status: 'expired', runId: id });
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}
