import { AsyncLocalStorage } from 'node:async_hooks';

import type { NeutralHookProvider } from '../../shared/hookControlIpc.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { mergeTelegramGroupActivationViews, type listTelegramKnownGroupsForStableBinding } from './groupWindow.js';
import { HookNotConnectedError, hookNotConnectedIpcMessage, HookPrefsTimeoutError, type HookControlManager } from './manager.js';
import { providerDisplayName, requireNeutralProvider } from './officialSettingsCore.js';

const LINK_ERRORS = new Set(['TelegramDeepLinkValidationError', 'XLinkValidationError', 'FeishuLinkValidationError', 'DiscordLinkValidationError']);

export type OfficialBindingManager = Pick<HookControlManager, 'providerBindStart' | 'providerBindCancel' | 'providerBindConfirm' | 'providerBindSelect'
  | 'openProviderAction' | 'cancelPendingBind' | 'getTelegramBehavior' | 'snapshot'>;

export interface OfficialBindingPorts {
  manager(): OfficialBindingManager;
  captureAccount(): () => void;
  captureSelectionOwner?(): () => void;
  listKnownGroups: typeof listTelegramKnownGroupsForStableBinding;
  userScreenOpener: boolean;
}

export function throwHookPrefsError(err: unknown): never {
  if (err instanceof HookNotConnectedError) throwIpcError('HOOK_NOT_CONNECTED', hookNotConnectedIpcMessage(err.provider));
  if (err instanceof HookPrefsTimeoutError) throwIpcError('HOOK_PREFS_TIMEOUT', 'hook server did not answer prefs request (server too old or stalled)');
  throw err;
}

export function captureOfficialManager<T>(manager: T, read: () => T, assertAccount: () => void) {
  return () => {
    assertAccount();
    if (read() !== manager) throwIpcError('PRECONDITION_FAILED', 'Official IM connection changed');
  };
}

