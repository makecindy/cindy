import { AsyncLocalStorage } from 'node:async_hooks';
import { isScopedPeer, providerShareParsers, type ProviderShareRequestState } from '@cindy/device-link';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

export const PROVIDER_SHARE_GUEST_RECEIVE_NOTES = {
  scope: '7b 休眠前置：同账号另一台设备经分组远控通道发来的 receive-share（preview、accept、status）在 Host 上的来宾端口。分流器识别出 receive-share 后调用 receive(controller, raw, assertCurrent, assertDelivery)，raw 是完整原始请求；本端口不注册通道、不起计时器、不新增写者。',
  chain: '每次调用经来宾本地工厂的 receive(controller) 取端口，再按次钉住一份授权（与本机来宾命令同一条 pinShareLocal、同一份统一写权）；accept 和会写保险库的 preview 走一次性 commit，经既有保险库写者和 hold 代次核对落盘，不另开写口。',
  perCall: '每次调用一份独立的合成请求文档（receive:序号，记下调用开始时的属主），调用结束即中止；本次的检查依次是调用方检查（分流器传入的 assertCurrent）、属主未换、文档未结束、本次钉住的授权，准备、提交和回包前都核。上一条调用的文档、授权和检查不会留给下一条。',
  peer: '控制端必须是非空、非受限对端（分享或共享任务的对端拒绝）；远控开启、控制端未撤销和链路代次由分流器的 assertCurrent 负责，本端口不放宽。',
  state: '远端邀请状态按来宾会话保存在来宾本地工厂里，同一控制端跨调用可查、不同控制端互相看不到；过期、上限 64 和结清后的状态与桌面 receiveRemote 一致。',
  reply: '回包与桌面 receiveRemote 同形；入口检查失败按原错误拒绝，接收过程中的失败按桌面裁剪为 member、self、invalid 或 SHARE_UNAVAILABLE。仅 accept 已获有效服务端回执且传入交付检查时，单独的 hold 变化允许交付。属主、写者代次或控制授权变化仍拒绝，不重发。',
} as const;

type Check = () => void;

export type ShareGuestReceivePrepared = { result: unknown } | { commit(check: Check): Promise<unknown> };

export interface ShareGuestReceiveLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<ShareGuestReceivePrepared>;
}

export type ShareGuestReceiveLocal = (registration: DocumentRegistration, action: string) => ShareGuestReceiveLocalPort | undefined;

export interface ShareGuestReceivePort {
  receive(controller: string, raw: unknown, assertCurrent: Check, assertDelivery?: Check): Promise<unknown>;
}

export interface ShareGuestReceiveSources {
  local(controller: string): ShareGuestReceiveLocal;
  receipts?: ReturnType<typeof createGuestAcceptReceipts>;
  captureReceipt?(): () => boolean;
  ownerStamp(): HostIpcOwnerStamp | null;
}

export function createGuestAcceptReceipts() {
  type RecordResult = (state: ProviderShareRequestState) => void;
  const calls = new AsyncLocalStorage<{ record?: RecordResult }>();
  return {
    async run(record: RecordResult, send: () => Promise<unknown>) {
      const scope: { record?: RecordResult } = { record };
      try { return await calls.run(scope, send); }
      finally { delete scope.record; }
    },
    observe<T>(path: string, method: string | undefined, response: Promise<T>): Promise<T> {
      const scope = calls.getStore();
      const cross = path === '/api/device-link/provider-shares/x/requests';
      if (!scope?.record || method !== 'POST' || (!cross && path !== '/api/device-link/provider-shares/requests')) return response;
      return response.then(value => {
        if (cross) providerShareParsers.secret((value as { requestToken?: unknown })?.requestToken);
        const state = providerShareParsers.requestState(value);
        if (!scope.record) retired();
        scope.record(state);
        return value;
      });
    },
  };
}

function denied(): never {
  throwIpcError('PERMISSION_DENIED', 'Provider shares can only be received for your own computers');
}

function retired(): never {
  throwIpcError('PRECONDITION_FAILED', 'Share request finished');
}

function isReceiveShare(raw: unknown): raw is Readonly<Record<string, unknown>> {
  return !!raw && typeof raw === 'object' && !Array.isArray(raw) && (raw as { action?: unknown }).action === 'receive-share';
}

export function createShareGuestReceive(sources: ShareGuestReceiveSources): ShareGuestReceivePort {
  const connection = Symbol('share-guest-receive');
  let sequence = 0;

  async function receive(controller: string, raw: unknown, assertCurrent: Check, assertDelivery?: Check): Promise<unknown> {
    if (typeof controller !== 'string' || !controller || isScopedPeer(controller)) denied();
    if (!isReceiveShare(raw)) throwIpcError('INVALID_PARAMS', 'Invalid share request');
    assertCurrent();
    const stamp = sources.ownerStamp();
    if (!stamp?.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
    const owner: HostIpcOwnerStamp = { dataOwnerId: stamp.dataOwnerId, ownerGeneration: stamp.ownerGeneration };
    const finished = new AbortController();
    const registration: DocumentRegistration = { connection, document: `receive:${++sequence}`, owner, signal: finished.signal };
    const current = (verify = assertCurrent) => {
      if (finished.signal.aborted) retired();
      verify();
      const latest = sources.ownerStamp();
      if (!latest || !matchesHostIpcOwnerStamp(latest, owner)) throwIpcError('OWNER_CHANGED', 'Active account changed');
    };
    try {
      const heldReceipt = raw.operation === 'accept' && assertDelivery ? sources.captureReceipt?.() : undefined;
      let accepted: ProviderShareRequestState | undefined;
      const record = heldReceipt && assertDelivery ? (state: ProviderShareRequestState) => {
        current(assertDelivery);
        accepted = state;
      } : undefined;
      const port = sources.local(controller)(registration, 'receive-share')
        ?? throwIpcError('UNSUPPORTED_CAPABILITY', 'Provider shares cannot be received on this computer yet');
      const check = () => {
        current();
        port.assertCurrent();
      };
      check();
      const scope: RequestDocumentScope = { registration, signal: finished.signal, assertCurrent: check };
      const prepared = await port.prepare(raw, scope);
      try {
        const result = 'result' in prepared ? prepared.result
          : record && sources.receipts ? await sources.receipts.run(record, () => prepared.commit(check))
          : await prepared.commit(check);
        check();
        return result;
      } catch (error) {
        if (!accepted || !assertDelivery || !heldReceipt?.()) throw error;
        current(assertDelivery);
        const { status, requestId, pairingCode, expiresAt } = accepted;
        return status === 'pending' ? { status, pairingCode, requestId, expiresAt } : { status };
      }
    } finally {
      finished.abort();
    }
  }

  return { receive };
}
