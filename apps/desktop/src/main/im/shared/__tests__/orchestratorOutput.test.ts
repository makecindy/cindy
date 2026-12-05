import fs from 'node:fs/promises';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@cindy/maker-core';
import type { IdentityKey } from '@cindy/im';
import type { ImChannelAdapter } from '../types';

const mocks = vi.hoisted(() => ({
  limit: vi.fn(),
  capture: vi.fn(),
  current: vi.fn(),
  binding: vi.fn<() => IdentityKey | null>(),
  status: vi.fn(),
  botContextId: vi.fn(),
  attach: vi.fn(),
  note: vi.fn(),
  replyInput: vi.fn(),
  hasFeishuAssociation: vi.fn(),
  resolveReplyInput: vi.fn(),
  deliveryFailure: vi.fn(),
}));
vi.mock('../../feishu/notificationOrigin', () => ({ readFeishuReplyInput: mocks.replyInput, hasFeishuOutputAssociation: mocks.hasFeishuAssociation }));
vi.mock('../../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../../localDb/client/current', () => {
  const db = { drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: mocks.limit }), innerJoin: () => ({ where: () => ({ limit: mocks.limit }) }) }) }) } };
  return { getDbClient: () => db };
});
vi.mock('../../../maker-ipc/taskFileHandoff', () => ({ taskFileHandoffRoot: (id: string) => '/handoff/' + id }));
vi.mock('../../accountBoundary', () => ({
  captureImAccountGeneration: mocks.capture, isImAccountGenerationCurrent: mocks.current,
}));
vi.mock('../../binding', () => ({ bindingStore: { findByTarget: mocks.binding } }));
vi.mock('../../../maker-ipc/register', () => ({
  acquirePendingAgentSwitchForDirectSend: vi.fn(),
  acquirePendingAgentSwitchForImSend: vi.fn(),
  registerSwitchedSessionVendorOptionsResolver: vi.fn(() => () => {}),
}));
vi.mock('../channelDefaultRouteSync', () => ({ createImChannelDefaultRouteSync: () => ({}) }));
vi.mock('../sessionRepo', () => ({ createImSessionRepo: () => ({}) }));
vi.mock('../cardBuilders', () => ({ createCardBuilders: () => ({}) }));
vi.mock('../turnRunner', () => ({
  createTurnRunner: () => ({ attachSessionOutput: mocks.attach, noteChannelTurnSource: mocks.note }),
}));
vi.mock('../slashCommands', () => ({ createSlashHandlers: () => ({}) }));
vi.mock('../messageHandler', () => ({ createMessageHandler: () => vi.fn(() => () => {}) }));
vi.mock('../cardActionHandler', () => ({ createCardActionHandler: () => vi.fn() }));

import { createImOrchestrator } from '../orchestrator';
import { feishuLaneFromRoute } from '../imBotBindingRoute';
import {
  withChannelTurnSource,
  channelTurnReservation,
  channelTurnSourceFor,
  createChannelTurnObserver,
  publishChannelTurn,
  publishProviderInitiatedTurn,
} from '../../../maker-ipc/channelTurnSignal';

import * as control from '../../../maker-ipc/register';
import { bindImRuntimeFixture } from '../../__tests__/bindImRuntimeFixture';

bindImRuntimeFixture({ sessionControl: control });

for (const channel of ['telegram', 'feishu', 'discord', 'wechat', 'wecom', 'dingtalk'] as const) {
  createImOrchestrator({
    channel, im: { getStatus: mocks.status }, sessions: { source: channel },
    output: { kind: 'chunked-text' },
    ...(channel === 'feishu' ? { reportDeliveryFailure: mocks.deliveryFailure } : {}),
    ...(channel === 'discord' ? { getBotContextId: mocks.botContextId } : {}),
    ...(channel === 'feishu' ? { replyFileTransport: () => ({ getOwnerOpenId: () => 'ou_owner' }), resolveReplyInput: mocks.resolveReplyInput } : {}),
  } as unknown as ImChannelAdapter);
}
const session = { id: 'desktop-task' } as Session;
const binding: IdentityKey = {
  channel: 'telegram', botContextId: 'bot', userId: 'group-user', scopeKey: 'topic',
};
const nativeRow = {
  source: 'feishu', status: 'active', feishuBotAppId: 'bot', feishuOpenId: 'native-user',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.capture.mockReturnValue(1);
  mocks.current.mockReturnValue(true);
  mocks.status.mockReturnValue({ kind: 'connected', appId: 'bot' });
  mocks.binding.mockReturnValue(null);
  mocks.botContextId.mockReturnValue('bot');
  mocks.limit.mockResolvedValue([nativeRow]);
  mocks.replyInput.mockResolvedValue(null);
  mocks.hasFeishuAssociation.mockResolvedValue(false);
  mocks.resolveReplyInput.mockResolvedValue(null);
  mocks.note.mockReturnValue(true);
  mocks.deliveryFailure.mockResolvedValue(undefined);
});

