import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { LegacyGhostRecoveryStatus } from '../../../desktop/src/shared/legacyGhostRecovery.js';
import type { MarketSourceSelection } from '../../../desktop/src/main/host-window-adapters/marketSourcePickWindowCore.js';
import type { MarketSourceSummary, MarketSource } from '../../../desktop/src/shared/pluginMarket.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { createHostPluginLifecycle } from './plugin-lifecycle-stage5.js';
import type { RequestDocumentScope } from './request-document.js';

type Environment = Omit<Parameters<typeof createHostPluginLifecycle>[0], 'admission'>;
type MountContext = Pick<HostAssemblyContext, 'currentAdmission' | 'profileDir' | 'localDbAdmission' | 'pluginLifecycleEnvironment'>;
type Lifecycle = ReturnType<typeof createHostPluginLifecycle>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly pluginLifecycleEnvironment?: () => Environment | null; }
}

function resolveProfileDir(profileDir: string): string {
  try {
    return realpathSync.native(profileDir);
  } catch {
    throwIpcError('PRECONDITION_FAILED', 'Plugin profile unavailable');
  }
}

function capture(ctx: MountContext, env: Environment, caller?: HostIpcHandlerContext, document?: RequestDocumentScope) {
  const lease = ctx.currentAdmission();
  const profile = lease ? lease.profile : resolveProfileDir(ctx.profileDir);
  const db = getCurrentDbClientSnapshot();
  const owner = caller?.owner ?? ctx.localDbAdmission.readOwnerStamp();
  const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, caller);
  function assertDeliveryCurrent() {
    document?.assertCurrent();
    caller?.signal.throwIfAborted();
    caller?.assertCallerAuthorized?.();
    assertHostTaskOwner(ctx.localDbAdmission, owner);
    if (lease && 'assertDeliveryCurrent' in lease && typeof lease.assertDeliveryCurrent === 'function')
      lease.assertDeliveryCurrent();
    else lease?.assertCurrent();
    try {
      if (ctx.currentAdmission() !== lease) throwIpcError('PRECONDITION_FAILED', 'Plugin admission changed');
    } catch (error) {
      if (!(error instanceof AdmissionError && error.code === 'WRITER_STILL_RUNNING' &&
          lease && 'assertDeliveryCurrent' in lease && typeof lease.assertDeliveryCurrent === 'function')) throw error;
      lease.assertDeliveryCurrent();
    }
    if (ctx.pluginLifecycleEnvironment?.()?.runtime !== env.runtime || !env.runtime.current() ||
        owner.dataOwnerId !== env.runtime.ownerId || (db && db.userId !== env.runtime.ownerId) || getCurrentDbClientSnapshot() !== db)
      throwIpcError('OWNER_CHANGED', 'Plugin runtime or database changed');
  }
  function assertCurrent() {
    check();
    lease?.assertCurrent();
    assertDeliveryCurrent();
  }
  return { profile, assertCurrent, assertDeliveryCurrent, lease, db, owner };
}

type Scope = ReturnType<typeof capture>;
function mount(ctx: MountContext, env: Environment, { lease, db, owner }: Scope) {
  const leases = new AsyncLocalStorage<Scope>();
  function validate(scope: Scope) {
    if (scope.lease !== lease || scope.db !== db || !matchesHostIpcOwnerStamp(owner, scope.owner))
      throwIpcError('PRECONDITION_FAILED', 'Plugin service expired');
    return scope;
  }
  const service = createHostPluginLifecycle({ ...env, admission: () => validate(leases.getStore() ?? capture(ctx, env)) });
  return { run<T>(scope: Scope, action: (service: Lifecycle) => T) {
    return leases.run(validate(scope), action, service);
  } };
}

const services = new WeakMap<Environment['runtime'], ReturnType<typeof mount>>();

export function withMountedPluginLifecycle<T>(ctx: MountContext, caller: HostIpcHandlerContext,
  document: RequestDocumentScope, action: (service: Lifecycle) => T): T {
  if (caller.caller !== 'local' || !caller.callerDocument || !caller.registerReplyCheck || !caller.assertCallerAuthorized ||
      caller.callerDocument !== document.registration.document || !matchesHostIpcOwnerStamp(caller.owner, document.registration.owner))
    throwIpcError('PRECONDITION_FAILED', 'Plugin request document changed');
  return runMounted(ctx, caller, action, document);
}

