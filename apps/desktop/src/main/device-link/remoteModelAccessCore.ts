import fs from 'node:fs';
import { isProviderRouteSuspended } from '../maker-host/model-route-availability.js';
import { remoteAccessProviderId } from '../maker-host/mergedProviderPool.js';
import {
  hasActiveMemberBudgetRestriction,
  isProviderShareMemberBudget,
  isProviderShareMemberTokenLimit,
  type ProviderShareMemberBudget,
  type ProviderShareMemberTokenLimit,
} from '../../shared/providerShareBudget.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isRemoteModelSelection, isShareReservePercent, type RemoteModelSelection } from '../../shared/remoteModelAccess.js';

interface ProviderRule {
  models?: string[];
  members: Record<string, string[]>;
  budgets?: Record<string, ProviderShareMemberBudget | null> | null;
  tokenLimits?: Record<string, ProviderShareMemberTokenLimit | null> | null;
  ownerTokenLimit?: ProviderShareMemberTokenLimit | null;
  ownerTokenLimitUnreadable?: true;
  shareReservePercent?: number | null;
  shareReservePercentUnreadable?: true;
  unreadable?: true;
}
interface Settings { providers: Record<string, ProviderRule> | null }
const object = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const selection = (value: unknown): string[] => isRemoteModelSelection(value) && value !== null ? value : [];

