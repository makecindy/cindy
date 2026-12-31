import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readPersonalChannelChoice, writePersonalChannelChoice } from '../personalChannelStore';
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
  pendingInput: vi.fn(() => false),
  mirrorLocalTurns: vi.fn(() => false),
  replyInput: vi.fn(),
  hasFeishuAssociation: vi.fn(),
  resolveReplyInput: vi.fn(),
  deliveryFailure: vi.fn(),
}));
vi.mock('../replyInput', () => ({ readChannelReplyInput: mocks.replyInput }));
vi.mock('../../feishu/notificationOrigin', () => ({ hasFeishuOutputAssociation: mocks.hasFeishuAssociation }));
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
  createTurnRunner: () => ({
    attachSessionOutput: mocks.attach,
    noteChannelTurnSource: mocks.note,
    hasPendingSessionInput: mocks.pendingInput,
  }),
}));
vi.mock('../slashCommands', () => ({ createSlashHandlers: () => ({}) }));
vi.mock('../messageHandler', () => ({ createMessageHandler: () => vi.fn(() => () => {}) }));
vi.mock('../cardActionHandler', () => ({ createCardActionHandler: () => vi.fn() }));

import { createImOrchestrator } from '../orchestrator';
import { buildFeishuAdapter } from '../../feishu/adapter';
import { buildTelegramAdapter } from '../../telegram/adapter';
import { buildWecomAdapter } from '../../wecom/adapter';
import { wireIMessageOrchestrator } from '../../imessage/adapter';
import { encodeWecomGroupLane, type BlueBubblesIM, type FeishuIM, type TelegramIM, type WecomIM } from '@cindy/im';
import { ChannelReplyUnavailableError } from '../../../maker-ipc/channelReplyRequest';
import { officialCompanionLane } from '../../../hook-control/officialCompanionLane';
import { feishuLaneFromRoute } from '../imBotBindingRoute';
import {
  withChannelTurnSource,
  channelReplyRequestFor,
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
  mocks.pendingInput.mockReturnValue(false);
  mocks.deliveryFailure.mockResolvedValue(undefined);
});

