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

function setup() {
  const listTargets = vi.fn<ImOutboundAdapter['listTargets']>().mockResolvedValue({
    channels: [], targets: [target, { ...target, kind: 'dm' }, { ...target, thread_id: 'topic' }],
  });
  const sendMessage = vi.fn<ImOutboundAdapter['sendMessage']>().mockResolvedValue({
    ok: true, deliveryState: 'sent', messageId: 'om_sent', target_id: target.target_id, channel: 'feishu', transport: 'official',
  });
  const service = createFeishuGroupDelivery({ listTargets, sendMessage });
  const begin = (reload = async () => plan, runId = 'run') => service.begin(plan, runId, new AbortController().signal, reload);
  async function authorize() {
    const preview = await service.configure(plan);
    expect(preview?.targets).toHaveLength(1);
    await service.configure(plan, target.target_id, preview?.targets[0]?.token);
  }
  return { service, sendMessage, begin, authorize };
}

beforeEach(() => {
  state.grants.clear();
  state.runs.clear();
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
