import { isScopedPeer, type ProviderShareOwned } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { parseProviderShareOwnerWriteCommand } from '../../../../desktop/src/main/device-link/providerShareOwnerWriteCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareLinkCreated, ProviderShareOwnerState } from '../../../../desktop/src/shared/providerShare.js';
import type { ProviderManagementReply, ProviderShareManagementCommand } from '../../../../desktop/src/shared/providerManagement.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { PROVIDER_SHARE_GATED_ACTIONS, type ShareGateLocal, type ShareGateReceipt } from './providerShareOwnerGateCore.js';

export const PROVIDER_SHARE_INBOUND_MANAGE_NOTES = {
  scope: '7b B10 休眠前置：同账号另一台设备经分组远控通道发来的 manage-share 入站处理。只认 manage-share；manage-group、receive-share 等其他请求返回 undefined，交给分组入站（另一单）处理。',
  allowed: '允许的属主动作与桌面 parseProviderManagementRequest 的清单逐项一致（类型上与 ProviderShareManagementCommand 互相穷尽），来宾动作和本机专属动作一律 PERMISSION_DENIED。',
  peer: '对端必须不是分享或共享任务的受限对端、远控已开启、控制者未被撤销，且设备链路关闭代次不变；这些在入口、提交前的每次核对和回包前都核，不放宽身份或写权。',
  sameChain: '所有动作经与本机窗口同一条本地端口链（同一份钉住的授权、同一个写闸实例和同一份免打扰窗口服务）执行，本机会拒绝的请求入站同样被拒绝；每个入站请求用一份独立的合成请求文档和写闸视图，请求结束即释放，与本机窗口的视图互不影响。',
  roster: 'approve、reject、set-member 先确认属主运行中、刷新一次并要求完整名单里仍有目标（请求或成员），之后每次提交前核对都按最新完整名单再确认一次；名单不完整报 DEVICE_LINK_NOT_CONNECTED，目标不在报 NOT_FOUND，都在任何服务器写之前。',
  createLink: '入站建链不清本机免打扰；服务器回包没有 linkId 时报 UNSUPPORTED_CAPABILITY，否则只给这条链接写 quietLinks（同一写闸，模型 id 用与建链同一个解析规范化后的值，B5 才能按同一 id 匹配），与桌面入站一致：这是服务器已建链后的收尾，只核同一属主和分享授权，不核对端是否还连着，对端这时断开也照常设好，再由回包前的核对报错。桌面在属主机上登记剪贴板文本，Host 没有剪贴板，不登记。',
  owned: 'owned 的回包裁剪为 { ready, shares, includeUsage? }，不带免打扰和远端 watch 明细。',
  reply: '返回 { result, respondedAt }。写入已提交后才按同一属主发一次 changed(owner, action)（与本机目录提交后的 changed 同形），提交失败不发；已提交的结果送不出去时报错，不重做。',
} as const;

type Check = () => void;
type ManageShareAction = ProviderShareManagementCommand['action'];

const MANAGE_SHARE_ACTIONS: ReadonlySet<string> = new Set(Object.keys({
  owned: true, 'shared-provider-ids': true, 'own-usage': true, 'usage-history': true, 'create-link': true, 'revoke-link': true,
  approve: true, reject: true, 'set-member': true, 'set-member-note': true, 'reshare-decide': true, 'get-run-limits': true,
  'set-run-limits': true, 'reset-run-limits': true, 'get-visibility': true, 'set-visibility': true, 'quota-account': true,
  'get-model-access': true, 'set-model-access': true, 'get-member-token-limit': true, 'set-member-token-limit': true,
  'get-owner-token-limit': true, 'set-owner-token-limit': true, 'get-fast-policy': true, 'set-fast-policy': true,
} satisfies Record<ManageShareAction, true>));

export interface ShareInboundPeers {
  remoteControlEnabled(): boolean;
  controllerAllowed(deviceId: string): boolean;
  linkEpoch(deviceId: string): number;
}

export interface ShareInboundOwner {
  running(): boolean;
  refresh(reason: string): Promise<void>;
  complete(): readonly ProviderShareOwned[] | null;
}

export interface ShareInboundManageSources {
  gate: { inbound(registration: DocumentRegistration): unknown };
  local: ShareGateLocal;
  windows: { quietLink(providerId: string, linkId: string, check: Check): Promise<ShareGateReceipt<unknown>> };
  peers: ShareInboundPeers;
  owner(): ShareInboundOwner | null;
  ownerStamp(): HostIpcOwnerStamp | null;
  changed(owner: HostIpcOwnerStamp, action: string): void;
  now?(): number;
}

function denied(message: string): never {
  throwIpcError('PERMISSION_DENIED', message);
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
}

