import { describe, expect, it, vi } from 'vitest';
import { Session } from './session.js';
import { AUTO_REVIEW_SOURCE_CONTENT, type AgentSessionHandle } from './agents/base-agent.js';
import type { Capabilities } from './types/capabilities.js';
import type { AgentEvent, InteractionRequest } from './types/events.js';
import type { AgentKind, UserMessage } from './types/common.js';

function createLogger() {
  const logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createStubHandle(agentKind: AgentKind, model: string) {
  let turnRunning = false;
  let currentModel = model;
  const sent: UserMessage[] = [];
  const steered: UserMessage[] = [];
  const handle: AgentSessionHandle = {
    id: 'handle-1',
    agentKind,
    get model() {
      return currentModel;
    },
    async send(message: UserMessage) {
      turnRunning = true;
      sent.push(message);
    },
    async steer(message: UserMessage) {
      steered.push(message);
    },
    async setModel(nextModel: string) {
      currentModel = nextModel;
    },
    async abort() {
      turnRunning = false;
    },
    async close() {
      turnRunning = false;
    },
    isTurnRunning() {
      return turnRunning;
    },
    getUsageSnapshot() {
      return { tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 };
    },
    async *events(): AsyncIterable<AgentEvent> {
      await new Promise(() => {});
    },
    setInteractionResolver() {},
  };
  return {
    handle,
    sent,
    steered,
    setTurnRunning(running: boolean) {
      turnRunning = running;
    },
  };
}

function createCapabilities(): Capabilities {
  return {
    sameTurnSteer: { supported: true },
    switchModel: { supported: true },
    effort: { supported: false, reason: 'not-supported' },
    image: { supported: true },
    availableModels: [],
  } as unknown as Capabilities;
}

describe('Session assertUserInputSupported lifecycle hook', () => {
  it('blocks send before onAccepted and handle.send, and allows retry after model switch', async () => {
    const stub = createStubHandle('claude-code', 'deepseek/deepseek-v4-pro');
    const onAccepted = vi.fn(async () => {});
    const onDispatching = vi.fn();
    const session = new Session({
      id: 'sess-send-guard',
      agentKind: 'claude-code',
      workDir: '/tmp/work',
      handle: stub.handle,
      capabilities: createCapabilities(),
      logger: createLogger(),
      assertUserInputSupported: (currentSession, message) => {
        const hasImage =
          Array.isArray(message.content) && message.content.some((block) => block.type === 'image');
        if (hasImage && currentSession.model === 'deepseek/deepseek-v4-pro') {
          throw Object.assign(new Error('[MODEL_IMAGE_INPUT_UNSUPPORTED] disabled'), {
            code: 'MODEL_IMAGE_INPUT_UNSUPPORTED',
          });
        }
      },
    });

    const imageMessage: UserMessage = {
      type: 'user',
      content: [
        { type: 'text', text: 'describe this' },
        { type: 'image', path: '/tmp/sample.png' },
      ],
    };

    await expect(
      session.send(imageMessage, { onAccepted, onDispatching }),
    ).rejects.toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED] disabled');
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onDispatching).not.toHaveBeenCalled();
    expect(stub.sent).toHaveLength(0);

    await session.setModel('claude-sonnet-4-6');
    const result = await session.send(imageMessage, { onAccepted, onDispatching });
    expect(result).toEqual({ accepted: true });
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onDispatching).toHaveBeenCalledTimes(1);
    expect(stub.sent).toHaveLength(1);
  });

  it('blocks steer before beforeProviderStart and handle.steer while keeping the active turn', async () => {
    const stub = createStubHandle('codex', 'deepseek-v4-pro');
    stub.setTurnRunning(true);
    const beforeProviderStart = vi.fn(async () => {});
    const onProviderDispatch = vi.fn(() => { expect(stub.steered).toHaveLength(0); });
    const session = new Session({
      id: 'sess-steer-guard',
      agentKind: 'codex',
      workDir: '/tmp/work',
      handle: stub.handle,
      capabilities: createCapabilities(),
      logger: createLogger(),
      assertUserInputSupported: (currentSession, message) => {
        const hasImage =
          Array.isArray(message.content) && message.content.some((block) => block.type === 'image');
        if (hasImage && currentSession.model === 'deepseek-v4-pro') {
          throw Object.assign(new Error('[MODEL_IMAGE_INPUT_UNSUPPORTED] disabled'), {
            code: 'MODEL_IMAGE_INPUT_UNSUPPORTED',
          });
        }
      },
    });

    const imageMessage: UserMessage = {
      type: 'user',
      content: [
        { type: 'text', text: 'check screenshot' },
        { type: 'image', path: '/tmp/sample.png' },
      ],
    };

    await expect(
      session.steer(imageMessage, { beforeProviderStart, onProviderDispatch }),
    ).rejects.toThrow('[MODEL_IMAGE_INPUT_UNSUPPORTED] disabled');
    expect(beforeProviderStart).not.toHaveBeenCalled();
    expect(onProviderDispatch).not.toHaveBeenCalled();
    expect(stub.steered).toHaveLength(0);
    expect(session.isTurnRunning()).toBe(true);

    await session.steer('plain text follow-up', { beforeProviderStart, onProviderDispatch });
    expect(beforeProviderStart).toHaveBeenCalledTimes(1);
    expect(onProviderDispatch).toHaveBeenCalledTimes(1);
    expect(stub.steered).toHaveLength(1);
  });
});

