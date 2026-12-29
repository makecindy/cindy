import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import { ClaudeCodeAgent, type AgentDeps } from '@cindy/maker-core';
import type { DingTalkIM, IMMessageEvent, WecomIM } from '@cindy/im';

const claudeSdkMock = vi.hoisted(() => ({
  query: vi.fn(),
}));

vi.mock('@anthropic-ai/claude-agent-sdk', () => ({
  query: claudeSdkMock.query,
}));

import {
  beginInteractionRoute,
  installDesktopInteractionHandler,
  requestHostInteraction,
} from '../../../maker-ipc/interactionRouter';
import { setMainLocale } from '../../../i18n.desktop';
import { handleDingTalkTextInteraction } from '../../dingtalk/interaction';
import { WechatIM } from '../../wechat/WechatIM';
import { deps as wechatDeps } from '../../wechat/__tests__/wechatFixtures';
import { WecomTextInteractions } from '../../wecom/textInteractions';
import { publishMigratedCard, resolveMigratedFailure } from '../migratedInteractionCard';
import { cancelPending, registerPending, rejectAllPending } from '../pendingInteractions';

const ASK_REQUEST: Extract<InteractionRequest, { kind: 'ask_user_question' }> = {
  kind: 'ask_user_question',
  requestId: 'ask-dismissed-test',
  questions: [
    {
      question: 'Deploy to production now?',
      options: [{ label: 'Yes' }, { label: 'No' }],
    },
  ],
};

function createFakeSession(id: string) {
  let listener: ((req: InteractionRequest, signal?: AbortSignal) => Promise<InteractionDecision>) | null = null;
  return {
    id,
    setInteractionListener(fn: (req: InteractionRequest, signal?: AbortSignal) => Promise<InteractionDecision>) {
      listener = fn;
    },
    invoke(req: InteractionRequest, signal?: AbortSignal) {
      if (!listener) throw new Error('no listener');
      return listener(req, signal);
    },
  };
}

function createFakeWecomIm() {
  let intercept: ((event: IMMessageEvent) => boolean) | null = null;
  const sendMarkdownText = vi.fn(async () => ({ messageId: 'wecom-msg-1' }));
  const sendText = vi.fn(async () => ({ messageId: 'wecom-text-1' }));
  const im = {
    onTextMessageIntercept(handler: (event: IMMessageEvent) => boolean) {
      intercept = handler;
      return () => {};
    },
    onStatusChange() {
      return () => {};
    },
    sendMarkdownText,
    sendText,
  } as unknown as WecomIM;
  return {
    im,
    sendMarkdownText,
    emitStop(senderId: string) {
      intercept?.({
        senderId,
        text: '!stop',
        messageId: 'stop-1',
        contextId: 'wecom-bot',
        timestamp: Date.now(),
        attachments: [],
        speaker: { id: senderId, name: 'owner', isOwner: true },
      } as unknown as IMMessageEvent);
    },
  };
}

async function runClaudeAskCanUseTool(decision: InteractionDecision) {
  let emittedInit = false;
  const fakeQuery = {
    [Symbol.asyncIterator]() {
      return {
        next() {
          if (!emittedInit) {
            emittedInit = true;
            return Promise.resolve({
              done: false,
              value: { type: 'system', subtype: 'init', session_id: 'ask-dismissed-claude', mcp_servers: [] },
            });
          }
          return new Promise(() => {});
        },
      };
    },
    close: vi.fn(async () => {}),
    interrupt: vi.fn(async () => {}),
    setModel: vi.fn(async () => {}),
    setPermissionMode: vi.fn(async () => {}),
    applyFlagSettings: vi.fn(async () => {}),
    mcpServerStatus: vi.fn(async () => []),
    rewindFiles: vi.fn(async () => ({ canRewind: false })),
  };
  claudeSdkMock.query.mockReset();
  claudeSdkMock.query.mockReturnValue(fakeQuery);

  const noopLogger = {
    trace: () => {},
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    fatal: () => {},
    child: () => noopLogger,
  };
  const deps: AgentDeps = {
    auth: {
      getState: async () => ({ authenticated: true }),
      triggerLogin: async () => ({ authenticated: true }),
      logout: async () => {},
      getAuthEnv: async () => ({}),
    },
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: noopLogger as never,
  };
  const handle = await new ClaudeCodeAgent(deps).startSession({
    sessionId: 'ask-dismissed-claude',
    model: 'claude-opus-4-6',
    workingDir: process.cwd(),
    permissionMode: 'default',
  });
  try {
    handle.setInteractionResolver(async () => decision);
    const canUseTool = claudeSdkMock.query.mock.calls.at(-1)?.[0]?.options?.canUseTool as (
      toolName: string,
      input: Record<string, unknown>,
      options: { toolUseID: string; signal: AbortSignal },
    ) => Promise<unknown>;
    expect(canUseTool).toBeTypeOf('function');
    return await canUseTool(
      'AskUserQuestion',
      { questions: ASK_REQUEST.questions },
      { toolUseID: ASK_REQUEST.requestId, signal: new AbortController().signal },
    );
  } finally {
    await handle.close();
  }
}

beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => {
  vi.useRealTimers();
  rejectAllPending('test cleanup');
  setMainLocale('en');
});

