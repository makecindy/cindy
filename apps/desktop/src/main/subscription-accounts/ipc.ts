import { dialog, ipcMain } from 'electron';
import { homedir } from 'node:os';
import { activeOwnerScopeKey } from '../appSessionState.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { isProviderSharePeer } from '@cindy/device-link';
import { getDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  SUBSCRIPTION_ACCOUNTS_CHANNEL,
  PROVIDER_ACCOUNT_USAGE_CHANNEL,
  isPluginEngineProviderIdShape,
  pluginLoginErrorKeys,
  codexAccountErrorKeys,
  isSubscriptionPoolProviderIdShape,
  isSubscriptionProvider,
} from '../../shared/subscriptionAccounts.js';
import { PLUGIN_ENGINE_DEFAULT_MODEL } from '../../shared/pluginEngines.js';
import {
  parseSubscriptionAccountCommand,
  parseSubscriptionSessionAccountQuery,
} from './commands.js';
import {
  onPluginEngineAccountsChanged,
  readPluginEngineSessionAccount,
} from '../plugin-engine-accounts/runtime.js';
import { isPluginEngineModelTurnedOff, isPluginEngineOfferedRemotely } from '../maker-host/pluginEngineRemoteUse.js';
import { remoteModelAccess } from '../device-link/remoteModelAccess.js';
export { parseSubscriptionAccountCommand } from './commands.js';
import { executeSubscriptionAccountCommand } from './service.js';
import {
  onSubscriptionAccountsChanged,
  readSubscriptionPoolUsage,
  readSubscriptionPoolModelAvailability,
  readSubscriptionPoolScheduling,
  readLegacySubscriptionPoolUsage,
  readSubscriptionSessionAccount,
  readSubscriptionSessionUsage,
  readSubscriptionUsage,
} from './runtime.js';
import { broadcast } from '../device-link/index.js';
import { setRemoteSubscriptionPoolQuotaReader } from '../device-link/dispatch.desktop.js';
import type { readLocalProviderAccountUsage } from '../quota-overview/service.js';
import { parseProviderAccountUsageQuery } from '../../shared/providerAccountQuota.js';
import { readLegacySubscriptionQuota } from './legacyQuota.js';
import { resolveSubscriptionPoolProvider } from './placement.js';
import { CodexAccountReadClosedError, isAccountServiceUnreachable, PluginAccountLoginError } from './accountServiceError.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';

const log = desktopMakerLogger.child('subscription-accounts');

const KNOWN_FAILURE_REASONS = new Set([
  ...pluginLoginErrorKeys.keys(),
  ...codexAccountErrorKeys.keys(),
  'login_cancelled', 'login_failed', 'login_in_progress', 'not_a_subscription',
  'codex_provider_managed_auth', 'account_mismatch', 'account_identity_unknown', 'account_signed_in_elsewhere',
  'timeout', 'local_unavailable', 'not_signed_in', 'token_not_permitted', 'token_unsupported',
  'Account is in use', 'Account not found', 'Too many subscription accounts',
  'Subscription accounts changed', 'Codex CLI unavailable',
]);

function isOwnComputerContext(context: DeviceLinkInvokeContext | null): boolean {
  return !!context && !context.sharedTask && !isProviderSharePeer(context.controllerDeviceId);
}

