import { getActiveDataOwnerPushStamp, onAppSessionStable } from '../../../desktop/src/main/appSessionState.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createShareReopen, type ShareLinkHandle } from '../agent/wave4/providerShareReopenCore.js';
import type { HostProviderShareActivation, HostProviderShareActivationOwner } from './provider-share-activation.js';

export const HOST_PROVIDER_SHARE_STARTUP_NOTES = {
  use: '进程启动时建一次。建设备链路的四处（登录、换账号、进程启动、认领本机资料之后）都改成 begin()，build 里放原来的建链路代码：收到目录就用它，收到 null 就用现有接线。退役账号时调 retire()，进程关闭时调 close()，都要等它结束，不再直接停链路。',
  build: 'build 必须当场建好并返回这条链路自己的停止口：停的时候先清掉当前链路的引用，再停它。重建时旧链路先停完才建新的，不会同时有两条。',
  signals: '放行信号取两处：hold 解除后 Host 重新可写的通知，和账号切换落定的通知。后者覆盖切换收尾时写入仍被挡住、又没有 hold 可解除的情况。',
  scope: '一轮由账号、代次、区和设备号认定，与统一启动入口的认定一致。',
} as const;

const log = createLogger('provider-share:startup');
type Opened = NonNullable<Awaited<ReturnType<HostProviderShareActivation['open']>>>;

export interface HostProviderShareStartupDeps {
  readonly activation: Pick<HostProviderShareActivation, 'decide' | 'open' | 'entry' | 'retire' | 'close'>;
  owner(): Omit<HostProviderShareActivationOwner, 'stopLink'>;
  realm(): string | null;
  device(): string | null;
  build(directory: Opened['providerDirectory'] | null): ShareLinkHandle;
  onWritable(listener: () => void): () => void;
}

export function createHostProviderShareStartup(deps: HostProviderShareStartupDeps) {
  const { activation } = deps;
  return createShareReopen<Opened['providerDirectory']>({
    decide: activation.decide,
    active: () => activation.entry() !== null,
    scope() {
      const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
      return JSON.stringify([dataOwnerId, ownerGeneration, deps.realm(), deps.device()]);
    },
    open: async stopLink => activation.open({ ...deps.owner(), stopLink }),
    build: deps.build,
    retire: activation.retire,
    close: activation.close,
    onReleased(listener) {
      const offs = [deps.onWritable(listener), onAppSessionStable(listener)];
      return () => { for (const off of offs) off(); };
    },
    warn: (message, error) => { log.warn(message, { error: error instanceof Error ? error.message : String(error) }); },
  });
}

export type HostProviderShareStartup = ReturnType<typeof createHostProviderShareStartup>;