export function createOfficialBindingControl(ports: OfficialBindingPorts) {
  const lanes = new Map<NeutralHookProvider, () => void>();
  const actions = new AsyncLocalStorage<{ provider: NeutralHookProvider; assertAccount: () => void }>();
  const sameAccount = (assertAccount: () => void) => {
    try { assertAccount(); return true; } catch { return false; }
  };
  const scope = () => {
    const manager = ports.manager();
    const assertAccount = ports.captureAccount();
    const settle = (check = assertAccount) => captureOfficialManager(manager, () => ports.manager(), check)();
    return { manager, assertAccount, settle };
  };

  return {
    deliverUrl<T>(provider: NeutralHookProvider, url: string, open: (url: string) => T): T | undefined {
      const action = actions.getStore();
      const authorized = action?.provider === provider ? action.assertAccount : lanes.get(provider);
      if (!authorized || !sameAccount(authorized)) {
        if (authorized && authorized === lanes.get(provider)) lanes.delete(provider);
        return undefined;
      }
      return ports.userScreenOpener ? open(url) : undefined;
    },

    authorizeLane(payload: unknown) {
      const { assertAccount } = scope();
      lanes.set(requireNeutralProvider(payload), assertAccount);
    },

    bindStart(payload: unknown) {
      const { manager, assertAccount } = scope();
      const provider = requireNeutralProvider(payload);
      const p = requireObject(payload);
      const scopeId = p.scopeId === undefined ? undefined : requireString(p.scopeId, 'scopeId');
      if (scopeId !== undefined && provider !== 'feishu') throwIpcError('INVALID_PARAMS', 'scopeId is only supported for Feishu');
      lanes.set(provider, assertAccount);
      if (!manager.providerBindStart(provider, scopeId)) {
        lanes.delete(provider);
        throwIpcError('HOOK_NOT_CONNECTED', `${providerDisplayName(provider)} provider is not connected`);
      }
      return { hook: manager.snapshot() };
    },

    bindCancel(payload: unknown) {
      const { manager } = scope();
      const provider = requireNeutralProvider(payload);
      lanes.delete(provider);
      if (!manager.providerBindCancel(provider))
        throwIpcError('HOOK_NOT_CONNECTED', `${providerDisplayName(provider)} binding attempt is not active`);
      return { hook: manager.snapshot() };
    },

    bindConfirm(payload: unknown) {
      const { manager } = scope();
      const provider = requireNeutralProvider(payload);
      const request = requireObject(payload);
      const attemptId = requireString(request.attemptId, 'attemptId');
      const principalId = requireString(request.principalId, 'principalId');
      if (!manager.providerBindConfirm(provider, attemptId, principalId))
        throwIpcError('HOOK_NOT_CONNECTED', `${providerDisplayName(provider)} binding attempt is not active`);
      return { hook: manager.snapshot() };
    },

    async bindSelect(payload: unknown) {
      const { manager, settle } = scope();
      const provider = requireNeutralProvider(payload);
      const request = requireObject(payload);
      const bindingId = request.bindingId === undefined ? undefined : requireString(request.bindingId, 'bindingId');
      const checkOwner = ports.captureSelectionOwner?.();
      try {
        await manager.providerBindSelect(provider, bindingId);
      } catch (error) {
        if (error instanceof HookNotConnectedError) throwIpcError('HOOK_NOT_CONNECTED', hookNotConnectedIpcMessage(provider));
        throwIpcError('PRECONDITION_FAILED', 'Unable to set working computer');
      }
      settle(checkOwner);
      const hook = manager.snapshot();
      const lane = hook[provider];
      if (!lane || ![lane.binding, ...(lane.bindings ?? [])].some(row =>
        row?.state === 'confirmed' && row.bindingId && (!bindingId || row.bindingId === bindingId))) settle();
      return { hook };
    },

    async openAction(payload: unknown) {
      if (!ports.userScreenOpener) throwIpcError('UNSUPPORTED_CAPABILITY', 'IM transport settings are managed by the Host in client mode');
      const { manager, settle, assertAccount } = scope();
      const provider = requireNeutralProvider(payload);
      const p = requireObject(payload);
      if (p.scopeId !== undefined && provider !== 'feishu') throwIpcError('INVALID_PARAMS', 'scopeId is only available for Feishu');
      const action = requireString(p.action, 'action');
      if (action !== 'connect' && action !== 'provider' && action !== 'add-to-group')
        throwIpcError('INVALID_PARAMS', `invalid ${providerDisplayName(provider)} open action`);
      try {
        const scopeId = p.scopeId === undefined ? undefined : requireString(p.scopeId, 'scopeId');
        if (!(await actions.run({ provider, assertAccount }, () => manager.openProviderAction(provider, action, scopeId))))
          throwIpcError('INVALID_PARAMS', `${providerDisplayName(provider)} action is not available`);
      } catch (err) {
        if (err instanceof Error && LINK_ERRORS.has(err.name)) throwIpcError('INVALID_PARAMS', err.message);
        throw err;
      }
      settle();
      return { ok: true as const };
    },

    cancelPendingBind() {
      const { manager } = scope();
      lanes.clear();
      manager.cancelPendingBind();
      return { hook: manager.snapshot() };
    },

    async telegramGroupsList(payload: unknown) {
      const { manager, settle } = scope();
      const bindingId = requireString(requireObject(payload).bindingId, 'bindingId');
      try {
        const behavior = await manager.getTelegramBehavior(bindingId);
        settle();
        const binding = manager.snapshot().telegram.binding;
        if (binding?.state !== 'confirmed' || binding.bindingId !== bindingId || binding.bindingId !== behavior.bindingId || !binding.principalId)
          throw new HookNotConnectedError('telegram');
        const knownGroups = await ports.listKnownGroups({ bindingId: binding.bindingId, principalId: binding.principalId },
          () => manager.snapshot().telegram.binding);
        if (knownGroups === null) throw new HookNotConnectedError('telegram');
        settle();
        return { groups: mergeTelegramGroupActivationViews(knownGroups, behavior.groupActivation) };
      } catch (err) {
        throwHookPrefsError(err);
      }
    },
  };
}
