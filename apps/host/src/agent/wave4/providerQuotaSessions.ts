import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import type { PartitionPorts, ProviderOperation } from '../../../../desktop/src/main/host-window-adapters/m7ProviderPartition.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createProviderQuotaCapture, createProviderQuotaFlows, type ProviderAuthority, type ProviderCaller } from '../m7/providerAccountFlows.js';

type Request = RequestDocumentScope & { assertBeforeCommit(): void };
type Binding = { senderId: number; signal: AbortSignal };
type Usage = Parameters<PartitionPorts['read']>[1];
type QuotaHandlers = ReturnType<typeof createProviderQuotaFlows>['handlers'];
type Connection = Parameters<QuotaHandlers['maker:provider:bailian-quota-connection']>[1];
type ActiveRequest = { scope: Request; reply: NonNullable<HostIpcHandlerContext['registerReplyCheck']> };

interface Inputs {
  scope(ctx: HostIpcHandlerContext): Request | null;
  binding(registration: DocumentRegistration): Binding | null;
  current(senderId: number): ProviderAuthority | null;
  quota: PartitionPorts;
}

function reject(): never {
  throw new Error('Original provider quota session required');
}

export function createProviderQuotaBoundary(inputs: Omit<Inputs, 'quota'>) {
  const database = getCurrentDbClientSnapshot();
  if (!database) reject();
  const { client, userId, clientEpoch } = database;
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  if (!dataOwnerId || dataOwnerId !== userId) reject();
  const lifetime = new AbortController();
  const requests = new WeakMap<AbortSignal, ActiveRequest>();

  function bind(operation: ProviderOperation): ProviderOperation {
    const active = requests.get(operation.signal);
    if (!active) reject();
    const { scope, reply } = active;
    const signal = AbortSignal.any([operation.signal, scope.signal]);
    const assertDelivery = () => {
      signal.throwIfAborted();
      scope.assertCurrent();
      operation.assertDelivery();
    };
    const assertCurrent = () => {
      signal.throwIfAborted();
      scope.assertBeforeCommit();
      operation.assertCurrent();
    };
    assertCurrent();
    reply(() => { try { assertDelivery(); return true; } catch { return false; } });
    return Object.freeze({ ...operation, signal, assertCurrent, assertDelivery });
  }

  function caller(ctx: HostIpcHandlerContext): ProviderCaller {
    lifetime.signal.throwIfAborted();
    const scope = inputs.scope(ctx);
    if (!scope || ctx.caller !== 'local' || !ctx.assertCallerAuthorized ||
        ctx.callerDocument !== scope.registration.document || !ctx.registerReplyCheck || !ctx.onReplyFinished) reject();
    scope.assertBeforeCommit();
    const { registration } = scope;
    const binding = inputs.binding(registration);
    if (!binding || !Number.isSafeInteger(binding.senderId)) reject();
    const { senderId, signal: partitionLife } = binding;
    const window = inputs.current(senderId);
    if (!window || window.senderId !== senderId || window.document !== registration || window.owner !== userId || window.ownerGeneration !== ownerGeneration ||
        window.owner !== registration.owner.dataOwnerId || window.ownerGeneration !== registration.owner.ownerGeneration) reject();
    const ticketLife = AbortSignal.any([lifetime.signal, registration.signal, partitionLife]);
    requests.set(ticketLife, { scope, reply: ctx.registerReplyCheck });
    ctx.onReplyFinished(() => requests.delete(ticketLife));
    return {
      original: Object.freeze({ ...window }), signal: ticketLife,
      registerReplyCheck(check) {
        const active = requests.get(ticketLife);
        if (!active) reject();
        active.reply(check);
      },
      assertCallerAuthorized() {
        ticketLife.throwIfAborted();
        const owner = getActiveDataOwnerPushStamp();
        if (isDeviceLinkInvoke() || isAppSessionBoundaryPending() ||
            owner.dataOwnerId !== userId || owner.ownerGeneration !== ownerGeneration) reject();
        const next = inputs.binding(registration);
        const db = getCurrentDbClientSnapshot();
        if (!next || next.senderId !== senderId || next.signal !== partitionLife ||
            db?.client !== client || db.clientEpoch !== clientEpoch || db.userId !== userId) reject();
        requests.get(ticketLife)?.scope.assertCurrent();
      },
    };
  }

  const capture = createProviderQuotaCapture(inputs);
  return { bind, caller, capture: (ctx: HostIpcHandlerContext) => bind(capture(caller(ctx))), close: () => lifetime.abort() };
}

export function createProviderQuotaSessions(inputs: Inputs) {
  const { bind, caller, close } = createProviderQuotaBoundary(inputs);
  const { quota } = inputs;
  const { handlers } = createProviderQuotaFlows({
    current: sender => inputs.current(sender),
    quota: {
      source: (target, request) => quota.source(target, request),
      read: (operation, request) => quota.read(bind(operation), request),
      bailian: (operation, ...args) => quota.bailian(bind(operation), ...args),
      qianfan: (operation, ...args) => quota.qianfan(bind(operation), ...args),
    },
  });

  function connection(ctx: HostIpcHandlerContext, provider: 'bailian' | 'qianfan', input: Connection) {
    const request = { ...input };
    if (request.action === 'confirm') {
      if (provider !== 'bailian' || !request.confirmationId) reject();
    } else if (request.confirmationId !== undefined) reject();
    return handlers[`maker:provider:${provider}-quota-connection`](caller(ctx), request);
  }

  return {
    'maker:provider:account-usage'(ctx: HostIpcHandlerContext, input: Usage) {
      if ('confirmationId' in input || 'action' in input) reject();
      return handlers['maker:provider:account-usage'](caller(ctx), input);
    },
    'maker:provider:bailian-quota-connection': (ctx: HostIpcHandlerContext, input: Connection) =>
      connection(ctx, 'bailian', input),
    'maker:provider:qianfan-quota-connection': (ctx: HostIpcHandlerContext, input: Connection) =>
      connection(ctx, 'qianfan', input),
    close,
  };
}
