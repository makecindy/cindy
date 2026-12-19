import { AsyncLocalStorage } from 'node:async_hooks';
import path from 'node:path';
import { reviewBuddyChat, type ReviewModel } from '../../../desktop/src/main/maker-ipc/botReviewCore.js';
import type { MakerMemoryManager } from '@cindy/maker-core';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createBotMemoryCommands } from '../../../desktop/src/main/maker-ipc/botMemoryCommandsCore.js';
import { createBotMemoryService } from '../../../desktop/src/main/maker-ipc/botMemoryService.js';
import { readBotMemoryOwner } from '../../../desktop/src/main/maker-ipc/botMemoryOwnerCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { captureBotResourceRoot, runBotReadState } from '../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { createBotReadStateStorage } from '../../../desktop/src/main/maker-ipc/botReadStateStorage.js';
import { createCollaborationSettingsCommands } from '../../../desktop/src/main/maker-ipc/collaborationSettingsCore.js';
import { captureWorkspaceResources } from '../../../desktop/src/main/workspace-migration/service.js';
import type { BotReadStateChanged } from '../../../desktop/src/shared/botReadStateStorage.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding, HostIpcHandlerContext } from '../ipc-bindings/index.js';

export interface BotResourcesCollabPorts extends HostTaskWriteAdmissionDeps {
  profileDir: string;
  assertRuntime?(): void;
  makerMemory(): Pick<MakerMemoryManager, 'getStore'> | null;
  review?: ReviewModel;
  refreshCompanionResources(session: string): Promise<unknown> | void;
  trustedWindow(ctx: HostIpcHandlerContext): 'main' | 'secondary' | 'other' | null;
  publish(event: { type: 'plugin_push'; channel: 'maker:bot-read-state:changed'; payload: BotReadStateChanged;
    ownerStamp: HostIpcHandlerContext['owner'] }): void;
  log: Parameters<typeof createCollaborationSettingsCommands>[1];
}

export type BotSettingsPorts = Omit<BotResourcesCollabPorts, 'makerMemory' | 'refreshCompanionResources' | 'publish'>;

export function createBotRequestCapture(ports: Omit<BotSettingsPorts, 'log'>) {
  return function capture(ctx: HostIpcHandlerContext, write: boolean, windowOnly: boolean, committedReceipt = write) {
    const role = ports.assertRuntime ? ports.trustedWindow(ctx) : undefined;
    const stamp = { ...ctx.owner };
    const owner = stamp.dataOwnerId;
    if (!owner) throwIpcError('OWNER_CHANGED', 'Active account required');
    const checkPath = captureBotResourceRoot(ports.profileDir);
    const database = getCurrentDbClientSnapshot();
    const userDataDir = ownerScopedPath(ports.profileDir, owner);
    const generation = ports.profileHoldGeneration();
    const writable = write ? captureHostTaskWriteAdmission(ports, ctx) : undefined;
    const assertSender = () => {
      ctx.signal.throwIfAborted();
      const window = ports.trustedWindow(ctx);
      if (!window || (role !== undefined && window !== role) || (windowOnly && window !== 'main' && window !== 'secondary'))
        throwIpcError('PERMISSION_DENIED', 'Trusted application window required');
      ctx.assertCallerAuthorized?.();
    };
    const assertAccount = () => {
      ports.assertRuntime?.();
      if (ports.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(stamp, ports.readOwnerStamp())
        || database !== getCurrentDbClientSnapshot() || (database && database.userId !== owner))
        throwIpcError('OWNER_CHANGED', 'Active account changed');
      checkPath(userDataDir);
    };
    const assertHold = () => {
      if (ports.profileHoldGeneration() !== generation) throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed');
    };
    const assertDelivery = () => {
      assertSender();
      assertAccount();
    };
    const assertCurrent = () => {
      assertDelivery();
      assertHold();
      writable?.();
    };
    const assertRetained = () => {
      assertAccount();
      if (!ports.assertRuntime) {
        assertHold();
        if (write) ports.assertWritable();
      }
    };
    assertCurrent();
    ctx.registerReplyCheck?.(() => { try { (committedReceipt ? assertDelivery : assertCurrent)(); return true; } catch { return false; } });
    const canIndex = ports.assertRuntime && (() => {
      assertDelivery();
      if (ports.profileHoldGeneration() !== generation) return false;
      assertCurrent();
      return true;
    });
    return { canIndex, assertCurrent, assertDelivery, assertRetained, assertSender, checkPath, database, userDataDir, stamp, assertWriteAllowed: writable };
  };
}

