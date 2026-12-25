import type {
  FeishuAppRegistrationBegin,
  FeishuAppRegistrationPoll,
  FeishuAppRegistrationSuccess,
} from '@cindy/im';

import type {
  BotImFeishuRegistrationBeginResult,
  BotImFeishuRegistrationStatus,
} from '../../../shared/botImConnection';

export interface FeishuRegistrationScope {
  owner: string;
  lease: object;
}

export interface FeishuConnectionRegistrationOptions {
  scope?: FeishuRegistrationScope;
  service: 'feishu' | 'lark';
  validate?(): Promise<void>;
  request: (service: 'feishu' | 'lark') => Promise<FeishuAppRegistrationBegin>;
  poll: (
    service: 'feishu' | 'lark',
    deviceCode: string,
    interval: number,
  ) => Promise<FeishuAppRegistrationPoll>;
  commit: (success: FeishuAppRegistrationSuccess, isCurrent: () => boolean) => Promise<void>;
  isCurrent: () => boolean;
  onStatus: (status: BotImFeishuRegistrationStatus) => void;
}

interface ActiveSession {
  id: number;
  scope?: FeishuRegistrationScope;
  isCurrent: () => boolean;
  onStatus: (status: BotImFeishuRegistrationStatus) => void;
}

let nextRunId = 0;
let active: ActiveSession | null = null;

export function cancelFeishuConnectionRegistration(runId?: number, scope?: FeishuRegistrationScope): boolean {
  const cancelled = active;
  if (!cancelled || (runId !== undefined && cancelled.id !== runId)) return true;
  if (scope?.owner !== cancelled.scope?.owner || scope?.lease !== cancelled.scope?.lease) return false;
  if (scope && !cancelled.isCurrent()) return false;
  active = null;
  cancelled.onStatus({ status: 'cancelled', runId: cancelled.id });
  return true;
}

export async function startFeishuConnectionRegistration(
  options: FeishuConnectionRegistrationOptions,
): Promise<BotImFeishuRegistrationBeginResult> {
  if (!options.isCurrent()) return { ok: false, error: 'CANCELLED' };
  if (active && !active.isCurrent()) active = null;
  if (!cancelFeishuConnectionRegistration(undefined, options.scope)) return { ok: false, error: 'CANCELLED' };
  const id = ++nextRunId;
  active = { id, scope: options.scope, isCurrent: options.isCurrent, onStatus: options.onStatus };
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

  let begin: FeishuAppRegistrationBegin;
  try {
    begin = await options.request(options.service);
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
    userCode: begin.userCode,
    verificationUrl: begin.verificationUrl,
    expiresIn: begin.expiresIn,
    runId: id,
  };
}

async function poll(
  id: number,
  isCurrent: () => boolean,
  options: FeishuConnectionRegistrationOptions,
  begin: FeishuAppRegistrationBegin,
): Promise<void> {
  const finish = (status: BotImFeishuRegistrationStatus) => {
    const stillCurrent = isCurrent();
    if (active?.id === id) active = null;
    if (stillCurrent) options.onStatus(status);
  };

  const deadline = Date.now() + begin.expiresIn * 1000;
  let interval = Math.max(begin.interval, 1);
  let pollBrand: 'feishu' | 'lark' = 'feishu';
  let immediate = false;

  while (Date.now() < deadline && isCurrent()) {
    if (!immediate) {
      await delay(interval * 1000);
      if (!isCurrent()) return;
    }
    immediate = false;

    let result: FeishuAppRegistrationPoll;
    try {
      result = await options.poll(pollBrand, begin.deviceCode, interval);
    } catch (err) {
      finish({ status: 'error', runId: id, error: messageOf(err) });
      return;
    }
    if (!isCurrent()) return;

    const discovered = result.status === 'success' ? result.result.tenantBrand : result.tenantBrand;
    if (pollBrand === 'feishu' && discovered === 'lark') {
      pollBrand = 'lark';
      immediate = true;
      continue;
    }

    if (result.status === 'pending') {
      options.onStatus({ status: 'pending', runId: id });
      continue;
    }
    if (result.status === 'slow_down') {
      interval = result.interval;
      options.onStatus({ status: 'pending', runId: id });
      continue;
    }
    if (result.status === 'success') {
      if (!result.result.clientId || !result.result.clientSecret) {
        options.onStatus({ status: 'pending', runId: id });
        continue;
      }
      try {
        await options.commit(
          { ...result.result, tenantBrand: result.result.tenantBrand ?? pollBrand },
          isCurrent,
        );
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
  return new Promise((resolve) => setTimeout(resolve, ms));
}
