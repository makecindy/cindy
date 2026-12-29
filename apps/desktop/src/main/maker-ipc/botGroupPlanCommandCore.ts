import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { ServerPlan } from './chatExecutionCore.js';
import { ChatResponseError } from './chatServerErrors.js';
import { MAKER_INVOKE } from './channels.js';

export const planChannels = {
  start: MAKER_INVOKE.BOT_GROUP_PLAN_START,
  dismiss: MAKER_INVOKE.BOT_GROUP_PLAN_DISMISS,
  continue: MAKER_INVOKE.BOT_GROUP_PLAN_CONTINUE,
  retry: MAKER_INVOKE.BOT_GROUP_PLAN_RETRY,
  edit: MAKER_INVOKE.BOT_GROUP_PLAN_EDIT,
} as const;

type Action = keyof typeof planChannels;
type Channel = typeof planChannels[Action];
type Card = { groupId: string; planId: string; revision: number };
const identity = z.string().uuid();
const base = z.object({
  groupId: identity, planId: identity, expectedRevision: z.number().int().nonnegative().safe(),
  operationId: identity, attachment: identity,
});
const position = z.number().int().min(0).max(11);
const ordinary = base.extend({ action: z.enum(['start', 'dismiss', 'continue', 'retry']) }).strict();
const remove = base.extend({ action: z.literal('remove'), position }).strict();
const reassign = base.extend({ action: z.literal('reassign'), position, botId: z.string().min(1) }).strict();
const skip = base.extend({ action: z.literal('skip'), position, executionId: identity.optional() }).strict();
const schema = z.union([ordinary, remove, reassign, skip]);
type Command = z.infer<typeof schema>;
type Selection = Pick<z.infer<typeof ordinary>, 'action'>
  | Pick<z.infer<typeof remove>, 'action' | 'position'>
  | Pick<z.infer<typeof reassign>, 'action' | 'position' | 'botId'>
  | Pick<z.infer<typeof skip>, 'action' | 'position' | 'executionId'>;

export function capturePlanCard(attachment: string, card: Card, selection: Selection) {
  const { groupId, planId, revision: expectedRevision } = card;
  const intent = { ...selection };
  return () => schema.parse({
    ...intent, attachment, groupId, planId, expectedRevision, operationId: randomUUID(),
  });
}

type Source = { planId: string; sourceId: string; controller: AbortController };
export type PlanningRoom = {
  active?: Source;
  cancellations: Map<string, object>;
};
export interface PlanCleanupPorts {
  room(): PlanningRoom | undefined;
  current(): boolean;
  cancel(sourceId: string, beforeDispatch: () => void): Promise<void>;
}

const claimedCancellations = new WeakSet<object>();

function capturePlanSource(ports: PlanCleanupPorts, admitted: () => boolean, planId: string) {
  const room = ports.room();
  const source = room?.active;
  if (!room || !source || source.planId !== planId) return;
  const { sourceId, controller } = source;
  const entries = room.cancellations;
  const entry = entries.get(sourceId);
  const current = () => admitted() && ports.current() && ports.room() === room && room.active === source
    && source.planId === planId && source.sourceId === sourceId && source.controller === controller;
  const entryCurrent = () => current() && room.cancellations === entries && entries.get(sourceId) === entry;
  return async (confirmedSourceId: string) => {
    if (confirmedSourceId !== sourceId || !entryCurrent()) return;
    if (entry && claimedCancellations.has(entry)) return;
    if (entry) claimedCancellations.add(entry);
    controller.abort();
    if (entry) {
      let dispatched = false;
      try {
        if (!entryCurrent()) return;
        await ports.cancel(sourceId, () => {
          if (!entryCurrent() || dispatched) throw new Error('STALE_SOURCE');
          dispatched = true;
        });
      } finally {
        if (!dispatched) claimedCancellations.delete(entry);
      }
      if (!dispatched) return;
    }
    if (entryCurrent()) {
      if (entry) entries.delete(sourceId);
      room.active = undefined;
    }
  };
}

type Plan = Pick<ServerPlan, 'id' | 'revision' | 'status' | 'source_message_id' | 'creator_id' | 'steps' | 'activeExecution' | 'supportsPendingSkip'>;
type Outcome = { operationId: string; status: 'committed' | 'RESULT_UNKNOWN' };
type WriteBody = { operationId: string; expectedRevision: number; action: string;
  position?: number; botId?: string; executionId?: string };
export interface PlanCommandScope {
  writable(): boolean;
  canDeliver(): boolean;
}
export interface PlanCommandPorts {
  captureAttachment(): () => boolean;
  captureScope(roomId: string): PlanCommandScope;
  read(roomId: string, planId: string): Promise<Plan | undefined>;
  authorize(command: Readonly<Command>, plan: Plan): Promise<{ actorId?: string; botId?: string }>;
  cleanup(roomId: string): PlanCleanupPorts;
  post(roomId: string, planId: string, body: WriteBody, actorId: string | undefined,
    beforeDispatch: () => void): Promise<void>;
  cleanupFailed(reason: unknown): void;
}