export function registerSubscriptionAccountsIpc(readProviderAccountUsage: typeof readLocalProviderAccountUsage): void {
  setRemoteSubscriptionPoolQuotaReader((channel, args) =>
    readLegacySubscriptionQuota(readLegacySubscriptionPoolUsage, channel, args, readSubscriptionSessionUsage),
  );
  onSubscriptionAccountsChanged((providerId, resetAccountId, change) =>
    broadcast('subscription-accounts:changed', { providerId, ...(resetAccountId ? { resetAccountId } : {}),
      ...(change ? { change } : {}) }),
  );
  onPluginEngineAccountsChanged((providerId, change) =>
    broadcast('subscription-accounts:changed', { providerId, ...(change ? { change } : {}) }),
  );
  ipcMain.handle('maker:subscription-pool:quota', async (event, providerId: unknown, model?: unknown, scope?: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask) throwIpcError('PERMISSION_DENIED', 'Account quota requires the owner');
    if (!context) assertTrustedAppRendererEvent(event);
    const scheduling = scope && typeof scope === 'object' && !Array.isArray(scope)
      ? scope as { scheduling?: unknown; ownComputer?: unknown; capability?: unknown; reservePercent?: unknown } : null;
    if (scheduling?.scheduling === 1) {
      if (context && !isOwnComputerContext(context)) throwIpcError('PERMISSION_DENIED', 'Account scheduling requires the owner');
      const reservePercent = scheduling.reservePercent;
      if (!isSubscriptionPoolProviderIdShape(providerId) || typeof model !== 'string' || !model.trim() || model.length > 512
        || typeof scheduling.ownComputer !== 'boolean'
        || (scheduling.capability !== undefined && scheduling.capability !== 'image.generate')
        || (reservePercent !== undefined && (typeof reservePercent !== 'number' || !Number.isInteger(reservePercent)
          || reservePercent < 1 || reservePercent > 99)))
        throwIpcError('INVALID_PARAMS', 'Invalid subscription scheduling query');
      return { providerId, model, scheduling: await readSubscriptionPoolScheduling(providerId, model, {
        remote: !!context, ownComputer: isOwnComputerContext(context) && scheduling.ownComputer === true,
        ...(scheduling.capability === 'image.generate' ? { capability: scheduling.capability } : {}),
        ...(typeof reservePercent === 'number' ? { reservePercent } : {}),
      }) };
    }
    if (!isSubscriptionPoolProviderIdShape(providerId))
      throwIpcError('INVALID_PARAMS', 'Invalid subscription provider');
    if (model !== undefined) {
      if (typeof model !== 'string' || !model.trim() || model.length > 512)
        throwIpcError('INVALID_PARAMS', 'Invalid subscription model');
      return { providerId, model, available: await readSubscriptionPoolModelAvailability(providerId, model, {
        remote: !!context,
        ownComputer: isOwnComputerContext(context),
      }) };
    }
    const usage = await readSubscriptionPoolUsage(providerId);
    return { providerId, pooled: usage !== undefined, usage: usage ?? null,
      ...(usage !== undefined ? { schedulingVersion: 1 } : {}),
    };
  });
  ipcMain.handle(PROVIDER_ACCOUNT_USAGE_CHANNEL, async (event, raw: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context && !isOwnComputerContext(context)) throwIpcError('PERMISSION_DENIED', 'Subscription usage requires the owner');
    if (!context) assertTrustedAppRendererEvent(event);
    const query = parseProviderAccountUsageQuery(raw);
    if (!query) throwIpcError('INVALID_PARAMS', 'Invalid provider quota query');
    const owner = activeOwnerScopeKey();
    const result = await readProviderAccountUsage(query.providerId);
    if (owner !== activeOwnerScopeKey()) throwIpcError('PERMISSION_DENIED', 'Account owner changed');
    return result;
  });
  ipcMain.handle(SUBSCRIPTION_ACCOUNTS_CHANNEL, async (event, raw: unknown) => {
    const context = getDeviceLinkInvokeContext();
    if (context?.sharedTask)
      throwIpcError('PERMISSION_DENIED', 'Account management requires the owner');
    if (!context) assertTrustedAppRendererEvent(event);
    const session = parseSubscriptionSessionAccountQuery(raw, !context);
    if (session) {
      if (isPluginEngineProviderIdShape(session.providerId)) {
        if (context && !isOwnComputerContext(context))
          throwIpcError('PERMISSION_DENIED', 'Account management requires the owner');
        try {
          return await readPluginEngineSessionAccount(session.providerId, session, {
            remote: !!context,
            ownComputer: isOwnComputerContext(context),
            isRemoteOffered: (providerId, model) =>
              !isPluginEngineModelTurnedOff(providerId, model)
              && isPluginEngineOfferedRemotely(providerId)
              && remoteModelAccess.allows(providerId, model ?? PLUGIN_ENGINE_DEFAULT_MODEL),
          });
        } catch {
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read the task account');
        }
      }
      try {
        return await readSubscriptionSessionAccount(session.providerId as 'anthropic' | 'openai', session, {
          remote: !!context, ownComputer: isOwnComputerContext(context),
        });
      } catch {
        throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not read the task account');
      }
    }
    if (raw && typeof raw === 'object' && !Array.isArray(raw) && 'action' in raw
      && raw.action === 'usage') {
      if (context && !isOwnComputerContext(context))
        throwIpcError('PERMISSION_DENIED', 'Subscription usage requires the owner');
      const value = raw as Record<string, unknown>;
      const providerId = value.providerId;
      if (
        !Object.keys(value).every((key) => key === 'action' || key === 'providerId')
        || (providerId !== undefined && !isSubscriptionPoolProviderIdShape(providerId))
      ) {
        throwIpcError('INVALID_PARAMS', 'Invalid subscription usage query');
      }
      const owner = activeOwnerScopeKey();
      const result = await readSubscriptionUsage(providerId);
      if (owner !== activeOwnerScopeKey()) throwIpcError('PERMISSION_DENIED', 'Account owner changed');
      return result;
    }
    if (raw && typeof raw === 'object' && 'action' in raw
      && (raw.action === 'discover-logins' || raw.action === 'attach-login' || raw.action === 'pick-login')) {
      if (context && !isOwnComputerContext(context)) throwIpcError('PERMISSION_DENIED', 'Existing logins require the owner');
      if (!('providerId' in raw) || !isSubscriptionProvider(raw.providerId)) throwIpcError('INVALID_PARAMS', 'Invalid provider');
      const owner = activeOwnerScopeKey();
      const { existingLoginSession } = await import('./existingLogins.js');
      if (owner !== activeOwnerScopeKey()) throwIpcError('PERMISSION_DENIED', 'Account owner changed');
      const session = existingLoginSession(raw.providerId);
      try {
        if (raw.action === 'discover-logins') {
          const candidates = await session.discover();
          return { computer: session.computer, candidates };
        }
        if (raw.action === 'pick-login') {
          const picked = await dialog.showOpenDialog({ defaultPath: homedir(), properties: ['openDirectory', 'showHiddenFiles'] });
          session.assertCurrent();
          if (picked.canceled || !picked.filePaths[0]) return { computer: session.computer, candidates: [], canceled: true };
          const candidates = await session.pick(picked.filePaths[0]);
          return { computer: session.computer, candidates };
        }
        if (!('receipt' in raw) || typeof raw.receipt !== 'string' || raw.receipt.length !== 36) throw new Error('Invalid selection');
        await session.attach(raw.receipt);
        const { refreshLinkedSubscriptionProvider } = await import('./service.js');
        session.assertCurrent();
        refreshLinkedSubscriptionProvider(raw.providerId);
        return { computer: session.computer, candidates: [] };
      } catch {
        throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'Could not verify the selected subscription login');
      }
    }
    const command = parseSubscriptionAccountCommand(raw, !context);
    if (context && 'secret' in command && command.secret !== undefined)
      throwIpcError('PERMISSION_DENIED', 'Enter the key on the computer that has the plugin');
    try {
      return await executeSubscriptionAccountCommand(command);
    } catch (error) {
      const reason = error instanceof Error ? error.message : '';
      const unreachable = isAccountServiceUnreachable(error) && !(error instanceof CodexAccountReadClosedError);
      const openaiProvider = resolveSubscriptionPoolProvider(command.providerId)?.kind === 'openai';
      if (error instanceof PluginAccountLoginError) {
        log.warn('plugin account login failed',
          error.stage === 'login'
            ? { stage: 'login', reason: 'plugin_login_failed' }
            : { stage: 'confirmation', reason: 'plugin_login_unconfirmed' });
      } else if (reason !== 'login_cancelled') {
        log.warn('subscription account command failed', {
          action: command.action,
          providerId: command.providerId,
          reason: unreachable ? 'account_service_unreachable'
            : KNOWN_FAILURE_REASONS.has(reason) ? reason
              : error instanceof Error ? error.name : typeof error,
        });
      }
      if (reason === 'Account not found') throwIpcError('NOT_FOUND', 'Subscription account not found');
      if (!context && isPluginEngineProviderIdShape(command.providerId)
        && (command.action === 'login' || command.action === 'add' || command.action === 'create')) {
        if (error instanceof PluginAccountLoginError)
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', error.stage === 'login' ? 'plugin_login_failed' : 'plugin_login_unconfirmed');
        if (pluginLoginErrorKeys.has(reason)) throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', reason);
      }
      if (unreachable)
        throwIpcError(
          'SUBSCRIPTION_ACCOUNT_UNREACHABLE',
          'The account service could not be reached; the sign-in could not be confirmed',
        );
      if (!context && openaiProvider) {
        if (reason === 'Codex CLI unavailable')
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'codex_binary_missing');
        if (codexAccountErrorKeys.has(reason)) throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', reason);
      }
      if (!context && openaiProvider
        && ['login', 'add', 'create', 'connect'].includes(command.action)) {
        if (reason === 'Codex account request failed' || reason === 'not_a_subscription')
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'codex_login_unconfirmed');
        if (reason === 'login_failed')
          throwIpcError('SUBSCRIPTION_ACCOUNT_FAILED', 'codex_login_failed');
      }
      if (reason === 'codex_provider_managed_auth')
        throwIpcError(
          'SUBSCRIPTION_CODEX_PROVIDER_AUTH',
          'The active Codex provider does not expose a ChatGPT account',
        );
      if (reason === 'account_mismatch')
        throwIpcError(
          'SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH',
          'Sign in again with the selected Claude account',
        );
      if (reason === 'account_signed_in_elsewhere')
        throwIpcError(
          'SUBSCRIPTION_ACCOUNT_SIGNED_IN_ELSEWHERE',
          'The CLI is still signed in as another account; sign it out before signing in again',
        );
      if (reason === 'account_identity_unknown')
        throwIpcError(
          'SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN',
          'The selected Claude account identity could not be confirmed',
        );
      if (reason === 'not_signed_in')
        throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NEEDS_LOGIN', 'Sign in to the Claude account before creating its long-lived token');
      if (reason === 'token_not_permitted')
        throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_NOT_PERMITTED', 'The organization does not permit long-lived Claude tokens');
      if (reason === 'token_unsupported')
        throwIpcError('SUBSCRIPTION_CLAUDE_TOKEN_UNSUPPORTED', 'This account cannot use a long-lived Claude token here');
      throwIpcError(
        reason === 'login_cancelled'
          ? 'SUBSCRIPTION_LOGIN_CANCELLED'
          : 'SUBSCRIPTION_ACCOUNT_FAILED',
        'Could not update the subscription account',
      );
    }
  });
}
