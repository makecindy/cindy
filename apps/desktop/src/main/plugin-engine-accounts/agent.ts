/**
 * Puts plugin engine tasks on accounts (subscription-account-pools.md 插件引擎的账号), like
 * subscription-accounts/agent.ts does for Claude Code and Codex: the executing computer picks an
 * account from the task's provider when the runtime starts, keeps a task on its bound account, moves
 * a new task to the next account when one fails to start, and tells the pool about load and
 * failures. Engines whose plugin does not keep accounts apart run exactly as before.
 */
import {
  AgentNotAuthenticatedError,
  AgentStartupCleanupPendingError,
  AgentStartupStoppedError,
  NATIVE_SUBSCRIPTION_ACCOUNT,
  isTerminalTurnEvent,
  type AgentEvent,
  type AgentSessionHandle,
  type BaseAgent,
  type NativeSubscriptionAccount,
  type StartSessionOptions,
} from '@cindy/maker-core';

import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readModelGroupRoutedAccount } from '../model-groups/sessionBindings.js';
import { parsePluginEngineProviderId } from './ids.js';
import { readPluginEngineBinding, writePluginEngineBindings } from './store.js';
import {
  acquirePluginEngineAccount,
  concretePluginQuotaModel,
  pluginEngineHasAccountPool,
  type PluginEngineAccountLease,
} from './runtime.js';

/** The account directory travels to the ACP engine on the start options' account capability. */
function accountCapability(lease: PluginEngineAccountLease): NativeSubscriptionAccount {
  return {
    id: `plugin-engine:${lease.accountId}`,
    configDir: lease.accountDir ?? '',
    defaultProfile: lease.accountDir === undefined,
    assertCurrent: () => lease.assertDispatchable(),
    readState: async () => ({ authenticated: true }),
  };
}

/** No positive usage leaves the last receipt alone. Positive but unassigned usage clears it. */
function quotaReceiptModels(event: AgentEvent): string[] | undefined {
  if (event.runtimeRecovery) return;
  const data = event.data as { type?: string; usageModel?: unknown; usage?: unknown; usageParts?: unknown } | undefined;
  if (!data || !((data.type === 'acp/prompt_end' && isTerminalTurnEvent(event) && event.turnScope !== 'background')
    || (data.type === 'acp/compact_usage' && event.type === 'account_usage'))) return;
  const models = new Set<string>();
  const parts = Array.isArray(data.usageParts) && data.usageParts.length ? data.usageParts : [data];
  for (const entry of parts as readonly unknown[]) {
    if (!entry || typeof entry !== 'object') continue;
    const { usageModel, usage } = entry as { usageModel?: unknown; usage?: Record<string, unknown> };
    const consumed = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'].some(key => {
      const count = usage?.[key];
      return typeof count === 'number' && Number.isFinite(count) && count > 0;
    });
    if (!consumed) continue;
    const model = concretePluginQuotaModel(usageModel);
    if (!model) return [];
    models.add(model);
  }
  return models.size ? [...models] : undefined;
}