type Attempt = { key: string; scope: PlanCommandScope; result: Promise<Outcome> };
type Connection = { instance: string; ticket: string; current(): boolean; ready: boolean; attempts: Map<string, Attempt> };

async function deliver(attempt: Attempt) {
  try {
    return await attempt.result;
  } finally {
    if (!attempt.scope.canDeliver()) throw new Error('OWNER_CHANGED');
  }
}

const MAX_ATTACHMENT_ATTEMPTS = 1024;

export function createPlanCommandGate(expected: Readonly<Record<Channel, string>>, ports: PlanCommandPorts) {
  let connection: Connection | undefined;
  const unknown = (operationId: string): Outcome => ({ operationId, status: 'RESULT_UNKNOWN' });

  async function execute(
    command: Command, admitted: () => boolean, cleanup: ReturnType<typeof capturePlanSource>,
  ): Promise<Outcome> {
    const { groupId, planId, operationId, expectedRevision } = command;
    const check = () => { if (!admitted()) throw new Error('PRECONDITION_FAILED'); };
    check();
    const plan = await ports.read(groupId, planId);
    check();
    if (!plan || plan.id !== planId) throw new Error('PLAN_CLOSED');
    if (plan.revision !== expectedRevision) throw new Error('REVISION_CONFLICT');
    const confirmedSourceId = plan.source_message_id;
    const actor = await ports.authorize(command, plan);
    check();
    const action = command.action === 'dismiss' && plan.status === 'waiting' ? 'stop' : command.action;
    const body: WriteBody = { operationId, expectedRevision, action };
    if ('position' in command) body.position = command.position;
    if (command.action === 'reassign') body.botId = identity.parse(actor.botId ?? command.botId);
    if (command.action === 'skip' && command.executionId) body.executionId = command.executionId;
    let dispatched = false;
    try {
      await ports.post(groupId, planId, body, actor.actorId, () => {
        check();
        if (dispatched) throw new Error('RESULT_UNKNOWN');
        dispatched = true;
      });
    } catch (error) {
      if (!dispatched || (error instanceof ChatResponseError && error.status >= 400 && error.status < 500 && error.status !== 408)) throw error;
      return unknown(operationId);
    }
    if (!dispatched) throw new Error('Plan transport returned before dispatch');
    if (admitted() && cleanup) {
      try {
        await cleanup(confirmedSourceId);
      } catch (error) {
        void Promise.resolve().then(() => ports.cleanupFailed(error)).catch(() => {});
      }
    }
    return { operationId, status: 'committed' };
  }

  return {
    attach(instance: string) {
      const ticket = randomUUID();
      connection = { instance, ticket, current: ports.captureAttachment(), ready: false, attempts: new Map() };
      return ticket;
    },
    detach() { connection = undefined; },
    negotiate(ticket: string, instance: string, offered: ReadonlyMap<string, string>) {
      if (!connection || connection.ticket !== ticket || connection.instance !== instance || !connection.current()) return false;
      connection.ready = Object.values(planChannels).every(channel =>
        Boolean(expected[channel]) && offered.get(channel) === expected[channel]);
      return connection.ready;
    },
    async invoke(channel: Channel, input: unknown): Promise<Outcome> {
      const command = schema.parse(input);
      const key = 'position' in command ? 'edit' : command.action;
      if (planChannels[key] !== channel) throw new Error('INVALID_PARAMS');
      const c = connection;
      const scope = ports.captureScope(command.groupId);
      if (!c || command.attachment !== c.ticket) {
        if (!scope.canDeliver()) throw new Error('OWNER_CHANGED');
        return unknown(command.operationId);
      }
      if (!c.current()) throw new Error('PRECONDITION_FAILED');
      if (!c.ready) throw new Error('UNSUPPORTED_CAPABILITY');
      if (!scope.writable()) throw new Error('PRECONDITION_FAILED');
      const signature = JSON.stringify(command);
      const known = c.attempts.get(command.operationId);
      if (known) {
        if (known.key !== signature) throw new Error('INVALID_PARAMS');
        return deliver(known);
      }
      if (c.attempts.size >= MAX_ATTACHMENT_ATTEMPTS) throw new Error('Plan command attachment requires renewal');
      const admitted = () => connection === c && c.ready && c.current() && scope.writable();
      const cleanup = capturePlanSource(ports.cleanup(command.groupId), admitted, command.planId);
      const result = Promise.resolve().then(() => execute(command, admitted, cleanup));
      const attempt = { key: signature, scope, result };
      c.attempts.set(command.operationId, attempt);
      return deliver(attempt);
    },
  };
}