export function createRemoteModelAccessStore(options: { filePath(): string; scopeKey(): string; withMutation?<T>(providerId: string, work: () => Promise<T>): Promise<T> }) {
  const listeners = new Set<() => void>();
  const log = createLogger('remote-model-access');
  const store = createOverrideSettingsFile<Settings>({
    ...options,
    defaults: () => {
      try { fs.statSync(options.filePath()); return { providers: null }; }
      catch (error) { return { providers: (error as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null }; }
    },
    normalize(raw) {
      const providers = (raw as Settings | null)?.providers;
      if (!object(providers)) return { providers: null };
      return { providers: Object.fromEntries(Object.entries(providers).map(([id, rule]) => {
        if (!object(rule) || !object(rule.members)) {
          return [id, { models: [], members: {}, unreadable: true, ownerTokenLimitUnreadable: true, shareReservePercentUnreadable: true }];
        }
        const ownerTokenLimit = rule.ownerTokenLimit;
        const validOwnerLimit = ownerTokenLimit === null || isProviderShareMemberTokenLimit(ownerTokenLimit);
        const ownerTokenLimitUnreadable = rule.unreadable === true || rule.ownerTokenLimitUnreadable === true
          || (Object.hasOwn(rule, 'ownerTokenLimit') && !validOwnerLimit);
        const shareReservePercent = rule.shareReservePercent;
        const validShareReserve = shareReservePercent === null || isShareReservePercent(shareReservePercent);
        const shareReservePercentUnreadable = rule.unreadable === true || rule.shareReservePercentUnreadable === true
          || (Object.hasOwn(rule, 'shareReservePercent') && !validShareReserve);
        return [id, {
          ...('models' in rule ? { models: selection(rule.models) } : {}),
          ...(object(rule.budgets) ? { budgets: Object.fromEntries(Object.entries(rule.budgets).map(([member, budget]) =>
            [member, isProviderShareMemberBudget(budget) ? budget : null])) } : ('budgets' in rule ? { budgets: null } : {})),
          ...(validOwnerLimit ? { ownerTokenLimit } : {}),
          ...(ownerTokenLimitUnreadable ? { ownerTokenLimitUnreadable: true } : {}),
          ...(validShareReserve ? { shareReservePercent } : {}),
          ...(shareReservePercentUnreadable ? { shareReservePercentUnreadable: true } : {}),
          ...(object(rule.tokenLimits) ? { tokenLimits: Object.fromEntries(Object.entries(rule.tokenLimits).map(([member, limit]) =>
            [member, isProviderShareMemberTokenLimit(limit) ? limit : null])) } : ('tokenLimits' in rule ? { tokenLimits: null } : {})),
          members: object(rule.members)
            ? Object.fromEntries(Object.entries(rule.members).map(([member, ids]) => [member, selection(ids)])) : {},
          ...(rule.unreadable === true ? { unreadable: true } : {}),
        }];
      })) };
    },
    log, label: 'remote-model-access',
    maxBytes: 4 * 1024 * 1024, preserveUnreadableFile: true,
    logLoadedValue: false, logReadErrorDetails: false,
  });
  function notifyListeners() {
    for (const listener of listeners) {
      try { listener(); }
      catch (error) { log.warn('remote model access listener failed', { error: String(error) }); }
    }
  }
  function isRuleEmpty(rule: ProviderRule): boolean {
    return rule.models === undefined
      && Object.keys(rule.members).length === 0
      && !Object.keys(rule.budgets ?? {}).length
      && !Object.keys(rule.tokenLimits ?? {}).length
      && rule.ownerTokenLimit === undefined && !rule.ownerTokenLimitUnreadable
      && rule.shareReservePercent === undefined && !rule.shareReservePercentUnreadable;
  }
  function read(providerId: string, memberId?: string): {
    models: RemoteModelSelection;
    providerModels: RemoteModelSelection;
    memberBudget: ProviderShareMemberBudget | null;
    memberTokenLimit: ProviderShareMemberTokenLimit | null;
    ownerTokenLimit: ProviderShareMemberTokenLimit | null;
    ownerTokenLimitUnreadable?: true;
    shareReservePercent?: number | null;
    shareReservePercentUnreadable?: true;
  } {
    store.invalidateIfChanged();
    const providers = store.read().providers;
    if (providers === null) throwIpcError('PRECONDITION_FAILED', 'Remote model permissions could not be read');
    const rule = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
    const poolId = remoteAccessProviderId(providerId);
    const rangeRule = poolId === providerId ? rule : (Object.hasOwn(providers, poolId) ? providers[poolId] : undefined);
    const providerModels = rule?.unreadable ? [] : rangeRule?.models ?? null;
    const models = memberId ? (rule && Object.hasOwn(rule.members, memberId) ? rule.members[memberId] : null) : providerModels;
    if (memberId && rule?.budgets === null) throwIpcError('PRECONDITION_FAILED', 'Member budget settings could not be read');
    const hasBudget = !!memberId && !!rule?.budgets && Object.hasOwn(rule.budgets, memberId);
    const memberBudget = hasBudget ? rule!.budgets![memberId!] : null;
    if (hasBudget && memberBudget === null) throwIpcError('PRECONDITION_FAILED', 'Member budget settings could not be read');
    if (memberId && rule?.tokenLimits === null) throwIpcError('PRECONDITION_FAILED', 'Member token limit settings could not be read');
    const hasTokenLimit = !!memberId && !!rule?.tokenLimits && Object.hasOwn(rule.tokenLimits, memberId);
    const memberTokenLimit = hasTokenLimit ? rule!.tokenLimits![memberId!] : null;
    const ownerTokenLimit = rule?.ownerTokenLimit && isProviderShareMemberTokenLimit(rule.ownerTokenLimit) ? rule.ownerTokenLimit : null;
    if (hasTokenLimit && memberTokenLimit === null) throwIpcError('PRECONDITION_FAILED', 'Member token limit settings could not be read');
    const shareReservePercent = rangeRule?.shareReservePercent !== undefined && isShareReservePercent(rangeRule.shareReservePercent)
      ? rangeRule.shareReservePercent
      : null;
    return {
      models, providerModels, memberBudget, memberTokenLimit, ownerTokenLimit, shareReservePercent,
      ...(rule?.ownerTokenLimitUnreadable ? { ownerTokenLimitUnreadable: true } : {}),
      ...(rangeRule?.shareReservePercentUnreadable ? { shareReservePercentUnreadable: true } : {}),
    };
  }
  return {
    read,
    budgetProviderIds(): string[] {
      store.invalidateIfChanged();
      const providers = store.read().providers;
      return providers ? Object.entries(providers).filter(([, rule]) =>
        Object.keys(rule.budgets ?? {}).length > 0 || Object.keys(rule.tokenLimits ?? {}).length > 0).map(([id]) => id) : [];
    },
    allows(providerId: string, model: string, memberId?: string): boolean {
      try {
        if (isProviderRouteSuspended(providerId)) return false;
        const { models, providerModels } = read(providerId, memberId);
        return Boolean(model) && (providerModels === null || providerModels.includes(model)) && (models === null || models.includes(model));
      } catch { return false; }
    },
    allowsDelegatedExecution(providerId: string, model: string, memberId: string): boolean {
      try {
        if (isProviderRouteSuspended(providerId)) return false;
        const { models, providerModels, memberBudget, memberTokenLimit } = read(providerId, memberId);
        return Boolean(model) && (providerModels === null || providerModels.includes(model))
          && (models === null || models.includes(model))
          && !hasActiveMemberBudgetRestriction({ memberBudget, memberTokenLimit });
      } catch { return false; }
    },
    async set(providerId: string, models: RemoteModelSelection, memberId: string | undefined, assertCurrent: () => void,
      memberBudget?: ProviderShareMemberBudget | null, assertAfterWrite: () => void = assertCurrent,
      shareReservePercent?: number | null) {
      if (!isRemoteModelSelection(models)) throwIpcError('INVALID_PARAMS', 'Invalid remote model selection');
      if (memberBudget !== undefined && (!memberId || (memberBudget !== null && !isProviderShareMemberBudget(memberBudget))))
        throwIpcError('INVALID_PARAMS', 'Invalid member budget settings');
      if (shareReservePercent !== undefined && (memberId !== undefined
        || (shareReservePercent !== null && !isShareReservePercent(shareReservePercent))))
        throwIpcError('INVALID_PARAMS', 'Invalid share quota reserve settings');
      assertCurrent();
      return (options.withMutation ?? ((_id, work) => work()))(providerId, async () => {
        await store.updateAtomic(({ value }) => {
          assertCurrent();
          if (value.providers === null) throwIpcError('PRECONDITION_FAILED', 'Remote model permissions could not be read');
          const providers = { ...value.providers };
          const previous = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
          const { unreadable: _unreadable, ...kept } = previous ?? { members: {} };
          const rule: ProviderRule = { ...kept, members: { ...previous?.members } };
          if (memberId) {
            if (models === null) delete rule.members[memberId];
            else Object.defineProperty(rule.members, memberId, { value: [...models], enumerable: true, configurable: true, writable: true });
          } else if (models === null) delete rule.models;
          else rule.models = [...models];
          if (memberId && memberBudget !== undefined) {
            if (previous?.budgets === null) throwIpcError('PRECONDITION_FAILED', 'Member budget settings could not be read');
            rule.budgets = { ...previous?.budgets };
            if (memberBudget === null) delete rule.budgets[memberId];
            else Object.defineProperty(rule.budgets, memberId, { value: structuredClone(memberBudget), enumerable: true, configurable: true, writable: true });
          }
          if (!memberId && shareReservePercent !== undefined) {
            delete rule.shareReservePercentUnreadable;
            if (shareReservePercent === null) delete rule.shareReservePercent;
            else rule.shareReservePercent = shareReservePercent;
          }
          if (isRuleEmpty(rule)) delete providers[providerId];
          else Object.defineProperty(providers, providerId, { value: rule, enumerable: true, configurable: true, writable: true });
          return { providers };
        });
        assertAfterWrite();
        const updated = read(providerId, memberId);
        notifyListeners();
        return updated;
      });
    },
    async setTokenLimit(
      providerId: string,
      memberId: string,
      memberTokenLimit: ProviderShareMemberTokenLimit | null,
      assertCurrent: () => void,
      assertAfterWrite: () => void = assertCurrent,
    ) {
      if (!memberId || (memberTokenLimit !== null && !isProviderShareMemberTokenLimit(memberTokenLimit))) {
        throwIpcError('INVALID_PARAMS', 'Invalid member token limit settings');
      }
      assertCurrent();
      return (options.withMutation ?? ((_id, work) => work()))(providerId, async () => {
        await store.updateAtomic(({ value }) => {
          assertCurrent();
          if (value.providers === null) throwIpcError('PRECONDITION_FAILED', 'Remote model permissions could not be read');
          const providers = { ...value.providers };
          const previous = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
          const { unreadable: _unreadable, ...kept } = previous ?? { members: {} };
          if (previous?.tokenLimits === null) throwIpcError('PRECONDITION_FAILED', 'Member token limit settings could not be read');
          const rule: ProviderRule = { ...kept, members: { ...previous?.members }, tokenLimits: { ...previous?.tokenLimits } };
          if (memberTokenLimit === null) delete rule.tokenLimits![memberId];
          else Object.defineProperty(rule.tokenLimits!, memberId, { value: structuredClone(memberTokenLimit), enumerable: true, configurable: true, writable: true });
          if (Object.keys(rule.tokenLimits!).length === 0) delete rule.tokenLimits;
          if (isRuleEmpty(rule)) delete providers[providerId];
          else Object.defineProperty(providers, providerId, { value: rule, enumerable: true, configurable: true, writable: true });
          return { providers };
        });
        assertAfterWrite();
        const updated = read(providerId, memberId);
        notifyListeners();
        return updated;
      });
    },
    async setOwnerTokenLimit(
      providerId: string,
      ownerTokenLimit: ProviderShareMemberTokenLimit | null,
      assertCurrent: () => void,
      assertAfterWrite: () => void = assertCurrent,
    ) {
      if (ownerTokenLimit !== null && !isProviderShareMemberTokenLimit(ownerTokenLimit)) {
        throwIpcError('INVALID_PARAMS', 'Invalid owner token limit settings');
      }
      assertCurrent();
      return (options.withMutation ?? ((_id, work) => work()))(providerId, async () => {
        await store.updateAtomic(({ value }) => {
          assertCurrent();
          if (value.providers === null) throwIpcError('PRECONDITION_FAILED', 'Remote model permissions could not be read');
          const providers = { ...value.providers };
          const previous = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined;
          const { unreadable: _unreadable, ...kept } = previous ?? { members: {} };
          const rule: ProviderRule = { ...kept, members: { ...previous?.members } };
          delete rule.ownerTokenLimitUnreadable;
          if (ownerTokenLimit === null) delete rule.ownerTokenLimit;
          else rule.ownerTokenLimit = structuredClone(ownerTokenLimit);
          if (isRuleEmpty(rule)) delete providers[providerId];
          else Object.defineProperty(providers, providerId, { value: rule, enumerable: true, configurable: true, writable: true });
          return { providers };
        });
        assertAfterWrite();
        const updated = read(providerId);
        notifyListeners();
        return updated;
      });
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}
