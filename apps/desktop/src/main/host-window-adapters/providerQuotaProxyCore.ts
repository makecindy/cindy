import { randomUUID } from 'node:crypto';
import { createIpcError } from '../../shared/ipc-errors.js';
import { BAILIAN_CODING_DASHBOARD } from '../../shared/bailianCodingUsage.js';
import { BAILIAN_PERSONAL_DASHBOARD } from '../../shared/bailianPersonalUsage.js';
import type { ProviderAccountUsageRequest, ProviderAccountUsageResult as Result } from '../../shared/providerAccountUsage.js';
import { createProviderPartition, type ProviderOperation } from './m7ProviderPartition.js';

type Plan = 'coding' | 'bailian' | 'qianfan';
type Input = ProviderAccountUsageRequest & { action?: 'connect' | 'confirm' | 'disconnect'; confirmationId?: string };
type Grant = { plan: Plan; ticket: string; binding: string; generation: number };
interface Origin {
  sender: number;
  owner: { dataOwnerId: string; ownerGeneration: number };
  signal: AbortSignal;
  check(): void;
}
interface Adapter {
  connect(): Promise<Result>;
  read(force: boolean): Promise<Result>;
  clear(): Promise<boolean>;
}
interface Services {
  open(plan: Plan, providerId: string, stamp: string, live: () => boolean): Adapter;
  changed(plan: Plan, providerId: string): void;
}
type Call = (target: { sender: number; receipt?: string }) => Promise<unknown>;
const usage = 'maker:provider:account-usage';
const bailian = 'maker:provider:bailian-quota-connection';
const qianfan = 'maker:provider:qianfan-quota-connection';

export function isQuotaChannel(channel: string) {
  return channel === usage || channel === bailian || channel === qianfan;
}

function deny(): never {
  throw createIpcError('PRECONDITION_FAILED', 'Original quota session required');
}

const missing = (): Result => ({ status: 'unavailable', error: 'no-credentials' });

function createSlot(grant: Grant, origin: Origin, id: string, services: Services) {
  const { plan, binding, generation } = grant;
  const { signal, owner, sender } = origin;
  let active = true;
  let changing = false;
  let confirmationAlias: string | undefined;
  let confirmed = false;
  let adapter: Adapter | undefined;
  let pending: string | undefined;
  const partition = {};
  const source = plan === 'qianfan' ? 'qianfan' : 'bailian';
  const check = () => {
    if (!active || signal.aborted) deny();
    origin.check();
  };
  const live = () => {
    try { check(); return true; } catch { return false; }
  };
  const dashboardUrl = plan === 'coding' ? BAILIAN_CODING_DASHBOARD : BAILIAN_PERSONAL_DASHBOARD;
  async function perform(action?: Input['action'], confirmation?: string, force = false): Promise<Result> {
    check();
    if (action === 'disconnect') {
      pending = undefined;
      if (adapter && !(await adapter.clear())) deny();
      adapter = undefined;
      return missing();
    }
    let value: Result;
    if (action === 'connect') {
      adapter ??= services.open(plan, id, binding, live);
      value = await adapter.connect();
      check();
      if (plan === 'coding') {
        if (value.status === 'ready') pending = randomUUID();
        else {
          if (!(await adapter.clear())) deny();
          adapter = undefined;
        }
      }
    } else {
      if (!adapter || (plan === 'coding' && !confirmed && !pending)) return missing();
      if (action === 'confirm' && (!pending || pending !== confirmation)) deny();
      value = pending && action !== 'confirm' ? missing() : await adapter.read(force);
    }
    check();
    if (plan === 'qianfan' || value.bailianCodingBinding?.state === 'disconnect-required') return value;
    if (value.status === 'unavailable' && (value.error === 'auth' || value.error === 'no-credentials') && (!pending || action === 'confirm')) {
      confirmed = false;
      return { ...value, dashboardUrl };
    }
    if (pending && action !== 'confirm') return {
      status: 'unavailable', error: 'bailian-confirmation-required', dashboardUrl,
      bailianCodingBinding: { state: 'pending', confirmationId: pending },
    };
    return plan === 'coding' && action !== 'connect'
      ? { ...value, dashboardUrl, bailianCodingBinding: { state: 'confirmed' } }
      : { ...value, dashboardUrl };
  }
  const bridge = createProviderPartition({
    source: () => source,
    read: (_, request) => perform(undefined, undefined, request.forceRefresh),
    bailian: (_, __, action, confirmation) => perform(action, confirmation),
    qianfan: (_, __, action) => perform(action),
  });
  const target = {
    senderId: sender, owner: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration, document: signal,
    profile: binding, partition, bindingGeneration: generation,
  };
  const scope: ProviderOperation = {
    target, signal, document: signal, caller: 'window', holdGeneration: generation, admission: partition,
    assertCurrent: check, assertDelivery: check,
  };
  return {
    binding, generation, plan,
    async retire() {
      active = false;
      if (adapter && !(await adapter.clear())) deny();
      adapter = undefined;
    },
    async execute(input: Input, accept: () => Promise<void>) {
      if (changing || (input.action === 'confirm' && (!confirmationAlias || input.confirmationId !== confirmationAlias))) deny();
      if (input.action) changing = true;
      try {
        const result = await execute(input, accept);
        if (result.bailianCodingBinding?.state === 'pending') confirmationAlias = result.bailianCodingBinding.confirmationId;
        return result;
      } finally { if (input.action) changing = false; }
    },
  };

  async function execute(input: Input, accept: () => Promise<void>) {
    const { action, providerId } = input;
    const result = action ? await bridge.connection(scope, source, { providerId, action, confirmationId: input.confirmationId })
      : await bridge.usage(scope, input);
    check();
    await accept();
    check();
    if (action === 'confirm') {
      confirmed = result.bailianCodingBinding?.state === 'confirmed';
      pending = undefined;
      confirmationAlias = undefined;
    }
    if (action) services.changed(plan, id);
    return result;
  }
}

