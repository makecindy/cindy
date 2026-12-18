import type { Schedule } from '@cindy/maker-scheduler';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ImOutboundAdapter } from '../../mcp-integrations/imOutboundMcpServer';
import { createFeishuGroupDelivery } from '../feishuGroupDeliveryCore';
import { readScheduleGrant, readRunDeliveries } from '../feishuDeliveryStore';

const state = vi.hoisted(() => ({
  grants: new Map<string, { fingerprint: string; generation: string; groupTarget?: string; groupName?: string }>(),
  runs: new Map<string, { text?: string }>(),
  snapshot: {},
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => state.snapshot }));
vi.mock('../feishuDeliveryStore.js', () => ({
  advanceFeishuGroupGrantFingerprint: async (id: string, expected: { generation: string; fingerprint: string }, fingerprint: string, check: () => void) => {
    check();
    const current = state.grants.get(id);
    if (!current || current.generation !== expected.generation || current.fingerprint !== expected.fingerprint) return false;
    state.grants.set(id, { ...current, fingerprint });
    return true;
  },
  deliveryFingerprint: (plan: Schedule, target: string) => JSON.stringify([plan.prompt, plan.targetSessionId, target]),
  deliverySummary: (result: { text: string }) => result.text,
  readRunDeliveries: () => (id: string) => state.runs.get(id),
  readScheduleGrant: (id: string) => state.grants.get(id),
  reasonOf: (error: Error) => error.message === 'CARD_ROUTE_CHANGED' ? 'CONFIRM' : 'UNKNOWN',
  saveRunDelivery: async (id: string, result: { text: string }, check: () => void) => {
    check();
    state.runs.set(id, result);
  },
  writeScheduleGrant: async (id: string, fingerprint: string | null, check: () => void, _session: unknown, options?: { group: { target: string; name: string } }) => {
    check();
    if (!fingerprint) state.grants.delete(id);
    else state.grants.set(id, { fingerprint, generation: fingerprint, groupTarget: options?.group.target, groupName: options?.group.name });
  },
}));

const plan = { id: 'plan', targetSessionId: 'mail-task', prompt: 'Check new mail' } as Schedule;
const target = {
  target_id: 'official:feishu:binding:group:oc_mail', channel: 'feishu', transport: 'official',
  kind: 'group', chat_id: 'oc_mail', thread_id: null, scope_id: 'binding', name: 'Mail group',
  scope_name: 'Cindy', can_send_text: true, can_send_file: true,
} as const;

function setup(schedule = plan) {
  const listTargets = vi.fn<ImOutboundAdapter['listTargets']>().mockResolvedValue({
    channels: [], targets: [target, { ...target, kind: 'dm' }, { ...target, thread_id: 'topic' }],
  });
  const sendMessage = vi.fn<ImOutboundAdapter['sendMessage']>().mockResolvedValue({
    ok: true, deliveryState: 'sent', messageId: 'om_sent', target_id: target.target_id, channel: 'feishu', transport: 'official',
  });
  const service = createFeishuGroupDelivery({ listTargets, sendMessage });
  const begin = (reload = async () => schedule, runId = 'run') => service.begin(schedule, runId, new AbortController().signal, reload);
  async function authorize() {
    const preview = await service.configure(schedule);
    expect(preview?.targets).toHaveLength(1);
    await service.configure(schedule, target.target_id, preview?.targets[0]?.token);
  }
  return { service, sendMessage, begin, authorize };
}

beforeEach(() => {
  state.grants.clear();
  state.runs.clear();
});

it('keeps a grant valid across automatic persistent binding for the current and next runs', async () => {
  const previous = { ...plan, persistentSession: true, targetSessionId: undefined };
  const next = { ...previous, targetSessionId: 'mail-task' };
  const { authorize, begin, sendMessage, service } = setup(previous);
  await authorize();
  const generation = readScheduleGrant(plan.id)?.generation;
  const running = begin(async () => next)!;
  await running.advancePersistentBinding(previous, next);
  await running.finish('First report', false);
  await service.begin(next, 'next', new AbortController().signal, async () => next)?.finish('Next report', false);
  expect((await service.configure(next))?.authorized).toBe(true);
  expect(readScheduleGrant(plan.id)?.generation).toBe(generation);
  expect(sendMessage).toHaveBeenCalledTimes(2);
});

it('requires confirmation when automatic binding coincides with an edit and does not restore a revoked grant', async () => {
  const previous = { ...plan, persistentSession: true, targetSessionId: undefined };
  const next = { ...previous, targetSessionId: 'mail-task' };
  const edited = { ...next, prompt: 'Changed' };
  const { authorize, begin, sendMessage, service } = setup(previous);
  await authorize();
  const running = begin(async () => edited)!;
  await running.advancePersistentBinding(previous, edited);
  await expect(running.finish('Report', false)).resolves.toBe('CONFIRM');
  await service.configure(previous, null);
  await running.advancePersistentBinding(previous, next);
  expect(readScheduleGrant(plan.id)).toBeUndefined();
  expect(sendMessage).not.toHaveBeenCalled();
});

it('sends the final mail report once to the selected group without changing the bound mail task', async () => {
  const { authorize, begin, sendMessage } = setup();
  expect(begin()).toBeUndefined();
  await authorize();
  await begin()?.finish('**New mail**', false);
  await begin()?.finish('**New mail**', false);
  expect(plan.targetSessionId).toBe('mail-task');
  expect(sendMessage).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ chatId: 'oc_mail', scopeId: 'binding' }),
    { text: '**New mail**', threadId: null, idempotencyKey: 'schedule-run' },
    expect.any(Function),
  );
  expect(readRunDeliveries()('run')).toEqual({ text: 'sent' });
});

it('stays quiet without a result and blocks delivery after a plan edit or revocation', async () => {
  const { authorize, begin, sendMessage, service } = setup();
  await authorize();
  await begin()?.finish('', true);
  expect(readRunDeliveries()('run')).toEqual({ text: 'SILENT' });
  await expect(begin(async () => ({ ...plan, prompt: 'Changed' }), 'edit')?.finish('mail', false)).resolves.toBe('CONFIRM');
  const running = begin(undefined, 'revoked');
  await service.configure(plan, null);
  await expect(running?.finish('mail', false)).resolves.toBe('CONFIRM');
  expect(readScheduleGrant(plan.id)).toBeUndefined();
  expect(sendMessage).not.toHaveBeenCalled();
});
