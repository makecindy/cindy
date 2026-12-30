import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { createGroupAccountAllocation } from '../agent/wave4/providerGroup/accountAllocationCore.js';
import { createHostMixedAccountAllocator, createHostSubscriptionCoolingStore, type HostMixedAccountAllocatorDeps } from './mixed-account-allocator.js';

export const HOST_PROVIDER_GROUP_ACCOUNT_ALLOCATION_NOTES = {
  role: '分组执行的账号分配适配（§11 第 6、8、16 条账号侧）：把 D3 混合池分配器 createHostMixedAccountAllocator 接到属主装配已有的三个注入口，不改属主、执行枢纽和运行时。acquireAccount 交给 executionPrerequisites.acquireAccount，allocator 与 memoryCooling 交给 pool 输入，accountFacts 包住属主池用的事实来源工厂。',
  facts: '账号事实只用属主池那一份：属主装配建池时调 accountFacts 工厂，这里收下工厂返回的实例原样交回，pool.accountFacts 就是分配器读的那一个，TTL 缓存、拒绝记录和 onAccountChange 只有一套。',
  generation: '同一属主只建一个分配器，按 bundle 打开时现取 acquire：hold、属主作用域不变的边界和 bundle 重开都沿用同一个分配器，账号代次（换号、quota-reset 的 cleared）、进程内冷却和并发占用不丢；属主作用域一变（换号登录、登出后重新登录都会让代次加一）才关旧建新，旧分配器本来也会拒绝新作用域。冷却落在桌面同一个 subscription-account-cooling.json，epoch 直接取属主池调事实来源工厂时给的 holdGeneration，与池子的 hold 代次同源，接线时不用另传。',
  owner: '属主边界未定或已登出时不给分配器（与 pool 的 owner 判定一致）：acquireAccount 返回 null，这个 bundle 没有执行核心，失败即拒绝。',
  bundle: '供给变化都落在 bundle 身份里：事实来源在属主装配建池时就收下，早于运行时能打开任何 bundle；属主、hold 代次、登出与边界本来就在 hostRuntimeCore 的身份里，变了就重开并重读 acquireAccount。所以不需要另并 inputs.generation，也不用调 sync。',
  changed: '占用变化的通知在每个分配器建成时现取一次 changes()，由它记下当时的属主戳；属主一变旧分配器的迟到通知就不发。凭据失败时分配器用这一轮开始时从事实来源记下的凭据指纹和建成时的属主调 rejectCredential，只作废这一个账号的这一枚令牌；登录文件里若已换成新令牌，下一次读取就认新令牌，不必等缓存过期。',
  close: '分配器在三种时候关：换属主后第一次取用时关旧的；属主关闭时 pool.close() 关事实来源，先关分配器（退订 onAccountChange、停掉待写冷却）再关事实来源，这时运行时已先关完 bundle；适配器自己 close() 后不再收事实来源。关掉后旧租约一律拒绝派发和记冷却。',
  clearing: '关闭时已排队、还没写进文件的清除会写完，否则重启后旧冷却会从文件里回来；排队的新冷却不写。close() 返回的承诺等所有退役的分配器写完才结束，属主关闭会等它。没有写权、属主已变或占用代次已变时一个字节都不写，也不等；等跨进程锁或异步写盘最多 5 秒，之后回来的写入同样作废。真正落盘的那一步是同步的，磁盘整个挂死时计时器也走不动，这和其他设置文件一样。写不完的那次清除就留在文件里，旧冷却最长到原到期时间。接线时属主关闭要排在放掉写权之前，否则清除会被跳过。',
  early: '读账号或作废账号之前先确保分配器已建好并在听：登录核实、额度重置或换号发生在第一次取用之前，或刚换完 Cindy 账号时，也能清掉文件里的旧冷却。',
} as const;

export interface HostProviderGroupAccountAllocationDeps extends Omit<HostMixedAccountAllocatorDeps, 'facts' | 'coolingStore' | 'changed'> {
  changes?(): (providerId: string) => void;
}

export function hostProviderGroupAllocationOwner(): string | null {
  return isAppSessionBoundaryPending() || getActiveAppSession().mode === 'signed-out' ? null : activeOwnerScopeKey();
}

export function createHostProviderGroupAccountAllocation({ changes, ...ports }: HostProviderGroupAccountAllocationDeps) {
  return createGroupAccountAllocation({
    owner: hostProviderGroupAllocationOwner,
    create: (facts, owner) => {
      const changed = changes?.();
      return createHostMixedAccountAllocator({
        ...ports, facts, coolingStore: createHostSubscriptionCoolingStore(() => owner.holdGeneration()), ...(changed ? { changed } : {}),
      });
    },
  });
}
