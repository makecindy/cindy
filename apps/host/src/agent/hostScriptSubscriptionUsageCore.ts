import { DeviceLinkError, type InvokeResultPayload } from '@cindy/device-link';
import type { SchedulerScriptSubscriptionUsage } from '../../../desktop/src/main/scheduler-host/script-capability-broker.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../desktop/src/shared/subscriptionAccounts.js';

export const HOST_SCRIPT_SUBSCRIPTION_USAGE_NOTES = {
  scope: '每次读取记下 owner 作用域、账号边界和 hold 代次；本机读取前后、远端发出前和回包后都复核，变了就拒绝。',
  remote: '远端只走同账号设备的只读访问：开始时按 readOnly 记下授权与断链代次，每次发出前复核并重记连接，回包后核同一授权和同一连接，旧连接的回包不交付。',
  projection: '本机和远端的账号都按订阅用量白名单重投影，未知字段丢弃，形状不对按读取失败；Host 只读存储快照，不实时刷新，套餐可能为空。',
} as const;

export interface HostScriptUsageAccess {
  (): void;
  assertDeliveryCurrent(): void;
}

export interface HostScriptUsageLink {
  captureRemoteAgentAccess(peer: string, readOnly?: boolean): HostScriptUsageAccess;
  invokeRemoteAgent(peer: string, channel: string, args: unknown[],
    options?: { beforeDispatch?: () => void; noResultCache?: boolean }): Promise<InvokeResultPayload>;
}

export interface HostScriptUsagePorts {
  ownerKey(): string | null;
  boundaryPending(): boolean;
  held(): boolean;
  holdGeneration(): number;
  selfDeviceId(): string | null;
  readLocal(providerId?: string): Promise<{ accounts: unknown[] }>;
  link(): HostScriptUsageLink | null;
}

type Row = Record<string, unknown>;

const isRow = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | null => typeof value === 'string' && value.trim() ? value : null;
const number = (value: unknown): number | null => typeof value === 'number' && Number.isFinite(value) ? value : null;
const oneOf = <T extends string>(value: unknown, allowed: readonly T[]): T | null =>
  allowed.includes(value as T) ? value as T : null;

function projectAccount(raw: unknown): Row | null {
  if (!isRow(raw)) return null;
  const providerId = text(raw.providerId), accountId = text(raw.accountId);
  const provider = oneOf(raw.provider, ['anthropic', 'openai'] as const);
  const status = oneOf(raw.status, ['connected', 'signed-out', 'unavailable'] as const);
  const usageStatus = oneOf(raw.usageStatus, ['available', 'stale', 'unavailable'] as const);
  if (!providerId || !accountId || !provider || !status || !usageStatus || !Array.isArray(raw.windows)) return null;
  const windows: Row[] = [];
  for (const window of raw.windows) {
    if (!isRow(window) || !text(window.id)) return null;
    windows.push({ id: window.id, usedPercent: number(window.usedPercent), windowMinutes: number(window.windowMinutes),
      resetsAt: number(window.resetsAt), updatedAt: number(window.updatedAt) });
  }
  const plan = isRow(raw.plan) ? raw.plan : {};
  const displayName = text(plan.displayName);
  return {
    providerId, provider, accountId, status,
    plan: { type: text(plan.type), tier: text(plan.tier), ...(displayName ? { displayName } : {}) },
    windows, updatedAt: number(raw.updatedAt), usageStatus,
  };
}

export function projectScriptSubscriptionAccounts(raw: unknown): Row[] | null {
  if (!Array.isArray(raw)) return null;
  const accounts: Row[] = [];
  for (const item of raw) {
    const account = projectAccount(item);
    if (!account) return null;
    accounts.push(account);
  }
  return accounts;
}

export function createHostScriptSubscriptionUsage(ports: HostScriptUsagePorts): SchedulerScriptSubscriptionUsage {
  return {
    captureScope() {
      const owner = ports.ownerKey(), generation = ports.holdGeneration();
      const assertCurrent = () => {
        if (!owner || ports.ownerKey() !== owner || ports.boundaryPending() || ports.held() || ports.holdGeneration() !== generation)
          throwIpcError('PRECONDITION_FAILED', 'Host account or profile changed during the usage read');
      };
      assertCurrent();
      return assertCurrent;
    },
    deviceId: () => ports.selfDeviceId() ?? '',
    async usage(providerId) {
      const accounts = projectScriptSubscriptionAccounts((await ports.readLocal(providerId)).accounts);
      if (!accounts) throw new Error('SUBSCRIPTION_USAGE_UNAVAILABLE');
      return { scope: 'local', accounts };
    },
    async remoteUsage(deviceId, channel, payload, guard) {
      if (channel !== SUBSCRIPTION_ACCOUNTS_CHANNEL) throw new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'Host scripts only support subscription usage reads');
      const link = ports.link();
      if (!link) throw new DeviceLinkError('NOT_CONNECTED', 'Host Device Link is unavailable');
      const access = link.captureRemoteAgentAccess(deviceId, true);
      const sent: { delivery?: HostScriptUsageAccess } = {};
      const sameLink = () => {
        if (ports.link() !== link) throwIpcError('PERMISSION_DENIED', 'Host Device Link changed during the usage read');
      };
      const response = await link.invokeRemoteAgent(deviceId, channel, [payload], {
        noResultCache: true,
        beforeDispatch: () => {
          guard();
          sameLink();
          access();
          sent.delivery = link.captureRemoteAgentAccess(deviceId, true);
        },
      });
      guard();
      sameLink();
      access();
      if (!sent.delivery) throwIpcError('PERMISSION_DENIED', 'Usage read was not dispatched under the captured authorization');
      sent.delivery.assertDeliveryCurrent();
      if (!response.ok) return response;
      const accounts = projectScriptSubscriptionAccounts(isRow(response.result) ? response.result.accounts : undefined);
      return { ok: true, result: accounts ? { accounts } : null };
    },
  };
}
