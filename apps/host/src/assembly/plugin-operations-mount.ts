import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { and, eq, ne } from 'drizzle-orm';
import type { AdmissionLease } from '@cindy/maker-core/handover-gate';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { getAppCapabilities } from '../../../desktop/src/main/appCapabilities.js';
import { activeOwnerScopeKey } from '../../../desktop/src/main/appSessionState.js';
import { captureHandoffDirectory } from '../../../desktop/src/main/cindy-brain/ghostHandoffCommandsCore.js';
import { withGhostInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { readBoundPluginUsage } from '../../../desktop/src/main/cindy-brain/pluginLibraryCommandsCore.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { readCompanionPayloadGrants, setCompanionPayloadPlugin } from '../../../desktop/src/main/maker-host/runtime-plugin-settings.js';
import { companionPayloadPlugins } from '../../../desktop/src/main/maker-ipc/companionPayloadPluginsCore.js';
import { installedMarketManifestIdentity } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import { readUsageHistorySummary } from '../../../desktop/src/main/plugin-usage/historyReadCore.js';
import { pluginUsageIdentity } from '../../../desktop/src/main/plugin-usage/identity.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { GHOST_HANDOFF_REF_RE, GHOST_INSTALL_MANIFEST_MAX_BYTES, ghostRequiresCindyAccount } from '../../../desktop/src/shared/ghost.js';
import { installedGhostMutationTargetToken, installedGhostStoragePart, isGhostInstanceId, isPluginInstanceKey } from '../../../desktop/src/shared/pluginIdentity.js';
import type { PluginUsageHandle, PluginUsageSummary } from '../../../desktop/src/shared/pluginUsage.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { GHOSTS_RESULT_FIELDS } from '../ipc-bindings/ghosts.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { PluginOperationsServices } from './wiring/plugin-operations.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly pluginOperationsRuntime?: () => PluginOperationsServices['plugins']; }
}

function changed(): never {
  throwIpcError('PRECONDITION_FAILED', 'Plugin operation scope changed');
}

