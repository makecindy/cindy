import { describe, expect, it } from 'vitest';
import { withSharedGuestTurn } from '../../../maker-host/sharedGuestTurnRegistry';
import { readTaskActionInput } from '../../../maker-ipc/taskActionInput';
import { resolveIMessageLaneScope, type IMessageLaneScopeDeps } from '../laneScope';

const im = { sendText: async () => ({ messageId: 'm' }), sendFile: async () => ({ ok: true as const, messageId: 'f' }),
  readHistory: async () => [], listChats: () => [], health: () => ({ lastCatchUpAt: null, lastWebhookAt: null, uncertainInputs: 0, uncertainSends: 0 }),
  isGroup: (chat: string) => chat.startsWith('any;+;'), botContextId: 'ctx' } as unknown as NonNullable<ReturnType<IMessageLaneScopeDeps['target']>>['im'];

function deps(overrides: {
  origin?: string | null; ownerInput?: boolean; accountScoped?: boolean; routeKey?: string | null; instanceId?: string; chat?: string | null; sharedGuest?: boolean;
} = {}, turn = { key: 'turn-1', runId: 'run-1', sharedGuest: false }): IMessageLaneScopeDeps {
  return {
    session: () => ({ instanceId: overrides.instanceId ?? 'i',
      getCurrentTurnOrigin: () => overrides.origin ? { kind: overrides.origin, runId: turn.runId } : null }),
    input: () => ({
      ownerInput: overrides.ownerInput ?? false,
      ...(overrides.accountScoped !== undefined ? { accountScoped: overrides.accountScoped } : {}),
      key: turn.key,
      boundary: 1,
    }),
    channelLink: async () => overrides.routeKey === null ? null : { botId: 'bot', routeKey: overrides.routeKey ?? 'im:imessage:ctx:dm:any;-;+100' },
    target: () => overrides.chat === null ? null : { im, chat: overrides.chat ?? 'any;-;+100' },
    boundary: () => 'owner',
    isSharedGuest: () => overrides.sharedGuest ?? turn.sharedGuest,
  };
}
const context = { sessionId: 's', sessionInstanceId: 'i' };

