import { isDeepStrictEqual } from 'node:util';
import { SETUP_SNAPSHOT_CHANNEL, type SetupSnapshot } from '@cindy/device-link';
import { ownerScopedPath } from '../../../../desktop/src/main/dataOwnerPath.js';
import { captureProfileDirectory } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { createSetupMigrationReader, unwrapSetupSnapshotReply, type SetupDeviceFact } from '../../../../desktop/src/main/setup-migration/service.js';
import type { SetupPreviewSkill, TargetSkillFact } from '../../../../desktop/src/main/setup-migration/setupLocalSkillPortsCore.js';
import { projectProvider, type SourceProviderFact } from '../../../../desktop/src/main/setup-migration/snapshot.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostDeviceLink } from '../../device-link.js';
import { setupMigrationStateStore } from '../m10/deviceSetupMigration.js';
import type { Wave4Scope } from './runtimeOwners.js';
import { SETUP_HOST_EXECUTION_CHANNEL, type SetupHostExecutionPorts, type SetupWriterRetire } from './setupHostExecutionCore.js';
import type { SetupMigrationApplyResponse } from '../../../../desktop/src/shared/setupMigration.js';

export type SetupLink = Pick<ReturnType<typeof createHostDeviceLink>,
  'invokeRemoteWorker' | 'captureRemoteAgentAccess' | 'listCompanionDevices'>;
type Plan = { proof: string; planId: string; peer: string; expires: number; check(delivering?: boolean): void };
type Request = { ticket?: string; deviceId?: string; consume?: string; planId?: string; recheck?: boolean; pendingOnly?: boolean };
export type SetupHostExecutor = (ports: Omit<SetupHostExecutionPorts, 'service'>,
  source: { link: SetupLink; peer: string; owner: string; req: HostIpcHandlerContext; grant: Wave4Scope }) => Promise<SetupMigrationApplyResponse>;

function expired(): never {
  return throwIpcError('SETUP_PLAN_EXPIRED', 'Original migration request unavailable');
}

function requirePortable(snapshot: SetupSnapshot) {
  function rejectInline(value: unknown) {
    if (!value || typeof value !== 'object') return;
    for (const [field, child] of Object.entries(value)) {
      if (/^(?:authorization|cookie|apiKey|accessToken|refreshToken|bearerToken|clientSecret|token|password|privateKey)$/i
        .test(field.replace(/[-_]/g, '')) && typeof child === 'string' && child) invalid();
      rejectInline(child);
    }
  }
  function invalid(): never {
    return throwIpcError('SETUP_SNAPSHOT_INVALID', 'Non-portable migration preview');
  }
  for (const server of snapshot.mcpServers) {
    if (Object.keys(server.headers).length || !URL.canParse(server.url)) invalid();
    const url = new URL(server.url);
    if (url.username || url.password || url.search || url.hash) invalid();
  }
  for (const provider of snapshot.providers) {
    const projected = projectProvider(provider.config as SourceProviderFact);
    if (!isDeepStrictEqual(projected.config, provider.config)) invalid();
    rejectInline(provider.config);
  }
  rejectInline(snapshot.settings);
  rejectInline(snapshot.rendererPrefs);
}

