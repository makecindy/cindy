import { AsyncLocalStorage } from 'node:async_hooks';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ShareUsageLedgerWriter, ShareUsageReceipt, ShareUsageTransaction } from './providerShareUsageLedgerCore.js';

export const PROVIDER_SHARE_PARTY_GRANT_NOTES = {
  narrow: '账号级许可只发给写当前账号 O/provider-usage-by-party.json 的内部入口（本人与本机分组归因、本账号设备遥控本机的用量，以及经同账号分组入站核验的报量）：入口不接受调用方自选授权，传入的路径必须等于授权自己算出的当前账号 party 文件，否则拒绝；其他文件、通用 capture、分享和替分享来宾转发的中继用量一律仍走分享授权。',
  same: '写闸、文件队列、换代、交接、profile 准入和回执都还是 B2 同一个写闸；account 是同一份 B2 授权代码的第二个实例，只把分享作用域换成账号作用域（账号作用域键 + party 文件），租约、属主戳、调用方、策略代次、hold、hold 代次和登录边界照旧逐项核对，hold 期间不发新许可。',
  single: '入口在同步调用写闸 transact 时放一枚一次性令牌，写闸同步 capture 时取走；令牌用过后同一异步上下文里再开的事务（例如嵌套写别的文件）拿到的仍是分享授权，不会扩大。',
  revoke: 'invalidate 与 close 同时作用于分享和账号两份授权；合装时把本对象的 authority 作为 B2 写闸工厂的授权，并用它代替分享授权的 invalidate／close。',
} as const;

export interface SharePartyWriteGrant {
  readonly owner: string;
  check(): void;
  receipt(): void;
}

export interface SharePartyAuthority {
  readonly receiptScoped: boolean;
  capture(caller?: () => void): SharePartyWriteGrant;
  invalidate(): void;
  close(): void;
}

export interface SharePartyAuthoritySources {
  lease(): { readonly profile: string; assertCurrent(): void; assertDeliveryCurrent?(): void } | null;
  leaseProfile(): string;
  ownerStamp(): HostIpcOwnerStamp;
  shareScope(): string | null;
  holdGeneration(): number;
  policyGeneration(): number;
  isAuthenticated(): boolean;
  isBoundaryPending(): boolean;
  isProfileHeld(): boolean;
  deliveryScope?(): string | null;
}

export interface SharePartyGrantSources {
  share: SharePartyAuthority;
  account: SharePartyAuthority;
  partyFile(): string | null;
}

export interface SharePartyWrites {
  transact<T>(file: string, work: (tx: ShareUsageTransaction<T>) => Promise<T>): Promise<ShareUsageReceipt<T>>;
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

export function createSharePartyGrant(sources: SharePartyGrantSources) {
  if (sources.share.receiptScoped !== true || sources.account.receiptScoped !== true) {
    throwIpcError('PRECONDITION_FAILED', 'Provider share writer needs a hold-independent delivery scope');
  }
  const entry = new AsyncLocalStorage<{ used: boolean }>();
  const authority = {
    receiptScoped: true as const,
    capture(caller?: () => void): SharePartyWriteGrant {
      const token = entry.getStore();
      if (!token || token.used) return sources.share.capture(caller);
      token.used = true;
      return sources.account.capture(caller);
    },
    invalidate() {
      sources.share.invalidate();
      sources.account.invalidate();
    },
    close() {
      sources.share.close();
      sources.account.close();
    },
  };

  function writes(writer: Pick<ShareUsageLedgerWriter, 'transact'>): SharePartyWrites {
    return {
      async transact(file, work) {
        if (!file || file !== sources.partyFile()) changed();
        return entry.run({ used: false }, () => writer.transact(file, work));
      },
    };
  }

  return { authority, writes };
}

export type SharePartyGrant = ReturnType<typeof createSharePartyGrant>;