function wrapHandle(handle: AgentSessionHandle, lease: PluginEngineAccountLease, model: string | undefined): AgentSessionHandle {
  let closing = false;
  let currentModel = model;
  // ACP publishes capabilities for both selection responses and model updates from the engine,
  // even when the update does not include a running-status event.
  const stopModelUpdates = handle.onCapabilitiesChange?.(() => {
    if (!closing) lease.updateRunningModel(handle.model ?? '');
  });
  return new Proxy(handle, {
    get(target, property) {
      if (property === 'send')
        return async (...args: Parameters<AgentSessionHandle['send']>) => {
          if (closing) throw new Error('Subscription account runtime is closing');
          lease.assertDispatchable();
          lease.prepareQuotaDispatch();
          lease.running(true, target.model ?? '');
          try {
            return await target.send(...args);
          } catch (error) {
            lease.observeFailure(error, currentModel, 'run');
            if (!closing) lease.running(false);
            throw error;
          }
        };
      if (property === 'compactSession' && target.compactSession)
        return (instructions?: string, beforeDispatch?: () => Promise<void>) =>
          target.compactSession!(instructions, async () => {
            // ACP calls this after its no-op/unsupported checks. Keep the host's admission first
            // and let the compact status and receipt drive the existing lease lifecycle.
            await beforeDispatch?.();
            if (!closing) lease.prepareQuotaDispatch();
          });
      if (property === 'setModel' && target.setModel)
        return async (...args: Parameters<NonNullable<AgentSessionHandle['setModel']>>) => {
          const result = await target.setModel!(...args);
          currentModel = args[0];
          return result;
        };
      if (property === 'close' || property === 'detach') {
        const method = target[property];
        return method
          ? async (...args: Parameters<AgentSessionHandle['close']>) => {
              closing = true;
              stopModelUpdates?.();
              lease.running(true);
              const result = await method.apply(target, args);
              lease.release();
              return result;
            }
          : undefined;
      }
      if (property === 'events')
        return async function* () {
          for await (const event of target.events()) {
            if (event.type === 'error' && isTerminalTurnEvent(event)) lease.observeFailure(event.data, currentModel, 'run');
            if (event.type === 'session_id') await lease.bind([`native:${target.id}`]);
            if (!closing) {
              const models = quotaReceiptModels(event);
              if (models) lease.observeQuotaUse(models);
              if (isTerminalTurnEvent(event)) lease.running(false);
              else if (event.type === 'status' && (event.data as { isRunning?: boolean })?.isRunning) {
                lease.running(true, target.model ?? '');
              }
            }
            yield event;
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/** Wraps the ACP engine; runs on the executing computer (also for tasks of other computers). */
export function withPluginEngineAccounts<T extends BaseAgent>(agent: T): T {
  return new Proxy(agent, {
    get(target, property) {
      if (property === 'startSession')
        return async (options: StartSessionOptions) => {
          const ref = parsePluginEngineProviderId(options.providerId);
          // Host-routed harnesses borrow Cindy's own model provider / account pool, not plugin-owned accounts.
          if (!ref || ref.hostProviderId) return target.startSession(options);
          const pooled = pluginEngineHasAccountPool(ref.engineKey);
          const owner = activeOwnerScopeKey();
          const routedAccountId = options.sessionId
            ? await readModelGroupRoutedAccount(options.sessionId, ref.providerId) : undefined;
          if (owner !== activeOwnerScopeKey() || isAppSessionBoundaryPending())
            throw new AgentStartupStoppedError(new Error('Subscription account owner changed'));
          if (!pooled && !routedAccountId) return target.startSession(options);
          const keys = [
            options.sessionId ? `task:${options.sessionId}` : '',
            options.resumeSessionId ? `native:${options.resumeSessionId}` : '',
          ].filter(Boolean);
          // A conversation from before the engine had accounts lives in the agent's original login.
          if (!routedAccountId && options.resumeSessionId && !keys.some(key => readPluginEngineBinding(ref.engineKey, key))) {
            try {
              await writePluginEngineBindings(ref.engineKey, keys, 'default', ref.providerId);
            } catch (error) {
              throw new AgentStartupStoppedError(error);
            }
          }
          // Provider group §6.1 for accounts: a new task that fails while starting moves to the next
          // account without showing the error; each account at most once, then the last real failure.
          const tried = new Set<string>();
          let lastFailure: unknown;
          for (;;) {
            let lease: PluginEngineAccountLease | null;
            try {
              lease = await acquirePluginEngineAccount(ref.providerId, options.model, keys, {
                resuming: !!options.resumeSessionId,
                ...(options.deviceHosted?.guest ? { stayOnProvider: true } : {}),
                routedAccountId,
                ...(tried.size ? { exclude: tried } : {}),
              });
            } catch (error) {
              if (lastFailure !== undefined) throw lastFailure;
              // Nothing started yet; Maker may release the task's worktree lease.
              throw new AgentStartupStoppedError(error);
            }
            if (!lease) {
              if (lastFailure !== undefined) throw lastFailure;
              return target.startSession(options);
            }
            const current = lease;
            let handle: AgentSessionHandle | undefined;
            try {
              handle = await target.startSession({ ...options, [NATIVE_SUBSCRIPTION_ACCOUNT]: accountCapability(current) });
              await current.bind([...keys, `native:${handle.id}`]);
              return wrapHandle(handle, current, options.model);
            } catch (error) {
              let failure: unknown = error;
              const switchable = current.observeFailure(error, options.model, 'start');
              let stopped = false;
              if (handle) {
                await handle.close();
                current.release();
                stopped = true;
                failure = new AgentStartupStoppedError(error);
              } else if (error instanceof AgentStartupStoppedError || error instanceof AgentNotAuthenticatedError) {
                current.release();
                stopped = true;
              } else if (error instanceof AgentStartupCleanupPendingError) {
                void error.whenStopped.then(() => current.release(), () => {});
              }
              // A failure that may still own a process keeps its account until the process exits, and
              // never gets a second runtime beside it. Resumes and bound tasks stay on their account.
              if (!stopped || !switchable || current.pinned || options.resumeSessionId) throw failure;
              tried.add(current.accountId);
              lastFailure = failure;
            }
          }
        };
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
