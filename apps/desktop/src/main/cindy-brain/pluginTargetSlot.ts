import { createHash, randomUUID } from 'node:crypto';
import { pluginTargetWorktreeStatus, type PluginTargetWorktreeStatus } from '../../shared/pluginTargets.js';
import type {
  PluginTargetCandidate,
  PluginTargetDelivery,
  PluginTargetKind,
  PluginTargetRef,
  PluginTargetRequest,
  PluginTargetView,
} from '../../shared/pluginTargets.js';
import { isPluginTaskAgentDeviceId, isPluginTaskPermissionMode, type PluginTaskPermissionMode, type PluginTaskRoute } from '../../shared/pluginTasks.js';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';
import { validPluginMessageContext } from '../../shared/pluginMessage.js';
import { getActiveDataOwnerPushStamp, activeOwnerScopeKey } from '../appSessionState.js';
import { withParsedPluginMessageAttachments, type PluginMessageItem } from '../cindy-media/pluginMessageAttachmentsCore.js';
import { checkWorktreeBaseRefArg } from '../worktree/sourceRef.js';

export interface PluginTargetTerminal {
  instanceId: string;
  generation: number;
  outcome: 'completed' | 'failed' | 'cancelled' | 'interrupted';
  outputMessageId?: string;
}
export interface PluginTargetReceipt extends PluginTargetWorktreeStatus {
  terminal?: PluginTargetTerminal;
  id: string;
  pluginId: string;
  requestKey: string;
  hash: string | null;
  taskId?: string;
  target?: PluginTargetRef;
  approvalRevision?: string;
  delegation?: { version: 1; task: string };
  status: 'pending' | 'accepted' | 'cancelled';
  delivery?: PluginTargetDelivery;
  invocationId?: string;
}
export interface PluginTargetStore {
  get(pluginId: string, requestKey: string): Promise<PluginTargetReceipt | undefined>;
  getById(id: string): Promise<PluginTargetReceipt | undefined>;
  reserve(receipt: PluginTargetReceipt): Promise<boolean>;
  cancel(pluginId: string, requestKey: string): Promise<PluginTargetReceipt>;
  accept(
    id: string,
    delivery: PluginTargetDelivery,
    worktreeBaseStaleReason?: PluginTargetWorktreeStatus['worktreeBaseStaleReason'],
  ): Promise<void>;
}
export interface PluginTargetAdapter {
  store(): PluginTargetStore;
  approvalRevision(pluginId: string): string | null;
  delegationRevision?(pluginId: string): string | null;
  delegationReviewAvailable?(): boolean;
  candidates(kind: PluginTargetKind): Promise<PluginTargetCandidate[]>;
  targetForSession(sessionId: string): Promise<PluginTargetRef>;
  assertCreatePermission(pluginId: string, permissionMode: PluginTaskPermissionMode): void;
  assertProjectDispatch(pluginId: string, taskId: string): Promise<void>;
  create(
    pluginId: string,
    project: string,
    taskId: string,
    title: string,
    route: PluginTaskRoute | undefined,
    guard: () => void,
    autoTitle?: boolean,
    permissionMode?: PluginTaskPermissionMode,
    worktree?: { useWorktree: true; baseRef?: string },
  ): Promise<void | { staleBaseReason: string }>;
  session(kind: 'task' | 'bot', id: string): Promise<string>;
  send(
    pluginId: string,
    taskId: string,
    clientId: string,
    text: string,
    guard: () => void,
    validateTarget: () => Promise<void>,
    delivery: PluginTargetDelivery,
    images?: PluginMessageItem[],
    options?: { context?: string },
  ): Promise<PluginTargetDelivery>;
  withdraw(taskId: string, clientId: string, guard: () => void): Promise<void>;
  deliverySettled?(taskId: string, clientId: string, guard: () => void): Promise<boolean>;
  prepareInvocation?(pluginId: string, id: string, parentId?: string, operation?: string, sessionId?: string): string;
  acceptInvocation?(pluginId: string, id: string, operationId?: string): void;
  scheduleAutoTitle?(pluginId: string, taskId: string, text: string, placeholderText: string): void;
}
const fail = (code: string): never => {
  throw Object.assign(new Error(code), { code });
};
const keyString = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\0');
const validTaskScope = (task: unknown): task is string =>
  typeof task === 'string' && !!task.trim() && task.length <= 8000 && !task.includes('\0');
