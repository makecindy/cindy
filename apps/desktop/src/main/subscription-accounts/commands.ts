import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  isAccountProviderIdShape,
  isPluginEngineProviderIdShape,
  isSubscriptionPoolProviderIdShape,
  isSwitchableAccountIdentity,
  isSubscriptionProvider,
  type PluginEngineSessionAccountQuery,
  type SubscriptionAccountCommand,
  type SubscriptionSessionAccountQuery,
} from '../../shared/subscriptionAccounts.js';
import { knownRouteStrategy } from '../../shared/routeStrategy.js';
import { accountIdValid } from './store.js';
import { GHOST_HARNESS_ACCOUNT_SECRET_MAX } from '@cindy/plugin-protocol';

function pluginLoginFields(value: Record<string, unknown>, providerId: string): { methodId?: string; secret?: string } {
  const { methodId, secret } = value;
  if (methodId === undefined && secret === undefined) return {};
  if (!isPluginEngineProviderIdShape(providerId)) throwIpcError('INVALID_PARAMS', 'Invalid account command');
  if (methodId !== undefined && (typeof methodId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(methodId)))
    throwIpcError('INVALID_PARAMS', 'Invalid sign-in method');
  if (secret !== undefined && (typeof secret !== 'string' || !secret.trim() || secret.length > GHOST_HARNESS_ACCOUNT_SECRET_MAX))
    throwIpcError('INVALID_PARAMS', 'Invalid secret');
  return { ...(typeof methodId === 'string' ? { methodId } : {}), ...(typeof secret === 'string' ? { secret } : {}) };
}

export function parseSubscriptionSessionAccountQuery(
  raw: unknown,
  local = false,
): SubscriptionSessionAccountQuery | PluginEngineSessionAccountQuery | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (value.action !== 'session') return null;
  const pluginEngine = isPluginEngineProviderIdShape(value.providerId);
  if (!isSubscriptionProvider(value.providerId) && !pluginEngine)
    throwIpcError('INVALID_PARAMS', 'Invalid subscription provider');
  const id = (key: 'sessionId' | 'nativeSessionId') => {
    const item = value[key];
    if (item === undefined || item === null) return undefined;
    if (typeof item !== 'string' || !item || item.length > 256)
      throwIpcError('INVALID_PARAMS', 'Invalid subscription session');
    return item;
  };
  const sessionId = id('sessionId');
  const nativeSessionId = id('nativeSessionId');
  const legacyProviderId = value.legacyProviderId;
  const routeProviderId = value.routeProviderId;
  const model = value.model;
  if (model !== undefined && model !== null
    && (typeof model !== 'string' || !model.trim() || model.length > 512))
    throwIpcError('INVALID_PARAMS', 'Invalid subscription model');
  if (pluginEngine) {
    if (legacyProviderId !== undefined || routeProviderId !== undefined)
      throwIpcError('INVALID_PARAMS', 'Invalid subscription route');
    if (!sessionId && !nativeSessionId)
      throwIpcError('INVALID_PARAMS', 'Invalid subscription session');
    return {
      action: 'session',
      providerId: value.providerId as string,
      ...(sessionId ? { sessionId } : {}),
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(typeof model === 'string' ? { model } : {}),
    };
  }
  if (routeProviderId !== undefined && (!isSubscriptionPoolProviderIdShape(routeProviderId) || legacyProviderId !== undefined))
    throwIpcError('INVALID_PARAMS', 'Invalid subscription route');
  if (legacyProviderId !== undefined
    && (value.providerId !== 'openai' || typeof legacyProviderId !== 'string'
      || !legacyProviderId.trim() || legacyProviderId.length > 256))
    throwIpcError('INVALID_PARAMS', 'Invalid legacy subscription provider');
  if (!sessionId && !nativeSessionId && !legacyProviderId && !routeProviderId)
    throwIpcError('INVALID_PARAMS', 'Invalid subscription session');
  return {
    action: 'session',
    providerId: value.providerId as 'anthropic' | 'openai',
    ...(local && value.providerId === 'anthropic' && value.bindingOnly === true
      && !routeProviderId && !legacyProviderId && !model ? { bindingOnly: true as const } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(nativeSessionId ? { nativeSessionId } : {}),
    ...(typeof model === 'string' ? { model } : {}),
    ...(typeof legacyProviderId === 'string' ? { legacyProviderId } : {}),
    ...(typeof routeProviderId === 'string' ? { routeProviderId } : {}),
  };
}

