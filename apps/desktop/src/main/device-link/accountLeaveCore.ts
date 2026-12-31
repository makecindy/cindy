import { randomUUID } from 'node:crypto';
import { parseDesktopAccountKey, type AccountLeavePreview, type DesktopAccountSwitcherSnapshot } from '../../shared/authIpc.js';

type Action = AccountLeavePreview['leaveAction'];
type Receipt = { token: string; owner: string; source: AbortSignal; target: string | null; expires: number };

function refuse(code = 'AUTH_FLOW_SUPERSEDED'): never {
  throw Object.assign(new Error(code), { code, statusCode: 409 });
}

function targetFor(action: Action, key?: unknown) {
  if (action === 'switch') return parseDesktopAccountKey(key) ?? refuse('INVALID_AUTH_ACTION');
  if ((action !== 'logout' && action !== 'add-account') || key !== undefined) refuse('INVALID_AUTH_ACTION');
  return null;
}

export function createAccountLeaveGuard(scope: () => string, running: () => boolean) {
  const pending = new Map<Action, Receipt>();
  function current() {
    const owner = scope();
    for (const [action, ticket] of pending) {
      if (ticket.owner !== owner || ticket.expires <= Date.now() || ticket.source.aborted) pending.delete(action);
    }
    return owner;
  }

  function preview(input: { leaveAction: Action; accountKey?: unknown }, source?: AbortSignal): DesktopAccountSwitcherSnapshot {
    if (!source || source.aborted) refuse();
    const action = input.leaveAction;
    const target = targetFor(action, input.accountKey);
    const owner = current();
    pending.delete(action);
    const empty = { accounts: [], mutationAllowed: false };
    if (!running()) return empty;
    const token = randomUUID();
    pending.set(action, { token, owner, source, target, expires: Date.now() + 120_000 });
    return { ...empty, hasSharedExecution: true, sharedExecutionReceipt: token };
  }

  function start(action: Action, raw: unknown, source?: AbortSignal, accountKey?: unknown) {
    const owner = current();
    const target = targetFor(action, accountKey);
    const options = (raw ?? {}) as Record<string, unknown>;
    const supplied = Object.hasOwn(options, 'sharedExecutionConfirmed') || Object.hasOwn(options, 'sharedExecutionReceipt');
    if (supplied) {
      const ticket = pending.get(action);
      if (!ticket || !source || ticket.source !== source || ticket.target !== target ||
          options.sharedExecutionConfirmed !== true || options.sharedExecutionReceipt !== ticket.token) refuse();
    }
    function check() {
      if (scope() !== owner || source?.aborted) refuse();
      if (running() && !supplied) refuse('RUNNING_TURNS_CONFIRMATION_REQUIRED');
    }
    check();
    pending.delete(action);
    return check;
  }

  return { preview, start, cancelAdd: () => pending.delete('add-account') };
}