const kinds = ['project', 'task', 'bot'];
const isTarget = (value: unknown): value is PluginTargetRef => {
  const target = value as PluginTargetRef | null;
  return !!target && kinds.includes(target.kind) && typeof target.id === 'string' &&
    target.id.length > 0 && target.id.length <= 4096 && !target.id.includes('\0');
};
type TargetReservation =
  | { previous: PluginTargetReceipt }
  | { receipt: PluginTargetReceipt; candidate: PluginTargetView };

export class PluginTargetSlot {
  adapter: PluginTargetAdapter | null = null;
  private inFlight = new Map<string, {
    hash: string;
    operation: { cancelled: boolean };
    reservation: Promise<TargetReservation>;
    result: Promise<unknown>;
  }>();
  supportsDelegationExecution(): boolean {
    return this.adapter?.delegationReviewAvailable?.() === true;
  }
  async assertQueuedDelivery(taskId: string, clientId: string): Promise<void> {
    await this.assertTargetReceipt(taskId, clientId, 'dispatch');
  }
  private async assertTargetReceipt(taskId: string, clientId: string, phase: 'create' | 'dispatch'): Promise<void> {
    if (!this.adapter) fail('HOST_NOT_READY');
    const adapter = this.adapter!;
    const store = adapter.store();
    const receipt = await store.getById(clientId);
    const assertReceipt = (current: PluginTargetReceipt | undefined) => {
      if (!receipt?.target || !current || current.status === 'cancelled' || current.taskId !== taskId ||
        current.hash !== receipt.hash || !current.approvalRevision ||
        adapter.approvalRevision(current.pluginId) !== current.approvalRevision ||
        (current.delegation && (current.delegation.version !== 1 || !validTaskScope(current.delegation.task) || current.target?.kind !== 'bot' ||
          !this.supportsDelegationExecution() || adapter.delegationRevision?.(current.pluginId) !== current.approvalRevision))) fail('PERMISSION_DENIED');
    };
    assertReceipt(receipt);
    const target = receipt!.target!;
    if (!(await adapter.candidates(target.kind)).some(item => item.id === target.id)) fail('TARGET_UNAVAILABLE');
    if (target.kind !== 'project' && await adapter.session(target.kind, target.id) !== taskId) fail('TARGET_UNAVAILABLE');
    if (target.kind === 'project' && phase === 'dispatch')
      await adapter.assertProjectDispatch(receipt!.pluginId, taskId);
    assertReceipt(await store.getById(clientId));
  }
  async handle(pluginId: string, raw: unknown, authorized: () => void): Promise<unknown> {
    authorized();
    if (!this.adapter) return fail('HOST_NOT_READY');
    const adapter = this.adapter;
    const request = raw as PluginTargetRequest;
    if (!request || !['capabilities', 'list', 'resolve', 'send', 'get', 'cancel'].includes(request.kind))
      return fail('INVALID_PARAMS');
    if (request.kind === 'capabilities') return { remoteRoutes: true, delegation: { version: 1, execution: this.supportsDelegationExecution(), targetKinds: ['bot'], delivery: ['queue'], receiptQuery: true, settled: true } };
    const resolve = async (target: PluginTargetRef): Promise<PluginTargetView> => {
      const candidates = await adapter.candidates(target.kind);
      authorized();
      const found = candidates.find((item) => item.id === target.id);
      if (!found) return fail('TARGET_UNAVAILABLE');
      return { kind: target.kind, id: found.id, label: found.label, detail: found.detail };
    };
    if (request.kind === 'list') {
      if (!kinds.includes(request.targetKind)) return fail('INVALID_PARAMS');
      const candidates = await adapter.candidates(request.targetKind);
      authorized();
      return { targets: candidates.map((item) => ({ ...item, kind: request.targetKind })) };
    }
    if (request.kind === 'resolve') {
      if (request.session !== undefined) {
        if (request.target !== undefined || !keyString(request.session)) return fail('INVALID_PARAMS');
        const target = await adapter.targetForSession(request.session);
        authorized();
        const view = await resolve(target);
        if (target.kind === 'bot' && await adapter.session('bot', target.id) !== request.session)
          return fail('TARGET_UNAVAILABLE');
        authorized();
        return view;
      }
      if (!isTarget(request.target)) return fail('INVALID_PARAMS');
      return resolve(request.target);
    }
    if (!keyString(request.requestKey)) return fail('INVALID_PARAMS');
    const store = adapter.store();
    const runtimeKey = JSON.stringify([
      activeOwnerScopeKey(), getActiveDataOwnerPushStamp().ownerGeneration, pluginId, request.requestKey,
    ]);
    if (request.kind === 'get') {
      const receipt = await store.get(pluginId, request.requestKey);
      authorized();
      if (!receipt) return { found: false };
      const settled = !!receipt.terminal || (receipt.status === 'cancelled' && !this.inFlight.has(runtimeKey) &&
        (!receipt.taskId || await adapter.deliverySettled?.(receipt.taskId, receipt.id, authorized) === true));
      authorized();
      return { found: true, executionId: receipt.id, requestKey: receipt.requestKey,
        target: receipt.target, taskId: receipt.taskId, status: receipt.status,
        ...pluginTargetWorktreeStatus(receipt.worktreeBaseStaleReason),
        delivery: receipt.delivery, settled, ...(receipt.terminal ? { result: receipt.terminal } : {}) };
    }
    if (request.kind === 'cancel') {
      const pending = this.inFlight.get(runtimeKey);
      if (pending) pending.operation.cancelled = true;
      const receipt = await store.cancel(pluginId, request.requestKey);
      authorized();
      if (receipt.taskId) {
        await adapter.withdraw(receipt.taskId, receipt.id, authorized);
        authorized();
      }
      const settled = !pending && (!receipt.taskId ||
        await adapter.deliverySettled?.(receipt.taskId, receipt.id, authorized) === true);
      authorized();
      return { cancelled: true, runningWorkMayHaveStarted: !!receipt.taskId,
        ...(settled ? { settled: true, requestKey: receipt.requestKey, clientId: receipt.id } : {}) };
    }
    if (
      !isTarget(request.target) ||
      typeof request.text !== 'string' || !request.text.trim() || request.text.length > 64000 ||
      !validPluginMessageContext(request.text, request.context) ||
      (request.autoTitle !== undefined && typeof request.autoTitle !== 'boolean') ||
      (request.autoTitle === true && (request.target.kind !== 'project' || request.title !== undefined)) ||
      (request.permissionMode !== undefined &&
        (request.target.kind !== 'project' || !isPluginTaskPermissionMode(request.permissionMode))) ||
      (request.delivery !== undefined && !['queue', 'steer'].includes(request.delivery)) ||
      (request.invocationId !== undefined && !keyString(request.invocationId)) ||
      (request.title !== undefined && (typeof request.title !== 'string' || request.title.length > 200)) ||
      (request.useWorktree !== undefined && typeof request.useWorktree !== 'boolean') ||
      (request.baseRef !== undefined && typeof request.baseRef !== 'string') ||
      (request.target.kind !== 'project' && (request.useWorktree === true || request.baseRef !== undefined))
    ) return fail('INVALID_PARAMS');
    const target = request.target;
    const baseRefCheck = checkWorktreeBaseRefArg(request.baseRef, request.useWorktree);
    if (!baseRefCheck.ok) return fail('INVALID_PARAMS');
    const useWorktree = request.useWorktree === true;
    const baseRef = baseRefCheck.value;
    const worktree = useWorktree ? { useWorktree: true as const, ...(baseRef !== undefined ? { baseRef } : {}) } : undefined;
    const delegation = request.delegation;
    const defaultsToSteer = target.kind !== 'project' && delegation === undefined;
    const delivery = request.delivery ?? (defaultsToSteer ? 'steer' : 'queue');
    const previousDelivery = request.delivery ?? 'queue';
    if (delegation !== undefined) {
      if (!delegation || typeof delegation !== 'object' || Array.isArray(delegation) ||
          Object.keys(delegation).some(key => key !== 'task') || !validTaskScope(delegation.task) ||
          target.kind !== 'bot' || delivery !== 'queue') return fail('INVALID_PARAMS');
      if (adapter.delegationReviewAvailable?.() !== true) return fail('UNSUPPORTED_CAPABILITY');
      if (!adapter.delegationRevision?.(pluginId)) return fail('PERMISSION_DENIED');
    }
    const delegationTask = delegation?.task;
    const delegationRevision = delegation ? adapter.delegationRevision?.(pluginId) : undefined;
    if (target.kind === 'project' && delivery === 'steer') return fail('INVALID_PARAMS');
    if (request.route !== undefined) {
      const route = request.route;
      if (
        target.kind !== 'project' || !route || !['cc', 'codex', 'pi', 'acp'].includes(route.agentKind) ||
        (route.agentDeviceId !== undefined && !isPluginTaskAgentDeviceId(route.agentDeviceId)) ||
        (route.modelGroup !== undefined && (!keyString(route.modelGroup) || route.modelGroup.length > 128 || !route.modelGroup.trim())) ||
        !keyString(route.providerId) || (route.agentKind === 'acp' && (!route.providerId.startsWith('acp-plugin:') || route.fastMode !== false)) ||
        typeof route.model !== 'string' || !route.model.trim() ||
        route.model.length > 256 || typeof route.effort !== 'string' || route.effort.length > 32 ||
        (typeof route.fastMode !== 'boolean' && route.fastMode !== 'ultrafast')
      ) return fail('INVALID_PARAMS');
    }
    const legacyRoute = request.route && {
      agentKind: request.route.agentKind, providerId: request.route.providerId,
      model: request.route.model, effort: request.route.effort, fastMode: request.route.fastMode,
    };
    const route = request.route && {
      ...legacyRoute!,
      ...(request.route.agentDeviceId !== undefined ? { agentDeviceId: request.route.agentDeviceId } : {}),
      ...(request.route.modelGroup !== undefined ? { modelGroup: request.route.modelGroup } : {}),
    };
    return withParsedPluginMessageAttachments(request.attachments, async images => {
      const contentIdentity = (selection: typeof route, mode: PluginTargetDelivery) => [
        target.kind, target.id, request.text, request.title, selection, mode,
        images.map(({ hash, name }) => [hash, name]),
        ...(request.context ? [{ context: request.context }] : []),
        ...(delegation ? [{ delegation: { task: delegationTask } }] : []),
        ...(request.autoTitle ? [{ autoTitle: true }] : []),
        ...(request.permissionMode !== undefined ? [{ permissionMode: request.permissionMode }] : []),
        ...(useWorktree ? [{ useWorktree: true }, ...(baseRef !== undefined ? [{ baseRef }] : [])] : [])];
      const fingerprint = (identity: unknown[]) => createHash('sha256')
        .update(JSON.stringify(request.invocationId === undefined ? identity : [...identity, request.invocationId]))
        .digest('hex');
      const hash = `${defaultsToSteer ? 'v3' : 'v2'}:${fingerprint(contentIdentity(route, delivery))}`;
      const pending = this.inFlight.get(runtimeKey);
      const operation = pending?.operation ?? { cancelled: false };
      const guard = () => {
        authorized();
        if (operation.cancelled) fail('SUPERSEDED');
        if (delegation && (!this.supportsDelegationExecution() || !delegationRevision ||
          adapter.delegationRevision?.(pluginId) !== delegationRevision)) fail('PERMISSION_DENIED');
      };
      const replay = (previous: PluginTargetReceipt) => {
        if (previous.status === 'cancelled') return fail('SUPERSEDED');
        if (previous.hash !== hash) {
          const previousHash = previous.hash?.startsWith('v2:')
            ? `v2:${fingerprint(contentIdentity(route, previousDelivery))}`
            : fingerprint(contentIdentity(legacyRoute, previousDelivery));
          if (previous.hash !== previousHash) return fail('REQUEST_KEY_CONFLICT');
        }
        if (previous.status === 'accepted')
          return { taskId: previous.taskId, accepted: true, delivery: previous.delivery,
            ...pluginTargetWorktreeStatus(previous.worktreeBaseStaleReason),
            ...(previous.delegation ? { executionId: previous.id, requestKey: previous.requestKey, target: previous.target } : {}) };
        return fail('DELIVERY_UNCERTAIN');
      };
      if (pending) {
        guard();
        const reservation = await pending.reservation;
        guard();
        if ('previous' in reservation) return replay(reservation.previous);
        if (pending.hash !== hash) return fail('REQUEST_KEY_CONFLICT');
        return pending.result;
      }
      const reserve = async (): Promise<TargetReservation> => {
        const existing = await store.get(pluginId, request.requestKey);
        guard();
        if (existing) return { previous: existing };
        const candidate = await resolve(target);
        guard();
        const approvalRevision = adapter.approvalRevision(pluginId);
        if (!approvalRevision || (delegation && delegationRevision !== approvalRevision)) return fail('PERMISSION_DENIED');
        if (request.permissionMode !== undefined) adapter.assertCreatePermission(pluginId, request.permissionMode);
        const receipt: PluginTargetReceipt = {
          id: `plugin-target:${randomUUID()}`, pluginId, requestKey: request.requestKey,
          ...(delegation ? { delegation: { version: 1 as const, task: delegationTask! } } : {}),
          hash, target, approvalRevision, status: 'pending',
          taskId: target.kind === 'project' ? randomUUID() : await adapter.session(target.kind, target.id),
        };
        receipt.invocationId = adapter.prepareInvocation?.(pluginId, receipt.id.slice('plugin-target:'.length),
          request.invocationId, 'targets.send', receipt.taskId);
        guard();
        const reserved = await store.reserve(receipt);
        guard();
        if (reserved) return { receipt, candidate };
        const previous = await store.get(pluginId, request.requestKey);
        guard();
        if (!previous) return fail('DELIVERY_UNCERTAIN');
        return { previous };
      };
      const reservation = reserve();
      const deliver = async () => {
        const entry = await reservation;
        guard();
        if ('previous' in entry) return replay(entry.previous);
        const { receipt, candidate } = entry;
        const taskId = receipt.taskId!;
        const validateTarget = async () => {
          guard();
          await this.assertQueuedDelivery(taskId, receipt.id);
          guard();
        };
        let worktreeStatus: PluginTargetWorktreeStatus = {};
        if (target.kind === 'project') {
          await this.assertTargetReceipt(taskId, receipt.id, 'create');
          guard();
          const title = request.autoTitle ? DEFAULT_DRAFT_SESSION_TITLE : request.title || candidate.label;
          if (worktree) {
            const created = await adapter.create(pluginId, target.id, taskId, title, route, guard,
              request.autoTitle || undefined, request.permissionMode, worktree);
            worktreeStatus = pluginTargetWorktreeStatus(created?.staleBaseReason);
          } else if (request.permissionMode !== undefined)
            await adapter.create(pluginId, target.id, taskId, title, route, guard, request.autoTitle || undefined, request.permissionMode);
          else if (request.autoTitle) await adapter.create(pluginId, target.id, taskId, title, route, guard, true);
          else await adapter.create(pluginId, target.id, taskId, title, route, guard);
        }
        await validateTarget();
        const actualDelivery = await adapter.send(
          pluginId, taskId, receipt.id, request.text, guard, validateTarget,
          delivery, images,
          request.context ? { context: request.context } : undefined,
        );
        authorized();
        if (receipt.invocationId) {
          try { adapter.acceptInvocation?.(pluginId, receipt.invocationId, receipt.id.slice('plugin-target:'.length)); } catch { }
        }
        await store.accept(receipt.id, actualDelivery, worktreeStatus.worktreeBaseStaleReason);
        authorized();
        const current = await store.getById(receipt.id);
        authorized();
        if (operation.cancelled || current?.status === 'cancelled') {
          await adapter.withdraw(taskId, receipt.id, authorized);
          return fail('SUPERSEDED');
        }
        if (request.autoTitle) {
          try { adapter.scheduleAutoTitle?.(pluginId, taskId, request.text, request.text); }
          catch { }
        }
        return { taskId, accepted: true, delivery: actualDelivery, ...worktreeStatus,
          ...(receipt.delegation ? { executionId: receipt.id, requestKey: receipt.requestKey, target: receipt.target } : {}) };
      };
      const result = deliver().finally(() => this.inFlight.delete(runtimeKey));
      this.inFlight.set(runtimeKey, { operation, hash, reservation, result });
      return result;
    });
  }
}
