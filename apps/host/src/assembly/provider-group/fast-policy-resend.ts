import { groupFastPolicyStore } from '../../../../desktop/src/main/provider-group/fastPolicyStore.js';
import type { createHostGroupStorage } from '../provider-group-storage.js';

export const HOST_FAST_POLICY_RESEND_NOTES = {
  role: '分组属主是用到才打开的，定时重发 Fast 设置挂在它上面。账号就绪后由这里主动打开，后台重启后没人碰电脑组也会照常重发。',
  when: '只有本机真有电脑组，或还有没送达的 Fast 更新时才打开；两样都没有时只看一眼，不建任何东西。',
  reopen: '设备链路晚于账号就绪、分享变动或解除 hold 都会让属主退役，所以就绪后定期确认它还开着。打不开时间隔逐次加倍，最长 5 分钟。',
  failure: '打不开或读不出来只记日志，不影响 Host 启动。',
  stop: '换账号、退出账号和停 Host 时，在排空分组之前先停。',
} as const;

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const CONFIRM_MS = 30_000;

export interface HostFastPolicyResendSources {
  readonly groups: Pick<ReturnType<typeof createHostGroupStorage>['groups'], 'listProviderGroups'>;
  open(): boolean;
  log?: { warn(message: string, meta?: Record<string, unknown>): void } | undefined;
}

export function createHostFastPolicyResend({ groups, open, log }: HostFastPolicyResendSources) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let retryMs = RETRY_MS;
  const needed = () => Object.keys(groups.listProviderGroups()).length > 0
    || Object.values(groupFastPolicyStore.outgoing()).some(({ revision, targets }) => Object.values(targets).some(ack => ack !== revision));

  function opened(): boolean {
    try {
      return !needed() || open();
    } catch (error) {
      log?.warn('provider group Fast policy resend could not start', { code: (error as NodeJS.ErrnoException).code ?? 'INTERNAL' });
      return false;
    }
  }

  function arm(delayMs: number): void {
    const armed = setTimeout(() => {
      const ready = opened();
      if (timer !== armed) return;
      retryMs = ready ? RETRY_MS : Math.min(retryMs * 2, RETRY_MAX_MS);
      arm(ready ? CONFIRM_MS : retryMs);
    }, delayMs);
    armed.unref();
    timer = armed;
  }

  function stop(): void {
    clearTimeout(timer);
    timer = undefined;
  }

  return {
    start() {
      stop();
      retryMs = RETRY_MS;
      arm(RETRY_MS);
    },
    stop,
  };
}
