import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { PROVIDER_SHARE_IPC } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { saveProviderShareRoster, type ProviderShareRosterFiles } from './providerShareRosterSaveCore.js';

export const PROVIDER_SHARE_HOST_PROXY_NOTES = {
  wiring: 'B14b 第 6 项：由 providerShareCutover 在 bootstrap 构造一次，不注册通道；registerHostIpcProxies 的 invoke 回调最前面按 isProviderShareHostProxyChannel 分流，把同一 entry 的 ipcProxy.invoke 作为 call 交给这里。Host 合同未声明两条分享通道时，通用代理不会把它们交到这里。',
  boundary: '真实代理边界在 registerHostIpcProxies：handle 先按 entry.sender 做可信窗口准入并给出随窗口销毁、跳转而中止的 document，再进 bootstrap 的 invoke 回调；通用代理的属主头、文档注销与重连不改。',
  command: 'provider-share:command 参数和回包原样转发一次。调用 Host 前取属主戳，回包成功、窗口文档未中止且有属主时对同一命令只调一次 issuedLink，由窗口分派核 create-link、链接格式、属主未变与到期；换人、过期、取消、失败都不登记剪贴板。',
  roster: 'provider-share:export-roster 保持渲染端 (providerId, owner) 到 void：先核可信窗口、参数、属主戳与当前一致和所属窗口，再交 saveProviderShareRoster；读口以同样参数调 Host 名单读取，每次 await 后重核窗口文档、可信窗口与属主，取消、换人、名单变化都不替换目标文件。',
  host: 'Host 名单读取口由 H3 以同名通道登记，参数沿用渲染端 (providerId, owner)，回 #23928 的 ProviderShareRosterSnapshot；登记前这里不可达。',
} as const;

export interface ProviderShareHostProxyDocument {
  readonly signal: AbortSignal;
}

export type ProviderShareHostCall = (args: readonly unknown[]) => Promise<unknown>;

export interface ProviderShareHostProxyPorts<E, W> {
  assertTrusted(event: E): void;
  currentOwner(): HostIpcOwnerStamp | null;
  issuedLink(command: unknown, result: unknown, owner: HostIpcOwnerStamp): boolean;
  window(event: E): W | null;
  pickFile(window: W, defaultName: string): Promise<string | null>;
  now(): number;
  files?: ProviderShareRosterFiles;
  tempName?(): string;
}

const PROXIED_CHANNELS: ReadonlySet<string> = new Set([PROVIDER_SHARE_IPC.COMMAND, PROVIDER_SHARE_IPC.EXPORT_ROSTER]);

export function isProviderShareHostProxyChannel(channel: string): boolean {
  return PROXIED_CHANNELS.has(channel);
}

function snapshotOwner(owner: HostIpcOwnerStamp | null): HostIpcOwnerStamp | null {
  return owner?.dataOwnerId ? { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration } : null;
}

export function createProviderShareHostProxy<E, W>(ports: ProviderShareHostProxyPorts<E, W>) {
  const sameOwner = (stamp: HostIpcOwnerStamp): boolean => {
    const current = ports.currentOwner();
    return Boolean(current?.dataOwnerId) && matchesHostIpcOwnerStamp(stamp, current!);
  };

  async function command(event: E, args: readonly unknown[], document: ProviderShareHostProxyDocument, call: ProviderShareHostCall) {
    ports.assertTrusted(event);
    const owner = snapshotOwner(ports.currentOwner());
    const result = await call(args);
    if (owner && !document.signal.aborted) ports.issuedLink(args[0], result, owner);
    return result;
  }

  async function exportRoster(event: E, args: readonly unknown[], document: ProviderShareHostProxyDocument, call: ProviderShareHostCall) {
    ports.assertTrusted(event);
    const [rawProviderId, rawOwner] = args;
    if (typeof rawProviderId !== 'string' || !rawProviderId.trim() || rawProviderId.length > 256 || !isDataOwnerPushStamp(rawOwner)) {
      throwIpcError('INVALID_PARAMS', 'Invalid roster export request');
    }
    const owner: HostIpcOwnerStamp = { dataOwnerId: rawOwner.dataOwnerId, ownerGeneration: rawOwner.ownerGeneration };
    const assertOwner = () => {
      if (!sameOwner(owner)) throwIpcError('PRECONDITION_FAILED', 'The account changed');
    };
    assertOwner();
    const win = ports.window(event);
    if (!win) throwIpcError('PERMISSION_DENIED', 'No window for roster export');
    await saveProviderShareRoster(rawProviderId, {
      assertCaller() {
        document.signal.throwIfAborted();
        ports.assertTrusted(event);
        assertOwner();
      },
      read: providerId => call([providerId, { ...owner }]),
      pickFile: defaultName => ports.pickFile(win, defaultName),
      now: () => ports.now(),
      ...(ports.files ? { files: ports.files } : {}),
      ...(ports.tempName ? { tempName: ports.tempName } : {}),
    });
  }

  return {
    invoke(event: E, channel: string, args: readonly unknown[], document: ProviderShareHostProxyDocument, call: ProviderShareHostCall) {
      if (channel === PROVIDER_SHARE_IPC.COMMAND) return command(event, args, document, call);
      if (channel === PROVIDER_SHARE_IPC.EXPORT_ROSTER) return exportRoster(event, args, document, call);
      return call(args);
    },
  };
}

export type ProviderShareHostProxy = ReturnType<typeof createProviderShareHostProxy>;
