import { randomUUID } from 'node:crypto';
import { PROVIDER_ACCOUNT_USAGE_AGENTS, type ProviderAccountUsageRequest, type ProviderAccountUsageResult } from '../../shared/providerAccountUsage.js';
import { runPartitionQuotaAction, runProviderQuotaAction } from '../maker-ipc/providerCredentialCommandsCore.js';
import type { CredentialLease } from '../stage5CredentialsCore.js';

export interface ProviderWindow {
  readonly senderId: number;
  readonly document: object;
  readonly profile: string;
  readonly owner: string;
  readonly ownerGeneration: number;
  readonly partition: object;
  readonly bindingGeneration: number;
}
export interface ProviderOperation extends CredentialLease {
  readonly target: ProviderWindow;
  readonly holdGeneration: number;
  readonly admission: object;
  assertDelivery(): void;
}

export function sameProviderWindow(a: ProviderWindow, b: ProviderWindow) {
  return a.senderId === b.senderId && a.document === b.document && a.profile === b.profile &&
    a.owner === b.owner && a.ownerGeneration === b.ownerGeneration &&
    a.partition === b.partition && a.bindingGeneration === b.bindingGeneration;
}

export function sameProviderOperation(a: ProviderOperation, b: ProviderOperation) {
  return sameProviderWindow(a.target, b.target) && a.holdGeneration === b.holdGeneration && a.admission === b.admission;
}

type Action = 'connect' | 'confirm' | 'disconnect';
type Request = { providerId: string; action: Action; confirmationId?: string };
type Source = 'bailian' | 'qianfan' | 'credential';
type Result = Promise<ProviderAccountUsageResult>;
export interface PartitionPorts {
  source(target: ProviderWindow, request: ProviderAccountUsageRequest): Source;
  read(scope: ProviderOperation, request: ProviderAccountUsageRequest): Result;
  bailian(scope: ProviderOperation, id: string, action: Action, confirmationId?: string): Result;
  qianfan(scope: ProviderOperation, id: string, action: 'connect' | 'disconnect'): Result;
}

export function createProviderPartition(ports: PartitionPorts) {
  type Ticket = { scope: ProviderOperation; id: string; original: string; alias: string };
  const tickets = new WeakMap<object, Ticket>();
  const attempts = new WeakMap<object, Map<Source, symbol>>();
  async function run(scope: ProviderOperation, input: ProviderAccountUsageRequest, expected?: Source, change?: Request): Result {
    scope.assertCurrent();
    const request = Object.freeze({ ...input });
    const { providerId, agent, forceRefresh } = request;
    if (typeof providerId !== 'string' || !providerId || providerId.length > 256 ||
      (agent !== undefined && !PROVIDER_ACCOUNT_USAGE_AGENTS.includes(agent)) ||
      (forceRefresh !== undefined && typeof forceRefresh !== 'boolean')) throw new Error('Invalid quota request');
    const source = ports.source(scope.target, request);
    if (expected && source !== expected) throw new Error('Wrong provider partition');
    const { partition } = scope.target;
    const action = change?.action;
    const attempt = Symbol();
    let original: string | undefined;
    if (change) {
      if (action === 'confirm' && source === 'bailian') {
        const ticket = tickets.get(partition);
        if (!ticket || ticket.alias !== change.confirmationId || ticket.id !== providerId ||
          !sameProviderOperation(ticket.scope, scope)) throw new Error('Wrong quota confirmation');
        ticket.scope.assertCurrent();
        original = ticket.original;
      } else if (action !== 'connect' && action !== 'disconnect') throw new Error('Invalid quota action');
      if (source === 'bailian') tickets.delete(partition);
      const latest = attempts.get(partition) ?? new Map<Source, symbol>();
      attempts.set(partition, latest.set(source, attempt));
    }
    const deliver = () => {
      scope.assertDelivery();
      if ((change && attempts.get(partition)?.get(source) !== attempt) || source !== ports.source(scope.target, request))
        throw new Error('Quota connection changed');
    };
    const check = () => { deliver(); scope.assertCurrent(); };
    const bound = { ...scope, assertCurrent: check, assertDelivery: deliver };
    const read = () => { check(); return ports.read(bound, request); };
    const result = await runProviderQuotaAction(deliver, scope.caller === 'window', async () => {
      check();
      if (source !== 'qianfan') return action ? ports.bailian(bound, providerId, action, original) : read();
      if (action === 'confirm') throw new Error('Invalid Qianfan action');
      const { owner, ownerGeneration } = scope.target;
      return runPartitionQuotaAction({
        read, connect: () => { check(); return ports.qianfan(bound, providerId, 'connect'); },
        disconnect: () => { check(); return ports.qianfan(bound, providerId, 'disconnect'); },
      }, request, action, JSON.stringify({ dataOwnerId: owner, generation: ownerGeneration }), () => { deliver(); return true; });
    });
    deliver();
    const binding = result.bailianCodingBinding;
    if (binding?.state !== 'pending') return result;
    let ticket = tickets.get(partition);
    if (source === 'bailian' && action === 'connect') {
      check();
      ticket = { scope, id: providerId, original: binding.confirmationId, alias: randomUUID() };
      tickets.set(partition, ticket);
    }
    if (!ticket || ticket.id !== providerId || ticket.original !== binding.confirmationId ||
      !sameProviderOperation(ticket.scope, scope)) return { status: 'unsupported' } as const;
    return { ...result, bailianCodingBinding: { state: 'pending' as const, confirmationId: ticket.alias } };
  }
  return {
    usage: (scope: ProviderOperation, input: ProviderAccountUsageRequest) => run(scope, input),
    connection: (scope: ProviderOperation, provider: 'bailian' | 'qianfan', change: Request) =>
      run(scope, { providerId: change.providerId }, provider, { ...change }),
  };
}
