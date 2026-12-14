import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { LegacyGhostRecoveryStatus } from '../../../desktop/src/shared/legacyGhostRecovery.js';
import type { MarketSourceSummary, MarketSource } from '../../../desktop/src/shared/pluginMarket.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { createHostPluginLifecycle } from './plugin-lifecycle-stage5.js';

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

function bindPlugins(ctx: MountContext) {
  const leases = new AsyncLocalStorage<{ profile: string; assertCurrent(): void }>();
  const services = new WeakMap<Environment['runtime'], Lifecycle>();

  function capture(env: Environment, caller?: HostIpcHandlerContext) {
    const lease = ctx.currentAdmission();
    const profile = lease ? lease.profile : resolveProfileDir(ctx.profileDir);
    const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, caller);
    return { profile, assertCurrent() {
      check();
      caller?.assertCallerAuthorized?.();
      if (lease) lease.assertCurrent();
      else if (ctx.currentAdmission() !== null) throwIpcError('PRECONDITION_FAILED', 'Plugin admission changed');
      if (ctx.pluginLifecycleEnvironment?.()?.runtime !== env.runtime)
        throwIpcError('OWNER_CHANGED', 'Plugin runtime changed');
    } };
  }

  function bind(run: (lifecycle: Lifecycle, args: readonly unknown[]) => unknown): HostIpcBinding {
    return (args, caller) => {
      const env = ctx.pluginLifecycleEnvironment?.();
      if (!env) throwIpcError('PRECONDITION_FAILED', 'Plugin runtime unavailable');
      const lease = capture(env, caller);
      lease.assertCurrent();
      caller.registerReplyCheck?.(() => {
        caller.assertCallerAuthorized?.();
        return ctx.pluginLifecycleEnvironment?.()?.runtime === env.runtime;
      });
      let service = services.get(env.runtime);
      if (!service) {
        service = createHostPluginLifecycle({ ...env, admission: () => leases.getStore() ?? capture(env) });
        services.set(env.runtime, service);
      }
      return leases.run(lease, run, service, args);
    };
  }
  return {
    'ghosts:legacy-recovery-status': bind(service => service.recoveryStatus()),
    'ghosts:restore-builtin': bind((service, [id]) => service.restoreBuiltin(id as string)),
    'ghosts:retry-legacy-recovery': bind(service => service.retryLegacyRecovery()),
    'ghosts:uninstall': bind((service, [id, target]) => service.uninstall(id as string, target)),
    'plugin-market:add-source': bind((service, [payload]) => service.addSource(payload)),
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
    'ghosts:uninstall': ok, 'plugin-market:add-source': summary, 'plugin-market:refresh-source': summary,
    'plugin-market:remove-source': ok, 'plugin-market:uninstall': ok,
  },
  replyChannels: [
    'ghosts:legacy-recovery-status', 'ghosts:restore-builtin', 'ghosts:retry-legacy-recovery', 'ghosts:uninstall',
    'plugin-market:add-source', 'plugin-market:refresh-source', 'plugin-market:remove-source', 'plugin-market:uninstall',
  ],
  replyScope: ctx => {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
} satisfies HostFamilyAssembly;