export function parseSubscriptionAccountCommand(raw: unknown, localSettings = false): SubscriptionAccountCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throwIpcError('INVALID_PARAMS', 'Invalid account command');
  const value = raw as Record<string, unknown>;
  const builtinOnly = value.action === 'preview' || value.action === 'connect';
  if (builtinOnly ? !isSubscriptionProvider(value.providerId) : !isAccountProviderIdShape(value.providerId))
    throwIpcError('INVALID_PARAMS', 'Invalid subscription provider');
  const providerId = value.providerId as string;
  const loginKey = value.loginKey;
  const accountId = value.accountId;
  const validLoginKey = typeof loginKey === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(loginKey);
  if (value.action === 'read' && value.taskId !== undefined) {
    if (typeof value.taskId !== 'string' || !/^[A-Za-z0-9_-]{1,256}$/.test(value.taskId))
      throwIpcError('INVALID_PARAMS', 'Invalid task');
    return {
      action: 'read',
      providerId,
      taskId: value.taskId,
      ...(value.forceRefresh === true ? { forceRefresh: true } : {}),
    };
  }
  if (value.action === 'read') {
    if (value.refreshUsageAccountId !== undefined) {
      if (!localSettings || !isPluginEngineProviderIdShape(providerId) || !accountIdValid(value.refreshUsageAccountId))
        throwIpcError('INVALID_PARAMS', 'Invalid account usage refresh');
      return { action: 'read', providerId, refreshUsageAccountId: value.refreshUsageAccountId };
    }
    if (localSettings && isPluginEngineProviderIdShape(providerId)
      && (value.retryStatus === true || accountIdValid(value.retryStatus))) {
      return { action: 'read', providerId, retryStatus: value.retryStatus };
    }
    if (localSettings && providerId === 'openai' && value.configuredOnly === true && value.forceRefresh !== true) {
      return { action: 'read', providerId, configuredOnly: true };
    }
    return {
      action: 'read',
      providerId,
      ...(value.forceRefresh === true ? { forceRefresh: true } : {}),
    };
  }
  if (value.action === 'preview' && isSubscriptionProvider(providerId)) return { action: 'preview', providerId };
  if (
    value.action === 'connect' &&
    isSubscriptionProvider(providerId) &&
    validLoginKey &&
    (value.target === 'default' || value.target === 'new')
  )
    return { action: 'connect', providerId, loginKey, target: value.target };
  if (value.action === 'create' && (isSubscriptionProvider(providerId) || isPluginEngineProviderIdShape(providerId)) && validLoginKey)
    return { action: 'create', providerId, loginKey, ...pluginLoginFields(value, providerId) };
  if (value.action === 'place' && accountIdValid(accountId)
    && (value.target === null || isAccountProviderIdShape(value.target))) {
    if (value.allowRemoteExposure !== undefined && typeof value.allowRemoteExposure !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid remote exposure confirmation');
    }
    return {
      action: 'place', providerId, accountId, target: value.target,
      ...(value.allowRemoteExposure === true ? { allowRemoteExposure: true } : {}),
    };
  }
  if (value.action === 'merge' && isAccountProviderIdShape(value.target) && value.target !== providerId) {
    if (value.allowRemoteExposure !== undefined && typeof value.allowRemoteExposure !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid remote exposure confirmation');
    }
    return {
      action: 'merge', providerId, target: value.target,
      ...(value.allowRemoteExposure === true ? { allowRemoteExposure: true } : {}),
    };
  }
  if (value.action === 'remove-provider' && !isSubscriptionProvider(providerId))
    return { action: 'remove-provider', providerId };
  if (value.action === 'add' && validLoginKey) {
    if (value.allowRemoteExposure !== undefined && typeof value.allowRemoteExposure !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid remote exposure confirmation');
    }
    return {
      action: 'add', providerId, loginKey, ...pluginLoginFields(value, providerId),
      ...(value.allowRemoteExposure === true ? { allowRemoteExposure: true } : {}),
    };
  }
  if (value.action === 'cancel' && validLoginKey)
    return { action: 'cancel', providerId, loginKey };
  if (value.action === 'accept-sign-in' && localSettings && isPluginEngineProviderIdShape(providerId)
    && isAntigravityProviderId(providerId) && accountIdValid(accountId)) {
    const { previousIdentity, signedInIdentity } = value;
    if (!isSwitchableAccountIdentity(previousIdentity) || !isSwitchableAccountIdentity(signedInIdentity)
      || previousIdentity.toLowerCase() === signedInIdentity.toLowerCase())
      throwIpcError('INVALID_PARAMS', 'Invalid account switch');
    return { action: 'accept-sign-in', providerId, accountId, previousIdentity, signedInIdentity };
  }
  if (value.action === 'login' && accountIdValid(accountId) && validLoginKey) {
    if (value.allowRemoteExposure !== undefined && typeof value.allowRemoteExposure !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'Invalid remote exposure confirmation');
    }
    return {
      action: 'login', providerId, accountId, loginKey, ...pluginLoginFields(value, providerId),
      ...(value.allowRemoteExposure === true ? { allowRemoteExposure: true } : {}),
      ...(localSettings ? {} : { canConfirmSignIn: false }),
    };
  }
  if (value.action === 'token-login' && accountIdValid(accountId) && validLoginKey)
    return { action: 'token-login', providerId, accountId, loginKey };
  if (value.action === 'token-remove' && accountIdValid(accountId))
    return { action: 'token-remove', providerId, accountId };
  if (value.action === 'remove' && accountIdValid(accountId))
    return { action: 'remove', providerId, accountId };
  if (value.action === 'reorder' && Array.isArray(value.accountIds) && value.accountIds.length > 1
    && value.accountIds.length <= 512 && value.accountIds.every(accountIdValid)
    && new Set(value.accountIds).size === value.accountIds.length)
    return { action: 'reorder', providerId, accountIds: value.accountIds };
  if (value.action === 'configure') {
    if (
      value.strategy !== undefined &&
      !knownRouteStrategy(value.strategy)
    )
      throwIpcError('INVALID_PARAMS', 'Invalid strategy');
    if (accountId !== undefined && !accountIdValid(accountId))
      throwIpcError('INVALID_PARAMS', 'Invalid account');
    if (value.paused !== undefined && typeof value.paused !== 'boolean')
      throwIpcError('INVALID_PARAMS', 'Invalid pause setting');
    for (const [key, max] of [
      ['limit', 16],
      ['weight', 100],
    ] as const) {
      if (key === 'limit' && value.limit === null) continue;
      if (
        value[key] !== undefined &&
        (!Number.isInteger(value[key]) ||
          (value[key] as number) < 1 ||
          (value[key] as number) > max)
      )
        throwIpcError('INVALID_PARAMS', 'Invalid account setting');
    }
    let label: string | null | undefined;
    if (value.label === null) label = null;
    else if (value.label !== undefined) {
      if (typeof value.label !== 'string') throwIpcError('INVALID_PARAMS', 'Invalid account name');
      const trimmed = value.label.trim();
      if (!trimmed || trimmed.length > 64 || /[\u0000-\u001F\u007F]/.test(trimmed))
        throwIpcError('INVALID_PARAMS', 'Invalid account name');
      label = trimmed;
    }
    if (
      accountId === undefined &&
      (value.paused !== undefined || value.limit !== undefined || value.weight !== undefined || label !== undefined)
    )
      throwIpcError('INVALID_PARAMS', 'Account required');
    return {
      action: 'configure',
      providerId,
      accountId,
      ...(value.strategy !== undefined ? { strategy: knownRouteStrategy(value.strategy)! } : {}),
      paused: value.paused,
      limit: value.limit,
      weight: value.weight,
      ...(label !== undefined ? { label } : {}),
    } as SubscriptionAccountCommand;
  }
  throwIpcError('INVALID_PARAMS', 'Invalid account command');
}
