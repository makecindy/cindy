import { beforeEach, describe, expect, it, vi } from 'vitest';

import { FeishuVoiceError, type ChannelIM, type IMAttachment, type IMMessageEvent } from '@cindy/im';

const mocks = vi.hoisted(() => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock('../../../logger', () => ({
  createLogger: () => mocks.logger,
}));

vi.mock('../slashCommands', () => ({
  looksLikeSlashCommand: (text: string) => text.startsWith('/'),
}));

import { imText } from '../imText';
import { createMessageHandler, isStopCommand } from '../messageHandler';
import { enterControl, exitControl } from '../controlState';
import {
  activateImAccountBoundary,
  captureImAccountGeneration,
  deactivateImAccountBoundary,
  waitForImAccountGenerationIdle,
} from '../../accountBoundary';
import type { ImSlashHandlers } from '../slashCommands';
import type { ImTurnRunner } from '../turnRunner';
import type { ImChannelAdapter } from '../types';
import { ui as slackUi } from './threadUiFixture';

function makeEvent(overrides: Partial<IMMessageEvent> = {}): IMMessageEvent {
  return {
    channelName: 'slack',
    senderId: 'U123456789',
    chatId: 'D123456789',
    contextId: 'bot-ctx',
    messageId: 'msg-1',
    text: '!stop',
    attachments: [],
    unsupported: [],
    scopeKey: '1234.5678',
    ...overrides,
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('isStopCommand', () => {
  it('matches half/full-width exclamation and any letter case, ignoring surrounding spaces', () => {
    expect(isStopCommand('!stop')).toBe(true);
    expect(isStopCommand('!STOP')).toBe(true);
    expect(isStopCommand('  !Stop  ')).toBe(true);
    expect(isStopCommand('！stop')).toBe(true);
    expect(isStopCommand('！STOP')).toBe(true);
  });

  it('rejects anything that is not exactly the stop command', () => {
    expect(isStopCommand('stop')).toBe(false);
    expect(isStopCommand('!stops')).toBe(false);
    expect(isStopCommand('!stop now')).toBe(false);
    expect(isStopCommand('please !stop')).toBe(false);
    expect(isStopCommand('')).toBe(false);
  });
});

describe('messageHandler !stop routing', () => {
  let stopActiveTurn: ReturnType<typeof vi.fn>;
  let runAgentTurn: ReturnType<typeof vi.fn>;
  let handleSlashCommand: ReturnType<typeof vi.fn>;
  let sendMarkdownText: ReturnType<typeof vi.fn>;
  let sendText: ReturnType<typeof vi.fn>;
  let consumePendingOpenerCard: ReturnType<typeof vi.fn>;
  let consumePendingOpenerAsCard: ReturnType<typeof vi.fn>;
  let deliver: (event: IMMessageEvent) => void;

  function wire(
    threadScoped: boolean,
    notificationSessionId?: string | null,
    prepareAgentTurnText?: ImChannelAdapter['prepareAgentTurnText'],
    turnPermissionPolicyFor?: ImChannelAdapter['turnPermissionPolicyFor'],
    options: {
      channel?: string;
      companionBotIdFor?: (botContextId: string) => string | null;
      companionLane?: ImChannelAdapter['companionLane'];
      channelToolScopeFor?: ImChannelAdapter['channelToolScopeFor'];
      persistInboundUserMessageEarly?: ImTurnRunner['persistInboundUserMessageEarly'];
    } = {},
  ): void {
    stopActiveTurn = vi.fn(async () => ({ stopped: true, droppedQueued: 0 }));
    runAgentTurn = vi.fn(async () => undefined);
    handleSlashCommand = vi.fn(async () => true);
    sendMarkdownText = vi.fn(async () => undefined);
    sendText = vi.fn(async () => undefined);
    consumePendingOpenerCard = vi.fn(async () => false);
    consumePendingOpenerAsCard = vi.fn(async () => false);

    const im = {
      onMessage(handler: (event: IMMessageEvent) => void) {
        deliver = handler;
        return () => undefined;
      },
      sendMarkdownText,
      sendText,
      consumePendingOpenerCard,
      consumePendingOpenerAsCard,
    } as unknown as ChannelIM;

    const adapter = {
      channel: options.channel ?? 'slack',
      ...(notificationSessionId !== undefined ? {
        resolveNotificationReply: async () => notificationSessionId,
        notificationReplyText: { unavailable: 'unavailable', commands: 'topic commands' },
      } : {}),
      im,
      output: { kind: 'rich-card', im },
      ui: slackUi,
      threadScoped,
      ...(prepareAgentTurnText ? { prepareAgentTurnText } : {}),
      ...(turnPermissionPolicyFor ? { turnPermissionPolicyFor } : {}),
      ...(options.companionLane ? { companionLane: options.companionLane } : {}),
      ...(options.channelToolScopeFor ? { channelToolScopeFor: options.channelToolScopeFor } : {}),
    } as unknown as ImChannelAdapter;

    const attach = createMessageHandler(
      adapter,
      { handleSlashCommand } as unknown as ImSlashHandlers,
      {
        stopActiveTurn,
        runAgentTurn,
        persistInboundUserMessageEarly: options.persistInboundUserMessageEarly,
        ...(options.companionBotIdFor ? { companionBotIdFor: options.companionBotIdFor } : {}),
      } as unknown as ImTurnRunner,
    );
    attach(im);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    exitControl('bot-ctx', 'U123456789');
    activateImAccountBoundary();
    wire(true);
  });

  const transcribe = vi.fn<(audio: Buffer) => Promise<string>>();

  function voiceEvent(connectionSignal = new AbortController().signal) {
    wire(false, undefined, undefined, undefined, { channel: 'feishu' });
    return makeEvent({ channelName: 'feishu', text: '', senderId: 'ou_owner', scopeKey: undefined,
      feishuVoice: { connectionSignal, transcribe, read: async () => Buffer.from('voice'), current: () => !connectionSignal.aborted } });
  }

  it('queues voice before subsequent text in the original conversation', async () => {
    const voice = voiceEvent();
    transcribe.mockResolvedValueOnce('会议记录');
    deliver(voice);
    deliver({ ...voice, feishuVoice: undefined, text: '继续', messageId: 'msg-2' });
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(2));
    expect(runAgentTurn.mock.calls.map(([turn]) => turn.text)).toEqual(['会议记录', '继续']);
    for (const [turn] of runAgentTurn.mock.calls) {
      expect(turn).toMatchObject({ botContextId: 'bot-ctx', userId: 'ou_owner', attachments: [] });
    }
  });

  it.each(['!stop', '！STOP', '/stop'])('interrupts recognition and queued voice on typed %s', async text => {
    const voice = voiceEvent();
    const started = deferred();
    const release = deferred();
    let signal: AbortSignal | undefined;
    const read = vi.fn(voice.feishuVoice!.read);
    voice.feishuVoice!.read = read;
    voice.feishuVoice!.transcribe = async (_, cancellation) => {
      signal = cancellation;
      started.resolve();
      await release.promise;
      return 'late transcript';
    };
    stopActiveTurn.mockResolvedValueOnce({ stopped: false, droppedQueued: 0 });
    const first = deliver(voice);
    await started.promise;
    const second = deliver({ ...voice, messageId: 'queued' });
    const stop = deliver({ ...voice, feishuVoice: undefined, messageId: 'stop', text });
    await stop;
    expect(signal?.aborted).toBe(true);
    expect(stopActiveTurn).toHaveBeenCalledExactlyOnceWith({
      botContextId: voice.contextId, userId: voice.senderId, scopeKey: undefined,
    });
    expect(sendMarkdownText.mock.calls[0][1]).toBe(slackUi.agent.stopDone(2));
    release.resolve();
    await Promise.all([first, second]);
    expect(read).toHaveBeenCalledTimes(1);
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
    await deliver({ ...voice, feishuVoice: undefined, text: '继续', messageId: 'after' });
    expect(runAgentTurn.mock.calls.map(([turn]) => turn.text)).toEqual(['继续']);
  });

  it.each(['!stop', '/stop'])('drops only earlier queued content in the voice lane on %s', async text => {
    const voice = voiceEvent();
    const started = deferred();
    const release = deferred();
    voice.feishuVoice!.read = async () => {
      started.resolve();
      await release.promise;
      throw new Error('late download failure');
    };
    const first = deliver(voice);
    await started.promise;
    const input = { ...voice, feishuVoice: undefined };
    const earlier = deliver({ ...input, text: '之前', messageId: 'before' });
    const file = deliver({ ...input, messageId: 'file', attachments: [
      { kind: 'file', originalName: 'note.txt', absPath: 'note.txt', mimeType: 'text/plain' },
    ] });
    const other = deliver({ ...input, text: '其他话题', messageId: 'other', scopeKey: 'feishu-topic:other',
      replyThread: { rootMessageId: 'om_root', threadId: 'omt_other' } });
    const stop = deliver({ ...input, text, messageId: 'stop' });
    const later = deliver({ ...input, text: '之后', messageId: 'after' });
    await stop;
    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    release.resolve();
    await Promise.all([first, earlier, file, other, later]);
    expect(runAgentTurn.mock.calls.map(([turn]) => turn.text)).toEqual(['其他话题', '之后']);
    expect(sendMarkdownText.mock.calls[0][1]).toBe(slackUi.agent.stopDone(3));
    expect(sendText).not.toHaveBeenCalled();
  });

  it('keeps ordinary text ordering when there is no pending voice', async () => {
    wire(false, undefined, undefined, undefined, { channel: 'feishu' });
    const input = makeEvent({ channelName: 'feishu', senderId: 'ou_owner', scopeKey: undefined });
    const first = deliver({ ...input, text: '先处理文字' });
    await deliver({ ...input, messageId: 'stop' });
    await first;
    expect(runAgentTurn).toHaveBeenCalledBefore(stopActiveTurn);
    expect(sendMarkdownText.mock.calls[0][1]).toBe(slackUi.agent.stopDone(0));
  });

  it.each(['voice', 'persistence', 'quoted attachments'].flatMap(phase =>
    ['resolve', 'reject'].map(outcome => ({ phase, outcome })),
  ))('releases the lane before cancelled $phase can $outcome', async ({ phase, outcome }) => {
    const voice = voiceEvent();
    const started = deferred();
    const release = deferred();
    const read = vi.fn(voice.feishuVoice!.read);
    const prepare = vi.fn(async () => null).mockImplementationOnce(async () => {
      started.resolve();
      await release.promise;
      if (outcome === 'reject') throw new Error('late reply failure');
      return null;
    });
    const input = { ...voice, feishuVoice: undefined };
    voice.feishuVoice!.read = read;
    if (phase === 'voice') voice.feishuVoice!.prepare = prepare;
    else wire(false, undefined, phase === 'quoted attachments' ? prepare : async () => null, undefined, {
      channel: 'feishu', persistInboundUserMessageEarly: phase === 'persistence' ? prepare : undefined,
    });
    const work = deliver(phase === 'voice' ? voice : { ...input, messageId: 'before', text: '之前' });
    await started.promise;
    const queued = phase === 'voice' ? undefined : deliver(voice);
    await deliver({ ...input, messageId: 'stop', text: '!stop' });
    expect(runAgentTurn).not.toHaveBeenCalled();
    const next = deliver({ ...input, messageId: 'after', text: '继续' });
    try {
      await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    } finally {
      release.resolve();
    }
    await Promise.all([work, queued, next]);
    await waitForImAccountGenerationIdle(captureImAccountGeneration()!);
    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    expect(sendMarkdownText.mock.calls[0][1]).toBe(slackUi.agent.stopDone(phase === 'voice' ? 1 : 2));
    expect(read).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(runAgentTurn.mock.calls.map(([turn]) => turn.text)).toEqual(['继续']);
    expect(sendText).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it.each(['preparation', 'download', 'recognition'])('releases the DM on reconnect during %s', async phase => {
    const connection = new AbortController();
    const voice = voiceEvent(connection.signal);
    const started = deferred();
    const release = deferred();
    let active: AbortSignal | undefined;
    const pause = async (signal?: AbortSignal) => {
      active = signal;
      started.resolve();
      await release.promise;
    };
    const prepare = vi.fn(async (signal: AbortSignal) => {
      if (phase === 'preparation') await pause(signal);
      return null;
    });
    voice.feishuVoice!.prepare = prepare;
    voice.feishuVoice!.read = async signal => {
      if (phase === 'download') await pause(signal);
      return Buffer.from('voice');
    };
    voice.feishuVoice!.transcribe = async (_, signal) => {
      await pause(signal);
      return 'late';
    };
    const first = deliver(voice);
    await started.promise;
    const queued = deliver({ ...voice, messageId: 'queued' });
    connection.abort();
    const next = deliver({ ...voice, feishuVoice: undefined, messageId: 'new', text: '继续' });
    try {
      await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
      expect(active?.aborted).toBe(true);
    } finally {
      release.resolve();
    }
    await Promise.all([first, queued, next]);
    await waitForImAccountGenerationIdle(captureImAccountGeneration()!);
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(runAgentTurn.mock.calls.map(([turn]) => turn.text)).toEqual(['继续']);
    expect(sendText).not.toHaveBeenCalled();
  });

  it('cancels a waiting download without a failure notice or transcription', async () => {
    const voice = voiceEvent();
    const started = deferred();
    voice.feishuVoice!.read = signal => new Promise((_, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      started.resolve();
    });
    const work = deliver(voice);
    await started.promise;
    await deliver({ ...voice, feishuVoice: undefined, messageId: 'stop', text: '!stop' });
    await work;
    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    expect(transcribe).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(mocks.logger.warn).not.toHaveBeenCalled();
  });

  it.each(['feishu-root', 'feishu-topic'])('stops another %s without waiting for or cancelling voice', async prefix => {
    const voice = voiceEvent();
    const topic = (id: string) => ({
      scopeKey: prefix === 'feishu-root' ? `feishu-root:om_${id}:oc_chat` : `feishu-topic:om_${id}:omt_${id}:oc_chat`,
      replyThread: { rootMessageId: `om_${id}`, threadId: `omt_${id}` },
    });
    const started = deferred();
    const release = deferred();
    voice.feishuVoice!.transcribe = async (_, signal) => {
      started.resolve();
      await release.promise;
      signal!.throwIfAborted();
      return '会议记录';
    };
    const source = prefix === 'feishu-root' ? voice : { ...voice, ...topic('a') };
    const work = deliver(source);
    await started.promise;
    const stop = { ...source, feishuVoice: undefined, text: '!stop' };
    const other = deliver({ ...stop, ...topic('b'), messageId: 'other' });
    const guest = deliver({ ...stop, speaker: { id: 'guest', name: '', isOwner: false }, messageId: 'guest' });
    const mixed = deliver({ ...stop, unsupported: [{ type: 'audio', label: 'audio' }], messageId: 'mixed' });
    try {
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(stopActiveTurn).toHaveBeenCalledWith(expect.objectContaining({ scopeKey: topic('b').scopeKey }));
    } finally {
      release.resolve();
      await Promise.all([work, guest, mixed, other]);
    }
    expect(runAgentTurn.mock.calls[0][0].text).toBe('会议记录');
    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
  });

  it('logs only controlled failure codes, throttled independently of user notices', async () => {
    const voice = voiceEvent();
    voice.feishuVoice!.read = async () => { throw new FeishuVoiceError('download_timeout'); };
    await deliver(voice);
    await deliver({ ...voice, messageId: 'retry' });
    voice.feishuVoice!.read = async () => Buffer.from('audio');
    transcribe.mockRejectedValueOnce(new FeishuVoiceError('model_unavailable'));
    await deliver({ ...voice, messageId: 'model' });
    transcribe.mockRejectedValueOnce(new Error('sensitive transcript and path'));
    await deliver({ ...voice, messageId: 'unknown' });
    expect(mocks.logger.warn.mock.calls).toEqual([
      ['Feishu voice failed stage=download code=download_timeout'],
      ['Feishu voice failed stage=recognition code=model_unavailable'],
      ['Feishu voice failed stage=recognition code=unexpected'],
    ]);
    expect(sendText).toHaveBeenCalledTimes(4);
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it.each(['/ctr', '!stop', '！STOP'])('never executes voice control %s', async text => {
    transcribe.mockResolvedValueOnce(text);
    const voice = voiceEvent();
    deliver(voice);
    await vi.waitFor(() => expect(sendText).toHaveBeenCalledTimes(1));
    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('drops a voice result if the binding changed during recognition', async () => {
    const voice = voiceEvent();
    let current = true;
    voice.feishuVoice!.current = () => current;
    transcribe.mockImplementationOnce(async () => {
      current = false;
      return '会议记录';
    });
    await deliver(voice);
    expect(current).toBe(false);
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it.each(['persistence', 'quoted attachments'])('drops voice on reconnect during %s', async phase => {
    const voice = voiceEvent();
    const started = deferred();
    const release = deferred();
    let current = true;
    voice.feishuVoice!.current = () => current;
    transcribe.mockResolvedValueOnce('会议记录');
    const pause = async () => {
      started.resolve();
      await release.promise;
      return null;
    };
    const prepare = vi.fn(phase === 'quoted attachments' ? pause : async () => null);
    const scope = vi.fn(() => undefined);
    wire(false, undefined, prepare, undefined, {
      channel: 'feishu', channelToolScopeFor: scope,
      persistInboundUserMessageEarly: phase === 'persistence' ? pause : undefined,
    });
    const work = deliver(voice);
    await started.promise;
    current = false;
    release.resolve();
    await work;
    expect(prepare).toHaveBeenCalledTimes(phase === 'persistence' ? 0 : 1);
    expect(scope).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('keeps the original voice binding through runner registration and provider start', async () => {
    const voice = voiceEvent();
    let current = true;
    voice.feishuVoice!.current = () => current;
    transcribe.mockResolvedValueOnce('会议记录');
    await deliver(voice);
    const turn = runAgentTurn.mock.calls[0][0];
    expect(turn.isInputCurrent()).toBe(true);
    turn.onInputRegistered();
    await expect(turn.beforeProviderStart()).resolves.toBeUndefined();
    current = false;
    expect(turn.isInputCurrent()).toBe(false);
    await expect(turn.beforeProviderStart()).rejects.toThrow('IM_INPUT_CANCELLED');
  });

  it('reports recognition failure without sharing diagnostics or starting a turn', async () => {
    transcribe.mockRejectedValueOnce(new Error('private'));
    const voice = voiceEvent();
    deliver(voice);
    await vi.waitFor(() => expect(sendText).toHaveBeenCalledTimes(1));
    expect(sendText.mock.calls[0][1]).toBe(imText('imBot.text.feishu.agent.voiceFailed'));
    expect(sendText.mock.calls[0][1]).not.toContain('private');
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('routes topic !stop to the original session even while /ctr is open elsewhere', async () => {
    wire(false, 'original-session');
    enterControl('bot-ctx', 'U123456789');
    deliver(makeEvent({ replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic' } }));
    await vi.waitFor(() => expect(stopActiveTurn).toHaveBeenCalledWith({
      botContextId: 'bot-ctx', userId: 'U123456789', scopeKey: 'om_root', notificationSessionId: 'original-session',
    }));
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it.each(['telegram', 'feishu', 'dingtalk', 'wecom', 'discord'])('%s preserves a bare invocation without inventing user text', async (channelName) => {
    deliver(makeEvent({ channelName, text: '', invoked: true }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    const turn = runAgentTurn.mock.calls[0][0];
    expect(turn.text).toBe('');
    expect(turn.agentText).toContain('用户显式召唤了机器人');
    expect(turn.agentText).not.toMatch(/检查|看看|继续|附件/);
  });

  it.each([
    [{}, true],
    [{ groupContextLane: { chatId: 'oc_chat', threadId: '' } }, false],
  ])('tells the model a bare topic mention sits in a topic (%j)', async (extra, inThread) => {
    wire(false, undefined, undefined, undefined, {
      channel: 'feishu',
      companionLane: () => ({ kind: 'group', chatId: 'oc_chat', threadId: 'omt_topic' }),
    });
    deliver(makeEvent({ channelName: 'feishu', text: '', invoked: true, ...extra }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].agentText.includes('根据话题内容判断')).toBe(inThread);
  });

  it('keeps an empty reply and its quoted content separate from the user text', async () => {
    deliver(makeEvent({ text: '', replyContext: { author: 'Chris', text: '能省流量吗？' } }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    const turn = runAgentTurn.mock.calls[0][0];
    expect(turn.text).toBe('');
    expect(turn.agentText).toContain('<reply_context>');
    expect(turn.agentText).toContain('能省流量吗？');
    expect(turn.agentText).not.toContain('检查附件');
  });

  it.each(['audio', 'oversize', 'download_failed'])('keeps summons and quotes with unavailable media (%s)', async (type) => {
    for (const invoked of [true, false]) {
      runAgentTurn.mockClear();
      deliver(makeEvent({
        text: '', invoked,
        ...(invoked ? {} : { replyContext: { author: 'Chris', text: '引用正文' } }),
        unsupported: [{ type, label: '文件未提供' }],
      }));
      await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
      const turn = runAgentTurn.mock.calls[0][0];
      expect(turn.text).toBe('');
      expect(turn.agentText).toContain('未附加文字正文');
      expect(turn.agentText).toContain('文件未提供');
      expect(turn.agentText).not.toContain('实际提供了');
      if (invoked) expect(turn.agentText).toContain('用户显式召唤了机器人');
      else expect(turn.agentText).toContain('引用正文');
    }
  });

  it.each([
    ['a private chat', {}, true],
    ['the owner in a group', { speaker: { id: 'owner', name: 'Owner', isOwner: true } }, true],
    ['a group member', { speaker: { id: 'guest', name: 'Guest', isOwner: false } }, false],
  ])('marks %s turns with the control-command owner check', async (_label, patch, owner) => {
    deliver(makeEvent({ text: '更新 Cindy', ...patch } as Partial<IMMessageEvent>));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].requesterIsOwner).toBe(owner);
  });

  it.each(['unknown', 'guest'] as const)('lets a channel policy identity (%s) override the private-chat default', async (requesterAuthority) => {
    wire(true, undefined, undefined, () => ({
      origin: { kind: 'im', channel: 'wechat', taskId: 't' },
      autoReviewContext: { requesterAuthority, source: 'direct' },
      confirmationSurface: 'channel',
      forceConfirmToolCall: () => false,
    }));
    deliver(makeEvent({ text: '更新 Cindy' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].requesterIsOwner).toBe(false);
  });

  it.each([
    ['the owner', { speaker: { id: 'owner', name: 'Owner', isOwner: true } }, true],
    ['a group member', { speaker: { id: 'guest', name: 'Guest', isOwner: false } }, false],
  ])('gives a WeCom companion lane turn from %s a transport-less tool scope', async (_label, patch, owner) => {
    wire(false, undefined, undefined, undefined, { channel: 'wecom', companionBotIdFor: () => 'bot-mimi' });
    deliver(makeEvent({ text: '记住这个做法', senderId: 'group/Y2hhdA', chatId: 'chat-1', ...patch } as Partial<IMMessageEvent>));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    const turn = runAgentTurn.mock.calls[0][0];
    expect(turn.requesterIsOwner).toBe(owner);
    expect(turn.channelToolScope).toEqual({
      channel: 'wecom',
      botId: 'bot-ctx',
      laneUserId: 'group/Y2hhdA',
      chatId: 'chat-1',
      chatKind: 'group',
      requesterIsOwner: owner,
      companion: true,
      assertCurrent: expect.any(Function),
    });
  });

  it.each([
    ['wecom', 'direct message without speaker fails closed', { senderId: 'u1', chatId: 'u1' }, 'direct', false],
    ['wecom', 'personal group member', { senderId: 'group/Y2hhdA', chatId: 'chat-1', speaker: { id: 'guest', name: 'Guest', isOwner: false } }, 'group', false],
    ['dingtalk', 'personal group owner', { senderId: 'g/cid', chatId: 'cid', speaker: { id: 'owner', name: 'Owner', isOwner: true } }, 'group', true],
    ['discord', 'personal guild member without tools', { senderId: 'g/1/2/3', chatId: '3', speaker: { id: 'guest', name: 'Guest', isOwner: false } }, 'group', false],
  ])('gives a personal %s %s turn a non-companion lane tool scope', async (channel, _label, patch, chatKind, owner) => {
    let companion: string | null = null;
    let eventCurrent = true;
    wire(false, undefined, undefined, undefined, { channel, companionBotIdFor: () => companion });
    deliver(makeEvent({
      text: '你好',
      ...patch,
      assertCurrent: () => { if (!eventCurrent) throw new Error('STALE_EVENT'); },
    } as Partial<IMMessageEvent>));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    const scope = runAgentTurn.mock.calls[0][0].channelToolScope;
    expect(scope).toEqual({
      channel,
      botId: 'bot-ctx',
      laneUserId: patch.senderId,
      chatId: patch.chatId,
      chatKind,
      requesterIsOwner: owner,
      companion: false,
      assertCurrent: expect.any(Function),
    });
    expect(() => scope.assertCurrent?.()).not.toThrow();
    companion = 'bot-mimi';
    expect(() => scope.assertCurrent?.()).toThrow('IM_SCOPE_COMPANION_CHANGED');
    companion = null;
    eventCurrent = false;
    expect(() => scope.assertCurrent?.()).toThrow('STALE_EVENT');
  });

  it('does not attach a fallback lane tool scope for channel x', async () => {
    wire(false, undefined, undefined, undefined, { channel: 'x', companionBotIdFor: () => null });
    deliver(makeEvent({ channelName: 'x', senderId: 'x-user', chatId: 'x-chat', text: 'hello' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].channelToolScope).toBeUndefined();
  });

  it('omits lane tool scope when chatId/senderId are blank or adapter explicitly returns undefined', async () => {
    wire(false, undefined, undefined, undefined, { channel: 'wecom', companionBotIdFor: () => null });
    deliver(makeEvent({ channelName: 'wecom', senderId: '   ', chatId: '   ', text: 'hello' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].channelToolScope).toBeUndefined();

    wire(false, undefined, undefined, undefined, {
      channel: 'wecom',
      companionBotIdFor: () => null,
      channelToolScopeFor: () => undefined,
    });
    deliver(makeEvent({ channelName: 'wecom', senderId: 'u1', chatId: 'u1', text: 'hello' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].channelToolScope).toBeUndefined();
  });

  it('still drops an empty event without a summon, quote or attachment', async () => {
    deliver(makeEvent({ text: '' }));
    await flushMicrotasks();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('does not reintroduce filtered quoted media into the model-only facts', async () => {
    wire(true, undefined, async () => ({
      agentText: '[已过滤的引用]',
      replyContext: { author: 'Chris', text: '[已过滤的引用]' },
    }));
    deliver(makeEvent({ text: '', invoked: true, replyContext: {
      author: 'Chris', text: 'filtered content', unavailableAttachments: ['filtered-file-name'],
    } }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].agentText).not.toContain('filtered-file-name');
  });

  it('does not bypass a channel context filter when context preparation fails', async () => {
    wire(true, undefined, async () => { throw new Error('context unavailable'); });
    deliver(makeEvent({ text: '', invoked: true, replyContext: {
      author: 'Chris', text: 'unreviewed quote', unavailableAttachments: ['unreviewed-file'],
    } }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(runAgentTurn.mock.calls[0][0].agentText).not.toContain('unreviewed');
  });

  it('keeps slash commands in linked topics from changing the main conversation', async () => {
    wire(false, 'original-session');
    deliver(makeEvent({ text: '/new', replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic' } }));
    await vi.waitFor(() => expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', 'topic commands', { threadTs: 'om_root' }));
    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it.each(['/stop', '/model', '/new'])('routes %s in ordinary private topics without a notification receipt', async (text) => {
    wire(false, null, undefined, undefined, { channel: 'feishu' });
    deliver(makeEvent({ channelName: 'feishu', senderId: 'ou_owner', text,
      replyThread: { rootMessageId: 'om_root', threadId: 'omt_topic' } }));
    await vi.waitFor(() => expect(handleSlashCommand).toHaveBeenCalledTimes(1));
    expect(handleSlashCommand).toHaveBeenCalledWith(text, expect.objectContaining({ scopeKey: 'om_root' }));
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('silently drops messages delivered after logout closes the account boundary', async () => {
    deactivateImAccountBoundary();
    deliver(makeEvent({ text: 'after logout' }));
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('drops an old-account message that was queued before logout and relogin', async () => {
    const firstTurn = deferred();
    runAgentTurn.mockImplementationOnce(async () => firstTurn.promise);

    deliver(makeEvent({ messageId: 'old-1', text: 'first old message' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    deliver(makeEvent({ messageId: 'old-2', text: 'queued old message' }));

    deactivateImAccountBoundary();
    activateImAccountBoundary();
    firstTurn.resolve();
    await vi.waitFor(() =>
      expect(mocks.logger.info).toHaveBeenCalledWith(
        'drop inbound message from stale account generation channel=slack',
      ),
    );

    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('keeps an already-started message turn inside the closing account scope', async () => {
    const turn = deferred();
    runAgentTurn.mockImplementationOnce(async () => turn.promise);
    const accountGeneration = captureImAccountGeneration();
    expect(accountGeneration).not.toBeNull();

    deliver(makeEvent({ messageId: 'old-running', text: 'in-flight old message' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    deactivateImAccountBoundary();

    let drained = false;
    const draining = waitForImAccountGenerationIdle(accountGeneration!).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    turn.resolve();
    await draining;
    expect(drained).toBe(true);
  });

  it('keeps detached turn background work inside the closing account scope', async () => {
    const background = deferred();
    runAgentTurn.mockImplementationOnce(
      async (args: Parameters<ImTurnRunner['runAgentTurn']>[0]) => {
        args.trackBackgroundTask?.(() => background.promise);
      },
    );
    const accountGeneration = captureImAccountGeneration();
    expect(accountGeneration).not.toBeNull();

    deliver(makeEvent({ messageId: 'old-title', text: 'generate a title' }));
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    deactivateImAccountBoundary();

    let drained = false;
    const draining = waitForImAccountGenerationIdle(accountGeneration!).then(() => {
      drained = true;
    });
    await Promise.resolve();
    expect(drained).toBe(false);

    background.resolve();
    await draining;
    expect(drained).toBe(true);
  });

  it('routes !stop to stopActiveTurn with the thread scopeKey and replies stopDone', async () => {
    deliver(makeEvent());
    await flushMicrotasks();

    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    expect(stopActiveTurn).toHaveBeenCalledWith({
      botContextId: 'bot-ctx',
      userId: 'U123456789',
      scopeKey: '1234.5678',
    });
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
  });

  it('mentions dropped queued messages in the stopDone reply', async () => {
    stopActiveTurn.mockResolvedValue({ stopped: true, droppedQueued: 2 });
    deliver(makeEvent());
    await flushMicrotasks();

    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(2), {
      threadTs: '1234.5678',
    });
  });

  it('stops an active turn even when external queue cancellation throws', async () => {
    wire(false, undefined, undefined, undefined, { channel: 'imessage' });
    const cancelPending = vi.fn(() => { throw new Error('ENOSPC'); });
    deliver(makeEvent({ channelName: 'imessage', text: '/stop', delivery: {
      cancelPending, accept() {}, awaitPersistence() {}, defer() {},
    } }));
    await flushMicrotasks();

    expect(cancelPending).toHaveBeenCalledTimes(1);
    expect(stopActiveTurn).toHaveBeenCalledWith({ botContextId: 'bot-ctx', userId: 'U123456789', scopeKey: undefined });
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789',
      `${slackUi.agent.stopDone(0)}\n\n${slackUi.agent.sendInternalError('ENOSPC')}`, { threadTs: '1234.5678' });
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(handleSlashCommand).not.toHaveBeenCalled();
  });

  it('replies stopIdle when nothing is running', async () => {
    stopActiveTurn.mockResolvedValue({ stopped: false, droppedQueued: 0 });
    deliver(makeEvent());
    await flushMicrotasks();

    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopIdle, {
      threadTs: '1234.5678',
    });
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('omits scopeKey for non-threadScoped channels', async () => {
    wire(false);
    deliver(makeEvent({ channelName: 'feishu', scopeKey: undefined }));
    await flushMicrotasks();

    expect(stopActiveTurn).toHaveBeenCalledWith({
      botContextId: 'bot-ctx',
      userId: 'U123456789',
      scopeKey: undefined,
    });
  });

  const groupSpeaker = (isOwner: boolean): IMMessageEvent['speaker'] => ({
    id: 'member-9001',
    name: '群友',
    isOwner,
  });

  it('群成员的 !stop 静默丢弃: 不掐用户的 turn、不回提示、不落 agent', async () => {
    deliver(makeEvent({ text: '!stop', speaker: groupSpeaker(false) }));
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(sendText).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('群成员的 slash 命令同样静默丢弃(不动用户的目录/会话)', async () => {
    deliver(makeEvent({ text: '/project', speaker: groupSpeaker(false) }));
    await flushMicrotasks();

    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
    expect(sendMarkdownText).not.toHaveBeenCalled();
  });

  it('绑定用户的 !stop 照常执行', async () => {
    deliver(makeEvent({ text: '!stop', speaker: groupSpeaker(true) }));
    await flushMicrotasks();

    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
  });

  it('绑定用户的 slash 命令照常执行', async () => {
    deliver(makeEvent({ text: '/project', speaker: groupSpeaker(true) }));
    await flushMicrotasks();

    expect(handleSlashCommand).toHaveBeenCalledTimes(1);
  });

  it('无 speaker(私聊/单人对话)放行: 各渠道入站已做过 owner 门', async () => {
    deliver(makeEvent({ text: '!stop' }));
    await flushMicrotasks();

    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
  });

  it('群成员的普通消息不受影响: 仍照常进 agent', async () => {
    deliver(makeEvent({ text: '帮我看看这个', speaker: groupSpeaker(false) }));
    await flushMicrotasks();

    expect(runAgentTurn).toHaveBeenCalledTimes(1);
    expect(stopActiveTurn).not.toHaveBeenCalled();
  });

  const unsupportedEntry = [{ type: 'audio', label: '语音（暂不支持）' }] as IMMessageEvent['unsupported'];

  it('群成员发 !stop 但带 unsupported 内容: 不当命令, 照常走 unsupported + agent', async () => {
    deliver(
      makeEvent({ text: '!stop', speaker: groupSpeaker(false), unsupported: unsupportedEntry }),
    );
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('群成员发 slash 但带 unsupported 内容: 不当命令, 照常走 unsupported + agent', async () => {
    deliver(
      makeEvent({ text: '/project', speaker: groupSpeaker(false), unsupported: unsupportedEntry }),
    );
    await flushMicrotasks();

    expect(handleSlashCommand).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('用户发 !stop 但带 unsupported 内容: 同样不当命令(判据与门逐字一致)', async () => {
    deliver(
      makeEvent({ text: '!stop', speaker: groupSpeaker(true), unsupported: unsupportedEntry }),
    );
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('群成员带附件发 !stop: 不是命令, 照常进 agent(不被门误伤)', async () => {
    deliver(
      makeEvent({
        text: '!stop',
        speaker: groupSpeaker(false),
        attachments: [{ kind: 'image', absPath: '/tmp/a.png' } as unknown as IMAttachment],
      }),
    );
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('treats !stop with attachments as a normal agent message', async () => {
    deliver(
      makeEvent({
        attachments: [{ kind: 'image' }] as unknown as IMAttachment[],
      }),
    );
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('leaves near-miss texts to the normal agent path', async () => {
    deliver(makeEvent({ text: '!stop 那个任务' }));
    await flushMicrotasks();

    expect(stopActiveTurn).not.toHaveBeenCalled();
    expect(runAgentTurn).toHaveBeenCalledTimes(1);
  });

  it('replies an internal error (and does not crash) when stopActiveTurn throws', async () => {
    stopActiveTurn.mockRejectedValue(new Error('abort exploded'));
    deliver(makeEvent());
    await flushMicrotasks();

    expect(sendMarkdownText).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.sendInternalError('abort exploded'),
      { threadTs: '1234.5678' },
    );
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('!stop 首条消费开场白卡: patch 回复, 不再另发', async () => {
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.stopDone(0),
    );
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(stopActiveTurn).toHaveBeenCalledTimes(1);
  });

  it('consume 返回 false 时回落正常发送(有 pending opener 但消费失败)', async () => {
    deliver(makeEvent({ groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledTimes(1);
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
  });

  it('slash 抛错时用内部错误收口开场白卡(sink 未被调用过)', async () => {
    handleSlashCommand.mockRejectedValueOnce(new Error('list projects failed'));
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '/ctr', groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.sendInternalError('list projects failed'),
    );
    expect(sendMarkdownText).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('slash 抛错且 opener 收口返回 false 时补发内部错误', async () => {
    handleSlashCommand.mockRejectedValueOnce(new Error('list projects failed'));
    consumePendingOpenerCard.mockResolvedValue(false);
    deliver(makeEvent({ text: '/ctr', groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.sendInternalError('list projects failed'),
    );
    expect(sendMarkdownText).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.sendInternalError('list projects failed'),
      { threadTs: '1234.5678' },
    );
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('runAgentTurn 抛错且本条开了话题: 用内部错误收口开场白卡', async () => {
    runAgentTurn.mockRejectedValueOnce(new Error('provider exploded'));
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '帮我看看', groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.sendInternalError('provider exploded'),
    );
    expect(sendText).not.toHaveBeenCalled();
  });

  it('早期拒绝终态(missing_auth)经 onEarlyReject 收口开场白卡', async () => {
    let capturedArgs: Parameters<ImTurnRunner['runAgentTurn']>[0] | undefined;
    runAgentTurn.mockImplementationOnce(async (args: Parameters<ImTurnRunner['runAgentTurn']>[0]) => {
      capturedArgs = args;
      const consumed = (await args.onEarlyReject?.('missing_auth', 'AUTH_MISSING_TEXT')) ?? false;
      expect(consumed).toBe(true);
    });
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '帮我看看', groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(capturedArgs).toBeDefined();
    expect(consumePendingOpenerCard).toHaveBeenCalledWith('U123456789', 'AUTH_MISSING_TEXT');
  });

  it('同话题后续 !stop 不消费上一轮的 pending opener(归属不抢占)', async () => {
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '!stop' }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).not.toHaveBeenCalled();
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
  });

  it('同话题后续 slash 不注入 opener sink', async () => {
    let capturedCtx: Parameters<typeof handleSlashCommand>[1] | undefined;
    handleSlashCommand.mockImplementation(async (_text: string, ctx: Parameters<typeof handleSlashCommand>[1]) => {
      capturedCtx = ctx;
      return true;
    });
    deliver(makeEvent({ text: '/project' }));
    await flushMicrotasks();

    expect(handleSlashCommand).toHaveBeenCalledTimes(1);
    expect(capturedCtx?.consumePendingOpener).toBeUndefined();
  });

  it('consume patch 抛错时回落正常发送(回复不丢, 认领已完成)', async () => {
    consumePendingOpenerCard.mockRejectedValue(new Error('patch failed'));
    deliver(makeEvent({ groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('slash 首条注入 opener sink: 首个回复就地消费开场白卡', async () => {
    let capturedCtx: Parameters<typeof handleSlashCommand>[1] | undefined;
    handleSlashCommand.mockImplementation(async (_text: string, ctx: Parameters<typeof handleSlashCommand>[1]) => {
      capturedCtx = ctx;
      return true;
    });
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '/project', groupContextLane: { chatId: 'C1', threadId: '' } }));
    await flushMicrotasks();

    expect(handleSlashCommand).toHaveBeenCalledTimes(1);
    expect(runAgentTurn).not.toHaveBeenCalled();

    expect(capturedCtx?.consumePendingOpener).toBeDefined();
    await expect(capturedCtx!.consumePendingOpener!.withMarkdown('U123456789', '回复')).resolves.toBe(true);
    expect(consumePendingOpenerCard).toHaveBeenCalledWith('U123456789', '回复');
    await expect(capturedCtx!.consumePendingOpener!.withMarkdown('U123456789', '第二条')).resolves.toBe(false);
    expect(consumePendingOpenerCard).toHaveBeenCalledTimes(1);
  });

  it('纯 unsupported 首条消费开场白卡: patch 提示, 不再另发', async () => {
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(
      makeEvent({
        text: '',
        unsupported: [{ type: 'audio', label: '语音（暂不支持）' }] as IMMessageEvent['unsupported'],
        groupContextLane: { chatId: 'C1', threadId: '' },
      }),
    );
    await flushMicrotasks();

    expect(consumePendingOpenerCard).toHaveBeenCalledWith(
      'U123456789',
      slackUi.agent.unsupportedOnly([{ type: 'audio', label: '语音（暂不支持）' }]),
    );
    expect(sendText).not.toHaveBeenCalled();
    expect(runAgentTurn).not.toHaveBeenCalled();
  });

  it('同话题后续 !stop 不消费上一轮的 pending opener(归属不抢占)', async () => {
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(makeEvent({ text: '!stop' }));
    await flushMicrotasks();

    expect(consumePendingOpenerCard).not.toHaveBeenCalled();
    expect(sendMarkdownText).toHaveBeenCalledWith('U123456789', slackUi.agent.stopDone(0), {
      threadTs: '1234.5678',
    });
  });

  it('同话题后续 slash 不注入 opener sink', async () => {
    let capturedCtx: Parameters<typeof handleSlashCommand>[1] | undefined;
    handleSlashCommand.mockImplementation(async (_text: string, ctx: Parameters<typeof handleSlashCommand>[1]) => {
      capturedCtx = ctx;
      return true;
    });
    deliver(makeEvent({ text: '/project' }));
    await flushMicrotasks();

    expect(handleSlashCommand).toHaveBeenCalledTimes(1);
    expect(capturedCtx?.consumePendingOpener).toBeUndefined();
  });

  it('可按编号取回的附件照样进入模型轮次, 也不向对方报不支持', async () => {
    deliver(makeEvent({
      text: '',
      unsupported: [{ type: 'oversize', retrievable: true, label: 'clip.MOV（96.0 MB）' }] as IMMessageEvent['unsupported'],
    }));
    await flushMicrotasks();
    await vi.waitFor(() => expect(runAgentTurn).toHaveBeenCalledTimes(1));
    expect(sendText).not.toHaveBeenCalled();
    expect(consumePendingOpenerCard).not.toHaveBeenCalled();
  });

  it('同话题后续纯 unsupported 不消费上一轮的 pending opener', async () => {
    consumePendingOpenerCard.mockResolvedValue(true);
    deliver(
      makeEvent({
        text: '',
        unsupported: [{ type: 'audio', label: '语音（暂不支持）' }] as IMMessageEvent['unsupported'],
      }),
    );
    await flushMicrotasks();

    expect(consumePendingOpenerCard).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledTimes(1);
    expect(runAgentTurn).not.toHaveBeenCalled();
  });
});