function runMounted<T>(ctx: MountContext, caller: HostIpcHandlerContext,
  action: (service: Lifecycle) => T, document?: RequestDocumentScope): T {
  const env = ctx.pluginLifecycleEnvironment?.();
  if (!env) throwIpcError('PRECONDITION_FAILED', 'Plugin runtime unavailable');
  const scope = capture(ctx, env, caller, document);
  if (document && (!scope.db || !scope.lease)) throwIpcError('PRECONDITION_FAILED', 'Plugin handover incomplete');
  scope.assertCurrent();
  caller.registerReplyCheck?.(() => {
    if (!document) {
      caller.assertCallerAuthorized?.();
      return ctx.pluginLifecycleEnvironment?.()?.runtime === env.runtime;
    }
    try { scope.assertDeliveryCurrent(); return true; } catch { return false; }
  });
  let mounted = services.get(env.runtime);
  if (!mounted) {
    mounted = mount(ctx, env, scope);
    services.set(env.runtime, mounted);
  }
  return mounted.run(scope, action);
}

function bindPlugins(ctx: MountContext) {
  function bind(run: (lifecycle: Lifecycle, args: readonly unknown[]) => unknown): HostIpcBinding {
    return (args, caller) => runMounted(ctx, caller, service => run(service, args));
  }
  return {
    'ghosts:legacy-recovery-status': bind(service => service.recoveryStatus()),
    'ghosts:restore-builtin': bind((service, [id]) => service.restoreBuiltin(id as string)),
    'ghosts:retry-legacy-recovery': bind(service => service.retryLegacyRecovery()),
    'ghosts:uninstall': bind((service, [id, target]) => service.uninstall(id as string, target)),
    'plugin-market:add-source': bind((service, [payload]) => service.addSource(payload)),
    'plugin-market:pick-local-source': bind((service, [selected]) => service.addPickedSource(selected as MarketSourceSelection)),
    'plugin-market:refresh-source': bind((service, [name]) => service.refreshSource(name)),
    'plugin-market:remove-source': bind((service, [name]) => service.removeSource(name)),
    'plugin-market:uninstall': bind((service, [id, target]) => service.uninstallMarket(id as string, target)),
  };
}

const ok = { result: { ok: 'required' } } as const;
const recovery = { result: {
  state: 'required', legacyPluginCount: 'required', canRetry: 'required', deferredReason: 'optional',
} satisfies ResultFields<LegacyGhostRecoveryStatus> };
const summary = {
  result: {
    name: 'required', source: 'required', addedAt: 'required', lastSyncedAt: 'required', lastRevision: 'required',
    pluginCount: 'required', skippedCount: 'required', unreadableCount: 'required', status: 'required', errorCode: 'required',
  } satisfies ResultFields<MarketSourceSummary>,
  'result.source|0': { type: 'required', url: 'required', ref: 'optional', sparsePaths: 'required' } satisfies ResultFields<Extract<MarketSource, { type: 'git' }>>,
  'result.source|1': { type: 'required', path: 'required' } satisfies ResultFields<Extract<MarketSource, { type: 'local' }>>,
};

export const pluginsMountFamily = {
  family: 'plugins-mount',
  ports: { pluginLifecycleEnvironment: 'lazy' },
  bind: bindPlugins,
  resultFields: {
    'ghosts:legacy-recovery-status': recovery, 'ghosts:restore-builtin': ok, 'ghosts:retry-legacy-recovery': recovery,
    'ghosts:uninstall': ok, 'plugin-market:add-source': summary, 'plugin-market:pick-local-source': summary, 'plugin-market:refresh-source': summary,
    'plugin-market:remove-source': ok, 'plugin-market:uninstall': ok,
  },
  replyChannels: [
    'ghosts:legacy-recovery-status', 'ghosts:restore-builtin', 'ghosts:retry-legacy-recovery', 'ghosts:uninstall',
    'plugin-market:add-source', 'plugin-market:pick-local-source', 'plugin-market:refresh-source', 'plugin-market:remove-source', 'plugin-market:uninstall',
  ],
  replyScope: ctx => {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
} satisfies HostFamilyAssembly;
