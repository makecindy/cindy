/**
 * 任务此刻归哪个组(模型列表用)：只读组绑定与任务记录，把任务记录里 Agent 的位置换成组里的键再与绑定比对。
 * 桌面供应商组服务与 Node Host 共用这一份；不引入 Electron，也不写任何资料。
 */
import { eq } from 'drizzle-orm';
import type { AgentKind } from '@cindy/maker-core';
import type { DbClient } from '../localDb/client/DbClient.js';
import { sessions } from '../localDb/schema.js';
import { dbToMakerAgentKind } from '../../shared/agentKindConversion.js';
import { isPluginEngineKind } from '../../shared/pluginEngines.js';
import {
  providerGroupLocalAccountKey,
  providerGroupMemberKey,
  type ProviderGroupSessionGroup,
} from '../../shared/providerGroup.js';
import { isProviderShareAgentDeviceId } from '../../shared/providerShare.js';

export interface ProviderGroupSessionRow {
  agentKind: AgentKind;
  model: string | null;
  providerId: string | null;
  agentDeviceId: string | null;
  remoteHostId: string | null;
  sdkSessionId: string | null;
}

/** 纳入老任务时问组所在电脑的上限：读不到就照常启动 / 交回原有处理，出错时再补。 */
export const PROVIDER_GROUP_ADOPT_TIMEOUT_MS = 3_000;

/**
 * 等 `promise` 最多 `ms`：超时或失败返回 undefined(= 读不到)。不能用 null：组设置读到了「没有这个组」就是 null，
 * 组所在电脑慢一点不能被当成组已删除、把任务移出组。
 */
export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise.catch(() => undefined),
    new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** 任务记录里只有模型、没记供应商时，按模型推出实际用的供应商；给 agentDeviceId 时问那台电脑。 */
export interface ProviderGroupMemberLocator {
  resolveImplicitProvider(agentKind: AgentKind, model: string, agentDeviceId?: string): Promise<string | null>;
  localDeviceId?(): string | null;
}

/** 本机的组：任务记录 → 组里的键。 */
export async function localGroupMemberKey(
  locator: ProviderGroupMemberLocator,
  groupProviderId: string,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.agentDeviceId) {
    return row.providerId ? providerGroupMemberKey(row.agentDeviceId, row.providerId) : null;
  }
  const provider = row.providerId
    ?? (row.model ? await locator.resolveImplicitProvider(row.agentKind, row.model) : null);
  if (!provider) return null;
  return provider === groupProviderId ? providerGroupMemberKey(null, provider) : providerGroupLocalAccountKey(provider);
}

/** 跑在另一台电脑上的任务实际用的供应商(那台电脑的供应商 id)；问不到返回 null。 */
export async function remoteGroupProviderId(
  locator: ProviderGroupMemberLocator,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.providerId) return row.providerId;
  if (!row.model || !row.agentDeviceId || row.remoteHostId || isProviderShareAgentDeviceId(row.agentDeviceId)) return null;
  return await withTimeout(
    locator.resolveImplicitProvider(row.agentKind, row.model, row.agentDeviceId), PROVIDER_GROUP_ADOPT_TIMEOUT_MS,
  ).catch(() => null) ?? null;
}

/** 另一台电脑上的组：本机坐标 → 组所在电脑坐标。 */
export async function remoteGroupMemberKey(
  locator: ProviderGroupMemberLocator,
  ownerDeviceId: string,
  groupProviderId: string,
  row: ProviderGroupSessionRow,
): Promise<string | null> {
  if (row.agentDeviceId === ownerDeviceId) {
    return await remoteGroupProviderId(locator, row) === groupProviderId ? providerGroupMemberKey(null, groupProviderId) : null;
  }
  if (row.agentDeviceId) {
    return row.providerId ? providerGroupMemberKey(row.agentDeviceId, row.providerId) : null;
  }
  const me = locator.localDeviceId?.() ?? null;
  if (!me) return null;
  const provider = row.providerId
    ?? (row.model ? await locator.resolveImplicitProvider(row.agentKind, row.model) : null);
  return provider ? providerGroupMemberKey(me, provider) : null;
}

export interface ProviderGroupSessionGroupPorts {
  readBinding(sessionId: string): { providerId: string; memberKey: string; groupDeviceId?: string | null } | null;
  readSessionRow(sessionId: string): Promise<ProviderGroupSessionRow | null>;
  /** 组所在电脑的键怎么算；本机不认识那台电脑上的组时返回 null，按没归组处理。 */
  sourceFor(groupDeviceId: string | null | undefined):
    { memberKeyOf(groupProviderId: string, row: ProviderGroupSessionRow): Promise<string | null> } | null;
}

/** 绑定仍对得上任务记录里的实际位置才算归组(用户手动挪走的任务不算)；SSH 远端任务不归组。 */
export async function readProviderGroupSessionGroup(
  ports: ProviderGroupSessionGroupPorts,
  sessionId: string,
): Promise<ProviderGroupSessionGroup> {
  const binding = ports.readBinding(sessionId);
  if (!binding) return null;
  const source = ports.sourceFor(binding.groupDeviceId);
  const row = source ? await ports.readSessionRow(sessionId) : null;
  if (!source || !row) return null;
  const located = row.remoteHostId ? null : await source.memberKeyOf(binding.providerId, row);
  return located === binding.memberKey
    ? { groupDeviceId: binding.groupDeviceId ?? null, providerId: binding.providerId }
    : null;
}

/** 供应商组看的任务记录；审查任务跟随源任务、插件引擎任务不归内置供应商组管，都按不归组处理。 */
export async function readProviderGroupSessionRow(
  db: DbClient['drizzle'],
  sessionId: string,
): Promise<ProviderGroupSessionRow | null> {
  const [row] = await db
    .select({
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      remoteHostId: sessions.remoteHostId,
      sdkSessionId: sessions.sdkSessionId,
      source: sessions.source,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  // 审查任务的设置固定跟随源任务，不归供应商组分配；插件引擎任务不归内置供应商组管理。协同的 Lead 与 Worker 与普通任务一样归组(2026-10-10)。
  if (!row || row.source === 'review' || isPluginEngineKind(row.agentKind)) return null;
  return {
    agentKind: dbToMakerAgentKind(row.agentKind),
    model: row.model ?? null,
    providerId: row.providerId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
    remoteHostId: row.remoteHostId ?? null,
    sdkSessionId: row.sdkSessionId ?? null,
  };
}

/**
 * 每次读取时才取数据库的任务记录读取器(桌面 register.ts 装配用)。取库同步抛错(切号、卸载数据库时
 * 「DbClient not ready」)也变成 rejected Promise，调用方的 .catch(() => null) 照常按读不到回退。
 */
export function providerGroupSessionRowReader(
  getDb: () => DbClient['drizzle'],
): (sessionId: string) => Promise<ProviderGroupSessionRow | null> {
  return async (sessionId) => readProviderGroupSessionRow(getDb(), sessionId);
}