it.each([{ orcaRole: 'worker' }, { orcaRole: null, orcaRemoteWorker: true }])(
  'blocks new questions before dispatch, with live release for %j',
  async vendorOptions => {
    const stub = createStubHandle('claude-code', 'claude-sonnet-4-6');
    const attach = vi.fn<AgentSessionHandle['setInteractionResolver']>();
    stub.handle.setInteractionResolver = attach;
    stub.handle.setVendorOptions = vi.fn(async () => {});
    const session = new Session({
      id: 'question-guard',
      agentKind: 'claude-code',
      workDir: '/tmp/work',
      handle: stub.handle,
      capabilities: createCapabilities(),
      logger: createLogger(),
      vendorOptions,
    });
    const listener = vi.fn();
    session.setInteractionListener(listener);
    const request: InteractionRequest = { kind: 'ask_user_question', delivery: 'async', requestId: 'question-1',
      questions: [{ question: 'Which mode?' }] };
    await expect(attach.mock.calls[0][0]!(request))
      .resolves.toMatchObject({ dismissed: true, answers: {} });
    expect(() => session.askUserQuestionAsync([{ question: 'Which mode?' }])).toThrow('ORCA_WORKER_USER_QUESTION_NOT_ALLOWED');
    expect(listener).not.toHaveBeenCalled();
    await session.setVendorOptions({ orcaRole: null, orcaRemoteWorker: false });
    expect(session.askUserQuestionAsync([{ question: 'Which mode?' }])).toMatchObject({ pending_count: 1 });
    expect(listener).toHaveBeenCalledOnce();
  },
);

it('sends the release notice once on the next safe input without changing the original message', async () => {
  const stub = createStubHandle('claude-code', 'model');
  const send = vi.spyOn(stub.handle, 'send');
  stub.handle.setVendorOptions = vi.fn(async () => {});
  const releaseAbort = Promise.withResolvers<void>();
  stub.handle.abort = async () => { await releaseAbort.promise; stub.setTurnRunning(false); };
  const session = new Session({ id: 'released', agentKind: 'claude-code', workDir: '/tmp/work',
    vendorOptions: { orcaRemoteWorker: true }, handle: stub.handle, capabilities: createCapabilities(), logger: createLogger() });
  await session.send('first input');
  const aborting = session.abort();
  expect(session.getStatus()).toBe('aborting');
  await session.setVendorOptions({ orcaRemoteWorker: false });
  expect(session.blocksOrcaUserQuestions()).toBe(false);
  expect(stub.sent).toHaveLength(1);
  releaseAbort.resolve();
  await aborting;
  await session.send('/compact');
  expect(stub.sent[1]?.content).toBe('/compact');
  await session.abort();
  await session.send('next input');
  expect(send.mock.lastCall?.[1]?.[AUTO_REVIEW_SOURCE_CONTENT]).toBe('next input');
  expect(stub.sent[2]?.content).toEqual([
    { type: 'text', text: 'next input' },
    { type: 'text', text: expect.stringContaining('earlier restriction on user questions has ended') },
  ]);
  await session.abort();
  await session.send('following input');
  expect(stub.sent[3]?.content).toBe('following input');
  await session.close();
});
