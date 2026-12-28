import { PROVIDER_MEDIA_FIELDS, unifiedModelKeyId, type ProviderView } from '@cindy/model-providers';
import type { ProviderShareCommand } from '../../shared/providerShare.js';
import {
  isProviderShareMemberBudget,
  type ProviderShareBudgetStatus,
  type ProviderShareMemberBudget,
  type ProviderShareMemberTokenLimit,
} from '../../shared/providerShareBudget.js';
import { pluginEngineKeyFromProviderId } from '../../shared/pluginEngines.js';
import {
  DEFAULT_SHARE_RESERVE_ACTION,
  DEFAULT_SHARE_RESERVE_PERCENT,
  isRemoteModelSelection,
  isShareReservePercent,
  type RemoteModelAccessView,
  type RemoteModelSelection,
} from '../../shared/remoteModelAccess.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isShareableProviderId, requiredText } from './providerShareManagementRuntimeCore.js';
import { supportsShareReservePercent } from './providerShareReserveCore.js';

export const PROVIDER_SHARE_MODEL_ACCESS_ACTIONS = ['get-model-access', 'set-model-access'] as const;

type ModelAccessAction = typeof PROVIDER_SHARE_MODEL_ACCESS_ACTIONS[number];
export type ProviderShareModelAccessCommand = Extract<ProviderShareCommand, { action: ModelAccessAction }>;

export function isProviderShareModelAccessAction(value: unknown): value is ModelAccessAction {
  return (PROVIDER_SHARE_MODEL_ACCESS_ACTIONS as readonly unknown[]).includes(value);
}

