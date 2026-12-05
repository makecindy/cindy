/**
 * 伙伴自有企业微信连接的扫码授权会话。
 *
 * 协议与 设置 → IM 机器人 相同(企微 ai/qc 二维码), 但成功的凭证直接落成一条伙伴连接,
 * 不经过 renderer。轮次语义与飞书一致: 每次 begin 推进 runId, 旧轮次的结果一律丢弃;
 * cancel 广播 cancelled 并让在途轮次失效。
 */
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
  request: () => Promise<WecomAppRegistrationBeginResult>;
  poll: (scode: string) => Promise<WecomAppRegistrationPollResult>;
  /** 授权成功后落成连接; 抛错即按失败收口。 */
  commit: (success: WecomAppRegistrationSuccessResult, isCurrent: () => boolean) => Promise<void>;
  /** 轮次之外仍然有效的条件(账号未切换、伙伴仍可用)。 */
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
): Promise<BotImWecomRegistrationBeginResult> {
  cancelWecomConnectionRegistration();
  const id = ++nextRunId;
  active = { id, onStatus: options.onStatus };
  const isCurrent = () => active?.id === id && options.isCurrent();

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
