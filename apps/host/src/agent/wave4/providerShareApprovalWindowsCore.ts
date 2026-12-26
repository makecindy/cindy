import {
  PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS, type ProviderShareApprovalWatch, type ProviderShareApprovalWindows,
} from '../../../../desktop/src/main/device-link/providerShareApprovalWindows.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ShareGateReceipt, ShareGateView, ShareGateWriter } from './providerShareOwnerGateCore.js';

export const PROVIDER_SHARE_APPROVAL_WINDOWS_NOTES = {
  single: '属主机上 provider-share-approval-windows.json 的唯一写者：本机建链清该模型的 quietUntil、远控入站建链给新链接设 quietLinks、出站远端建链登记 watches，三者都经同一个写闸实例 transact(属主作用域下的同一文件)，按文件排队，读改写在桌面 store 的跨进程锁里完成，并发的几笔改动都保留。',
  format: '读写复用桌面 providerShareApprovalWindows 的 store 与 normalize，文件格式不变，B5 事件读同一份文件：有 linkId 的请求只看 quietLinks，没有 linkId 的才看 quietUntil。',
  configure: '桌面 store 是模块单例。本服务在构造时调用一次 configure（属主作用域路径和作用域键），合装须保证它是唯一的配置者：远端管理出站在构造时也会配置同一个单例，改由 watch() 承接后不应再配置；改道之前两者必须指向同一个属主作用域文件。写入时若单例已被清空则拒绝，不会静默跳过。',
  committed: '只在 store 的原子写完成之后才标记已提交：调用方检查和 tx.check 都在锁内、写入之前核对，写完之后 store 的那次尾核不再拦截，之后失权或 hold 时仍返回已提交回执，由 reply() 决定能否送达。写入前的检查失败原样抛出该检查自己的错误，不被 store 改写成保存失败。',
  watch: 'watch(entry, { beforeCommit, delivery }, view?) 与出站远端管理现有的写法同形：beforeCommit 在写入前（锁内）核对，写完先按回执 reply() 再核 delivery。出站请求没有分享文档视图时不传 view，写权取自同一份分享授权，分享运行时不在时拒绝。',
} as const;

type Check = () => void;

export interface ShareApprovalWindowsStore {
  configure(options: { filePath(): string; scopeKey(): string } | null): void;
  read(): ProviderShareApprovalWindows | null;
  update(update: (current: ProviderShareApprovalWindows) => ProviderShareApprovalWindows, assertCurrent: Check): Promise<void>;
}

export interface ShareApprovalWindowsSources {
  writer: Pick<ShareGateWriter, 'transact'>;
  store: ShareApprovalWindowsStore;
  file(): string;
  scopeKey(): string;
  now?(): number;
}

const LINK_ID = /^[a-f0-9]{64}$/;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share approval windows are unavailable on this computer');
}

export function createShareApprovalWindows(sources: ShareApprovalWindowsSources) {
  const now = sources.now ?? Date.now;
  sources.store.configure({ filePath: () => sources.file(), scopeKey: () => sources.scopeKey() });

  function write(change: (current: ProviderShareApprovalWindows) => ProviderShareApprovalWindows, check: Check, view?: ShareGateView) {
    return sources.writer.transact<true>(sources.file(), async tx => {
      let written = false;
      let refused: { error: unknown } | undefined;
      const guard = () => {
        if (written) return;
        try {
          check();
          tx.check();
        } catch (error) {
          refused ??= { error };
          throw error;
        }
      };
      try {
        await sources.store.update(current => {
          const next = change(current);
          written = true;
          return next;
        }, guard);
      } catch (error) {
        if (refused) throw refused.error;
        throw error;
      }
      if (!written) unavailable();
      tx.committed(true);
      return true;
    }, view ? { view } : {});
  }

  return {
    read: (): ProviderShareApprovalWindows | null => sources.store.read(),
    quietLink(providerId: string, linkId: string, check: Check, view?: ShareGateView): Promise<ShareGateReceipt<true>> {
      if (!providerId || !LINK_ID.test(linkId)) throwIpcError('INVALID_PARAMS', 'Invalid provider share link');
      const until = now() + PROVIDER_SHARE_REMOTE_LINK_WINDOW_MS;
      return write(value => ({
        ...value,
        quietLinks: [...(value.quietLinks ?? []).filter(item => item.providerId !== providerId || item.linkId !== linkId), { providerId, linkId, until }],
      }), check, view);
    },
    clearQuiet(providerId: string, check: Check, view?: ShareGateView): Promise<ShareGateReceipt<true>> {
      return write(value => {
        const quietUntil = { ...value.quietUntil };
        delete quietUntil[providerId];
        return { ...value, quietUntil };
      }, check, view);
    },
    async watch(entry: ProviderShareApprovalWatch, checks: { beforeCommit(): void; delivery(): void }, view?: ShareGateView): Promise<void> {
      const { hostDeviceId, providerId, linkId, until } = entry;
      const receipt = await write(value => ({
        ...value,
        watches: [...value.watches.filter(watch => watch.hostDeviceId !== hostDeviceId || watch.providerId !== providerId || watch.linkId !== linkId),
          { hostDeviceId, providerId, ...(linkId ? { linkId } : {}), until }],
      }), () => checks.beforeCommit(), view);
      receipt.reply();
      checks.delivery();
    },
  };
}

export type ShareApprovalWindowsService = ReturnType<typeof createShareApprovalWindows>;