describe('background output route recovery', () => {
  it.each(['feishu', 'lark'] as const)('restores %s canonical direct replies by forwarded input and checks again before delivery', async im => {
    const owner = vi.fn(() => 'ou_owner');
    const personalChannelRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-assignment-'));
    const select = (companionBotId: string) => writePersonalChannelChoice('feishu', { companionBotId }, personalChannelRoot);
    select('buddy');
    const companion = vi.fn(() => readPersonalChannelChoice('feishu', personalChannelRoot).companionBotId);
    const status = vi.fn(() => ({ kind: 'connected', appId: 'cli_a' }));
    const adapter = buildFeishuAdapter({ startReplyFileRecovery: vi.fn(), getStatus: status, getBotAppId: () => 'cli_a', getService: () => im,
      getOwnerOpenId: owner, cardBindingGeneration: () => 'binding-a' } as unknown as FeishuIM, {} as ImChannelAdapter['config'], { companionBotId: companion, personalChannelRoot });
    const output = createImOrchestrator(adapter, { instanceKey: 'feishu#direct' });
    const attach = vi.spyOn(output.turnRunner, 'attachSessionOutput');
    const request = { sessionId: session.id, clientId: 'om_original' };
    const direct = { botContextId: 'cli_a', companionId: 'buddy', userId: 'ou_owner',
      bindingTag: adapter.captureOwnerReply!('cli_a', 'ou_owner').bindingTag };
    const input = { im, feishuDirectReply: direct };
    const link = { botId: 'buddy', routeKey: null };
    const restore = () => {
      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }]).mockResolvedValueOnce([link]);
      return withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'),
        channelReplyRequestFor({ kind: 'agent-request', request: { ...request, userText: 'delegate', ownerVerified: true } }));
    };
    try {
      expect(direct.bindingTag).toBeTruthy();
      mocks.replyInput.mockResolvedValue(input);
      await restore();
      expect(mocks.replyInput).toHaveBeenCalledExactlyOnceWith(session.id, request.clientId, { legacyVoiceProvenance: true });
      expect(attach).toHaveBeenCalledExactlyOnceWith(session, 'ou_owner', expect.objectContaining({
        attached: false, replyInputBound: true, replyRequest: request, finalRouteCurrent: expect.any(Function),
      }), 'other-task');
      const check = attach.mock.lastCall![2]!.finalRouteCurrent!;
      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([link]);
      expect(await check()).toBe(true);
      for (const change of [() => owner.mockReturnValueOnce('ou_other'), () => companion.mockReturnValueOnce('other'),
        () => status.mockReturnValueOnce({ kind: 'disconnected', appId: 'cli_a' })]) {
        change();
        mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([link]);
        expect(await check()).toBe(false);
      }
      for (const changed of [null, { im }, { ...input, feishuDirectReply: { ...direct, bindingTag: 'stale' } }, { ...input, im: im === 'feishu' ? 'lark' : 'feishu' },
        { ...input, feishuDirectReply: { ...direct, botContextId: 'cli_b' } }]) {
        mocks.limit.mockResolvedValueOnce([{ status: 'active' }]);
        mocks.replyInput.mockResolvedValueOnce(changed);
        expect(await check()).toBe(false);
      }
      mocks.current.mockReturnValueOnce(false);
      expect(await check()).toBe(false);
      attach.mockClear();
      mocks.replyInput.mockResolvedValueOnce(null);
      await restore();
      expect(attach).not.toHaveBeenCalled();
      for (const bindingTag of [undefined, '', 'wrong']) {
        mocks.replyInput.mockResolvedValueOnce({ im, feishuDirectReply: { ...direct, bindingTag } });
        await restore();
        expect(attach).not.toHaveBeenCalled();
      }
      const duplicate = createImOrchestrator(adapter, { instanceKey: 'feishu#duplicate' });
      try {
        await expect(restore()).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        expect(attach).not.toHaveBeenCalled();
      } finally {
        duplicate.unregister();
      }
      select('other');
      select('buddy');
      await restore();
      expect(attach).not.toHaveBeenCalled();
      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([link]);
      expect(await check()).toBe(false);
      const fresh = adapter.captureOwnerReply!('cli_a', 'ou_owner');
      expect(fresh.bindingTag).not.toBe(direct.bindingTag);
      mocks.replyInput.mockResolvedValue({ im, feishuDirectReply: { ...direct, bindingTag: fresh.bindingTag } });
      await restore();
      expect(attach).toHaveBeenCalledTimes(1);
    } finally {
      output.unregister();
      await fs.rm(personalChannelRoot, { recursive: true, force: true });
    }
  });

  it.each(['other-task', 'scheduled-followup'] as const)('blocks %s on every provenance-resolution failure', async source => {
    const request = { sessionId: session.id, clientId: 'accepted-A' };
    const input = { im: 'feishu', feishuReply: { botContextId: 'bot', ownerId: 'ou_owner',
      scopeKey: 'feishu-topic:om_A:omt_A:oc_private' } };
    for (const failure of ['row', 'input', 'route', 'attach'] as const) {
      mocks.limit.mockResolvedValue([nativeRow]);
      mocks.replyInput.mockResolvedValue(input);
      mocks.resolveReplyInput.mockResolvedValue({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
      mocks.attach.mockReset();
      const error = new Error('temporary provenance failure');
      if (failure === 'row') mocks.limit.mockRejectedValueOnce(error);
      if (failure === 'input') mocks.replyInput.mockRejectedValueOnce(error);
      if (failure === 'route') mocks.resolveReplyInput.mockRejectedValueOnce(error);
      if (failure === 'attach') mocks.attach.mockImplementationOnce(() => { throw error; });
      await expect(withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request))
        .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach.mock.calls.every(call => call[1] === 'ou_owner')).toBe(true);
    }
    await expect(withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request))
      .resolves.toBeUndefined();
    expect(mocks.attach).toHaveBeenLastCalledWith(session, 'ou_owner', expect.objectContaining({
      scopeKey: input.feishuReply.scopeKey, replyRequest: request,
    }), source);
  });

  it.each(['other-task', 'scheduled-followup'].flatMap(source => ['connecting', 'disconnected', 'no-account', 'missing-row', 'changed-generation'].map(earlyReturn => ({ source, earlyReturn }))))('suppresses cached routes before an input-bound early return (%j)', async ({ source, earlyReturn }) => {
    const request = { sessionId: session.id, clientId: 'topic-A' };
    if (earlyReturn === 'connecting' || earlyReturn === 'disconnected') mocks.status.mockReturnValue({ kind: earlyReturn });
    if (earlyReturn === 'no-account') mocks.capture.mockReturnValue(null);
    if (earlyReturn === 'missing-row') mocks.limit.mockResolvedValue([]);
    if (earlyReturn === 'changed-generation') mocks.current.mockReturnValue(false);
    await withChannelTurnSource(session.id, source as 'other-task' | 'scheduled-followup', () => publishChannelTurn(session, 'starting'), request);
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.note.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.note.mock.calls.every(call => call[0] === session && call[1] === 'local-only')).toBe(true);
  });

  it('preserves the inbound private-topic route on an unmarked start', async () => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, feishuOpenId: 'feishu-topic:om_root:omt_topic:oc_private', imUserId: 'ou_owner' }]);
    mocks.attach.mockImplementationOnce(() => { throw new Error('reply address cannot be rebound'); });
    await expect(publishChannelTurn(session, 'starting')).resolves.toBeUndefined();
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.limit).not.toHaveBeenCalled();
    expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    mocks.attach.mockReset();
  });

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
  it.each(['other-task', 'scheduled-followup'] as const)('blocks unavailable %s input before restoring a saved companion lane', async source => {
    const output = createImOrchestrator({ channel: 'feishu', im: { getStatus: mocks.status }, sessions: { source: 'bot' },
      output: { kind: 'chunked-text' }, connectedChatForLane: () => 'g/saved-group',
    } as unknown as ImChannelAdapter, { instanceKey: 'missing-input-companion' });
    const request = { sessionId: session.id, clientId: 'rewound-A' };
    try {
      mocks.limit.mockResolvedValue([{ source: 'bot', status: 'active' }]);
      mocks.replyInput.mockRejectedValue(new Error('CHANNEL_REPLY_SOURCE_UNAVAILABLE'));
      await expect(withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request))
        .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach).not.toHaveBeenCalled();
      mocks.replyInput.mockResolvedValue({ im: 'feishu' });
      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: 'im:feishu:group' }]);
      await withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request);
      expect(mocks.attach).toHaveBeenCalledWith(session, 'g/saved-group', { attached: false, companionChannel: true }, source);
    } finally { output.unregister(); }
  });

  it('uses the exact input reference for a shared-task reply and stops when that route is revoked', async () => {
    mocks.limit.mockResolvedValue([{ source: 'bot', status: 'active' }]);
    const request = { sessionId: session.id, clientId: 'accepted-A' };
    const input = { im: 'feishu', feishuReply: { botContextId: 'bot', ownerId: 'ou_owner',
      scopeKey: 'feishu-topic:om_A:omt_A:oc_private' } };
    mocks.replyInput.mockResolvedValue(input);
    mocks.resolveReplyInput.mockResolvedValue({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
    await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
    expect(mocks.replyInput).toHaveBeenCalledWith(session.id, 'accepted-A', { legacyVoiceProvenance: true });
    expect(mocks.note.mock.calls.length).toBeGreaterThan(1);
    expect(mocks.note.mock.calls.every(call => call[1] === 'local-only')).toBe(true);
    expect(Math.max(...mocks.note.mock.invocationCallOrder)).toBeLessThan(mocks.attach.mock.invocationCallOrder[0]!);
    expect(mocks.attach).toHaveBeenCalledWith(session, 'ou_owner', { attached: false,
      scopeKey: input.feishuReply.scopeKey, replyInputBound: true, replyRequest: request }, 'other-task');
    mocks.attach.mockClear(); mocks.note.mockClear();
    mocks.resolveReplyInput.mockResolvedValue(null);
    await expect(withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(mocks.attach).not.toHaveBeenCalled();
    expect(mocks.note.mock.calls.every(call => call[1] === 'local-only')).toBe(true);
  });
  it.each(['other-task', 'scheduled-followup'] as const)('routes a taken-over desktop direct-root %s reply by validated reply input without bypassing binding checks', async (source) => {
    mocks.limit.mockResolvedValue([{ source: 'desktop', status: 'active' }]);
    mocks.binding.mockReturnValue({ channel: 'feishu', botContextId: 'bot', userId: 'ou_owner' });
    const request = { sessionId: session.id, clientId: 'direct-root-A' };
    const input = { im: 'feishu', feishuReply: { botContextId: 'bot', ownerId: 'ou_owner',
      scopeKey: 'feishu-root:om_top:oc_private' } };
    mocks.replyInput.mockResolvedValue(input);
    mocks.resolveReplyInput.mockResolvedValue({ userId: 'ou_owner', scopeKey: input.feishuReply.scopeKey });
    await withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request);
    expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, 'ou_owner', {
      attached: false, scopeKey: input.feishuReply.scopeKey, replyInputBound: true, replyRequest: request,
    }, source);
    mocks.attach.mockClear();
    mocks.resolveReplyInput.mockResolvedValue(null);
    await expect(withChannelTurnSource(session.id, source, () => publishChannelTurn(session, 'starting'), request))
      .rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    expect(mocks.attach).not.toHaveBeenCalled();
  });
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

  it.each(['group', 'direct'] as const)('restores only the original WeCom %s for a task report', async kind => {
    const im = { getStatus: mocks.status, getOwnerUserId: () => 'user-1' } as unknown as WecomIM;
    const adapter = buildWecomAdapter(im, null, {} as ImChannelAdapter['config'], { companionBotId: 'buddy' });
    const output = createImOrchestrator(adapter, { instanceKey: 'wecom#cold' });
    const request = { sessionId: session.id, clientId: 'original-input' };
    const direct = kind === 'direct';
    if (direct) mocks.replyInput.mockResolvedValue({ im: 'wecom', wecomDirectReply: {
      botContextId: 'bot', companionId: 'buddy', userId: 'user-1',
    } });
    try {
      for (const current of [true, false]) {
        mocks.attach.mockClear();
        mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }]).mockResolvedValueOnce(current
          ? [{ botId: 'buddy', role: direct ? 'canonical' : 'channel', routeKey: direct ? null : 'im:wecom:bot:g:wrk-chat' }] : []);
        const publish = withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
        if (direct && !current) await expect(publish).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        else await publish;
        if (current) expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session,
          direct ? 'user-1' : encodeWecomGroupLane('wrk-chat'), expect.objectContaining({ attached: false }), 'other-task');
        else expect(mocks.attach).not.toHaveBeenCalled();
        if (current) {
          const { finalRouteCurrent } = mocks.attach.mock.lastCall![2];
          mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([]);
          expect(await finalRouteCurrent()).toBe(false);
          if (direct) {
            mocks.limit.mockResolvedValueOnce([{ status: 'active' }]);
            mocks.replyInput.mockResolvedValueOnce(null);
            expect(await finalRouteCurrent()).toBe(false);
            expect(mocks.replyInput).toHaveBeenLastCalledWith(session.id, request.clientId, { legacyVoiceProvenance: true });
          }
        }
      }
    } finally { output.unregister(); }
  });

  it('restores only the originating Telegram owner DM for a companion task callback and rechecks before final delivery', async () => {
    const statusA = vi.fn().mockReturnValue({ kind: 'connected', appId: 'tg-bot-a' });
    const ownerA = vi.fn().mockReturnValue('1001');
    const companionA = vi.fn<() => string | null>().mockReturnValue('buddy');
    const adapterA = buildTelegramAdapter(
      { getStatus: statusA, getOwnerUserId: ownerA } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: companionA },
    );
    const adapterB = buildTelegramAdapter(
      {
        getStatus: () => ({ kind: 'connected', appId: 'tg-bot-b' }),
        getOwnerUserId: () => '1001',
      } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: 'buddy' },
    );
    const outputA = createImOrchestrator(adapterA, { instanceKey: 'telegram#bot-a' });
    const outputB = createImOrchestrator(adapterB, { instanceKey: 'telegram#bot-b' });
    const attachA = vi.spyOn(outputA.turnRunner, 'attachSessionOutput');
    const attachB = vi.spyOn(outputB.turnRunner, 'attachSessionOutput');
    const request = { sessionId: session.id, clientId: 'tg-origin-input' };
    const originInput = {
      im: 'telegram' as const,
      telegramDirectReply: { botContextId: 'tg-bot-a', companionId: 'buddy', userId: '1001' },
    };
    try {
      mocks.replyInput.mockResolvedValue(originInput);
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
      expect(attachA).toHaveBeenCalledExactlyOnceWith(
        session,
        '1001',
        expect.objectContaining({
          attached: false,
          replyInputBound: true,
          replyRequest: request,
          finalRouteCurrent: expect.any(Function),
        }),
        'other-task',
      );
      expect(attachB).not.toHaveBeenCalled();

      const { finalRouteCurrent } = attachA.mock.lastCall![2] as { finalRouteCurrent: () => Promise<boolean> };
      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      expect(await finalRouteCurrent()).toBe(true);

      mocks.limit.mockResolvedValueOnce([{ status: 'archived' }]);
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([]);
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]);
      mocks.replyInput.mockRejectedValueOnce(new ChannelReplyUnavailableError());
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      statusA.mockReturnValueOnce({ kind: 'disconnected' });
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      ownerA.mockReturnValueOnce('9999');
      expect(await finalRouteCurrent()).toBe(false);

      attachA.mockClear();
      attachB.mockClear();
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(attachA).not.toHaveBeenCalled();
      expect(attachB).not.toHaveBeenCalled();

      mocks.limit.mockResolvedValueOnce([{ source: 'desktop', status: 'active' }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(attachA).not.toHaveBeenCalled();

      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }]);
      await withChannelTurnSource(session.id, 'scheduled-followup', () => publishChannelTurn(session, 'starting'), request);
      expect(attachA).not.toHaveBeenCalled();
      expect(attachB).not.toHaveBeenCalled();

      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
      expect(attachA).not.toHaveBeenCalled();
      expect(attachB).not.toHaveBeenCalled();

      const dupAdapter = buildTelegramAdapter(
        {
          getStatus: () => ({ kind: 'connected', appId: 'tg-bot-a' }),
          getOwnerUserId: () => '1001',
        } as unknown as TelegramIM,
        {} as ImChannelAdapter['config'],
        { companionBotId: 'buddy' },
      );
      const outputDup = createImOrchestrator(dupAdapter, { instanceKey: 'telegram#bot-a-dup' });
      const attachDup = vi.spyOn(outputDup.turnRunner, 'attachSessionOutput');
      try {
        mocks.limit
          .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
          .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
        await expect(
          withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
        ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        expect(attachA).not.toHaveBeenCalled();
        expect(attachDup).not.toHaveBeenCalled();
      } finally {
        outputDup.unregister();
      }
    } finally {
      outputA.unregister();
      outputB.unregister();
    }
  });

  it.each(['group', 'topic'] as const)('restores only the originating Telegram companion %s lane for a task callback and rechecks before final delivery', async kind => {
    const status = vi.fn().mockReturnValue({ kind: 'connected', appId: 'tg-bot-a' });
    const adapter = buildTelegramAdapter(
      { getStatus: status, getOwnerUserId: () => '1001' } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: 'buddy' },
    );
    const output = createImOrchestrator(adapter, { instanceKey: `telegram#lane-${kind}` });
    const request = { sessionId: session.id, clientId: 'tg-group-input' };
    const routeKey = kind === 'topic' ? 'im:telegram:tg-bot-a:g:-100123:t:77' : 'im:telegram:tg-bot-a:g:-100123';
    const chat = kind === 'topic' ? 'g/-100123/77' : 'g/-100123';
    try {
      mocks.replyInput.mockResolvedValue({ im: 'telegram' });
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'channel', routeKey }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(
        session,
        chat,
        expect.objectContaining({ attached: false, companionChannel: true, finalRouteCurrent: expect.any(Function) }),
        'other-task',
      );
      const { finalRouteCurrent } = mocks.attach.mock.lastCall![2] as { finalRouteCurrent: () => Promise<boolean> };
      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'channel', routeKey }]);
      expect(await finalRouteCurrent()).toBe(true);

      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]).mockResolvedValueOnce([]);
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'channel', routeKey }]);
      status.mockReturnValueOnce({ kind: 'disconnected' });
      expect(await finalRouteCurrent()).toBe(false);

      mocks.attach.mockClear();
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'channel', routeKey: routeKey.replace('tg-bot-a', 'tg-bot-b') }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).resolves.toBeUndefined();
      expect(mocks.attach).not.toHaveBeenCalled();
    } finally {
      mocks.limit.mockReset();
      mocks.limit.mockResolvedValue([nativeRow]);
      output.unregister();
    }
  });

  it.each(['group', 'topic'] as const)('does not restore a Telegram companion %s lane for scheduled-followup', async kind => {
    const adapter = buildTelegramAdapter(
      { getStatus: () => ({ kind: 'connected', appId: 'tg-bot-a' }), getOwnerUserId: () => '1001' } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: 'buddy' },
    );
    const output = createImOrchestrator(adapter, { instanceKey: `telegram#scheduled-${kind}` });
    const note = vi.spyOn(output.turnRunner, 'noteChannelTurnSource');
    const routeKey = kind === 'topic' ? 'im:telegram:tg-bot-a:g:-100123:t:77' : 'im:telegram:tg-bot-a:g:-100123';
    try {
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'channel', routeKey }]);
      await withChannelTurnSource(session.id, 'scheduled-followup', () => publishChannelTurn(session, 'starting'));
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(note).toHaveBeenCalledWith(session, 'scheduled-followup');
    } finally {
      output.unregister();
    }
  });

  it.each(['missing', 'official'] as const)('suppresses cached Telegram routes for other-task when the channel link is %s', async state => {
    const adapter = buildTelegramAdapter(
      { getStatus: () => ({ kind: 'connected', appId: 'tg-bot-a' }), getOwnerUserId: () => '1001' } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: 'buddy' },
    );
    const output = createImOrchestrator(adapter, { instanceKey: `telegram#suppress-${state}` });
    const note = vi.spyOn(output.turnRunner, 'noteChannelTurnSource');
    const request = { sessionId: session.id, clientId: 'tg-origin-input' };
    const routeKey = officialCompanionLane('telegram', 'tg-bot-a:g:-100123').routeKey;
    try {
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce(state === 'missing' ? [] : [{ botId: 'buddy', role: 'channel', routeKey }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(note).toHaveBeenCalled();
      expect(note.mock.calls.every(call => call[0] === session && call[1] === 'local-only')).toBe(true);
    } finally {
      output.unregister();
    }
  });

  it('suppresses cached Telegram routes for other-task without a request before an early return', async () => {
    const adapter = buildTelegramAdapter(
      { getStatus: () => ({ kind: 'connected', appId: 'tg-bot-a' }), getOwnerUserId: () => '1001' } as unknown as TelegramIM,
      {} as ImChannelAdapter['config'],
      { companionBotId: 'buddy' },
    );
    const output = createImOrchestrator(adapter, { instanceKey: 'telegram#suppress-early' });
    const note = vi.spyOn(output.turnRunner, 'noteChannelTurnSource');
    try {
      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'archived' }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'));
      expect(note).toHaveBeenCalledWith(session, 'local-only');
      expect(note.mock.calls.every(call => call[0] === session && call[1] === 'local-only')).toBe(true);
    } finally {
      output.unregister();
    }
  });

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

  it('restores an iMessage owner-dm task callback only while the exact input and live route remain valid', async () => {
    let ownerChat: string | null = 'iMessage;-;+15551234567';
    let connectedOrigin: string | undefined = 'http://127.0.0.1:1234';
    const im = {
      getStatus: mocks.status,
      botContextId: 'bot',
      get connectedOrigin() { return connectedOrigin; },
      getOwnerUserId: () => ownerChat,
      isGroup: (id: string) => id.includes(';+;'),
      listChats: () => [],
    } as unknown as BlueBubblesIM;
    const output = wireIMessageOrchestrator(im, {} as ImChannelAdapter['config'], {
      instanceKey: 'imessage#owner-dm',
      companionBotId: 'buddy',
      connectionId: 'conn-1',
    });
    const request = { sessionId: session.id, clientId: 'imessage-input-1' };
    const input = {
      im: 'imessage',
      imessageDirectReply: {
        botContextId: 'bot',
        companionId: 'buddy',
        userId: 'iMessage;-;+15551234567',
        origin: 'http://127.0.0.1:1234',
      },
    };
    mocks.replyInput.mockResolvedValue(input);
    try {
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      await withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request);
      expect(mocks.note.mock.calls.length).toBeGreaterThan(1);
      expect(mocks.note.mock.calls.every(call => call[1] === 'local-only')).toBe(true);
      expect(Math.max(...mocks.note.mock.invocationCallOrder)).toBeLessThan(mocks.attach.mock.invocationCallOrder[0]!);
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(
        session,
        'iMessage;-;+15551234567',
        expect.objectContaining({
          attached: false,
          replyInputBound: true,
          replyRequest: request,
          finalRouteCurrent: expect.any(Function),
        }),
        'other-task',
      );

      const { finalRouteCurrent } = mocks.attach.mock.lastCall![2];
      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: null }]);
      expect(await finalRouteCurrent()).toBe(true);

      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]);
      mocks.replyInput.mockRejectedValueOnce(new ChannelReplyUnavailableError());
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit.mockResolvedValueOnce([{ status: 'active' }]);
      mocks.replyInput.mockResolvedValueOnce({
        im: 'imessage',
        imessageDirectReply: { ...input.imessageDirectReply, origin: 'http://127.0.0.1:9999' },
      });
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit.mockResolvedValueOnce([{ status: 'archived' }]);
      expect(await finalRouteCurrent()).toBe(false);

      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([]);
      expect(await finalRouteCurrent()).toBe(false);

      connectedOrigin = 'http://127.0.0.1:5678';
      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: null }]);
      expect(await finalRouteCurrent()).toBe(false);
      connectedOrigin = 'http://127.0.0.1:1234';

      ownerChat = 'iMessage;-;+15550000000';
      mocks.limit
        .mockResolvedValueOnce([{ status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: null }]);
      expect(await finalRouteCurrent()).toBe(false);
    } finally {
      output.unregister();
    }
  });

  it('fails closed for invalid, ambiguous, or Feishu-associated iMessage owner-dm callbacks and keeps non-originating turns silent', async () => {
    let imStatus: { kind: 'connected'; appId: string } | { kind: 'disconnected' } = { kind: 'connected', appId: 'bot' };
    const makeIm = () => ({
      getStatus: () => imStatus,
      botContextId: 'bot',
      connectedOrigin: 'http://127.0.0.1:1234',
      getOwnerUserId: () => 'iMessage;-;+15551234567',
      isGroup: (id: string) => id.includes(';+;'),
      listChats: () => [],
    }) as unknown as BlueBubblesIM;
    const output = wireIMessageOrchestrator(makeIm(), {} as ImChannelAdapter['config'], {
      instanceKey: 'imessage#fail-closed',
      companionBotId: 'buddy',
      connectionId: 'conn-1',
    });
    const request = { sessionId: session.id, clientId: 'imessage-input-2' };
    const input = {
      im: 'imessage',
      imessageDirectReply: {
        botContextId: 'bot',
        companionId: 'buddy',
        userId: 'iMessage;-;+15551234567',
        origin: 'http://127.0.0.1:1234',
      },
    };
    try {
      mocks.replyInput.mockResolvedValue(input);
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach).not.toHaveBeenCalled();

      mocks.limit.mockResolvedValueOnce([{ source: 'desktop', status: 'active' }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach).not.toHaveBeenCalled();

      imStatus = { kind: 'disconnected' };
      mocks.limit.mockResolvedValueOnce([{ source: 'bot', status: 'active' }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach).not.toHaveBeenCalled();
      imStatus = { kind: 'connected', appId: 'bot' };

      mocks.hasFeishuAssociation.mockResolvedValueOnce(true);
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
      expect(mocks.attach).not.toHaveBeenCalled();

      const duplicate = wireIMessageOrchestrator(makeIm(), {} as ImChannelAdapter['config'], {
        instanceKey: 'imessage#fail-closed-duplicate',
        companionBotId: 'buddy',
        connectionId: 'conn-2',
      });
      try {
        mocks.limit
          .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
          .mockResolvedValueOnce([{ botId: 'buddy', role: 'canonical', routeKey: null }]);
        await expect(
          withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
        ).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
        expect(mocks.attach).not.toHaveBeenCalled();
      } finally {
        duplicate.unregister();
      }

      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([]);
      await expect(
        withChannelTurnSource(session.id, 'scheduled-followup', () => publishChannelTurn(session, 'starting'), request),
      ).resolves.toBeUndefined();
      expect(mocks.attach).not.toHaveBeenCalled();

      mocks.replyInput.mockResolvedValue(null);
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), request),
      ).resolves.toBeUndefined();
      expect(mocks.attach).not.toHaveBeenCalled();
    } finally {
      output.unregister();
    }
  });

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

  it('does not block official hook companion lanes when self-built IM bots are connected', async () => {
    const im = { getStatus: mocks.status, getOwnerUserId: () => 'user-1' } as unknown as WecomIM;
    const wecomOutput = createImOrchestrator(
      buildWecomAdapter(im, null, {} as ImChannelAdapter['config'], { companionBotId: 'buddy' }),
      { instanceKey: 'wecom#official-isolation' },
    );
    const officialWecomKey = officialCompanionLane('wecom', 'wecom:dm:aib-bot:user-1:g1').routeKey;
    const officialFeishuKey = officialCompanionLane('feishu', 'feishu:topic:cli_official:oc_1:om_1:ou_1:g1').routeKey;
    try {
      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: officialWecomKey }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting')),
      ).resolves.toBeUndefined();
      expect(mocks.attach).not.toHaveBeenCalled();

      mocks.limit
        .mockResolvedValueOnce([{ source: 'bot', status: 'active' }])
        .mockResolvedValueOnce([{ botId: 'buddy', routeKey: officialFeishuKey }]);
      await expect(
        withChannelTurnSource(session.id, 'other-task', () => publishChannelTurn(session, 'starting'), { sessionId: session.id, clientId: 'orig-1' }),
      ).resolves.toBeUndefined();
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.deliveryFailure).not.toHaveBeenCalled();
    } finally {
      wecomOutput.unregister();
    }
  });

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
    expect(channelTurnSourceFor(other, true)).toBeUndefined();
    expect(channelTurnSourceFor({ ...other, senderSessionId: '' }, false)).toBeUndefined();
    expect(channelTurnSourceFor({ kind: 'scheduler', scheduleId: 's' }, false)).toBe('scheduled-followup');
  });

  it.each([true, false])('marks a harness wake-up synchronously without a cold lookup (relay: %s)', (relay) => {
    mocks.limit.mockResolvedValue([{ ...nativeRow, source: 'telegram', imBotContextId: 'bot', imUserId: 'native-user' }]);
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

it('clears background reply authority when provider dispatch is rejected', async () => {
  await publishChannelTurn(session, 'undispatched');
  expect(mocks.note).toHaveBeenCalledWith(session, undefined);
  expect(mocks.attach).not.toHaveBeenCalled();
});

describe('personal WeChat desktop reply mirroring', () => {
  const wechatRow = { source: 'wechat', status: 'active', imBotContextId: 'bot', imUserId: 'wx-peer' };
  function createMirrorOrchestrator() {
    return createImOrchestrator({
      channel: 'wechat', im: { getStatus: mocks.status }, sessions: { source: 'wechat' },
      output: { kind: 'chunked-text' },
    } as unknown as ImChannelAdapter, {
      instanceKey: 'wechat-local-mirror', mirrorLocalTurns: mocks.mirrorLocalTurns,
    });
  }

  it('attaches the bound peer for a local turn when enabled and rechecks the route before sending', async () => {
    const output = createMirrorOrchestrator();
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).toHaveBeenCalledExactlyOnceWith(session, 'wx-peer', expect.objectContaining({
        attached: false, nativeChannel: true, mirrorLocal: true, finalRouteCurrent: expect.any(Function),
      }), undefined);
      const { finalRouteCurrent } = mocks.attach.mock.calls.at(-1)![2];
      await expect(finalRouteCurrent()).resolves.toBe(true);

      mocks.mirrorLocalTurns.mockReturnValue(false);
      await expect(finalRouteCurrent()).resolves.toBe(false);
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.status.mockReturnValue({ kind: 'disconnected' });
      await expect(finalRouteCurrent()).resolves.toBe(false);
      mocks.status.mockReturnValue({ kind: 'connected', appId: 'bot' });
      mocks.current.mockReturnValue(false);
      await expect(finalRouteCurrent()).resolves.toBe(false);
      mocks.current.mockReturnValue(true);
      mocks.limit.mockResolvedValue([{ ...wechatRow, imUserId: 'another-peer' }]);
      await expect(finalRouteCurrent()).resolves.toBe(false);
    } finally {
      output.unregister();
    }
  });

  it('keeps local turns silent when the switch is off or the route is not a personal WeChat session', async () => {
    const output = createMirrorOrchestrator();
    try {
      mocks.mirrorLocalTurns.mockReturnValue(false);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);

      mocks.note.mockClear();
      mocks.attach.mockClear();
      mocks.mirrorLocalTurns.mockReturnValue(true);
      for (const row of [
        undefined,
        { ...wechatRow, source: 'desktop' },
        { ...wechatRow, status: 'deleted' },
        { ...wechatRow, imBotContextId: undefined },
        { ...wechatRow, imUserId: undefined },
        { ...wechatRow, imBotContextId: 'other-bot' },
      ]) {
        mocks.limit.mockResolvedValue(row ? [row] : []);
        await publishChannelTurn(session, 'starting');
      }
      mocks.status.mockReturnValue({ kind: 'disconnected' });
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      mocks.status.mockReturnValue({ kind: 'connected', appId: 'bot' });
      mocks.current.mockReturnValue(false);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note.mock.calls.length).toBeGreaterThan(0);
      expect(mocks.note.mock.calls.every(call => call[0] === session && call[1] === undefined)).toBe(true);
    } finally {
      output.unregister();
    }
  });

  it.each(['other-task', 'scheduled-followup', 'provider-wake', 'provider-wake-local', 'local-only'] as const)(
    'does not mirror %s turns', async (source) => {
      const output = createMirrorOrchestrator();
      try {
        mocks.mirrorLocalTurns.mockReturnValue(true);
        mocks.limit.mockResolvedValue([wechatRow]);
        await publishChannelTurn(session, 'starting', source);
        expect(mocks.attach.mock.calls.some(call => call[2]?.mirrorLocal === true)).toBe(false);
      } finally {
        output.unregister();
      }
    },
  );

  it('does not mirror undispatched local turns', async () => {
    const output = createMirrorOrchestrator();
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'undispatched');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    } finally {
      output.unregister();
    }
  });

  it.each(['bot', 'feishu'] as const)('keeps a local %s turn silent with WeChat mirroring enabled', async source => {
    const output = createMirrorOrchestrator();
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.limit.mockResolvedValue([{ ...wechatRow, source }]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.replyInput).not.toHaveBeenCalled();
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    } finally {
      output.unregister();
    }
  });

  it('ignores non-WeChat orchestrators', async () => {
    const telegram = createImOrchestrator({
      channel: 'telegram', im: { getStatus: mocks.status }, sessions: { source: 'telegram' },
      output: { kind: 'chunked-text' },
    } as unknown as ImChannelAdapter, {
      instanceKey: 'telegram-local-mirror', mirrorLocalTurns: mocks.mirrorLocalTurns,
    });
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    } finally {
      telegram.unregister();
    }
  });

  it('refuses more than one matching WeChat orchestrator', async () => {
    const output = createMirrorOrchestrator();
    const second = createImOrchestrator({
      channel: 'wechat', im: { getStatus: mocks.status }, sessions: { source: 'wechat' },
      output: { kind: 'chunked-text' },
    } as unknown as ImChannelAdapter, {
      instanceKey: 'wechat-local-mirror-2', mirrorLocalTurns: mocks.mirrorLocalTurns,
    });
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    } finally {
      second.unregister();
      output.unregister();
    }
  });

  it('leaves an in-flight session to its existing output route', async () => {
    const output = createMirrorOrchestrator();
    try {
      mocks.mirrorLocalTurns.mockReturnValue(true);
      mocks.pendingInput.mockReturnValue(true);
      mocks.limit.mockResolvedValue([wechatRow]);
      await publishChannelTurn(session, 'starting');
      expect(mocks.attach).not.toHaveBeenCalled();
      expect(mocks.note).toHaveBeenCalledWith(session, undefined);
    } finally {
      output.unregister();
    }
  });
});