function isManageShare(raw: unknown): raw is { action: 'manage-share'; command?: unknown } {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { action?: unknown }).action === 'manage-share';
}

function trimOwned(result: unknown): ProviderShareOwnerState {
  const { ready, shares, includeUsage } = result as ProviderShareOwnerState;
  return { ready, shares, ...(includeUsage === false ? { includeUsage } : {}) };
}

export function createShareInboundManage(sources: ShareInboundManageSources) {
  const connection = Symbol('provider-share-inbound');
  const now = sources.now ?? Date.now;
  let sequence = 0;

  function capturePeer(controller: string): Check {
    const { peers } = sources;
    if (isScopedPeer(controller)) denied('Provider management is only available to your own computers');
    const epoch = peers.linkEpoch(controller);
    const check = () => {
      if (isScopedPeer(controller) || !peers.controllerAllowed(controller)) denied('Provider management is only available to your own computers');
      if (!peers.remoteControlEnabled()) denied('Remote control is off');
      if (peers.linkEpoch(controller) !== epoch) throwIpcError('PRECONDITION_FAILED', 'ACCESS_REVOKED: remote management connection changed');
    };
    check();
    return check;
  }

  function present(command: Record<string, unknown>) {
    const shares = sources.owner()?.complete();
    if (!shares) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider share authority unavailable');
    const found = command.action === 'set-member'
      ? shares.some(share => share.members.some(member => member.memberId === command.memberId))
      : shares.some(share => share.requests.some(request => request.requestId === command.requestId));
    if (!found) throwIpcError('NOT_FOUND', 'The share request or member is no longer on this computer');
  }

  async function admitTarget(command: Record<string, unknown>, current: Check) {
    const owner = sources.owner();
    if (!owner?.running()) throwIpcError('DEVICE_LINK_NOT_CONNECTED', 'Provider sharing is not ready');
    await owner.refresh('management');
    current();
    present(command);
  }

  async function run(controller: string, raw: { command?: unknown }): Promise<ProviderManagementReply> {
    const peer = capturePeer(controller);
    const command = raw.command;
    if (!command || typeof command !== 'object' || Array.isArray(command)) throwIpcError('INVALID_PARAMS', 'Invalid provider management request');
    const fields = command as Record<string, unknown>;
    const action = fields.action;
    if (typeof action !== 'string' || !MANAGE_SHARE_ACTIONS.has(action)) denied('Only owner operations are available through management');
    const stamp = sources.ownerStamp();
    if (!stamp?.dataOwnerId) changed();
    const owner: HostIpcOwnerStamp = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    const finished = new AbortController();
    const registration: DocumentRegistration = { connection, document: `inbound:${++sequence}`, owner, signal: finished.signal };
    const sameOwner = () => {
      const latest = sources.ownerStamp();
      if (!latest || !matchesHostIpcOwnerStamp(latest, owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    };
    const current = () => {
      peer();
      sameOwner();
    };
    try {
      const gated = PROVIDER_SHARE_GATED_ACTIONS.has(action);
      if (gated) sources.gate.inbound(registration);
      const targeted = action === 'approve' || action === 'reject' || action === 'set-member';
      if (targeted) await admitTarget(fields, current);
      const port = sources.local(registration, action)
        ?? throwIpcError('UNSUPPORTED_CAPABILITY', 'This provider management action is not available on this computer');
      const beforeCommit = () => {
        current();
        port.assertCurrent();
        if (targeted) present(fields);
      };
      beforeCommit();
      const scope: RequestDocumentScope = { registration, signal: finished.signal, assertCurrent: beforeCommit };
      const prepared = await port.prepare(fields, scope);
      if ('result' in prepared) {
        beforeCommit();
        return { result: action === 'owned' ? trimOwned(prepared.result) : prepared.result, respondedAt: now() };
      }
      let result = await prepared.commit(beforeCommit);
      if (action === 'create-link') {
        const created = result as ProviderShareLinkCreated;
        if (!created?.linkId) throwIpcError('UNSUPPORTED_CAPABILITY', 'Remote share links require an update to the provider share server');
        const parsed = parseProviderShareOwnerWriteCommand(fields);
        const providerId = parsed.action === 'create-link' ? parsed.providerId : changed();
        (await sources.windows.quietLink(providerId, created.linkId, sameOwner)).reply();
        result = created;
      }
      sameOwner();
      sources.changed(owner, action);
      current();
      if (!gated) port.assertCurrent();
      return { result, respondedAt: now() };
    } finally {
      finished.abort();
    }
  }

  return {
    handle(controller: string, raw: unknown): Promise<ProviderManagementReply> | undefined {
      if (!isManageShare(raw)) return undefined;
      return run(controller, raw);
    },
  };
}

export type ShareInboundManage = ReturnType<typeof createShareInboundManage>;
