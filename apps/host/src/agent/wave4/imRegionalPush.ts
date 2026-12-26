import { randomUUID } from 'node:crypto';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

export type RegistrationNamespace = 'personal' | 'team';
export type AccountResource = 'wecomBot' | 'dingtalkBot' | 'wechatBot';
export type RegionalPushKind = RegistrationNamespace | AccountResource;

export const REGISTRATION_CHANNELS: Readonly<Record<RegistrationNamespace, string>> = Object.freeze({
  personal: 'wecomBot:registration-status',
  team: 'botImConnection:wecom-registration-status',
});

export const ACCOUNT_CHANNELS: Readonly<Record<string, AccountResource>> = Object.freeze({
  'wecomBot:status-changed': 'wecomBot',
  'dingtalkBot:status-change': 'dingtalkBot',
  'dingtalkBot:owner-change': 'dingtalkBot',
  'wechatBot:state-changed': 'wechatBot',
});

export interface RegionalLease {
  readonly account: string;
  readonly generation: number;
  readonly realm: string;
  readonly epoch: number;
}

export interface RegionalPushFrame {
  readonly type: 'plugin_push';
  readonly channel: string;
  readonly payload: Record<string, unknown>;
  readonly document: string;
  readonly ownerStamp: HostIpcOwnerStamp;
}

export type SendToDocument = (registration: DocumentRegistration, frame: RegionalPushFrame) => boolean;

export interface ImRegionalPushPorts {
  readonly sendToDocument?: SendToDocument;
  currentLease(): RegionalLease | null;
  currentInstance(kind: RegionalPushKind): object | null;
}

export interface RegistrationProvider {
  readonly instance: object;
  cancel(runId: number): void;
}

export interface RegistrationOperation {
  readonly id: string;
  readonly namespace: RegistrationNamespace;
  readonly signal: AbortSignal;
  readonly runId: number | null;
  assertCurrent(): void;
  bind(runId: unknown): boolean;
  abandon(): void;
}

interface Binding {
  readonly lease: RegionalLease;
  readonly instance: object;
  readonly registration: DocumentRegistration;
}

interface Operation extends Binding {
  readonly id: string;
  readonly namespace: RegistrationNamespace;
  readonly provider: RegistrationProvider;
  readonly abort: AbortController;
  runId: number | null;
  closed: boolean;
  detach(): void;
}

interface Subscription extends Binding {
  readonly resource: AccountResource;
  detach(): void;
}

const REGISTRATION_STATUSES = new Set(['pending', 'scanned', 'success', 'expired', 'cancelled', 'error']);
const TERMINAL_STATUSES = new Set(['success', 'expired', 'cancelled', 'error']);
const IM_STATUS_KINDS = new Set(['idle', 'connecting', 'connected', 'conflict', 'offline', 'error']);
const WECHAT_PHASES = new Set([
  'disconnected', 'authorizing', 'waiting_confirmation', 'connected', 'reconnecting', 'needs_reauth', 'disabled_by_policy', 'error',
]);
const EARLY_EVENTS_PER_RUN = 8;
const EARLY_RUNS_PER_INSTANCE = 4;
const TEXT_LIMIT = 300;