export function parseProviderShareModelAccessCommand(value: Readonly<Record<string, unknown>>): ProviderShareModelAccessCommand {
  if (!isProviderShareModelAccessAction(value.action)) throwIpcError('INVALID_PARAMS', 'Unknown command');
  if (!isShareableProviderId(value.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid providerId');
  const memberId = value.memberId === undefined ? undefined : requiredText(value.memberId, 'memberId', 128);
  const scope = { providerId: value.providerId, ...(memberId !== undefined ? { memberId } : {}) };
  if (value.action === 'get-model-access') return { action: value.action, ...scope };
  if (!isRemoteModelSelection(value.models)) throwIpcError('INVALID_PARAMS', 'Invalid remote model selection');
  if (value.memberBudget !== undefined && (!memberId || (value.memberBudget !== null && !isProviderShareMemberBudget(value.memberBudget))))
    throwIpcError('INVALID_PARAMS', 'Invalid member budget');
  if (value.shareReservePercent !== undefined && (memberId !== undefined
    || (value.shareReservePercent !== null && !isShareReservePercent(value.shareReservePercent))))
    throwIpcError('INVALID_PARAMS', 'Invalid share quota reserve');
  return { action: value.action, ...scope, models: value.models === null ? null : [...value.models],
    ...(value.memberBudget !== undefined ? { memberBudget: value.memberBudget as ProviderShareMemberBudget | null } : {}),
    ...(value.shareReservePercent !== undefined ? { shareReservePercent: value.shareReservePercent as number | null } : {}) };
}

export function supportsMemberBudget(_provider: ProviderView): boolean { return true; }

export interface ProviderShareModelAccessRecord {
  models: RemoteModelSelection;
  providerModels: RemoteModelSelection;
  memberBudget: ProviderShareMemberBudget | null;
  memberTokenLimit: ProviderShareMemberTokenLimit | null;
  shareReservePercent?: number | null;
  shareReservePercentUnreadable?: true;
}

export interface ProviderShareModelAccessMemberPorts {
  requireRunning(): void;
  refreshHost(): Promise<unknown>;
  memberExists(providerId: string, memberId: string): boolean;
  captureMemberWrite(memberId: string, providerId: string): () => void;
  budgetStatus(providerId: string, memberId: string): ProviderShareBudgetStatus | null;
}

type PluginEngineCatalog = { name: string; ghostId?: string; models: ReadonlyArray<{ id: string; displayName?: string }> };

export interface ProviderShareModelAccessPorts {
  captureOwner(): () => void;
  member?: ProviderShareModelAccessMemberPorts;
  pluginEngine(providerId: string): PluginEngineCatalog | undefined | Promise<PluginEngineCatalog | undefined>;
  shareLabel(providerId: string): string | undefined;
  listProviders(): Promise<readonly ProviderView[]>;
  read(providerId: string, memberId?: string): ProviderShareModelAccessRecord;
  readInheritedReserve(providerId: string, context?: {
    provider?: ProviderView;
    pluginEngine?: { providerId: string; ghostId?: string; name: string };
  }): number;
  save(providerId: string, models: RemoteModelSelection, memberId: string | undefined, assertScope: () => void,
    memberBudget: ProviderShareMemberBudget | null | undefined, assertOwner: () => void,
    shareReservePercent?: number | null): Promise<unknown>;
  afterSaved(change: { providerId: string; pluginEngine: boolean }, assertOwner: () => void): Promise<void>;
}

function memberPorts(ports: ProviderShareModelAccessPorts): ProviderShareModelAccessMemberPorts {
  return ports.member ?? throwIpcError('PRECONDITION_FAILED', 'Shared provider members are unavailable on this computer');
}

export async function executeProviderShareModelAccessCommand(
  command: ProviderShareModelAccessCommand,
  ports: ProviderShareModelAccessPorts,
  assertCurrent: () => void,
): Promise<RemoteModelAccessView> {
  const assertOwner = ports.captureOwner();
  let assertMember: () => void = () => undefined;
  const assertScope = () => { assertCurrent(); assertOwner(); assertMember(); };
  if (command.memberId) {
    const member = memberPorts(ports);
    member.requireRunning();
    await member.refreshHost();
    assertScope();
    if (command.action === 'set-model-access') assertMember = member.captureMemberWrite(command.memberId, command.providerId);
    if (!member.memberExists(command.providerId, command.memberId)) {
      throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
    }
  }
  if (pluginEngineKeyFromProviderId(command.providerId)) {
    const engine = await ports.pluginEngine(command.providerId);
    assertScope();
    if (command.memberId && !memberPorts(ports).memberExists(command.providerId, command.memberId)) {
      throwIpcError('NOT_FOUND', 'This shared provider member is no longer available');
    }
    const fallbackLabel = ports.shareLabel(command.providerId);
    if (!engine && !fallbackLabel) throwIpcError('NOT_FOUND', 'This provider is no longer available');
    if (command.action === 'set-model-access') {
      if (command.memberBudget?.rules.length) {
        throwIpcError('PRECONDITION_FAILED', 'Member model limits are not available for plugin engines');
      }
      if (command.shareReservePercent !== undefined) {
        await ports.save(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner, command.shareReservePercent);
      } else {
        await ports.save(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner);
      }
      assertOwner();
      await ports.afterSaved({ providerId: command.providerId, pluginEngine: true }, assertOwner);
    }
    const availableModels = (engine?.models ?? []).map(model => ({ id: model.id, name: model.displayName || model.id }));
    const recommendationModelIds = availableModels.map(model => model.id);
    assertScope();
    const record = ports.read(command.providerId, command.memberId);
    const shareReserveSupported = !command.memberId;
    const inheritedReservePercent = shareReserveSupported
      ? ports.readInheritedReserve(command.providerId, engine
        ? { pluginEngine: { providerId: command.providerId, ghostId: engine.ghostId, name: engine.name } }
        : undefined)
      : undefined;
    return {
      version: 1,
      ...record,
      providerName: engine?.name ?? fallbackLabel ?? command.providerId,
      budgetSupported: false,
      budgetAvailable: false,
      budgetModelIds: [],
      recommendationModelIds,
      ...(shareReserveSupported ? {
        shareReserveSupported: true,
        shareReservePercent: record.shareReservePercent ?? DEFAULT_SHARE_RESERVE_PERCENT,
        shareReserveAction: DEFAULT_SHARE_RESERVE_ACTION,
        inheritedReservePercent,
      } : {}),
      availableModels,
    } satisfies RemoteModelAccessView;
  }
  const providers = await ports.listProviders();
  assertScope();
  const provider = providers.find(entry => entry.id === command.providerId);
  if (!provider) throwIpcError('NOT_FOUND', 'This provider is no longer available');
  const budgetAvailable = supportsMemberBudget(provider);
  const shareReserveSupported = !command.memberId && supportsShareReservePercent(command.providerId, provider);
  const recommendationModelIds = [...new Set(Object.values(provider.models).flatMap(models =>
    (models ?? []).filter(model => !model.disabled).map(model => model.id)))];
  const budgetModelIds = recommendationModelIds.filter(id => id === unifiedModelKeyId(id)
    || !recommendationModelIds.includes(unifiedModelKeyId(id)));
  if (command.action === 'set-model-access') {
    if (command.memberId === undefined && provider.subscriptionPoolAlias)
      throwIpcError('PRECONDITION_FAILED', 'This provider follows its account pool; change the range there');
    if (command.shareReservePercent !== undefined && !shareReserveSupported)
      throwIpcError('PRECONDITION_FAILED', 'Share quota reserve is not available for this provider');
    if (command.memberBudget?.rules.length && !budgetAvailable)
      throwIpcError('PRECONDITION_FAILED', 'Member model limits are not available for this provider group');
    if (command.memberBudget) {
      const previous = ports.read(command.providerId, command.memberId).memberBudget;
      const retained = new Set(previous?.rules.flatMap(rule => rule.models) ?? []);
      if (command.memberBudget.rules.some(rule => rule.models.some(model => !budgetModelIds.includes(model) && !retained.has(model))))
        throwIpcError('INVALID_PARAMS', 'This model does not support percentage budgets');
      const recommended = command.memberBudget.recommendedModel;
      if (recommended && !recommendationModelIds.includes(recommended) && recommended !== previous?.recommendedModel)
        throwIpcError('INVALID_PARAMS', 'The recommended model is unavailable');
    }
    if (command.shareReservePercent !== undefined) {
      await ports.save(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner, command.shareReservePercent);
    } else {
      await ports.save(command.providerId, command.models, command.memberId, assertScope, command.memberBudget, assertOwner);
    }
    assertOwner();
    await ports.afterSaved({ providerId: command.providerId, pluginEngine: false }, assertOwner);
  }
  const availableModels = new Map<string, { id: string; name: string }>();
  for (const entries of [...Object.values(provider.models), ...PROVIDER_MEDIA_FIELDS.map(field => provider[field])]) for (const model of entries ?? []) {
    if (!model.disabled) availableModels.set(model.id, { id: model.id, name: model.name || model.id });
  }
  assertScope();
  const record = ports.read(command.providerId, command.memberId);
  const inheritedReservePercent = shareReserveSupported
    ? ports.readInheritedReserve(command.providerId, { provider })
    : undefined;
  return { version: 1, ...record,
    providerName: provider.name,
    budgetSupported: true, budgetAvailable, budgetModelIds, recommendationModelIds,
    ...(shareReserveSupported ? {
      shareReserveSupported: true,
      shareReservePercent: record.shareReservePercent ?? DEFAULT_SHARE_RESERVE_PERCENT,
      shareReserveAction: DEFAULT_SHARE_RESERVE_ACTION,
      inheritedReservePercent,
    } : {}),
    ...(command.memberId ? { budgetStatus: memberPorts(ports).budgetStatus(command.providerId, command.memberId) ?? undefined } : {}),
    availableModels: [...availableModels.values()] } satisfies RemoteModelAccessView;
}