describe('resolveIMessageLaneScope', () => {
  it('scopes the owner input in Cindy to the lane chat as the owner', async () => {
    expect(await resolveIMessageLaneScope(context, deps({ ownerInput: true }))).toMatchObject({
      channel: 'imessage', chatId: 'any;-;+100', chatKind: 'direct', requesterIsOwner: true });
  });

  it('scopes a scheduled run to the lane chat without owner authority', async () => {
    expect(await resolveIMessageLaneScope(context, deps({ origin: 'scheduler', chat: 'any;+;chat1' }))).toMatchObject({
      chatId: 'any;+;chat1', chatKind: 'group', requesterIsOwner: false });
  });

  it('drops the scope when the checked turn changes during or after resolution', async () => {
    const turn = { key: 'turn-1', runId: 'run-1', sharedGuest: false };
    const during = deps({ ownerInput: true }, turn);
    const lookup = during.channelLink;
    during.channelLink = async id => { turn.key = 'turn-2'; return lookup(id); };
    expect(await resolveIMessageLaneScope(context, during)).toBeNull();

    turn.key = 'turn-1';
    const after = deps({ ownerInput: true }, turn);
    const scope = (await resolveIMessageLaneScope(context, after))!;
    expect(() => scope.assertCurrent?.()).not.toThrow();
    turn.key = 'turn-2';
    expect(() => scope.assertCurrent?.()).toThrow('IMESSAGE_LANE_TURN_CHANGED');

    const scheduledTurn = { key: 'k', runId: 'run-1', sharedGuest: false };
    const scheduled = (await resolveIMessageLaneScope(context, deps({ origin: 'scheduler' }, scheduledTurn)))!;
    scheduledTurn.runId = 'run-2';
    expect(() => scheduled.assertCurrent?.()).toThrow('IMESSAGE_LANE_TURN_CHANGED');
  });

  it('revokes account-scoped and scheduled iMessage lane scopes when a shared guest steers in-flight', async () => {
    expect(await resolveIMessageLaneScope(context, deps({ accountScoped: true, sharedGuest: true }))).toBeNull();
    expect(await resolveIMessageLaneScope(context, deps({ origin: 'scheduler', sharedGuest: true }))).toBeNull();

    const duringTurn = { key: 'turn-1', runId: 'run-1', sharedGuest: false };
    const during = deps({ accountScoped: true }, duringTurn);
    const lookup = during.channelLink;
    during.channelLink = async id => {
      duringTurn.sharedGuest = true;
      return lookup(id);
    };
    expect(await resolveIMessageLaneScope(context, during)).toBeNull();

    const afterTurn = { key: 'turn-1', runId: 'run-1', sharedGuest: false };
    const scope = (await resolveIMessageLaneScope(context, deps({ accountScoped: true }, afterTurn)))!;
    expect(scope.requesterIsOwner).toBe(true);
    expect(() => scope.assertCurrent?.()).not.toThrow();
    afterTurn.sharedGuest = true;
    expect(() => scope.assertCurrent?.()).toThrow('IMESSAGE_LANE_TURN_CHANGED');

    const scheduledTurn = { key: 'k', runId: 'run-1', sharedGuest: false };
    const scheduledScope = (await resolveIMessageLaneScope(context, deps({ origin: 'scheduler' }, scheduledTurn)))!;
    scheduledTurn.sharedGuest = true;
    expect(() => scheduledScope.assertCurrent?.()).toThrow('IMESSAGE_LANE_TURN_CHANGED');

    let guestStarted!: () => void;
    const started = new Promise<void>(resolve => { guestStarted = resolve; });
    let releaseGuest!: () => void;
    const hold = new Promise<void>(resolve => { releaseGuest = resolve; });
    const fakeCoordinator = {
      getAcceptedInputProvenance: () => ({ clientId: 'c1' }),
      getActiveDirectTurn: () => null,
      isActiveInputOwnerAuthored: () => false,
      isActiveInputAccountScoped: () => true,
      getGeneration: () => 1,
      getClearBoundaryMs: () => null,
      getInputAbortSignal: () => undefined,
    } as unknown as Parameters<typeof readTaskActionInput>[2];
    const readInput = () => readTaskActionInput(context.sessionId, () => undefined, fakeCoordinator);
    expect(readInput().accountScoped).toBe(true);
    const liveScope = (await resolveIMessageLaneScope(context, {
      session: () => ({ instanceId: 'i', getCurrentTurnOrigin: () => null }),
      input: () => readInput(),
      channelLink: async () => ({ botId: 'bot', routeKey: 'im:imessage:ctx:dm:any;-;+100' }),
      target: () => ({ im, chat: 'any;-;+100' }),
      boundary: () => 'owner',
    }))!;
    expect(liveScope.requesterIsOwner).toBe(true);
    const tracked = withSharedGuestTurn(
      { id: context.sessionId, instanceId: 'i', getTurnGeneration: () => 1 },
      async opts => {
        await opts.afterTurnReserved?.();
        guestStarted();
        await hold;
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      },
    )({});
    await started;
    try {
      expect(readInput().accountScoped).toBe(false);
      expect(() => liveScope.assertCurrent?.()).toThrow('IMESSAGE_LANE_TURN_CHANGED');
    } finally {
      releaseGuest();
      await tracked;
    }
  });

  it.each([
    ['relayed or provider-initiated work', {}],
    ['a lane that is not an iMessage channel lane', { ownerInput: true, routeKey: 'im:telegram:1:dm:2' }],
    ['a session that is not a channel lane', { ownerInput: true, routeKey: null }],
    ['a stale session instance', { ownerInput: true, instanceId: 'old' }],
    ['a disconnected chat', { ownerInput: true, chat: null }],
  ] as const)('gives no scope for %s', async (_case, overrides) => {
    expect(await resolveIMessageLaneScope(context, deps(overrides))).toBeNull();
  });
});