export function redactPushText(value: string): string {
  return value
    .replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, '[redacted]')
    .replace(/(?:proxy-)?authorization["']?\s*[=:]\s*(?:(?:bearer|basic|token|digest)\s+)?(?:"[^"]*"|'[^']*'|\S+)/gi, '[redacted]')
    .replace(/\bbearer\s+[\w.~+/=-]+/gi, '[redacted]')
    .replace(/(?:set-)?cookie["']?\s*[=:][^\r\n]*/gi, '[redacted]')
    .replace(/[\w-]*(?:key|secret|token|scode|webhook|password|passwd|pwd|ticket|qrcode|code|signature|credential|session|cookie|authorization)[\w-]*["']?\s*[=:]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '[redacted]')
    .slice(0, TEXT_LIMIT);
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' ? redactPushText(value) : undefined;
}

function identifier(value: unknown): string | null | undefined {
  if (value === null) return null;
  return typeof value === 'string' && /^[\w.@:-]{1,128}$/.test(value) ? value : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function assign(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined) target[key] = value;
}

function imStatus(value: unknown): Record<string, unknown> | null {
  const input = record(value);
  if (!input || typeof input.kind !== 'string' || !IM_STATUS_KINDS.has(input.kind)) return null;
  const output: Record<string, unknown> = { kind: input.kind };
  if (input.kind === 'error') {
    output.reason = text(input.reason) ?? '';
    assign(output, 'code', identifier(input.code) ?? undefined);
  } else if (input.kind !== 'idle' && input.kind !== 'connecting') {
    const appId = identifier(input.appId);
    if (!appId) return null;
    output.appId = appId;
  }
  return output;
}

export function sanitizeRegistrationPayload(value: unknown): Record<string, unknown> | null {
  const input = record(value);
  if (!input || typeof input.status !== 'string' || !REGISTRATION_STATUSES.has(input.status)) return null;
  if (!Number.isSafeInteger(input.runId)) return null;
  const output: Record<string, unknown> = { status: input.status, runId: input.runId };
  assign(output, 'error', text(input.error));
  return output;
}

export function sanitizeAccountPayload(channel: string, value: unknown): Record<string, unknown> | null {
  const input = record(value);
  if (!input) return null;
  if (channel === 'wecomBot:status-changed') {
    const status = imStatus(input.status);
    const botId = identifier(input.botId);
    const ownerUserId = identifier(input.ownerUserId);
    if (!status || botId === undefined || ownerUserId === undefined || typeof input.lifecycleAnnouncement !== 'boolean') return null;
    return { status, botId, ownerUserId, lifecycleAnnouncement: input.lifecycleAnnouncement };
  }
  if (channel === 'dingtalkBot:status-change') {
    const status = imStatus(input.status);
    return status ? { status } : null;
  }
  if (channel === 'dingtalkBot:owner-change') {
    const ownerUserId = identifier(input.ownerUserId);
    return ownerUserId ? { ownerUserId } : null;
  }
  if (channel === 'wechatBot:state-changed') {
    const queuedTasks = finite(input.queuedTasks);
    if (typeof input.phase !== 'string' || !WECHAT_PHASES.has(input.phase) || typeof input.bound !== 'boolean'
        || queuedTasks === undefined) return null;
    const output: Record<string, unknown> = { phase: input.phase, bound: input.bound, queuedTasks };
    assign(output, 'connectedAt', finite(input.connectedAt));
    assign(output, 'lastInboundAt', finite(input.lastInboundAt));
    assign(output, 'errorCode', identifier(input.errorCode) ?? undefined);
    return output;
  }
  return null;
}

function sameLease(left: RegionalLease, right: RegionalLease | null): boolean {
  return !!right && left.account === right.account && left.generation === right.generation
    && left.realm === right.realm && left.epoch === right.epoch;
}

function registrationNamespace(channel: string): RegistrationNamespace | null {
  if (channel === REGISTRATION_CHANNELS.personal) return 'personal';
  if (channel === REGISTRATION_CHANNELS.team) return 'team';
  return null;
}

export function createImRegionalPush(ports: ImRegionalPushPorts) {
  const operations: Record<RegistrationNamespace, Set<Operation>> = { personal: new Set(), team: new Set() };
  const early: Record<RegistrationNamespace, WeakMap<object, Map<number, unknown[]>>> = {
    personal: new WeakMap(), team: new WeakMap(),
  };
  const subscriptions = new Set<Subscription>();
  let closed = false;

  function current(binding: Binding, kind: RegionalPushKind): boolean {
    const { registration, lease } = binding;
    return !closed && !registration.signal.aborted && registration.owner.dataOwnerId === lease.account
      && registration.owner.ownerGeneration === lease.generation && sameLease(lease, ports.currentLease())
      && ports.currentInstance(kind) === binding.instance;
  }

  function capture(scope: RequestDocumentScope, kind: RegionalPushKind, instance: object): Binding | null {
    if (closed || !ports.sendToDocument) return null;
    try { scope.assertCurrent(); } catch { return null; }
    const lease = ports.currentLease();
    if (!lease) return null;
    const binding = { lease: { ...lease }, instance, registration: scope.registration };
    return current(binding, kind) ? binding : null;
  }

  function frame(registration: DocumentRegistration, channel: string, payload: Record<string, unknown>): RegionalPushFrame {
    return {
      type: 'plugin_push', channel, payload, document: registration.document,
      ownerStamp: { dataOwnerId: registration.owner.dataOwnerId, ownerGeneration: registration.owner.ownerGeneration },
    };
  }

  function send(registration: DocumentRegistration, value: RegionalPushFrame): boolean {
    const target = ports.sendToDocument;
    if (!target) return false;
    try { return target(registration, value) === true; } catch { return false; }
  }

  function pendingFor(namespace: RegistrationNamespace, instance: object): boolean {
    for (const operation of operations[namespace])
      if (!operation.closed && operation.runId === null && operation.instance === instance) return true;
    return false;
  }

  function settle(operation: Operation, cancelProvider: boolean): void {
    if (operation.closed) return;
    operation.closed = true;
    operations[operation.namespace].delete(operation);
    operation.detach();
    operation.abort.abort();
    if (!pendingFor(operation.namespace, operation.instance)) early[operation.namespace].delete(operation.instance);
    if (cancelProvider && operation.runId !== null) {
      try { operation.provider.cancel(operation.runId); } catch {}
    }
  }

  function deliver(operation: Operation, payload: Record<string, unknown>): boolean {
    if (operation.closed) return false;
    if (!current(operation, operation.namespace)) { settle(operation, true); return false; }
    const terminal = TERMINAL_STATUSES.has(payload.status as string);
    if (terminal) settle(operation, false);
    const sent = send(operation.registration, frame(operation.registration, REGISTRATION_CHANNELS[operation.namespace], payload));
    if (!sent && !terminal) settle(operation, true);
    return sent;
  }

  function find(namespace: RegistrationNamespace, instance: object, runId: number): Operation | undefined {
    for (const operation of operations[namespace])
      if (!operation.closed && operation.instance === instance && operation.runId === runId) return operation;
    return undefined;
  }

  function begin(namespace: RegistrationNamespace, scope: RequestDocumentScope, provider: RegistrationProvider): RegistrationOperation | null {
    if (!(namespace in operations) || !provider || typeof provider.cancel !== 'function') return null;
    const binding = capture(scope, namespace, provider.instance);
    if (!binding) return null;
    const abort = new AbortController();
    const signal = binding.registration.signal;
    const operation: Operation = {
      ...binding, id: randomUUID(), namespace, provider, abort, runId: null, closed: false,
      detach: () => signal.removeEventListener('abort', revoke),
    };
    const revoke = () => settle(operation, true);
    signal.addEventListener('abort', revoke, { once: true });
    operations[namespace].add(operation);
    return {
      id: operation.id,
      namespace,
      signal: abort.signal,
      get runId() { return operation.runId; },
      assertCurrent() {
        if (operation.closed || !current(operation, namespace)) {
          if (!operation.closed) settle(operation, true);
          throw new Error('IM_REGIONAL_REGISTRATION_RETIRED');
        }
      },
      bind(runId: unknown) {
        if (operation.closed || operation.runId !== null || !Number.isSafeInteger(runId)) return false;
        const id = runId as number;
        if (!current(operation, namespace) || find(namespace, operation.instance, id)) { settle(operation, false); return false; }
        for (const other of [...operations[namespace]])
          if (other !== operation && other.instance === operation.instance && other.runId !== null) settle(other, false);
        operation.runId = id;
        const buffered = early[namespace].get(operation.instance)?.get(id) ?? [];
        if (!pendingFor(namespace, operation.instance)) early[namespace].delete(operation.instance);
        else early[namespace].get(operation.instance)?.delete(id);
        for (const payload of buffered) if (!deliver(operation, payload as Record<string, unknown>)) break;
        return true;
      },
      abandon() { settle(operation, false); },
    };
  }

  function cancel(namespace: RegistrationNamespace, scope: RequestDocumentScope, runId: unknown): boolean {
    if (closed || !(namespace in operations) || !Number.isSafeInteger(runId)) return false;
    try { scope.assertCurrent(); } catch { return false; }
    let operation: Operation | undefined;
    for (const candidate of operations[namespace])
      if (!candidate.closed && candidate.runId === runId && candidate.registration === scope.registration) operation = candidate;
    if (!operation || !current(operation, namespace)) return false;
    try { operation.provider.cancel(runId as number); } catch {}
    if (!operation.closed) deliver(operation, { status: 'cancelled', runId });
    return true;
  }

  function registrationEvent(channel: string, instance: object, payload: unknown): boolean {
    const namespace = registrationNamespace(channel);
    if (closed || !namespace || !instance) return false;
    const clean = sanitizeRegistrationPayload(payload);
    if (!clean) return false;
    const runId = clean.runId as number;
    const operation = find(namespace, instance, runId);
    if (operation) return deliver(operation, clean);
    if (!pendingFor(namespace, instance)) return false;
    let runs = early[namespace].get(instance);
    if (!runs) { runs = new Map(); early[namespace].set(instance, runs); }
    const events = runs.get(runId) ?? [];
    if (!runs.has(runId)) {
      if (runs.size >= EARLY_RUNS_PER_INSTANCE) return false;
      runs.set(runId, events);
    }
    if (events.length < EARLY_EVENTS_PER_RUN) events.push(clean);
    return false;
  }

  function subscribe(resource: AccountResource, scope: RequestDocumentScope, instance: object): (() => void) | null {
    if (resource !== 'wecomBot' && resource !== 'dingtalkBot' && resource !== 'wechatBot') return null;
    const binding = capture(scope, resource, instance);
    if (!binding) return null;
    for (const existing of subscriptions)
      if (existing.resource === resource && existing.registration === binding.registration) existing.detach();
    const signal = binding.registration.signal;
    const subscription: Subscription = {
      ...binding, resource,
      detach: () => { subscriptions.delete(subscription); signal.removeEventListener('abort', subscription.detach); },
    };
    signal.addEventListener('abort', subscription.detach, { once: true });
    subscriptions.add(subscription);
    return subscription.detach;
  }

  function publish(channel: string, instance: object, payload: unknown): number {
    const resource = Object.hasOwn(ACCOUNT_CHANNELS, channel) ? ACCOUNT_CHANNELS[channel] : undefined;
    if (closed || !resource || !instance || !ports.sendToDocument) return 0;
    let delivered = 0;
    for (const subscription of [...subscriptions]) {
      if (subscription.resource !== resource) continue;
      if (!current(subscription, resource)) { subscription.detach(); continue; }
      if (subscription.instance !== instance) continue;
      const clean = sanitizeAccountPayload(channel, payload);
      if (!clean) return delivered;
      if (send(subscription.registration, frame(subscription.registration, channel, clean))) delivered += 1;
      else subscription.detach();
    }
    return delivered;
  }

  function revokeAll(): void {
    for (const namespace of ['personal', 'team'] as const)
      for (const operation of [...operations[namespace]]) settle(operation, true);
    for (const subscription of [...subscriptions]) subscription.detach();
  }

  return {
    begin,
    cancel,
    registrationEvent,
    subscribe,
    publish,
    revokeAll,
    close() { revokeAll(); closed = true; },
    stats() {
      return {
        personal: operations.personal.size,
        team: operations.team.size,
        subscriptions: subscriptions.size,
      };
    },
  };
}

export type ImRegionalPush = ReturnType<typeof createImRegionalPush>;