describe('IM ask_user_question timeout, cancel, and delivery failure mark dismissed:true', () => {
  it('matches desktop cancel semantics and causes Claude Code to deny AskUserQuestion', async () => {
    const session = createFakeSession('desktop-control');
    installDesktopInteractionHandler(session, async () => ({
      kind: 'ask_user_question',
      answers: {},
      dismissed: true,
    }));

    const decision = await requestHostInteraction(session, ASK_REQUEST, new AbortController().signal);
    expect(decision).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });

    const engineResult = await runClaudeAskCanUseTool(decision);
    expect(engineResult).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/dismissed before the user answered/i),
    });
  });

  it('marks WeChat timeout, replaced/cancelled, and send failure as dismissed and denies in Claude Code', async () => {
    vi.useFakeTimers();
    const im = new WechatIM(wechatDeps());
    const sendSpy = vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'wx-1' });

    const timedOut = im.handleTextInteraction('peer-1', ASK_REQUEST, { timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(timedOut).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    vi.useRealTimers();

    const firstPending = im.handleTextInteraction('peer-1', ASK_REQUEST, { timeoutMs: 60_000 });
    await Promise.resolve();
    const secondPending = im.handleTextInteraction(
      'peer-1',
      { kind: 'permission', requestId: 'perm-replace', toolName: 'Bash', input: {} },
      { timeoutMs: 60_000 },
    );
    await expect(firstPending).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    im.cancelTextInteraction('peer-1', 'perm-replace', {
      kind: 'permission',
      behavior: 'deny',
      reason: 'cleanup',
    });
    await secondPending;

    sendSpy.mockRejectedValueOnce(new Error('network down'));
    const failed = await im.handleTextInteraction('peer-1', ASK_REQUEST);
    expect(failed).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });

    const engineResult = await runClaudeAskCanUseTool(failed);
    expect(engineResult).toEqual({
      behavior: 'deny',
      message: expect.stringMatching(/dismissed before the user answered/i),
    });
  });

  it('marks WeCom timeout, !stop cancel, and send failure as dismissed', async () => {
    vi.useFakeTimers();
    const { im, sendMarkdownText, emitStop } = createFakeWecomIm();
    const interactions = new WecomTextInteractions(im);

    const timedOut = interactions.handle('wecom-owner', ASK_REQUEST);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    await expect(timedOut).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    vi.useRealTimers();

    const stopped = interactions.handle('wecom-owner', ASK_REQUEST);
    await Promise.resolve();
    emitStop('wecom-owner');
    await expect(stopped).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });

    sendMarkdownText.mockRejectedValueOnce(new Error('wecom send failed'));
    await expect(interactions.handle('wecom-owner', ASK_REQUEST)).resolves.toEqual({
      kind: 'ask_user_question',
      answers: {},
      dismissed: true,
    });
  });

  it('marks DingTalk rich-card timeout, cancel, and migrated send failure as dismissed', async () => {
    vi.useFakeTimers();
    const session = createFakeSession('dt-timeout');
    const lease = beginInteractionRoute(session, {
      route: {
        origin: { kind: 'im', channel: 'dingtalk' },
        sessionId: 'dt-timeout',
        turnId: 'turn-1',
        interactionSurface: 'channel-card',
        timeoutMs: 5_000,
      },
      handle: (req) => registerPending(req.requestId, req.kind, 'dt-card-1'),
      onCancel: (requestId) => cancelPending(requestId, 'interaction_timeout') !== null,
    });
    try {
      const pending = requestHostInteraction(session, ASK_REQUEST, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(5_000);
      await expect(pending).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
    } finally {
      lease.release();
      vi.useRealTimers();
    }

    const cancelledPending = registerPending('dt-cancel-req', 'ask_user_question', 'dt-card-2');
    expect(cancelPending('dt-cancel-req', 'turn_stopped')).toEqual({ messageId: 'dt-card-2' });
    await expect(cancelledPending).resolves.toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });

    let migratedResolved: InteractionDecision | undefined;
    await publishMigratedCard(
      'dt-send-fail',
      'ask_user_question',
      (decision) => {
        migratedResolved = decision;
      },
      async () => {
        throw new Error('dingtalk card api failed');
      },
      undefined,
      () => {},
    );
    expect(migratedResolved).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  });

  it('marks migrated text interaction failure (iMessage / DingTalk text helper) as dismissed', async () => {
    const im = {
      requestTextReply: vi.fn(async () => {
        throw new Error('DINGTALK_INTERACTION_TIMEOUT');
      }),
      sendText: vi.fn(async () => {}),
    } as unknown as DingTalkIM;

    const session = createFakeSession('dt-text-normal');
    const lease = beginInteractionRoute(session, {
      route: {
        origin: { kind: 'im', channel: 'dingtalk' },
        sessionId: 'dt-text-normal',
        turnId: 'turn-text',
        interactionSurface: 'channel-card',
      },
      handle: (req) => handleDingTalkTextInteraction(im, 'owner-1', req),
    });
    try {
      await expect(
        requestHostInteraction(session, ASK_REQUEST, new AbortController().signal),
      ).resolves.toEqual({
        kind: 'ask_user_question',
        answers: {},
        dismissed: true,
      });
    } finally {
      lease.release();
    }

    let migratedDecision: InteractionDecision | undefined;
    try {
      await handleDingTalkTextInteraction(im, 'owner-1', ASK_REQUEST);
    } catch (err) {
      resolveMigratedFailure('ask_user_question', err instanceof Error ? err.message : String(err), (d) => {
        migratedDecision = d;
      });
    }
    expect(migratedDecision).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  });
});
