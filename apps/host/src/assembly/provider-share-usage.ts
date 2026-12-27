import { createProviderShareUsageStore } from '../../../desktop/src/main/device-link/providerShareUsageStore.js';
import type { ShareMemberEffects } from '../agent/wave4/providerShareMembershipCore.js';
import { createShareUsageLedger, type ShareUsageLedgerWriter } from '../agent/wave4/providerShareUsageLedgerCore.js';

export const HOST_SHARE_USAGE_NOTES = {
  dormant: '本文件只提供工厂，不注册通道、不启动分享生命周期、不新增计时器；第 7b 切换包按证据目录的合装步骤接入。',
  epoch: 'epoch 传 lifecycle 的作用域键（含 hold 代次），没有在用作用域时返回 null；它一变，用量实例就作废并在下一笔事务里重新恢复。',
  writer: 'writer 传分享写闸工厂的同一个实例（含 usageFile），不另建写闸；本文件只依赖最窄的事务端口。',
  ports: 'membership 给成员结清（createShareMembership／lifecycle）的 effects.withWriter 与 openUsage，journal 给直接执行日志的 withWriter 与 openUsage，views 给属主视图和 insights 的 usageStore；三者共用同一个用量实例和同一把写闸。',
} as const;

export function createHostShareUsageLedger(input: {
  writer: ShareUsageLedgerWriter & { readonly usageFile: string };
  epoch(): string | null;
}) {
  const ledger = createShareUsageLedger({
    writer: input.writer,
    file: input.writer.usageFile,
    epoch: input.epoch,
    open: (file, transactionCheck) => createProviderShareUsageStore(file, { transactionCheck }),
  });
  return {
    ...ledger,
    membership: (effects: Omit<ShareMemberEffects, 'withWriter'>) => ({
      effects: { ...effects, withWriter: ledger.withWriter } satisfies ShareMemberEffects,
      openUsage: ledger.openUsage,
    }),
    journal: { withWriter: ledger.withWriter, openUsage: ledger.openUsage },
    views: { usageStore: ledger.reader },
  };
}

export type HostShareUsageLedger = ReturnType<typeof createHostShareUsageLedger>;