export function createSetupMigrationHost(input: {
  profile: string;
  device(): string | null;
  link?(): SetupLink | null;
  holdGeneration(): number;
  previewSkills(wanted: readonly SetupPreviewSkill[]): Promise<ReadonlyMap<string, TargetSkillFact>>;
  execute?: SetupHostExecutor;
}) {
  const running = new WeakMap<object, Plan>();
  const pending = new WeakMap<object, Plan[]>();
  const continuations = new WeakSet<Plan>();
  const retiring = new Map<string, { retire: SetupWriterRetire; running?: Promise<void> }>();
  const settle = async (root: string, admission: () => void) => {
    const entry = retiring.get(root);
    if (!entry) return;
    entry.running ??= entry.retire(admission, () => setupMigrationStateStore(root).readStrict().lastRun?.applyReceipt ?? null)
      .then(() => { if (retiring.get(root) === entry) retiring.delete(root); }, () => {})
      .finally(() => { entry.running = undefined; });
    await entry.running;
  };
  return async (channel: string, args: unknown[], req: HostIpcHandlerContext, grant: Wave4Scope, senderId: number) => {
    grant.assertBeforeCommit();
    const owner = req.owner.dataOwnerId ?? expired();
    const registration = grant.registration;
    const db = getCurrentDbClientSnapshot();
    const self = input.device() ?? expired();
    const generation = input.holdGeneration();
    const bridge = req.platformClient?.captureSetupWindow?.() ?? expired();
    const original = () => {
      bridge.check();
      if (!db || db.userId !== owner || getCurrentDbClientSnapshot() !== db || input.device() !== self ||
          registration.signal.aborted) expired();
    };
    let checkSource: () => void = original;
    const delivery = () => { grant.assertCurrent(); checkSource(); };
    const write = () => { grant.assertBeforeCommit(); delivery(); };
    let committed = false;
    const verify = () => committed ? delivery() : write();
    req.registerReplyCheck!(() => {
      try { verify(); return true; } catch { return false; }
    });
    write();
    const root = ownerScopedPath(input.profile, owner);
    await settle(root, write);
    write();
    const body = args[0] as Request;
    const guide = channel === 'setup-migration:first-run-guide';
    const peer = body.deviceId;
    if (!guide && (!peer?.trim() || peer === self)) expired();
    if (channel === SETUP_HOST_EXECUTION_CHANNEL) {
      const execute = input.execute ?? expired();
      const link = input.link?.() ?? expired();
      const list = pending.get(registration) ?? [];
      const selected = list.find(item => item.planId === body.planId && item.peer === peer && !continuations.has(item)) ??
        expired();
      if (!body.ticket || !peer || !req.nativeHostInstance) expired();
      let continues = false;
      checkSource = () => {
        original();
        selected.check(committed);
        if (Date.now() >= selected.expires || link !== input.link?.()) expired();
      };
      write();
      const answer = await execute({
        root, profile: captureProfileDirectory(input.profile).identity, planId: selected.planId, senderId, source: peer, admission: write,
        binding: { owner, profile: root, instance: req.nativeHostInstance, document: registration.document },
        accept(next) {
          const index = list.indexOf(selected);
          if (index < 0) expired();
          list.splice(index, 1);
          continues = next;
        },
        retain(retire) { retiring.set(root, { retire }); },
        window: async (op, signal) => await bridge.call({ ...op, channel, ticket: body.ticket, document: registration.document,
          deviceId: peer }, signal ? AbortSignal.any([grant.signal, signal]) : grant.signal) as Record<string, unknown>,
      }, { link, peer, owner, req, grant });
      committed = true;
      delivery();
      if (continues) {
        continuations.add(selected);
        pending.set(registration, [...(pending.get(registration) ?? []), selected]);
      }
      return answer;
    }
    if (!guide && body.consume) {
      const list = pending.get(registration) ?? [];
      const selected = list.find(item => item.planId === body.consume && item.peer === peer) ?? expired();
      list.splice(list.indexOf(selected), 1);
      checkSource = () => { original(); selected.check(); if (Date.now() >= selected.expires) expired(); };
      write();
      running.set(registration, selected);
      return { planId: selected.planId };
    }
    if (!body.ticket) expired();
    const windowCall = async (action: string, data?: Record<string, unknown>) => {
      write();
      const reply = await bridge.call({ channel, ticket: body.ticket, document: registration.document,
        deviceId: peer, action, ...data }, grant.signal);
      write();
      return reply as Record<string, unknown>;
    };
    const { legacyMigrated, verifyPlan, proof, finish, targetSkillsVersion, targetSkillsMaxVersion } = await windowCall('open');
    if (verifyPlan !== undefined) {
      const selected = running.get(registration) ?? expired();
      if (guide || selected.peer !== peer || selected.planId !== verifyPlan || selected.proof !== proof) expired();
      checkSource = () => {
        original();
        selected.check(committed);
        if (Date.now() >= selected.expires || running.get(registration) !== selected) expired();
      };
      write();
      if (finish === true || finish === 'item') {
        const reply = await bridge.call({ channel, ticket: body.ticket, document: registration.document,
          deviceId: peer, action: 'settle', planId: selected.planId, proof }, grant.signal);
        if ((reply as { planId?: unknown } | null)?.planId !== selected.planId) expired();
        committed = true;
        delivery();
        if (finish === true) req.onReplyFinished?.(() => {
          if (running.get(registration) === selected) running.delete(registration);
        });
      }
      return { planId: selected.planId };
    }
    if (typeof legacyMigrated !== 'boolean') expired();
    const state = setupMigrationStateStore(root);
    const link = input.link?.() ?? expired();
    let directoryFailed = false;
    const guards = new Map<string, ReturnType<SetupLink['captureRemoteAgentAccess']>>();
    const source = () => {
      original();
      if (directoryFailed || link !== input.link?.()) expired();
      for (const guard of guards.values()) guard.assertDeliveryCurrent();
    };
    checkSource = source;
    const reader = createSetupMigrationReader({
      now: Date.now, ownerKey: () => owner, legacyMigrated: () => legacyMigrated,
      async looksNew() {
        const { looksNew } = await windowCall('inspect');
        return typeof looksNew === 'boolean' ? looksNew : expired();
      },
      readState: () => state.readStrict(),
      updateState: (edit, check) => state.updateAtomic(({ value }) => edit(value),
        { assertWritable: check, preserveDefaults: true }),
      async listDevices() {
        write();
        try {
          const devices = await link.listCompanionDevices();
          write();
          const seen = new Set<string>();
          return devices.filter(item => item.deviceId !== self).map((item): SetupDeviceFact => {
            if (!item.deviceId || seen.has(item.deviceId)) expired();
            seen.add(item.deviceId);
            return { ...item, platform: item.platform ?? '' };
          });
        } catch (error) {
          directoryFailed = true;
          throw error;
        }
      },
      async invokeRemote(id, request) {
        write();
        const admission = link.captureRemoteAgentAccess(id, true);
        let pin: typeof admission | undefined;
        const before = () => {
          write();
          admission();
          pin = link.captureRemoteAgentAccess(id, true);
        };
        const reply = await link.invokeRemoteWorker(id, SETUP_SNAPSHOT_CHANNEL, [request], before, true, registration.signal);
        const sent = pin ?? expired();
        if (request.action === 'caps') guards.set(id, sent);
        write();
        sent.assertDeliveryCurrent();
        return unwrapSetupSnapshotReply(reply);
      },
    });
    const scope = { document: registration, generation: req.owner.ownerGeneration, senderId,
      assertCurrent: write, assertDelivery: delivery };
    if (guide) {
      const answer = await reader.firstRunGuide({ recheck: body.recheck, pendingOnly: body.pendingOnly },
        scope, () => { committed = true; });
      verify();
      return answer;
    }
    const { device, snapshot } = await reader.readPreview(peer ?? expired(), { forceRefresh: true }, scope);
    requirePortable(snapshot);
    const target: {
      targetSkillsV1?: (boolean | null)[] | null;
      targetSkillsV2?: (boolean | 'conflict' | null)[] | null;
    } = {};
    const supportsTargetSkillsV2 = typeof targetSkillsMaxVersion === 'number' && targetSkillsMaxVersion >= 2;
    if ((supportsTargetSkillsV2 || targetSkillsVersion === 1) && snapshot.skills.length) {
      write();
      const local = await input.previewSkills(snapshot.skills).catch(() => null);
      write();
      if (supportsTargetSkillsV2) {
        target.targetSkillsV2 = local && snapshot.skills.map((skill) => {
          const fact = local.get(skill.name);
          if (!fact) return null;
          return fact.conflict ? 'conflict' : fact.enabled;
        });
      } else {
        target.targetSkillsV1 = local && snapshot.skills.map((skill) => {
          const fact = local.get(skill.name);
          if (!fact) return null;
          return fact.conflict ? !skill.enabled : fact.enabled;
        });
      }
    }
    const { planId, proof: binding } = await windowCall('plan', { name: device.name, snapshot, ...target });
    if (typeof binding !== 'string' || binding.length !== 36) expired();
    if (typeof planId !== 'string' || !planId || planId.length > 64) expired();
    const list = (pending.get(registration) ?? []).filter(item => item.expires > Date.now()).slice(-3);
    list.push({ proof: binding, planId, peer: device.deviceId, expires: Date.now() + 30 * 60_000,
      check(delivering) {
        source();
        if (!delivering && generation !== input.holdGeneration()) expired();
      },
    });
    pending.set(registration, list);
    return { planId };
  };
}