export function createBotCollaborationBindings(ports: BotSettingsPorts): Record<string, HostIpcBinding> {
  const capture = createBotRequestCapture(ports);
  const settings = createCollaborationSettingsCommands(ports.profileDir, ports.log);
  const bindings: Record<string, HostIpcBinding> = {};
  for (const key of ['set', 'reset'] as const) {
    bindings['maker:collaboration-settings:' + key] = (args, ctx) => {
      const s = capture(ctx, true, false);
      return settings(key, args, s.assertSender, s.assertCurrent, s.assertDelivery);
    };
  }
  return bindings;
}

export function createBotResourcesCollabBindings(ports: BotResourcesCollabPorts): Record<string, HostIpcBinding> {
  const capture = createBotRequestCapture(ports);
  const scopes = new AsyncLocalStorage<ReturnType<typeof capture>>();
  function scope() {
    const value = scopes.getStore();
    if (!value) throwIpcError('PRECONDITION_FAILED', 'Missing resource request');
    return value;
  }
  const memory = createBotMemoryCommands(createBotMemoryService({
    async readBot(id) {
      const s = scope();
      if (!s.database) throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
      return readBotMemoryOwner(id, s.database.client, s.assertCurrent, async () => {
        const workspace = path.join(botProfileDir(s.userDataDir, id), 'workspace');
        const captured = await captureWorkspaceResources(s.userDataDir, id).catch(() =>
          throwIpcError('PRECONDITION_FAILED', 'Companion workspace is unavailable or changed; reconnect it and retry'));
        if (captured.directory === workspace) s.checkPath(workspace);
        else {
          try { captured.assertCurrent(); }
          catch { throwIpcError('PRECONDITION_FAILED', 'Companion workspace is unavailable or changed; reconnect it and retry'); }
        }
        s.assertCurrent();
        return workspace;
      });
    },
    async getStore(key) {
      scope().assertCurrent();
      const manager = ports.makerMemory();
      if (!manager) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory is not ready');
      return manager.getStore(key, { skipDisabledCheck: true });
    },
    requestRefresh: async session => { await ports.refreshCompanionResources(session); },
  }), scope);
  const state = createBotReadStateStorage({
    currentOwner: () => {
      const stamp = ports.readOwnerStamp();
      return { dataOwnerId: stamp.dataOwnerId, generation: stamp.ownerGeneration };
    },
    boundaryPending: () => ports.isOwnerBoundaryPending(),
    ownerRoot: () => path.join(scope().userDataDir, 'bot-read-state'),
    publish: payload => ports.publish({ type: 'plugin_push', channel: 'maker:bot-read-state:changed',
      payload, ownerStamp: scope().stamp }),
  });
  const bindings = createBotCollaborationBindings(ports);
  bindings['local-db:bots:memory:review'] = ([input], ctx) => scopes.run(capture(ctx, true, false, false), () => {
    const s = scope();
    if (!s.database || !ports.review) throwIpcError('PRECONDITION_FAILED', 'Review unavailable');
    return reviewBuddyChat(input, s.database.client, s.assertCurrent, ports.review);
  });
  bindings['local-db:bots:memory:lesson'] = ([input], ctx) => scopes.run(capture(ctx, true, false, true),
    () => memory.lesson(input, () => scope().database?.client));
  for (const key of ['list', 'read', 'update', 'delete'] as const) {
    bindings['local-db:bots:memory:' + key] = (args, ctx) => scopes.run(capture(ctx, true, false, key === 'update' || key === 'delete'),
      () => key === 'list' ? memory.list(args[0], args[1]) : key === 'read' ? memory.read(args[0], args[1])
        : key === 'update' ? memory.update(args[0]) : memory.delete(args[0]));
  }
  bindings['maker:bot-read-state'] = ([input], ctx) => {
    const write = !!input && typeof input === 'object' && 'action' in input && input.action === 'merge';
    const s = capture(ctx, write, true);
    return scopes.run(s, () => runBotReadState(state, input, s.assertSender, s.assertCurrent, s.checkPath, s.assertDelivery));
  };
  return bindings;
}