type Slot = ReturnType<typeof createSlot>;
export function createQuotaProxy(services: Services) {
  const documents = new WeakMap<AbortSignal, Map<string, { turn: symbol; plans: Map<Plan, Slot> }>>();
  return async function run(origin: Origin, channel: string, args: readonly unknown[], call: Call): Promise<Result> {
    const { signal, sender } = origin;
    origin.check();
    if (!isQuotaChannel(channel) || args.length !== 1) deny();
    const input = args[0] as Input;
    if (!input || typeof input.providerId !== 'string' || !input.providerId || input.providerId.length > 256 ||
        (channel === usage ? input.action !== undefined : !['connect', 'confirm', 'disconnect'].includes(input.action ?? ''))) deny();
    const id = input.providerId;
    let slots = documents.get(signal);
    if (!slots) {
      slots = new Map();
      documents.set(signal, slots);
      signal.addEventListener('abort', () => {
        for (const state of slots!.values()) {
          for (const slot of state.plans.values()) void slot.retire().catch(() => {});
        }
        slots!.clear();
      }, { once: true });
    }
    const state = slots.get(id) ?? { turn: Symbol(), plans: new Map<Plan, Slot>() };
    const replace = input.action === 'connect' || input.action === 'disconnect';
    if (replace) {
      state.turn = Symbol();
      slots.set(id, state);
    }
    const turn = state.turn;
    const current = () => {
      origin.check();
      if (signal.aborted || state.turn !== turn || (slots.has(id) && slots.get(id) !== state)) deny();
    };
    const reply = await call({ sender }).catch(error => {
      if (state.turn === turn && !state.plans.size && slots.get(id) === state) slots.delete(id);
      throw error;
    }) as Grant & { kind: string; value: Result };
    current();
    if (reply.kind === 'usage' && channel === usage) return reply.value;
    const { plan, ticket, binding, generation } = reply;
    if (reply.kind !== 'native' || !['bailian', 'coding', 'qianfan'].includes(plan) || !ticket || !binding ||
        !Number.isSafeInteger(generation) || (channel !== usage && (channel === qianfan) !== (plan === 'qianfan'))) deny();
    for (const [prior, previous] of state.plans) {
      if (previous.binding === binding && previous.generation === generation && (!replace || prior !== plan)) continue;
      state.plans.delete(prior);
      await previous.retire();
      current();
    }
    const selected = state.plans.get(plan);
    if (!selected && input.action === 'confirm') deny();
    slots.set(id, state);
    const slot = selected ?? createSlot(reply, origin, id, services);
    state.plans.set(plan, slot);
    const accept = async () => {
      current();
      const accepted = await call({ sender, receipt: ticket }) as { kind: string };
      current();
      if (accepted.kind !== 'accepted') deny();
    };
    try {
      return await slot.execute(input, accept);
    } catch (error) {
      if (state.plans.get(plan) === slot && replace) {
        state.plans.delete(plan);
        await slot.retire();
      }
      throw error;
    }
  };
}

let installed: ReturnType<typeof createQuotaProxy> | undefined;
export function installQuotaProxy(services: Services) {
  installed = createQuotaProxy(services);
}
export function invokeQuotaProxy(...args: Parameters<ReturnType<typeof createQuotaProxy>>) {
  return (installed ?? deny())(...args);
}