function capture(ctx: HostAssemblyContext, caller: HostIpcHandlerContext) {
  const runtime = ctx.pluginOperationsRuntime?.() ?? changed();
  const lease: (AdmissionLease & { assertDeliveryCurrent?(): void }) | null = ctx.currentAdmission();
  const admission = captureHostTaskWriteAdmission(ctx.localDbAdmission, caller);
  const checkScope = (writing: boolean) => {
    assertHostTaskOwner(ctx.localDbAdmission, caller.owner);
    caller.assertCallerAuthorized?.();
    if (lease) {
      if (!writing && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    } else if (ctx.currentAdmission() !== null) {
      changed();
    }
    if (ctx.pluginOperationsRuntime?.() !== runtime || !runtime.current() || runtime.ownerId !== caller.owner.dataOwnerId) changed();
  };
  const deliver = () => checkScope(false);
  checkScope(true);
  admission();
  const management = runtime.captureManagementMutation();
  const write = () => { checkScope(true); admission(); management(); };
  caller.registerReplyCheck?.(() => { deliver(); return true; });
  const target = (id: string) => {
    const ghost = runtime.getGhostReadOnly(id);
    if (!ghost || installedGhostStoragePart(ghost) !== id || !runtime.isAvailableForSessionReadOnly(id, [ghost])) return null;
    return ghost;
  };
  const token = (id: string) => {
    const ghost = runtime.manager.readInstalledInstanceTarget(id) ?? target(id);
    if (!ghost || (!getAppCapabilities().canUseCindyAccountServices && ghostRequiresCindyAccount(ghost.manifest))) return null;
    return installedGhostMutationTargetToken(ghost, activeOwnerScopeKey());
  };
  function database() {
    const db = getCurrentDbClientSnapshot() ?? changed();
    const check = () => {
      deliver();
      if (db !== getCurrentDbClientSnapshot() || db.userId !== caller.owner.dataOwnerId) changed();
    };
    check();
    caller.registerReplyCheck?.(() => { check(); return true; });
    return { client: db.client, check };
  }
  function installed(id: unknown) {
    if (!isPluginInstanceKey(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const original = target(id);
    const expected = original && installedGhostMutationTargetToken(original, activeOwnerScopeKey());
    if (!original || !expected) throwIpcError('NOT_FOUND', 'Installed plugin unavailable');
    const verify = () => { if (token(id) !== expected) changed(); };
    return { id, ghost: original, verify, check() { write(); verify(); } };
  }
  return { runtime, deliver, write, database, installed, token, target };
}

export const pluginOperationsMountFamily = {
  family: 'plugin-operations-mount',
  ports: { pluginOperationsRuntime: 'lazy' },
  bind: ctx => ({
    'ghosts:acknowledge-retirement': ([input], caller) => {
      const op = capture(ctx, caller);
      const { id, ghost, check } = op.installed(input);
      if (!ghost.retirement) throwIpcError('NOT_FOUND', 'No retirement for this plugin');
      return withGhostInstallLock(ghost.manifest.id, async () => {
        check();
        op.runtime.manager.acknowledgeRetirement(id);
        op.deliver();
        return { ok: true };
      });
    },
    'ghosts:handoff-delete': ([input, ref], caller) => {
      const op = capture(ctx, caller);
      if (!isGhostInstanceId(input) || typeof ref !== 'string' || !GHOST_HANDOFF_REF_RE.test(ref))
        throwIpcError('INVALID_PARAMS', 'Invalid handoff reference');
      const { runtime } = op;
      const keyFor = () => runtime.manager.readHandoffStorageKey(input, manifest =>
        getAppCapabilities().canUseCindyAccountServices || !ghostRequiresCindyAccount(manifest));
      const key = keyFor() ?? changed();
      const { ghost, check } = op.installed(key);
      const root = runtime.handoff.currentRoot();
      const scope = captureHandoffDirectory(root, key, {
        assertCurrent: op.deliver,
        assertWritable() { check(); if (keyFor() !== key) changed(); },
      });
      return withGhostInstallLock(ghost.manifest.id, async () => {
        scope.assertWritable!();
        const release = runtime.handoff.hold(key) ?? changed();
        try {
          const existed = await runtime.handoff.delete(key, ref, root, scope.assertWritable);
          scope.assertCurrent();
          return { existed };
        } finally { release(); }
      });
    },
    'ghosts:usage-summary': ([input], caller) => {
      const op = capture(ctx, caller);
      const db = op.database();
      const { ghost, verify } = op.installed(input);
      let handle: PluginUsageHandle | null = null;
      return readBoundPluginUsage<PluginUsageSummary | null>({
        assertCurrent() { db.check(); if (!handle) op.write(); },
        lock: run => withGhostInstallLock(ghost.manifest.id, run),
        identity() {
          verify();
          const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
          return pluginUsageIdentity(ghost, op.runtime.identity.marketInstallation(ghost),
            snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null, ctx.pluginAuthor.pluginBaseUrl().replace(/\/+$/, ''));
        },
        capture: () => handle,
        async bind(identity, valid) {
          handle = await db.client.tx<PluginUsageHandle | null>('pluginUsage.execute',
            { action: 'bind', identity, newId: randomUUID(), now: Date.now() }, undefined, valid);
        },
        async summary(subjectId) {
          const result = await readUsageHistorySummary(db.client, subjectId, hostname(), Date.now());
          const [row] = await db.client.query<{ generation: number }>(
            'SELECT history_generation AS generation FROM plugin_usage_subjects WHERE id=? AND binding_revision=?',
            [subjectId, handle!.identity.revision]);
          if (!row || row.generation !== handle!.historyGeneration) changed();
          return result;
        },
      });
    },
    'maker:companion-payload-plugins': ([bot, plugin, enabled, scope], caller) => {
      const op = capture(ctx, caller);
      const db = op.database();
      const resolve = (id: string) => op.runtime.taskPlugins.resolveGhostControlPointPlugin('will-model-request', id);
      let committed = false;
      const instance = typeof plugin === 'string' ? op.target(plugin) : null;
      const original = instance && installedGhostMutationTargetToken(instance, activeOwnerScopeKey());
      const run = () => companionPayloadPlugins({
        assertCurrent() {
          db.check();
          if (!committed) op.write();
        },
        async botExists(id) {
          const [row] = await db.client.drizzle.select({ id: botProfiles.id }).from(botProfiles)
            .where(and(eq(botProfiles.id, id), ne(botProfiles.status, 'archived'))).limit(1);
          return !!row;
        },
        capturePluginTarget(id) {
          if (op.token(id) !== original) changed();
          return original;
        },
        resolvePlugin: resolve, read: readCompanionPayloadGrants,
        async set(botId, id, allow, check, grantScope) {
          await setCompanionPayloadPlugin(botId, id, allow, () => {
            check();
            if (allow && resolve(id) !== id) changed();
          }, grantScope);
          committed = true;
        },
      }, bot, plugin ?? undefined, enabled ?? undefined, scope);
      return instance ? withGhostInstallLock(instance.manifest.id, run) : run();
    },
  }),
  resultFields: {
    'ghosts:acknowledge-retirement': { result: { ok: 'required' } },
    'ghosts:handoff-delete': { result: { existed: 'required' } },
    'ghosts:usage-summary': GHOSTS_RESULT_FIELDS['ghosts:usage-history-summary']!,
  },
  replyChannels: ['ghosts:acknowledge-retirement', 'ghosts:handoff-delete', 'ghosts:usage-summary', 'maker:companion-payload-plugins'],
  replyScope: ctx => {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
} satisfies HostFamilyAssembly;