describe('background output route recovery', () => {
  // PR #14217 maintainer E2E: normal private-topic input already owns its reply route.
  // Unit: dispatch admission must not rebind that route before AI starts. Prior tests
  // covered cold callbacks only; a route-changing attach here reproduces the rejection.
  it('preserves the inbound private-topic route on an unmarked start', async () => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, feishuOpenId: 'feishu-topic:om_root:omt_topic:oc_private', imUserId: 'ou_owner' }]);
    mocks.attach.mockImplementationOnce(() => { throw new Error('reply address cannot be rebound'); });
    await expect(publishChannelTurn(session, 'starting')).resolves.toBeUndefined();
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    mocks.attach.mockReset();
  });

  // Unit: a cold harness wake cannot attach before its first event. Missing routing must
  // remain locally visible, while an account switch must suppress that old-owner notice.
  it.each([true, false])('records only a local cold-wake failure in the same account (%s)', async current => {
    mocks.note.mockReturnValue(false);
    mocks.hasFeishuAssociation.mockImplementation(async () => {
      mocks.current.mockReturnValue(current);
      return true;
    });
    await publishProviderInitiatedTurn(session, true);
    expect(mocks.deliveryFailure).toHaveBeenCalledTimes(current ? 1 : 0);
    expect(mocks.attach).not.toHaveBeenCalled();
  });
  // PR #14217 review: legacy text schedules must still execute, but cannot borrow
  // a shared task's last topic. Unit: production dispatch admission with no provenance.
  it.each(['bot', 'desktop'])('runs a legacy %s schedule locally with visible undelivered status', async rowSource => {
    mocks.limit.mockResolvedValue([{ source: rowSource, status: 'active' }]);
    mocks.hasFeishuAssociation.mockResolvedValue(true);
    const source = channelTurnSourceFor({ kind: 'scheduler', scheduleId: 'old' }, false);
    expect(source).toBe('scheduled-followup');
    await expect(withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting')))
      .resolves.toBeUndefined();
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.deliveryFailure).toHaveBeenCalledWith(session.id);
  });
  // Unit regression: a registered notification task has several topics; completion
  // for input A must not reuse B's cached destination or a missing-source DM fallback.
  it('uses the exact input reference for a shared-task reply and stops when that route is revoked', async () => {
    mocks.limit.mockResolvedValue([{ source: 'bot', status: 'active' }]);
    const request = { sessionId: session.id, clientId: 'accepted-A' };
    const input = { im: 'feishu', feishuReply: { botContextId: 'bot', ownerId: 'ou_owner',
      scopeKey: 'feishu-topic:om_A:omt_A:oc_private' } };
    mocks.replyInput.mockResolvedValue(input);
    mocks.resolveReplyInput.mockResolvedValue({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
    expect(mocks.replyInput).toHaveBeenCalledWith(session.id, 'accepted-A');
    expect(mocks.attach).toHaveBeenCalledWith(session, 'ou_owner', { attached: false,
      scopeKey: input.feishuReply.scopeKey, replyInputBound: true, replyRequest: request }, 'other-task');
    mocks.attach.mockClear(); mocks.note.mockClear();
    mocks.resolveReplyInput.mockResolvedValue(null);
    await expect(withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.note.mock.calls.every(call => call[1] === undefined)).toBe(true);
  });
  // Integration: production recovery registration must reauthorize a persisted task and lane without an inbound turn.
  // Existing hot-route tests do not invoke this callback or revoke its account/route after restart.
  it('reauthorizes pending attachments against the active original lane and source root', async () => {
    let authorize!: Parameters<NonNullable<ImChannelAdapter['startFileRecovery']>>[0];
    const realpath = vi.spyOn(fs, 'realpath').mockResolvedValue('/task');
    const output = createImOrchestrator({
      channel: 'feishu', im: { getStatus: mocks.status }, sessions: { source: 'feishu' },
      output: { kind: 'chunked-text' },
      startFileRecovery: (callback: typeof authorize) => { authorize = callback; return () => {}; },
      connectedChatForLane: (bot: string, key: string) => bot === 'buddy' && key === 'route' ? 'g/group' : undefined,
    } as unknown as ImChannelAdapter, { instanceKey: 'recovery-test' });
    const payload = { sessionId: 'task', lane: 'g/group', root: '/task', name: 'report.md', filePath: '/task/report.md', identity: 'identity', digest: 'digest', base64: '', createdAt: Date.now() };
    const row = { id: 'task', status: 'active', source: 'bot', workingDir: '/task' };
    const route = { botId: 'buddy', routeKey: 'route' };
    try {
      mocks.limit.mockResolvedValueOnce([row]).mockResolvedValueOnce([route]);
      expect(await authorize(payload)).toBe(true);
      mocks.limit.mockResolvedValueOnce([row]).mockResolvedValueOnce([]);
      expect(await authorize(payload)).toBe(false);
      mocks.limit.mockResolvedValueOnce([row]);
      expect(await authorize({ ...payload, root: '/another-task' })).toBe(false);
      mocks.limit.mockResolvedValueOnce([{ ...row, remoteHostId: 'remote' }]);
      expect(await authorize(payload)).toBe(false);
      mocks.limit.mockResolvedValueOnce([row]).mockResolvedValueOnce([route]);
      mocks.current.mockReturnValue(false);
      expect(await authorize(payload)).toBe(false);
    } finally { output.unregister(); realpath.mockRestore(); }
  });

  // Tier 1: an iMessage group schedule was reported successful after restart but no
  // transport received it until the next human message. The canonical buddy has no single destination.
  it('restores a dedicated companion output before the first incoming chat message', async () => {
    const output = createImOrchestrator({
      channel: 'imessage', im: { getStatus: mocks.status }, sessions: { source: 'imessage' },
      output: { kind: 'chunked-text' },
      connectedChatForLane: (bot: string, key: string) =>
        bot === 'family' && key === 'saved-group' ? 'group-guid' : undefined,
    } as unknown as ImChannelAdapter);
    try {
      mocks.limit.mockResolvedValueOnce([{ source: 'bot' }])
        .mockResolvedValueOnce([{ botId: 'family', routeKey: 'saved-group' }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, 'group-guid',
        { attached: false, companionChannel: true }, 'other-task');
      mocks.attach.mockClear();
      mocks.limit.mockResolvedValueOnce([{ source: 'bot' }]).mockResolvedValueOnce([]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
      expect(mocks.attach).not.toHaveBeenCalled();
    } finally { output.unregister(); }
  });

  // User-reported async private-topic regression. Production channel-start recovery
  // must use the persisted topic without any incoming human event. Existing group
  // recovery cannot prove owner/root/thread preservation. Tier: unit.
  it.each(['other-task', 'scheduled-followup'] as const)('restores a private topic for background source %s', async source => {
    const topic = 'feishu-topic:om_root:omt_topic:oc_private';
    const output = createImOrchestrator({
      channel: 'feishu', im: { getStatus: mocks.status }, sessions: { source: 'feishu' },
      output: { kind: 'chunked-text' },
      connectedChatForLane: (_bot: string, key: string) => feishuLaneFromRoute('bot', key, 'ou_owner'),
    } as unknown as ImChannelAdapter, { instanceKey: 'private-topic-recovery' });
    try {
      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: 'im:feishu:bot:p:ou_owner:' + topic }]);
      await withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'));
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, topic,
        { attached: false, companionChannel: true }, source);
    } finally { output.unregister(); }
  });

  // Native private-topic recovery must not revive the previous owner's route
  // after the connection owner changes. Same cold-recovery production entry, unit tier.
  it.each(['ou_owner', 'ou_previous'])('checks native private-topic owner %s before cold output', async owner => {
    const topic = 'feishu-topic:om_root:omt_topic:oc_private';
    mocks.limit.mockResolvedValue([{ ...nativeRow, feishuOpenId: topic, imUserId: owner }]);
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    if (owner === 'ou_owner') {
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, topic, { attached: false, nativeChannel: true, scopeKey: undefined }, 'other-task');
    } else {
      expect(mocks.attach).not.toHaveBeenCalled();
    }
  });

  it.each(['desktop', 'feishu'])('prefers takeover identity over %s source', async (source) => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, source }]);
    mocks.binding.mockReturnValue(binding);
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, 'group-user', { attached: true, scopeKey: 'topic' }, 'other-task');
  });

  it.each(['feishu', 'telegram', 'wechat', 'wecom', 'dingtalk'])('falls back to native %s identity without a binding', async (source) => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, source, imBotContextId: 'bot', imUserId: 'native-user' }]);
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, 'native-user', { attached: false, nativeChannel: true, scopeKey: undefined }, 'other-task');
  });

  it('passes the other-task source of the send that starts the turn, only to that turn', async () => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, source: 'telegram', imBotContextId: 'bot', imUserId: 'native-user' }]);
    const other = { kind: 'session', senderSessionId: 'sender', displayText: 'hi' };
    const observer = createChannelTurnObserver(session);
    observer.onTurnReserved();
    channelTurnReservation(session, channelTurnSourceFor(other, false))?.(1);
    await observer.beforeProviderStart();
    expect(mocks.attach).toHaveBeenLastCalledWith(session, 'native-user', { attached: false, nativeChannel: true, scopeKey: undefined }, 'other-task');
    observer.onTurnReserved();
    await observer.beforeProviderStart();
    expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    // Internal delegation coordination and guest-projected origins are not other-task mail.
    expect(channelTurnSourceFor(other, true)).toBeUndefined();
    expect(channelTurnSourceFor({ ...other, senderSessionId: '' }, false)).toBeUndefined();
    expect(channelTurnSourceFor({ kind: 'scheduler', scheduleId: 's' }, false)).toBe('scheduled-followup');
  });

  it.each([true, false])('marks a harness wake-up synchronously without a cold lookup (relay: %s)', (relay) => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, source: 'telegram', imBotContextId: 'bot', imUserId: 'native-user' }]);
    // Not awaited: the wake-up's first event fans out right after this call returns.
    void publishProviderInitiatedTurn(session, relay);
    expect(mocks.note).toHaveBeenCalledTimes(6);
    expect(mocks.note).toHaveBeenCalledWith(session, relay ? 'provider-wake' : 'provider-wake-local');
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.attach).not.toHaveBeenCalled();
  });

  it('relays no harness wake-up for a logged-out account or a disconnected channel', () => {
    mocks.capture.mockReturnValue(null);
    void publishProviderInitiatedTurn(session);
    expect(mocks.note).not.toHaveBeenCalled();
    mocks.capture.mockReturnValue(1);
    mocks.status.mockReturnValue({ kind: 'disconnected' });
    void publishProviderInitiatedTurn(session);
    expect(mocks.note).not.toHaveBeenCalled();
  });

  it.each([false, true])('uses stable Discord identity for cold route (takeover: %s)', async (attached) => {
    mocks.status.mockReturnValue({ kind: 'connected', appId: 'display#0000' });
    mocks.limit.mockResolvedValue([{ source: 'discord', status: 'active', imBotContextId: 'bot', imUserId: 'user' }]);
    if (attached) mocks.binding.mockReturnValue({ ...binding, channel: 'discord' });
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, attached ? 'group-user' : 'user', {
      attached, ...(!attached ? { nativeChannel: true } : {}), scopeKey: attached ? 'topic' : undefined,
    }, 'other-task');
    mocks.attach.mockClear();
    mocks.botContextId.mockReturnValue('other-bot');
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).not.toHaveBeenCalled();
    // An unavailable identity must not fall back to a matching display label.
    mocks.status.mockReturnValue({ kind: 'connected', appId: 'bot' });
    mocks.botContextId.mockReturnValue('');
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).not.toHaveBeenCalled();
    mocks.botContextId.mockReturnValue('bot');
    mocks.status.mockReturnValue({ kind: 'connecting' });
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    expect(mocks.attach).not.toHaveBeenCalled();
  });

  it.each(['deleted', 'archived', 'missing', 'disconnected', 'wrong-bot', 'wrong-account', 'unbound-desktop', 'unsupported-binding'])(
    'does not attach for %s', async (state) => {
      mocks.binding.mockReturnValue(binding);
      if (state === 'deleted' || state === 'archived') mocks.limit.mockResolvedValue([{ ...nativeRow, status: state }]);
      if (state === 'missing') mocks.limit.mockResolvedValue([]);
      if (state === 'disconnected') mocks.status.mockReturnValue({ kind: 'disconnected' });
      if (state === 'wrong-bot') mocks.status.mockReturnValue({ kind: 'connected', appId: 'other-bot' });
      if (state === 'wrong-account') mocks.current.mockReturnValue(false);
      if (state === 'unbound-desktop') {
        mocks.binding.mockReturnValue(null);
        mocks.limit.mockResolvedValue([{ ...nativeRow, source: 'desktop' }]);
      }
      if (state === 'unsupported-binding') mocks.binding.mockReturnValue({ ...binding, channel: 'unknown' });
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
      expect(mocks.attach).not.toHaveBeenCalled();
    },
  );

  it('reads the current binding after the async row query, not a detached identity', async () => {
    let finish!: (rows: unknown[]) => void;
    mocks.limit.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    mocks.binding.mockReturnValue(binding);
    const restoring = withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
    mocks.binding.mockReturnValue(null);
    finish([{ source: 'desktop', status: 'active' }]);
    await restoring;
    expect(mocks.attach).not.toHaveBeenCalled();
  });
});

// Unit: a rejected provider dispatch must revoke any reply-media lease before another tool call.
it('clears background reply authority when provider dispatch is rejected', async () => {
  await publishChannelTurn(session, 'undispatched');
  expect(mocks.note).toHaveBeenCalledWith(session, undefined);
  expect(mocks.attach).not.toHaveBeenCalled();
});
