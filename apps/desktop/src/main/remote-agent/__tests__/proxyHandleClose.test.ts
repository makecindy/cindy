import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { REMOTE_AGENT_INVOKE_TIMEOUT_MS } from '@cindy/device-link';
import { REMOTE_RUN_ENDED_REASON, REMOTE_RUN_MANUAL_RECOVERY_REASON } from '@cindy/maker-shared/synthetic-trigger';
import { AgentNotAuthenticatedError, Session, toSessionDispatchOutcome, type AgentEvent, type AgentSessionHandle, type Capabilities } from '@cindy/maker-core';
import { describe, expect, it, vi } from 'vitest';
import { routinePermissionSnapshot } from '../../maker-host/routinePermission';
import { createRemoteAgentHandle, scopeRemoteCodexUsageEvent, type RemoteAgentHandleController, type RemoteAgentLink, type SharedReconnectSendEvidence } from '../controller/proxyHandle';
import { isUndispatchedRemoteInput, RemoteAgentRemoteError, RemoteAgentRunClient } from '../controller/runClient';
import type { RemoteAgentPoller } from '../controller/poller';
import { ExecutorWorkspace } from '../executor/workspace';
import { snapshotHandleState } from '../host/runHost';
import { isUndeliveredSend } from '../undeliveredSend';
import { isUndeliveredResumeRefusal } from '../../maker-ipc/sharedSessionResumeRecovery';
import { RemoteTurnTerminalOwnership } from '../turnLifecycle';
import { noteRemoteSendFailure, remoteSendDiagnosticScope, type RemoteSendFailure } from '../sendDiagnostics';

function fixture(agentKind: 'codex' | 'claude-code' = 'codex', startupError?: Error,
  sharedReconnectSendEvidence?: () => SharedReconnectSendEvidence, isOrcaWorker?: () => boolean) {
  const restartRecovery = vi.fn();
  const deliver = (item: unknown) => client.onData(Buffer.from(JSON.stringify(item) + '\n'), false);
  const invoke = vi.fn(async (args: unknown[], options?: { beforeDispatch?: () => void }) => {
    options?.beforeDispatch?.();
    const request = args[0] as { op: string; callId: string };
    if (request.op === 'call') deliver({ t: 'result', callId: request.callId, ok: true });
    if (request.op === 'close') deliver({ t: 'closed', reason: 'closed' });
    return {};
  });
  const client = new RemoteAgentRunClient(randomUUID(), {
    invoke, unregister: vi.fn(),
  } as unknown as RemoteAgentPoller, {
    onEvent: event => controller.onEvent(event), onState: state => controller.onState(state),
    onClosed: (reason, error) => {
      if (reason === 'provider-restarting') controller.onInterrupted({ reason, runId: client.runId }, restartRecovery);
      else controller.onClosed(reason, error?.message, client.runId);
    },
    onRequest: async () => ({ type: 'callback' }), onWs() {},
  }, randomUUID);
  const dispose = vi.fn(async () => undefined);
  const link: RemoteAgentLink | undefined = startupError ? {
    live: async () => client, begin: () => () => {}, ensure: async () => { throw startupError; },
    close: (mode, reason) => client.close(mode, reason),
  } : undefined;
  const controller: RemoteAgentHandleController = createRemoteAgentHandle({ client, link,
    started: { id: 'sdk-fixture', agentKind, model: 'fixture', shadowDir: '', methods: ['setExtraDirs'], state: {} },
    workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
    recordApproval() {}, newId: randomUUID, dispose, isOrcaWorker, sharedReconnectSendEvidence, sendDiagnosticHop: 'local-to-host',
  });
  const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
  const session = new Session({ id: randomUUID(), agentKind, workDir: os.tmpdir(),
    handle: controller.handle, capabilities: {} as never, logger, turnStallMs: 0 });
  const seen: AgentEvent[] = [];
  session.onEvent(event => seen.push(event));
  const finish = async () => {
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    await session.close();
  };
  return { controller, client, session, seen, deliver, finish, dispose, invoke, restartRecovery };
}

it('rejects a third device Worker question as a reverse-request error and allows it after release', async () => {
  let worker = true;
  const { controller, session } = fixture('codex', undefined, undefined, () => worker);
  const resolve = vi.fn(async () => ({ kind: 'ask_user_question' as const, answers: {}, dismissed: true }));
  controller.handle.setInteractionResolver(resolve);
  const question = { type: 'interaction' as const, request: { kind: 'ask_user_question', delivery: 'async',
    requestId: 'question-1', questions: [{ question: 'Which mode?' }] } };
  try {
    await expect(controller.onRequest(question)).resolves.toMatchObject({
      type: 'error', error: { code: 'ORCA_WORKER_USER_QUESTION_NOT_ALLOWED' },
    });
    expect(resolve).not.toHaveBeenCalled();
    worker = false;
    await expect(controller.onRequest(question)).resolves.toMatchObject({ type: 'interaction', result: { dismissed: true } });
    expect(resolve).toHaveBeenCalledOnce();
  } finally {
    await session.close();
  }
});

describe('remote stream close settles the product turn', () => {
  it.each([
    new RemoteAgentRemoteError({ code: 'SUBSCRIPTION_ACCOUNT_LIMITED',
      name: 'AgentStartupStoppedError', message: 'confirmed stopped startup' }, 'start'),
    new AgentNotAuthenticatedError('codex'),
    new Error('[REMOTE_AGENT_PEER_TOO_OLD] upgrade required'),
    Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] CINDY_APP_UPGRADING\nrequestedTarget=host; channel=maker:remote-agent:v1'), { code: 'IPC_ERROR' }),
  ])('preserves semantic preparation rejection identity ($message)', async error => {
    const f = fixture('codex', error);
    try {
      await expect(f.controller.handle.send({ type: 'user', content: 'not sent' })).rejects.toBe(error);
      expect(f.invoke).not.toHaveBeenCalled();
    } finally { await f.session.close(); }
  });

  it('proves a resume refusal on reconnect happened before the input was written', async () => {
    const error = new Error('[REMOTE_AGENT_INVALID] this conversation cannot be resumed on this computer');
    const f = fixture('codex', error);
    try {
      await expect(f.session.send('not sent')).rejects.toBe(error);
      expect(isUndeliveredResumeRefusal(error)).toBe(true);
      expect(f.invoke).not.toHaveBeenCalled();
    } finally { await f.session.close(); }
  });

  const SHARE_UNAVAILABLE = '[REMOTE_AGENT_SHARE_UNAVAILABLE] the shared provider is not available right now';

  it('marks a send as undelivered when the shared computer cannot be reached before writing', async () => {
    const error = new Error(SHARE_UNAVAILABLE);
    const f = fixture('codex', error);
    try {
      await expect(f.session.send('not sent')).rejects.toBe(error);
      expect(f.invoke).not.toHaveBeenCalled();
      expect(isUndeliveredSend(error)).toBe(true);
    } finally { await f.session.close(); }
  });

  it.each([
    { stage: 'before writing', written: false, inFlight: undefined, undelivered: true },
    { stage: 'after writing', written: true, inFlight: undefined, undelivered: false },
    { stage: 'with an in-flight failure', written: false, inFlight: true, undelivered: false },
  ])('reports whether a refused send was delivered $stage', async ({ written, inFlight, undelivered }) => {
    const f = fixture();
    try {
      f.invoke.mockImplementationOnce(async (_args, options) => {
        if (written) options?.beforeDispatch?.();
        throw Object.assign(new Error(SHARE_UNAVAILABLE), inFlight === undefined ? {} : { inFlight });
      });
      const failure = await f.session.send('maybe sent').then(() => null, (error: unknown) => error);
      expect(String(failure)).toContain('REMOTE_AGENT_SHARE_UNAVAILABLE');
      expect(isUndeliveredSend(failure)).toBe(undelivered);
    } finally { await f.session.close(); }
  });

  it('does not retry a send when the peer returns an upgrade error', async () => {
    const f = fixture();
    const error = Object.assign(new Error('[REMOTE_AGENT_UNAVAILABLE] CINDY_APP_UPGRADING'), { code: 'IPC_ERROR' });
    f.invoke.mockRejectedValueOnce(error);
    try {
      await expect(f.controller.handle.send({ type: 'user', content: 'do not resend' })).rejects.toBe(error);
      expect(f.invoke).toHaveBeenCalledTimes(1);
      expect(f.invoke.mock.calls[0]?.[0][0]).toMatchObject({ op: 'call', method: 'send' });
    } finally { await f.session.close(); }
  });

  it.each(['link-ensure', 'share-directory', 'peer-rejected'] as const)(
    'retains the diagnostic stage across the existing Session rejection result (%s)', async stage => {
      const startupError = stage === 'peer-rejected' ? undefined : new Error('[DEVICE_LINK_NOT_CONNECTED] private');
      if (startupError && stage === 'share-directory') {
        noteRemoteSendFailure(startupError, { hop: 'local-to-host', stage: 'share-directory' });
      }
      const f = fixture('codex', startupError);
      if (stage === 'peer-rejected') {
        f.invoke.mockImplementationOnce(async args => {
          const { callId } = args[0] as { callId: string };
          f.deliver({ t: 'result', callId, ok: false, error: { code: 'TURN_DISPATCH_REJECTED', message: 'private peer rejection' } });
          return {};
        });
      }
      const diagnostic: { rejection?: RemoteSendFailure } = {};
      try {
        const result = await remoteSendDiagnosticScope.run(diagnostic, () => f.session.send('prompt'));
        expect(result).toMatchObject({ accepted: false, reason: 'provider-rejected-before-dispatch' });
        expect(result).not.toHaveProperty('cause');
        expect(diagnostic.rejection).toMatchObject({ hop: 'local-to-host', stage });
        expect(JSON.stringify(diagnostic)).not.toContain('private');
        expect(f.invoke).toHaveBeenCalledTimes(stage === 'peer-rejected' ? 1 : 0);
      } finally {
        await f.session.close();
      }
    },
  );

  it('keeps an in-flight send timeout ambiguous instead of reporting an undispatched input', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const f = fixture();
    try {
      const timeout = Object.assign(new Error('[INVOKE_TIMEOUT] send result unknown'),
        { code: 'INVOKE_TIMEOUT', inFlight: true });
      f.invoke.mockRejectedValueOnce(timeout);
      const outcome = expect(f.session.send('possibly accepted')).rejects.toBe(timeout);
      await vi.advanceTimersByTimeAsync(REMOTE_AGENT_INVOKE_TIMEOUT_MS);
      await outcome;
      expect(isUndispatchedRemoteInput(timeout)).toBe(false);
      expect(f.invoke.mock.calls.filter(([args]) => (args[0] as { method?: string }).method === 'send')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await f.session.close();
    }
  });

  it.each(['send', 'steer'] as const)('tracks lost %s receipts only after the transport write', async method => {
    const fixtureState = fixture();
    try {
      for (const written of [false, true]) {
        const failure = new Error('connection closed');
        fixtureState.invoke.mockImplementationOnce(async (_args, options) => {
          options?.beforeDispatch?.();
          if (written) (options as { onRequestWritten?: () => void })?.onRequestWritten?.();
          throw failure;
        });
        await expect(fixtureState.client.callWithId(randomUUID(), method, [])).rejects.toBe(failure);
        expect(isUndispatchedRemoteInput(failure)).toBe(!written);
      }
    } finally {
      await fixtureState.session.close();
    }
  });

  it('reuses Session after an explicit remote preflight refusal without a stale tail fence', async () => {
    const f = fixture();
    try {
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'result', callId: request.callId, ok: false,
          error: { code: 'TURN_DISPATCH_REJECTED', name: 'TurnDispatchRejectedError', message: 'unsupported turn options' } });
        return {};
      });
      const refused = await f.session.send('invalid').catch(error => error);
      expect(refused).toMatchObject({ accepted: false, reason: 'provider-rejected-before-dispatch' });
      expect(await f.session.send('valid retry')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 1 }));
      expect(f.controller.isQuiet()).toBe(true);
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
    } finally { await f.session.close(); }
  });

  it.each([
    ['previous shared turn is still running', 'shared-turn-busy', '[SHARED_TURN_BUSY] '],
    ['previous shared turn is still being admitted', 'shared-turn-busy', '[SHARED_TURN_BUSY] '],
    ['shared turn was stopped before dispatch', 'shared-turn-stopped', '[SHARED_TURN_STOPPED] '],
    ['unsupported turn options', undefined, 'Provider rejected the Session send before dispatch: '],
  ] as const)('keeps the shared host refusal "%s" as a bounded cause', async (remoteMessage, diagnostic, prefix) => {
    const f = fixture();
    try {
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'result', callId: request.callId, ok: false,
          error: { code: 'TURN_DISPATCH_REJECTED', name: 'TurnDispatchRejectedError', message: remoteMessage } });
        return {};
      });
      const refused = await f.session.send('refused');
      expect(refused).toEqual({
        accepted: false,
        reason: 'provider-rejected-before-dispatch',
        ...(diagnostic ? { diagnostic } : {}),
      });
      const outcome = toSessionDispatchOutcome(refused, 'SEND/session/send');
      expect(outcome.dispatched === false && outcome.message.startsWith(prefix)).toBe(true);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
    } finally { await f.session.close(); }
  });

  it('keeps an unsettled old Session owner across remote preflight refusal and retry', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'prior progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'result', callId: request.callId, ok: false,
          error: { code: 'TURN_DISPATCH_REJECTED', name: 'TurnDispatchRejectedError', message: 'unsupported turn options' } });
        return {};
      });
      expect(await f.session.send('refused')).toMatchObject({ accepted: false });
      expect(await f.session.send('valid retry')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'none' });
      expect(f.controller.hasActiveTurn()).toBe(true);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ sessionTurnGeneration: 2, data: expect.objectContaining({ reason: 'remote_agent_closed' }) }),
      ]);
    } finally { await f.session.close(); }
  });

  it('does not let a claimed SDK boundary consume the prior send fence', () => {
    const owner = new RemoteTurnTerminalOwnership();
    owner.beginSend(false, 'first');
    owner.acceptSend('first');
    owner.observe({ type: 'text', source: 'codex', data: { text: 'first progress' } });
    owner.beginSend(true, 'second');
    owner.acceptSend('second');
    expect(owner.observe({ type: 'status', source: 'codex', turnContinuationId: 7, data: { isRunning: false } })).toBe(false);
    expect(owner.observe({ type: 'done', source: 'codex', turnContinuationId: 7, data: {} })).toBe(false);
    expect(owner.observe({ type: 'done', source: 'codex', data: {} })).toBe(false);
    owner.observe({ type: 'text', source: 'codex', data: { text: 'second progress' } });
    expect(owner.observe({ type: 'done', source: 'codex', data: {} })).toBe(true);
    owner.beginSend(false, 'third');
    expect(owner.observe({ type: 'error', source: 'codex', turnContinuationId: 7,
      data: { isTerminal: true, message: 'continuation failed' } })).toBe(true);
  });

  it('keeps an observed error fence across a late ordinary running snapshot', () => {
    const owner = new RemoteTurnTerminalOwnership();
    owner.beginSend(false, 'first');
    owner.acceptSend('first');
    expect(owner.observe({ type: 'error', source: 'codex', data: { isTerminal: true, message: 'first failed' } })).toBe(true);
    owner.observe({ type: 'status', source: 'codex', data: { isRunning: true } });
    owner.beginSend(false, 'second');
    expect(owner.observe({ type: 'done', source: 'codex', data: {} })).toBe(false);
  });

  it.each([false, true])('matches Session done ownership after a dispatch-time prior idle/error (prior running=%s)', async priorRunning => {
    const f = fixture();
    try {
      await f.session.send('first');
      if (priorRunning) f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: true } } });
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
        f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failed' } } });
        await new Promise<void>(resolve => setImmediate(resolve));
        f.deliver({ t: 'result', callId: request.callId, ok: true });
        return {};
      });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      if (!priorRunning) {
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(f.session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
        expect(f.controller.hasActiveTurn()).toBe(true);
        f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'second progress' } } });
        f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      }
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 2 }));
      expect(f.controller.hasActiveTurn()).toBe(false);
      expect(f.controller.isQuiet()).toBe(true);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
    } finally { await f.session.close(); }
  });

  it('keeps a third send unfinished when earlier sends drain delayed errors', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'first late error' } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
        f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'second late error' } } });
        await new Promise<void>(resolve => setImmediate(resolve));
        f.deliver({ t: 'result', callId: request.callId, ok: true });
        return {};
      });
      expect(await f.session.send('third')).toMatchObject({ accepted: true });
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      expect(f.controller.hasActiveTurn()).toBe(true);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ sessionTurnGeneration: 3, data: expect.objectContaining({ reason: 'remote_agent_closed' }) }),
      ]);
    } finally { await f.session.close(); }
  });

  it.each([false, true])('preserves a dispatch idle/error after the prior terminal error has settled (stopped=%s)', async stopped => {
    const f = fixture();
    try {
      await f.session.send('first');
      if (stopped) await f.session.abort();
      f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failed' } } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 1 }));
      f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'status')).toBe(true));
      f.invoke.mockImplementationOnce(async (args: unknown[]) => {
        const request = args[0] as { callId: string };
        f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
        f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'new start failed' } } });
        await new Promise<void>(resolve => setImmediate(resolve));
        f.deliver({ t: 'result', callId: request.callId, ok: true });
        return {};
      });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 }));
      expect(f.controller.hasActiveTurn()).toBe(false);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error').map(e => (e.data as { message: string }).message))
        .toEqual(['prior failed', 'new start failed']);
    } finally { await f.session.close(); }
  });

  it('preserves a genuine accepted error after consuming the prior idle tail', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'second failed' } } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 }));
      expect(f.controller.hasActiveTurn()).toBe(false);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ message: 'second failed' }) }),
      ]);
    } finally { await f.session.close(); }
  });

  it('does not adopt a prior error when idle was consumed before the new send', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failed' } } });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed' }) }),
      ]);
      expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 2 });
    } finally { await f.session.close(); }
  });

  describe('running turn', () => {
    const text: AgentEvent = { type: 'text', source: 'codex', data: { text: 'working' } };
    const done: AgentEvent = { type: 'done', source: 'codex', data: {} };
    const failed: AgentEvent = { type: 'error', source: 'codex', data: { isTerminal: true, message: 'failed' } };
    const accepted = () => {
      const owner = new RemoteTurnTerminalOwnership();
      owner.beginSend(false, 'first');
      owner.acceptSend('first');
      return owner;
    };

    it.each([
      ['done', (owner: RemoteTurnTerminalOwnership) => { owner.observe(done); }],
      ['terminal error', (owner: RemoteTurnTerminalOwnership) => { owner.observe(failed); }],
      ['stop', (owner: RemoteTurnTerminalOwnership) => { owner.abort(); }],
      ['lost connection', (owner: RemoteTurnTerminalOwnership) => { owner.interrupt(); }],
    ] as const)('ends at once and a late send failure does not bring it back: %s', (_name, end) => {
      const owner = accepted();
      owner.observe(text);
      expect(owner.running).toBe(true);
      owner.observe(done);
      owner.beginSend(false, 'second');
      owner.markRunning();
      end(owner);
      expect(owner.running).toBe(false);
      owner.failSend('second');
      expect(owner.running).toBe(false);
    });

    it('returns to the previous turn when a send fails and follows that turn to its end', () => {
      const owner = accepted();
      owner.beginSend(true, 'second');
      owner.failSend('second');
      expect(owner.running).toBe(true);
      owner.observe(done);
      expect(owner.running).toBe(false);
      owner.beginSend(false, 'third');
      owner.failSend('second');
      expect(owner.running).toBe(true);
      owner.failSend('third');
      expect(owner.running).toBe(false);
      owner.observe(text);
      expect(owner.running).toBe(true);
    });

    it('keeps the new turn running when the stopped turn ends late', () => {
      const owner = accepted();
      owner.abort();
      owner.beginSend(true, 'second', false, true);
      owner.acceptSend('second');
      expect(owner.observe(done)).toBe(false);
      expect(owner.running).toBe(true);
      expect(owner.observe(done)).toBe(true);
      expect(owner.running).toBe(false);
    });

    it.each([['done', done], ['terminal error', failed]] as const)('ends a silent turn that follows a stopped and finished one: %s', (_name, ending) => {
      const owner = accepted();
      owner.abort();
      owner.observe(done);
      owner.beginSend(true, 'second', false, true);
      owner.acceptSend('second');
      expect(owner.running).toBe(true);
      owner.observe(ending);
      expect(owner.running).toBe(false);
    });
  });

  it('keeps the prior-error tail fence only until its own send is accepted', () => {
    const owner = new RemoteTurnTerminalOwnership();
    const error: AgentEvent = { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prior failure' } };
    const done: AgentEvent = { type: 'done', source: 'codex', data: {} };
    owner.beginSend(false, 'first');
    expect(owner.observe(error)).toBe(true);
    owner.beginSend(false, 'second');
    owner.acceptSend('first');
    expect(owner.observe(done)).toBe(false);
    expect(owner.observe(error)).toBe(true);
    owner.beginSend(false, 'third');
    owner.acceptSend('third');
    expect(owner.observe(done)).toBe(true);
    owner.beginSend(true, 'fourth');
    owner.acceptSend('fourth');
    expect(owner.observe(done)).toBe(false);
    expect(owner.observe(error)).toBe(true);
    owner.observe({ type: 'text', source: 'codex', data: { text: 'automatic new turn' } });
    owner.beginSend(true, 'fifth');
    owner.acceptSend('fifth');
    expect(owner.observe(done)).toBe(false);
    owner.observe({ type: 'text', source: 'codex', data: { text: 'unfinished prior' } });
    owner.observe({ type: 'status', source: 'codex', data: { isRunning: false } });
    owner.beginSend(true, 'sixth');
    owner.acceptSend('sixth');
    expect(owner.observe(error)).toBe(false);
  });

  it('becomes quiet after an accepted result-only done following a terminal error', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'error', source: 'codex', data: { isTerminal: true, message: 'prompt is too long' } } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error', generation: 1 }));
      f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: false } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'status')).toBe(true));
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 2 }));
      expect(f.controller.hasActiveTurn()).toBe(false);
      expect(f.controller.isQuiet()).toBe(true);
      f.deliver({ t: 'closed', reason: 'ended' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toHaveLength(1);
      expect(f.restartRecovery).not.toHaveBeenCalled();
    } finally { await f.session.close(); }
  });

  it.each(['provider-restarting', 'error'])('does not recover when Stop follows a queued foreground event (%s)', async reason => {
    const f = fixture();
    let stop: Promise<unknown> | undefined;
    f.session.onEvent(event => {
      if (event.type === 'text') stop = f.session.abort().catch(() => undefined);
    });
    try {
      await f.session.send('work');
      f.client.onData(Buffer.from([
        JSON.stringify({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'queued body' } } }),
        JSON.stringify({ t: 'closed', reason }), '',
      ].join('\n')), false);
      await new Promise<void>(resolve => setImmediate(resolve));
      await stop;
      expect(f.restartRecovery).not.toHaveBeenCalled();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      expect(f.controller.hasActiveTurn()).toBe(false);
    } finally { await f.session.close(); }
  });

  it('drains an interrupted send before a following runtime EOF clears its owner', async () => {
    const f = fixture();
    try {
      await f.session.send('work');
      f.controller.onInterrupted({ reason: 'provider-restarting', runId: f.client.runId }, f.restartRecovery);
      f.controller.onClosed('ended', undefined, f.client.runId);
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_restarted', isTerminal: true }) }),
      ]);
      expect(f.seen.filter(e => e.type === 'done')).toHaveLength(1);
      expect(f.restartRecovery).toHaveBeenCalledOnce();
    } finally { await f.session.close(); }
  });

  it.each(['done', 'provider-error', 'quota-error'])('preserves a queued current %s before provider restart', async terminal => {
    const f = fixture();
    try {
      await f.session.send('work');
      const event: AgentEvent = terminal === 'done'
        ? { type: 'done', source: 'codex', data: { status: 'completed' } }
        : { type: 'error', source: 'codex', data: { message: 'original provider detail', reason: terminal,
          isTerminal: true, ...(terminal === 'quota-error' ? { resetAt: 1234567890 } : {}) } };
      f.client.onData(Buffer.from([JSON.stringify({ t: 'event', event }),
        JSON.stringify({ t: 'closed', reason: 'provider-restarting' }), ''].join('\n')), false);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.seen.filter(e => e.type === 'error')).toEqual(terminal === 'done' ? [] : [expect.objectContaining({ data: event.data })]);
      expect(f.seen.filter(e => e.type === 'done')).toHaveLength(terminal === 'done' ? 1 : 0);
      expect(f.session.getObservedCurrentTurnTerminal().kind).toBe(terminal === 'done' ? 'done' : 'error');
      expect(f.dispose).not.toHaveBeenCalled();
      expect(f.restartRecovery).not.toHaveBeenCalled();
    } finally { await f.session.close(); }
  });

  it.each(['none', 'done', 'error'])('keeps restart failure for the new send after prior %s', async tail => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      if (tail !== 'none') f.deliver({ t: 'event', event: { type: tail, source: 'codex',
        data: { reason: 'prior tail', ...(tail === 'error' ? { message: 'old failure', isTerminal: true } : {}) } } });
      f.deliver({ t: 'closed', reason: 'provider-restarting' });
      await vi.waitFor(() => expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_restarted', isTerminal: true }) }),
      ]));
      expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ generation: 2, kind: 'error' });
      expect(f.dispose).not.toHaveBeenCalled();
      expect(f.restartRecovery).toHaveBeenCalledOnce();
    } finally { await f.session.close(); }
  });

  it.each(['ended', 'closed', 'detached'])('preserves %s instead of inventing an event loop crash', async reason => {
    const f = fixture();
    try {
      expect(await f.session.send('work')).toMatchObject({ accepted: true });
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(f.controller.hasActiveTurn()).toBe(true);
      if (reason === 'ended') f.client.onData(Buffer.alloc(0), true);
      else f.deliver({ t: 'closed', reason, error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'peer close detail' } });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ isTerminal: true, reason: 'remote_agent_closed',
          remoteCloseReason: reason, remoteRunId: f.client.runId,
          sdkError: expect.stringContaining(f.client.runId) }) }),
      ]);
      if (reason !== 'ended') expect(f.seen.find(e => e.type === 'error')?.data).toMatchObject({ message: 'peer close detail' });
      expect(f.dispose).toHaveBeenCalledOnce();
      expect(f.invoke.mock.calls.filter(([args]) => (args[0] as { method?: string }).method === 'send')).toHaveLength(1);
    } finally { await f.session.close(); }
  });

  it.each(['ended', 'error', 'superseded'])('preserves the close terminal while send awaits its RPC result (%s)', async reason => {
    const f = fixture();
    try {
      f.invoke.mockImplementationOnce(async () => {
        f.deliver({ t: 'closed', reason });
        return {};
      });
      await expect(f.session.send('work')).rejects.toThrow('terminated before provider acceptance could be reconciled');
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual(reason === 'superseded' ? [] : [
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed',
          remoteCloseReason: reason, remoteRunId: f.client.runId }) }),
      ]);
      if (reason === 'superseded') expect(f.seen).toContainEqual(expect.objectContaining({ type: 'done',
        data: expect.objectContaining({ status: 'cancelled' }) }));
    } finally { await f.session.close(); }
  });

  it.each(['done', 'terminal-error', 'abort', 'close', 'superseded'])('does not add a remote failure after %s', async mode => {
    const f = fixture();
    try {
      await f.session.send('work');
      if (mode === 'done') f.deliver({ t: 'event', event: { type: 'done', data: { status: 'completed' }, source: 'codex' } });
      if (mode === 'terminal-error') f.deliver({ t: 'event', event: { type: 'error', data: {
        message: 'provider failure', reason: 'provider-error', isTerminal: true,
      }, source: 'codex' } });
      if (mode === 'abort') {
        await f.session.abort();
        f.deliver({ t: 'state', state: { turnRunning: true } });
      }
      if (mode === 'close') await f.session.close();
      else f.deliver({ t: 'closed', reason: mode === 'superseded' ? 'superseded' : 'ended' });
      await f.finish();
      const errors = f.seen.filter(e => e.type === 'error');
      expect(errors).toHaveLength(mode === 'terminal-error' || mode === 'close' ? 1 : 0);
      expect(errors.some(event => (event.data as { reason?: string }).reason === 'remote_agent_closed')).toBe(false);
      if (mode === 'terminal-error') expect(errors[0].data).toMatchObject({ reason: 'provider-error', message: 'provider failure' });
      if (mode === 'abort') expect(f.seen).toContainEqual(expect.objectContaining({ type: 'done',
        data: expect.objectContaining({ status: 'cancelled' }) }));
      if (mode === 'superseded') expect(f.seen).toContainEqual(expect.objectContaining({ type: 'done',
        data: expect.objectContaining({ status: 'cancelled' }) }));
    } finally { await f.session.close(); }
  });

  it('reports a genuine early close on a new send after cancellation', async () => {
    const f = fixture();
    try {
      await f.session.send('first');
      await f.session.abort();
      f.deliver({ t: 'event', event: { type: 'done', data: { status: 'cancelled' }, source: 'codex' } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'done')).toBe(true));
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      f.client.onData(Buffer.alloc(0), true);
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed' }) }),
      ]);
    } finally { await f.session.close(); }
  });

  it.each([{ reason: 'ended', tail: 'done' }, { reason: 'error', tail: 'done' }, { reason: 'ended', tail: false },
    { reason: 'error', tail: 'error' }, { reason: 'ended', tail: 'done', immediate: true }])(
    'keeps the new send close after an unsettled prior turn ($reason, tail=$tail)', async ({ reason, tail, immediate }) => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      if (tail) f.deliver({ t: 'event', event: { type: tail === 'error' ? 'error' : 'done', source: 'codex',
        data: { reason: 'prior tail', ...(tail === 'error' ? { message: 'old failure', isTerminal: true } : {}) } } });
      if (!immediate) await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
      f.deliver({ t: 'closed', reason });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed',
          remoteCloseReason: reason, remoteRunId: f.client.runId }) }),
      ]);
    } finally { await f.session.close(); }
  });

  it.each(['completed-prior', 'silent-stop', 'unsettled-prior'])('keeps a zero-output current done valid (%s)', async mode => {
    const f = fixture();
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'text', source: 'codex', data: { text: 'first progress' } } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'text')).toBe(true));
      if (mode === 'completed-prior') {
        f.deliver({ t: 'event', event: { type: 'done', source: 'codex', data: {} } });
        await vi.waitFor(() => expect(f.seen.some(e => e.type === 'done')).toBe(true));
      }
      f.deliver({ t: 'state', state: { turnRunning: false } });
      expect(await f.session.send('second')).toMatchObject({ accepted: true });
      if (mode === 'unsettled-prior') {
        f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: true } } });
        await vi.waitFor(() => expect(f.seen.some(e => e.type === 'status')).toBe(true));
      }
      f.deliver({ t: 'event', event: { type: 'status', source: 'codex', data: { isRunning: true } } });
      f.deliver({ t: 'event', event: { type: 'done', source: 'codex',
        data: mode === 'silent-stop' ? { silentStop: true } : {} } });
      await vi.waitFor(() => expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'done', generation: 2 }));
      f.deliver({ t: 'closed', reason: 'error' });
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
    } finally { await f.session.close(); }
  });

  it('ignores background terminals and nonterminal errors when deciding whether EOF is expected', async () => {
    const f = fixture();
    try {
      await f.session.send('work');
      f.deliver({ t: 'event', event: { type: 'done', turnScope: 'background', data: {}, source: 'codex' } });
      f.deliver({ t: 'event', event: { type: 'error', data: { message: 'retrying', isTerminal: false }, source: 'codex' } });
      f.client.onData(Buffer.alloc(0), true);
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error' && (e.data as { isTerminal?: boolean }).isTerminal))
        .toEqual([expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed' }) })]);
    } finally { await f.session.close(); }
  });

  it('does not replace a completed result with a late busy snapshot or duplicate close', async () => {
    const f = fixture();
    try {
      await f.session.send('work');
      f.deliver({ t: 'event', event: { type: 'done', data: { status: 'completed' }, source: 'codex' } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'done')).toBe(true));
      f.deliver({ t: 'event', event: { type: 'text', turnScope: 'background', data: { text: 'background output' }, source: 'codex' } });
      f.deliver({ t: 'event', event: { type: 'text', agentMeta: { parentUuid: 'child-task' }, data: { text: 'child output' }, source: 'codex' } });
      f.deliver({ t: 'state', state: { turnRunning: true } });
      expect(f.controller.hasActiveTurn()).toBe(false);
      f.deliver({ t: 'closed', reason: 'error' });
      f.controller.onClosed('error', 'duplicate', f.client.runId);
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([]);
      expect(f.seen.filter(e => e.type === 'done')).toHaveLength(1);
      expect(f.dispose).toHaveBeenCalledOnce();
    } finally { await f.session.close(); }
  });

  it.each(['send', 'provider-start', 'provider-progress'])('tracks a new %s after an earlier completed turn', async mode => {
    const f = fixture(mode === 'provider-start' ? 'claude-code' : 'codex');
    try {
      await f.session.send('first');
      f.deliver({ t: 'event', event: { type: 'done', data: { status: 'completed' }, source: 'codex' } });
      await vi.waitFor(() => expect(f.seen.some(e => e.type === 'done')).toBe(true));
      if (mode === 'send') expect(await f.session.send('second')).toMatchObject({ accepted: true });
      else if (mode === 'provider-progress') f.deliver({ t: 'event', event: { type: 'text', source: 'codex',
        data: { text: 'automatic continuation' } } });
      else f.deliver({ t: 'event', event: { type: 'status', source: 'claude-code',
        data: { isRunning: true, providerInitiatedTurn: true } } });
      f.client.onData(Buffer.alloc(0), true);
      await f.finish();
      expect(f.seen.filter(e => e.type === 'error')).toEqual([
        expect.objectContaining({ data: expect.objectContaining({ reason: 'remote_agent_closed' }) }),
      ]);
    } finally { await f.session.close(); }
  });
});

describe('live shared Claude subscription refusal', () => {
  const paused = { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is disabled; retry to switch accounts' };
  const removed = { code: 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE',
    message: '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] Subscription account was disconnected' };
  const frame = (failure = paused) => ({ t: 'event', event: { type: 'error', source: 'claude-code',
    data: { ...failure, isTerminal: true } } });
  const beginSend = async (f: ReturnType<typeof fixture>) => {
    const written = Promise.withResolvers<string>();
    f.invoke.mockImplementationOnce(async (args, options) => {
      options?.beforeDispatch?.();
      written.resolve((args[0] as { callId: string }).callId);
      return {};
    });
    const result = f.controller.handle.send({ type: 'user', content: 'once' }).catch(error => error);
    return { callId: await written.promise, result };
  };

  it.each(['text', 'error'] as const)('delivers background %s without settling the foreground refusal', async type => {
    const login = { code: 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED',
      message: '[SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED] The task subscription account requires login' };
    const evidence: SharedReconnectSendEvidence = { handedToTransport: false, captureLiveQuota: 'initial' };
    const f = fixture('claude-code', undefined, () => evidence);
    try {
      const pending = await beginSend(f);
      const foreground = frame(login);
      const background = { type, source: 'claude-code', turnScope: 'background',
        data: type === 'text' ? { text: 'background progress' } : { ...foreground.event.data, isTerminal: true } };
      f.deliver(foreground);
      f.deliver({ t: 'event', event: background });
      f.deliver(foreground);
      f.deliver({ t: 'result', callId: pending.callId, ok: false, error: login });
      await pending.result;
      await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining(background)));
      expect(evidence.liveQuotaRejection).toMatchObject({ callId: pending.callId });
      expect(f.seen.filter(event => event.type === 'error' && event.turnScope !== 'background')).toEqual([]);
    } finally { await f.session.close(); }
  });

  it.each(['same-batch', 'lost-result', 'provider-start', 'stop', 'late-other-error', 'new-send'] as const)(
    'tracks pre-dispatch refusal with %s', async scenario => {
      const attempts: SharedReconnectSendEvidence[] = [];
      const f = fixture('claude-code', undefined, () => {
        const evidence: SharedReconnectSendEvidence = { handedToTransport: false, captureLiveQuota: 'initial' };
        attempts.push(evidence);
        return evidence;
      });
      try {
        const first = await beginSend(f);
        const current = scenario === 'new-send' ? await beginSend(f) : first;
        if (scenario === 'new-send') {
          f.deliver({ t: 'result', callId: first.callId, ok: false, error: paused });
          await first.result;
        }
        if (scenario === 'stop') {
          await f.controller.handle.abort();
          f.deliver({ t: 'event', event: { type: 'done', data: { silentStop: true }, source: 'claude-code' } });
        }
        if (scenario === 'provider-start' || scenario === 'new-send') {
          f.deliver({ t: 'event', event: { type: 'status', source: 'claude-code',
            data: { isRunning: true, providerInitiatedTurn: true } } });
        }
        const frames = [frame(), frame()];
        const settlement = scenario === 'lost-result' ? { t: 'closed', reason: 'unreachable',
          error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'transport lost the result' } }
          : { t: 'result', callId: current.callId, ok: false, error: scenario === 'late-other-error' ? removed : paused };
        f.client.onData(Buffer.from([...frames, settlement].map(value => JSON.stringify(value) + '\n').join('')), false);
        await current.result;
        expect(f.invoke.mock.calls.filter(([args]) => (args[0] as { method?: string }).method === 'send'))
          .toHaveLength(scenario === 'new-send' ? 2 : 1);
        if (scenario === 'same-batch') {
          expect(attempts[0].liveQuotaRejection).toMatchObject({ callId: first.callId });
          expect(f.seen.filter(event => event.type === 'error')).toEqual([]);
        } else {
          expect(attempts.every(evidence => !evidence.liveQuotaRejection)).toBe(true);
          if (scenario === 'lost-result') {
            expect(attempts[0].failure?.kind).toBe('unconfirmed');
            await vi.waitFor(() => expect(f.seen).toContainEqual(expect.objectContaining({
              type: 'error', data: expect.objectContaining({ message: paused.message }),
            })));
          }
        }
      } finally { await f.session.close(); }
    },
  );
});

it('resends extraDirs after an unconfirmed write finishes behind its rollback', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const f = fixture();
  try {
    const setExtraDirs = f.controller.handle.setExtraDirs!;
    const previousRoot = os.tmpdir();
    let remoteRoot: string | null = previousRoot;
    const timeout = Object.assign(new Error('[INVOKE_TIMEOUT] directory result unknown'), { code: 'INVOKE_TIMEOUT' });
    const invoke = f.invoke.getMockImplementation()!;
    f.invoke.mockImplementation(async (args, options) => {
      const request = args[0] as { method?: string; payload: { json: [string[], string | null] } };
      if (request.method === 'setExtraDirs') remoteRoot = request.payload.json[1];
      return invoke(args, options);
    });
    const lateWrite = Promise.withResolvers<() => Promise<unknown>>();
    f.invoke.mockImplementationOnce(async (args, options) => {
      options?.beforeDispatch?.();
      lateWrite.resolve(() => f.invoke(args));
      throw timeout;
    });

    const outcome = expect(setExtraDirs([], null)).rejects.toBe(timeout);
    const finishOldWrite = await lateWrite.promise;
    await vi.advanceTimersByTimeAsync(REMOTE_AGENT_INVOKE_TIMEOUT_MS);
    await outcome;

    await setExtraDirs([], previousRoot, undefined, { rollback: true });
    expect(remoteRoot).toBe(previousRoot);
    await finishOldWrite();
    expect(remoteRoot).toBeNull();

    await setExtraDirs([], previousRoot);
    expect(remoteRoot).toBe(previousRoot);
  } finally {
    vi.useRealTimers();
    await f.session.close();
  }
});

describe('remote Plan execution state across proxyHandle and runHost', () => {
  const planSupportedCaps = {
    permissionModes: [{ id: 'ask' }, { id: 'bypassPermissions' }, { id: 'plan' }],
    planMode: { supported: true },
  } as unknown as Capabilities;

  function remotePlanSession(
    state: Record<string, unknown>,
    opts?: { methods?: string[]; standby?: boolean },
  ) {
    const client = new RemoteAgentRunClient(randomUUID(), {
      invoke: vi.fn(async () => ({})),
      unregister: vi.fn(),
    } as unknown as RemoteAgentPoller, {
      onEvent() {}, onState() {}, onClosed() {}, onRequest: async () => ({ type: 'callback' }), onWs() {},
    }, randomUUID);
    const link: RemoteAgentLink | undefined = opts?.standby ? {
      live: async () => null,
      begin: () => () => {},
      ensure: async () => client,
      close: async () => undefined,
    } : undefined;
    const controller = createRemoteAgentHandle({
      client,
      link,
      started: {
        id: 'sdk-acp',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        shadowDir: '',
        methods: opts?.methods ?? [],
        state: { ...state, negotiatedCapabilities: planSupportedCaps },
      },
      workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
      recordApproval() {},
      newId: randomUUID,
      dispose: async () => undefined,
    });
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({
      id: randomUUID(),
      agentKind: 'acp',
      workDir: os.tmpdir(),
      permissionMode: 'bypassPermissions',
      handle: controller.handle,
      capabilities: planSupportedCaps,
      logger,
      turnStallMs: 0,
    });
    return { controller, session };
  }

  it.each([
    { label: 'omitted executionPlanMode falls back to planMode=false (remote ACP on older host)',
      state: { planMode: false }, expectedPlan: false, matchesSavedOff: true },
    { label: 'omitted executionPlanMode falls back to planMode=true',
      state: { planMode: true }, expectedPlan: true, matchesSavedOff: false },
    { label: 'explicit executionPlanMode=true overrides planMode=false (one-shot Plan turn)',
      state: { planMode: false, executionPlanMode: true }, expectedPlan: true, matchesSavedOff: false },
    { label: 'explicit executionPlanMode=null stays fail-closed instead of falling back to planMode',
      state: { planMode: false, executionPlanMode: null }, expectedPlan: null, matchesSavedOff: false },
    { label: 'missing both planMode and executionPlanMode stays fail-closed',
      state: {}, expectedPlan: null, matchesSavedOff: false },
  ])('$label', async ({ state, expectedPlan, matchesSavedOff }) => {
    const { session } = remotePlanSession(state);
    try {
      expect(session.stablePlanModeState?.enabled ?? null).toBe(expectedPlan);
      expect(routinePermissionSnapshot(session, { permissionMode: 'bypassPermissions', planModeEnabled: false }))
        .toEqual(matchesSavedOff ? { permissionMode: 'bypassPermissions', planMode: false } : null);
    } finally {
      await session.close();
    }
  });

  it('updates executionPlanMode alongside planMode when setPlanMode runs in standby', async () => {
    const { session } = remotePlanSession(
      { planMode: false, executionPlanMode: false },
      { methods: ['setPlanMode'], standby: true },
    );
    try {
      expect(session.stablePlanModeState?.enabled).toBe(false);
      await session.setPlanMode(true);
      expect(session.stablePlanModeState?.enabled).toBe(true);
    } finally {
      await session.close();
    }
  });

  it('notifies onExecutionPlanMode from incoming executionPlanMode snapshots without conflating armed planMode', async () => {
    const observedExecutionPlanModes: Array<boolean | null> = [];
    const client = new RemoteAgentRunClient('run-1', {
      invoke: vi.fn(async () => ({})),
      unregister: vi.fn(),
    } as unknown as RemoteAgentPoller, {
      onEvent() {}, onState() {}, onClosed() {}, onRequest: async () => ({ type: 'callback' }), onWs() {},
    }, randomUUID);
    const controller = createRemoteAgentHandle({
      client,
      started: {
        id: 'sdk-codex',
        agentKind: 'codex',
        model: 'gpt-5',
        shadowDir: '',
        methods: ['setPlanMode'],
        state: { planMode: true, executionPlanMode: true, negotiatedCapabilities: planSupportedCaps },
      },
      workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
      recordApproval() {},
      newId: randomUUID,
      onExecutionPlanMode: (enabled) => { observedExecutionPlanModes.push(enabled); },
      dispose: async () => undefined,
    });
    try {
      expect(observedExecutionPlanModes).toEqual([true]);
      controller.onState({ planMode: true, executionPlanMode: false });
      expect(observedExecutionPlanModes).toEqual([true, false]);
      expect(controller.handle.getPlanMode?.()).toBe(true);
      expect(controller.handle.getExecutionPlanMode?.()).toBe(false);

      controller.onState({ planMode: false, executionPlanMode: null });
      expect(observedExecutionPlanModes).toEqual([true, false, null]);
    } finally {
      await controller.handle.close();
    }
  });

  it('treats explicitly unsupported negotiated planMode capability as inactive for onExecutionPlanMode', async () => {
    const observedExecutionPlanModes: Array<boolean | null> = [];
    const client = new RemoteAgentRunClient('run-acp-no-plan', {
      invoke: vi.fn(async () => ({})),
      unregister: vi.fn(),
    } as unknown as RemoteAgentPoller, {
      onEvent() {}, onState() {}, onClosed() {}, onRequest: async () => ({ type: 'callback' }), onWs() {},
    }, randomUUID);
    const controller = createRemoteAgentHandle({
      client,
      started: {
        id: 'sdk-acp-no-plan',
        agentKind: 'acp',
        model: 'gemini-4-neon',
        shadowDir: '',
        methods: [],
        state: {
          planMode: null,
          executionPlanMode: null,
          negotiatedCapabilities: {
            permissionModes: [{ id: 'bypassPermissions' }],
            planMode: { supported: false, reason: 'sdk-missing' },
          },
        },
      },
      workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
      recordApproval() {},
      newId: randomUUID,
      onExecutionPlanMode: (enabled) => { observedExecutionPlanModes.push(enabled); },
      dispose: async () => undefined,
    });
    try {
      expect(observedExecutionPlanModes).toEqual([false]);
      expect(controller.handle.getExecutionPlanMode?.()).toBeNull();
    } finally {
      await controller.handle.close();
    }
  });

  it.each([
    { label: 'handle without getExecutionPlanMode mirrors getPlanMode into executionPlanMode',
      handle: { id: 'acp-1', model: 'm', getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        getPlanMode: () => false },
      expected: { planMode: false, executionPlanMode: false } },
    { label: 'handle with getExecutionPlanMode=true preserves execution authority over planMode=false',
      handle: { id: 'cc-1', model: 'm', getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        getPlanMode: () => false, getExecutionPlanMode: () => true },
      expected: { planMode: false, executionPlanMode: true } },
    { label: 'handle with getExecutionPlanMode=null preserves explicit unknown state (fail-closed)',
      handle: { id: 'cc-2', model: 'm', getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        getPlanMode: () => false, getExecutionPlanMode: () => null },
      expected: { planMode: false, executionPlanMode: null } },
    { label: 'handle whose getExecutionPlanMode throws fails closed to null instead of falling back',
      handle: { id: 'cc-3', model: 'm', getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        getPlanMode: () => false, getExecutionPlanMode: () => { throw new Error('boom'); } },
      expected: { planMode: false, executionPlanMode: null } },
  ])('snapshotHandleState: $label', ({ handle, expected }) => {
    const snap = snapshotHandleState(handle as unknown as AgentSessionHandle);
    expect({ planMode: snap.planMode, executionPlanMode: snap.executionPlanMode }).toEqual(expected);
  });
});

describe('controller-local cindy_exec background tasks on proxyHandle', () => {
  it('merges local tasks into listBackgroundTasks without blocking isQuiet(), stops local tasks directly, and attaches one-shot reconnect note only once', async () => {
    const sentPayloads: Array<{ content: unknown }> = [];
    let pendingNote: string | undefined = '[Note: local bash_11112222 (running)]';
    let localTasks = [
      { taskId: 'bash_11112222', taskType: 'local_bash', backgroundCommandKind: 'work' as const, title: 'pnpm test' },
      { taskId: 'remote-dup', taskType: 'local_bash', backgroundCommandKind: 'work' as const, title: 'dup' },
    ];
    const stoppedLocal: string[] = [];

    const deliver = (item: unknown) => client.onData(Buffer.from(JSON.stringify(item) + '\n'), false);
    const invoke = vi.fn(async (args: unknown[]) => {
      const req = args[0] as { op: string; callId: string; method?: string; payload?: { json?: Array<{ content?: unknown }> } };
      if (req.op === 'call') {
        if (req.method === 'send' && req.payload?.json?.[0]) {
          sentPayloads.push({ content: req.payload.json[0].content });
        }
        deliver({ t: 'result', callId: req.callId, ok: true });
      }
      if (req.op === 'close') deliver({ t: 'closed', reason: 'closed' });
      return {};
    });
    const client = new RemoteAgentRunClient(randomUUID(), {
      invoke,
      unregister: vi.fn(),
    } as unknown as RemoteAgentPoller, {
      onEvent: (event) => controller.onEvent(event),
      onState: (state) => controller.onState(state),
      onClosed: (reason, error) => controller.onClosed(reason, error?.message, client.runId),
      onRequest: async () => ({ type: 'callback' }),
      onWs() {},
    }, randomUUID);

    const controller = createRemoteAgentHandle({
      client,
      started: {
        id: 'acp-sdk',
        agentKind: 'acp',
        model: 'agy',
        shadowDir: '',
        methods: [],
        state: { backgroundTasks: [{ taskId: 'remote-dup', taskType: 'local_agent' }] },
      },
      workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
      recordApproval() {},
      newId: randomUUID,
      dispose: async () => undefined,
      listLocalBackgroundTasks: () => localTasks,
      stopLocalBackgroundTask: (taskId) => {
        const before = localTasks.length;
        localTasks = localTasks.filter((t) => t.taskId !== taskId);
        if (localTasks.length < before) {
          stoppedLocal.push(taskId);
          return true;
        }
        return false;
      },
      peekReconnectLocalBackgroundJobsNote: () => (pendingNote
        ? {
            note: pendingNote,
            consume: () => {
              pendingNote = undefined;
            },
          }
        : undefined),
    });

    try {
      expect(controller.handle.listBackgroundTasks?.().map((t) => t.taskId)).toEqual(['remote-dup', 'bash_11112222']);
      controller.onState({ backgroundTasks: [] });
      expect(controller.handle.listBackgroundTasks?.().map((t) => t.taskId)).toEqual(['bash_11112222', 'remote-dup']);
      expect(controller.isQuiet()).toBe(true);

      await controller.handle.stopBackgroundTask?.('bash_11112222');
      expect(stoppedLocal).toEqual(['bash_11112222']);
      expect(invoke).not.toHaveBeenCalled();
      await expect(controller.handle.stopBackgroundTask?.('unknown-remote')).rejects.toMatchObject({
        name: 'NotSupportedError',
      });

      const iterator = controller.handle.events()[Symbol.asyncIterator]();
      controller.emitLocalEvent({
        type: 'agent_task_update',
        data: { provider: 'claude-code', taskId: 'bash_11112222', taskType: 'local_bash', status: 'stopped' },
      });
      const nextEvent = await iterator.next();
      expect(nextEvent.value).toEqual({
        type: 'agent_task_update',
        data: { provider: 'claude-code', taskId: 'bash_11112222', taskType: 'local_bash', status: 'stopped' },
      });

      invoke.mockImplementationOnce(async (args: unknown[]) => {
        const req = args[0] as { callId: string };
        deliver({
          t: 'result',
          callId: req.callId,
          ok: false,
          error: { code: 'TURN_DISPATCH_REJECTED', name: 'TurnDispatchRejectedError', message: 'busy' },
        });
        return {};
      });
      await expect(controller.handle.send({ type: 'user', content: 'rejected first' })).rejects.toThrow('busy');
      expect(pendingNote).toBe('[Note: local bash_11112222 (running)]');

      await controller.handle.send({ type: 'user', content: 'continue task' });
      expect(pendingNote).toBeUndefined();
      controller.onEvent({ type: 'done', source: 'acp', data: {} });
      await controller.handle.send({ type: 'user', content: 'second turn' });

      pendingNote = '[Note: local bash_33334444 (completed, exit code 0)]';
      controller.onEvent({ type: 'done', source: 'acp', data: {} });
      await controller.handle.send({ type: 'user', content: [{ type: 'text', text: 'check output' }] });

      expect(sentPayloads).toEqual([
        { content: 'continue task\n\n[Note: local bash_11112222 (running)]' },
        { content: 'second turn' },
        {
          content: [
            { type: 'text', text: 'check output' },
            { type: 'text', text: '[Note: local bash_33334444 (completed, exit code 0)]' },
          ],
        },
      ]);
    } finally {
      await controller.handle.close();
    }
  });
});

describe('remote codex usage segment run scoping', () => {
  it('qualifies Codex segment IDs per run without mutating input or altering non-Codex events', () => {
    const rawDone: AgentEvent = {
      type: 'done',
      source: 'codex',
      data: {
        usage: {
          promptTokens: 100,
          completionTokens: 20,
          segments: [
            { id: 'codex:0:1', inputTokens: 60, outputTokens: 10 },
            { id: 'codex-child:0:1', inputTokens: 40, outputTokens: 10 },
            { id: 'custom-seg', inputTokens: 1, outputTokens: 0 },
          ],
        },
      },
    };
    const scopedDone = scopeRemoteCodexUsageEvent(rawDone, 'run-1');
    expect((scopedDone.data as { usage: { segments: Array<{ id: string }> } }).usage.segments.map((s) => s.id)).toEqual([
      'codex:remote-run:run-1:0:1',
      'codex-child:remote-run:run-1:0:1',
      'remote-run:run-1:custom-seg',
    ]);
    expect((rawDone.data as { usage: { segments: Array<{ id: string }> } }).usage.segments.map((s) => s.id)).toEqual([
      'codex:0:1',
      'codex-child:0:1',
      'custom-seg',
    ]);

    const receipt: AgentEvent = {
      type: 'account_usage',
      source: 'codex',
      data: {
        type: 'codex/usage_receipt',
        isSubagent: true,
        usage: { segments: [{ id: 'codex-child:0:2', inputTokens: 10, outputTokens: 2 }] },
      },
    };
    const scopedReceipt = scopeRemoteCodexUsageEvent(receipt, 'run-2');
    expect((scopedReceipt.data as { usage: { segments: Array<{ id: string }> } }).usage.segments[0]?.id).toBe(
      'codex-child:remote-run:run-2:0:2',
    );

    const terminalErr: AgentEvent = {
      type: 'error',
      source: 'codex',
      data: {
        isTerminal: true,
        message: 'failed',
        usage: { segments: [{ id: 'codex:0:3', inputTokens: 10, outputTokens: 1 }] },
      },
    };
    const scopedErr = scopeRemoteCodexUsageEvent(terminalErr, 'run-3');
    expect((scopedErr.data as { usage: { segments: Array<{ id: string }> } }).usage.segments[0]?.id).toBe(
      'codex:remote-run:run-3:0:3',
    );

    const nonTerminalErr: AgentEvent = {
      type: 'error',
      source: 'codex',
      data: {
        isTerminal: false,
        message: 'transient',
        usage: { segments: [{ id: 'codex:0:4', inputTokens: 10, outputTokens: 1 }] },
      },
    };
    expect(scopeRemoteCodexUsageEvent(nonTerminalErr, 'run-3')).toBe(nonTerminalErr);

    const claudeDone: AgentEvent = {
      type: 'done',
      source: 'claude-code',
      data: { usage: { segments: [{ id: 'claude:0:1', inputTokens: 10, outputTokens: 1 }] } },
    };
    expect(scopeRemoteCodexUsageEvent(claudeDone, 'run-3')).toBe(claudeDone);
    expect(scopeRemoteCodexUsageEvent(rawDone, '   ')).toBe(rawDone);
    expect(
      (scopeRemoteCodexUsageEvent(rawDone, '  run-trimmed  ').data as { usage: { segments: Array<{ id: string }> } })
        .usage.segments[0]?.id,
    ).toBe('codex:remote-run:run-trimmed:0:1');
  });

  it('keeps intra-run Codex IDs equal and isolates IDs after onReconnected with or without explicit runId', async () => {
    const f = fixture('codex');
    try {
      const started = { id: 'sdk-fixture', agentKind: 'codex' as const, model: 'fixture', shadowDir: '', methods: [], state: {} };
      f.controller.onEvent({
        type: 'account_usage',
        source: 'codex',
        data: {
          type: 'codex/usage_receipt',
          usage: { segments: [{ id: 'codex:0:1', inputTokens: 10, outputTokens: 2 }] },
        },
      }, '   ');
      f.controller.onEvent({
        type: 'done',
        source: 'codex',
        data: {
          usage: {
            promptTokens: 10,
            completionTokens: 2,
            segments: [{ id: 'codex:0:1', inputTokens: 10, outputTokens: 2 }],
          },
        },
      });
      f.controller.onReconnected(started, '   ');
      f.controller.onEvent({
        type: 'done',
        source: 'codex',
        data: {
          usage: {
            promptTokens: 10,
            completionTokens: 2,
            segments: [
              { id: 'codex:0:1', inputTokens: 5, outputTokens: 1 },
              { id: 'codex-child:0:1', inputTokens: 5, outputTokens: 1 },
            ],
          },
        },
      });
      f.controller.onReconnected(started, 'explicit-run-3');
      f.controller.onEvent({
        type: 'done',
        source: 'codex',
        data: {
          usage: {
            promptTokens: 10,
            completionTokens: 2,
            segments: [{ id: 'codex:0:1', inputTokens: 10, outputTokens: 2 }],
          },
        },
      });
      await vi.waitFor(() => expect(f.seen).toHaveLength(4));
      const ids = f.seen.map(
        (event) => (event.data as { usage: { segments: Array<{ id: string }> } }).usage.segments.map((s) => s.id),
      );
      expect(ids[0]).toEqual(ids[1]);
      expect(ids[0]![0]).toBe(`codex:remote-run:${f.client.runId}:0:1`);
      expect(ids[2]).toEqual(['codex:remote-run:epoch-1:0:1', 'codex-child:remote-run:epoch-1:0:1']);
      expect(ids[3]).toEqual(['codex:remote-run:explicit-run-3:0:1']);
      expect(new Set([ids[0]![0], ids[2]![0], ids[3]![0]]).size).toBe(3);
    } finally {
      await f.session.close();
    }
  });
});

describe('shared provider revocation during continuation and background tasks', () => {
  function remoteSubagentFixture(
    localTasks: Array<{ taskId: string; taskType?: string; title?: string }> = [],
    agentKind: 'claude-code' | 'codex' | 'pi' = 'claude-code',
  ) {
    const onUnsettled = vi.fn();
    let currentClient!: RemoteAgentRunClient;
    const deliver = (item: unknown) => currentClient.onData(Buffer.from(JSON.stringify(item) + '\n'), false);
    const makeClient = () => {
      const invoke = vi.fn(async (args: unknown[], options?: { beforeDispatch?: () => void }) => {
        options?.beforeDispatch?.();
        const request = args[0] as { op: string; callId: string };
        if (request.op === 'call') deliver({ t: 'result', callId: request.callId, ok: true });
        if (request.op === 'close') deliver({ t: 'closed', reason: 'closed' });
        return {};
      });
      const created = new RemoteAgentRunClient(randomUUID(), {
        invoke,
        unregister: vi.fn(),
      } as unknown as RemoteAgentPoller, {
        onEvent: (event) => controller.onEvent(event),
        onState: (state) => controller.onState(state),
        onClosed: (reason, error) => {
          if (reason === 'access-revoked') {
            controller.onInterrupted({ reason, runId: created.runId, endedRun: 'manual' }, onUnsettled);
          } else if (reason === 'provider-restarting') {
            controller.onInterrupted({ reason, runId: created.runId, endedRun: 'native' }, onUnsettled);
          } else {
            controller.onClosed(reason, error?.message, created.runId);
          }
        },
        onRequest: async () => ({ type: 'callback' }),
        onWs() {},
      }, randomUUID);
      return created;
    };
    currentClient = makeClient();
    const link: RemoteAgentLink = {
      live: async () => currentClient,
      begin: () => () => {},
      ensure: async () => currentClient,
      close: (mode, reason) => currentClient.close(mode, reason),
    };
    const controller = createRemoteAgentHandle({
      client: currentClient,
      link,
      started: {
        id: `${agentKind}-remote-1`,
        agentKind,
        model: 'claude-opus-4-6',
        shadowDir: '',
        methods: [],
        state: {},
      },
      workspace: new ExecutorWorkspace({ workingDir: os.tmpdir() }),
      recordApproval() {},
      newId: randomUUID,
      dispose: vi.fn(async () => undefined),
      listLocalBackgroundTasks: () => localTasks,
      sendDiagnosticHop: 'local-to-host',
    });
    const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };
    const session = new Session({
      id: randomUUID(),
      agentKind,
      workDir: os.tmpdir(),
      handle: controller.handle,
      capabilities: {} as never,
      logger,
      turnStallMs: 0,
    });
    const seen: AgentEvent[] = [];
    session.onEvent((event) => seen.push(event));
    const reconnect = () => {
      currentClient = makeClient();
      controller.onReconnected(
        {
          id: `${agentKind}-remote-2`,
          agentKind,
          model: 'claude-opus-4-6',
          shadowDir: '',
          methods: [],
          state: {},
        },
        currentClient.runId,
      );
    };
    return {
      controller,
      get client() { return currentClient; },
      session,
      seen,
      deliver,
      onUnsettled,
      reconnect,
    };
  }

  it('settles turn, cancels continuation, and clears remote background tasks on access-revoked after continuation done', async () => {
    const f = remoteSubagentFixture([{ taskId: 'local-bash-1', taskType: 'local_bash', title: 'dev server' }]);
    const changes: Array<[number, string, string | undefined]> = [];
    const unsubscribe = f.session.onTurnContinuationChange((id, state, reason) => {
      changes.push([id, state, reason]);
    });
    try {
      expect(await f.session.send('run subagent')).toMatchObject({ accepted: true });
      f.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          pendingWake: 1,
          backgroundTasks: [
            {
              taskId: 'sub-1',
              taskType: 'local_agent',
              toolUseId: 'tool-1',
              title: 'background analyst',
              provider: 'claude-code',
            },
          ],
        },
      });
      f.deliver({
        t: 'event',
        event: { type: 'done', source: 'claude-code', turnContinuationId: 7, data: { status: 'completed' } },
      });
      await vi.waitFor(() => expect(f.seen.some((e) => e.type === 'done' && e.turnContinuationId === 7)).toBe(true));
      expect(f.session.beginTurnContinuationWait(7)).toBe('awaiting');
      expect(f.session.getObservedCurrentTurnTerminal()).toEqual({ kind: 'none' });
      expect(f.controller.hasActiveTurn()).toBe(true);
      expect(f.controller.isQuiet()).toBe(false);

      f.deliver({ t: 'closed', reason: 'access-revoked' });

      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'done' && e.turnContinuationId === undefined)).toBe(true),
      );
      expect(changes).toContainEqual([7, 'cancelled', 'bridge_aborted']);
      expect(f.session.getTurnContinuationCancellationReason(7)).toBe('bridge_aborted');
      expect(f.onUnsettled).toHaveBeenCalledOnce();
      expect(f.seen).toContainEqual(
        expect.objectContaining({
          type: 'agent_task_update',
          data: expect.objectContaining({
            taskId: 'sub-1',
            status: 'failed',
            parentToolUseId: 'tool-1',
            subagentObservation: expect.objectContaining({
              kind: 'terminal',
              logicalSubagentId: 'sub-1',
              parentToolUseId: 'tool-1',
            }),
          }),
        }),
      );
      expect(f.seen).toContainEqual(
        expect.objectContaining({
          type: 'error',
          data: expect.objectContaining({
            isTerminal: true,
            reason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
            remoteCloseReason: 'access-revoked',
            remoteRunId: f.client.runId,
          }),
        }),
      );
      expect(f.controller.handle.listBackgroundTasks?.()).toEqual([
        { taskId: 'local-bash-1', taskType: 'local_bash', title: 'dev server' },
      ]);
      expect(f.controller.handle.countPendingWakeContinuations?.()).toBe(0);
      expect(f.controller.isQuiet()).toBe(true);
      expect(f.controller.hasActiveTurn()).toBe(false);
      expect(f.session.isTurnRunning()).toBe(false);

      f.reconnect();
      expect(await f.session.send('new turn after reconnect')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', data: { status: 'completed' } } });
      await vi.waitFor(() =>
        expect(f.seen.filter((e) => e.type === 'done' && e.turnContinuationId === undefined)).toHaveLength(2),
      );
    } finally {
      unsubscribe();
      await f.session.close();
    }
  });

  it('settles turn when continuation done and access-revoked arrive in the same transport chunk', async () => {
    const f = remoteSubagentFixture();
    try {
      expect(await f.session.send('single chunk race')).toMatchObject({ accepted: true });
      const chunk = [
        {
          t: 'state',
          state: {
            turnRunning: false,
            pendingWake: 1,
            backgroundTasks: [{ taskId: 'sub-chunk', taskType: 'local_agent', toolUseId: 'tool-chunk' }],
          },
        },
        { t: 'event', event: { type: 'done', source: 'claude-code', turnContinuationId: 9, data: {} } },
        { t: 'closed', reason: 'access-revoked' },
      ];
      f.client.onData(Buffer.from(chunk.map((item) => JSON.stringify(item) + '\n').join('')), false);

      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'done' && e.turnContinuationId === undefined)).toBe(true),
      );
      expect(f.seen).toContainEqual(
        expect.objectContaining({
          type: 'error',
          data: expect.objectContaining({
            isTerminal: true,
            reason: REMOTE_RUN_MANUAL_RECOVERY_REASON,
            remoteCloseReason: 'access-revoked',
          }),
        }),
      );
      expect(f.controller.handle.listBackgroundTasks?.()).toEqual([]);
      expect(f.controller.isQuiet()).toBe(true);
    } finally {
      await f.session.close();
    }
  });

  it('keeps normal continuation completion and recoverable provider-restarting intact', async () => {
    const f = remoteSubagentFixture();
    const changes: Array<[number, string, string | undefined]> = [];
    const unsubscribe = f.session.onTurnContinuationChange((id, state, reason) => {
      changes.push([id, state, reason]);
    });
    try {
      expect(await f.session.send('normal continuation')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', turnContinuationId: 11, data: {} } });
      await vi.waitFor(() => expect(f.seen.some((e) => e.turnContinuationId === 11)).toBe(true));
      expect(f.session.beginTurnContinuationWait(11)).toBe('awaiting');
      f.deliver({ t: 'event', event: { type: 'text', source: 'claude-code', data: { text: 'continuation reply' } } });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', data: { status: 'completed' } } });
      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'done' && e.turnContinuationId === undefined)).toBe(true),
      );
      expect(changes).toContainEqual([11, 'active', undefined]);
      expect(f.seen.filter((e) => e.type === 'error')).toEqual([]);

      expect(await f.session.send('recoverable restart')).toMatchObject({ accepted: true });
      f.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          pendingWake: 1,
          backgroundTasks: [{ taskId: 'sub-restart', taskType: 'local_agent', toolUseId: 'tool-restart' }],
        },
      });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', turnContinuationId: 12, data: {} } });
      await vi.waitFor(() => expect(f.seen.some((e) => e.turnContinuationId === 12)).toBe(true));
      expect(f.session.beginTurnContinuationWait(12)).toBe('awaiting');
      f.deliver({ t: 'closed', reason: 'provider-restarting' });
      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === REMOTE_RUN_ENDED_REASON)).toBe(true),
      );
      expect(changes.filter(([id, state]) => id === 12 && state === 'cancelled')).toEqual([]);
      expect(f.session.beginTurnContinuationWait(12)).toBeNull();
      expect(f.session.getTurnContinuationCancellationReason(12)).toBeUndefined();
      expect(f.controller.handle.listBackgroundTasks?.()).toEqual([]);
      expect(f.controller.handle.countPendingWakeContinuations?.()).toBe(0);

      f.reconnect();
      expect(await f.session.send('resumed after native recovery')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', data: { status: 'completed' } } });
      await vi.waitFor(() =>
        expect(f.seen.filter((e) => e.type === 'done' && (e.data as { status?: string })?.status === 'completed')).toHaveLength(2),
      );
    } finally {
      unsubscribe();
      await f.session.close();
    }
  });

  it('preserves continuation waiters on recoverable unreachable close while delivering terminal error', async () => {
    const f = remoteSubagentFixture();
    const changes: Array<[number, string, string | undefined]> = [];
    const unsubscribe = f.session.onTurnContinuationChange((id, state, reason) => {
      changes.push([id, state, reason]);
    });
    try {
      expect(await f.session.send('continuation before unreachable close')).toMatchObject({ accepted: true });
      f.deliver({ t: 'event', event: { type: 'done', source: 'claude-code', turnContinuationId: 15, data: {} } });
      await vi.waitFor(() => expect(f.seen.some((e) => e.turnContinuationId === 15)).toBe(true));
      expect(f.session.beginTurnContinuationWait(15)).toBe('awaiting');

      f.deliver({ t: 'closed', reason: 'unreachable' });
      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'remote_agent_lost')).toBe(true),
      );
      expect(changes.filter(([id, state]) => id === 15 && state === 'cancelled')).toEqual([]);
      expect(f.session.beginTurnContinuationWait(15)).toBeNull();
      expect(f.session.getTurnContinuationCancellationReason(15)).toBeUndefined();
    } finally {
      unsubscribe();
      await f.session.close();
    }
  });

  it.each(['completed', 'failed', 'stopped'] as const)('does not fail an already terminal %s task when the last state frame is lost', async status => {
    const f = remoteSubagentFixture();
    try {
      f.deliver({
        t: 'state',
        state: { backgroundTasks: [{ taskId: 'finished' }, { taskId: 'pending' }] },
      });
      f.deliver({
        t: 'event',
        event: {
          type: 'agent_task_update',
          source: 'claude-code',
          turnScope: 'background',
          data: { taskId: 'finished', status, summary: 'original result' },
        },
      });
      f.deliver({ t: 'closed', reason: 'access-revoked' });
      await vi.waitFor(() => expect(f.seen.filter(e => e.type === 'agent_task_update').map(e => e.data)).toMatchObject([
        { taskId: 'finished', status, summary: 'original result' },
        { taskId: 'pending', status: 'failed' },
      ]));
      expect(f.controller.isQuiet()).toBe(true);
    } finally {
      await f.session.close();
    }
  });

  it('clears dead remote tasks on unexpected close and idle interruption without failing tasks on detach', async () => {
    const fIdle = remoteSubagentFixture([{ taskId: 'local-keep', taskType: 'local_bash' }]);
    try {
      fIdle.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          pendingWake: 1,
          backgroundTasks: [{ taskId: 'sub-idle', taskType: 'local_agent', toolUseId: 'tool-idle' }],
        },
      });
      fIdle.deliver({ t: 'closed', reason: 'access-revoked' });
      await vi.waitFor(() =>
        expect(fIdle.seen.some((e) =>
          e.type === 'agent_task_update'
          && e.turnScope === 'background'
          && (e.data as { taskId?: string }).taskId === 'sub-idle',
        )).toBe(true),
      );
      expect(fIdle.controller.handle.listBackgroundTasks?.()).toEqual([{ taskId: 'local-keep', taskType: 'local_bash' }]);
      expect(fIdle.controller.isQuiet()).toBe(true);
    } finally {
      await fIdle.session.close();
    }

    const fDetach = remoteSubagentFixture();
    try {
      fDetach.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          backgroundTasks: [{ taskId: 'sub-detach', taskType: 'local_agent', toolUseId: 'tool-detach' }],
        },
      });
      fDetach.deliver({ t: 'closed', reason: 'detached' });
      await vi.waitFor(() => expect(fDetach.session.getStatus()).toBe('closed'));
      expect(fDetach.seen.filter((e) => e.type === 'agent_task_update')).toEqual([]);
    } finally {
      await fDetach.session.close();
    }
  });

  it('clears connection-local activity without failing durable pi_subagent runs on unreachable close or access-revoked', async () => {
    const fUnreachable = remoteSubagentFixture([{ taskId: 'local-keep', taskType: 'local_bash' }], 'pi');
    try {
      fUnreachable.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          pendingWake: 1,
          backgroundTasks: [
            { taskId: 'pi-durable-1', taskType: 'pi_subagent', toolUseId: 'pi-durable-1', provider: 'pi' },
            { taskId: 'pi-bash-1', taskType: 'local_bash', toolUseId: 'bash-tool-1', provider: 'pi' },
          ],
        },
      });
      expect(fUnreachable.controller.isQuiet()).toBe(false);

      fUnreachable.deliver({ t: 'closed', reason: 'unreachable' });
      await vi.waitFor(() =>
        expect(fUnreachable.seen.some((e) => e.type === 'error' && (e.data as { reason?: string }).reason === 'remote_agent_lost')).toBe(true),
      );

      expect(fUnreachable.controller.handle.listBackgroundTasks?.()).toEqual([{ taskId: 'local-keep', taskType: 'local_bash' }]);
      expect(fUnreachable.controller.handle.countPendingWakeContinuations?.()).toBe(0);
      expect(fUnreachable.controller.isQuiet()).toBe(true);
      expect(fUnreachable.seen.filter((e) => e.type === 'agent_task_update').map((e) => e.data)).toEqual([
        expect.objectContaining({
          taskId: 'pi-bash-1',
          taskType: 'local_bash',
          status: 'failed',
        }),
      ]);
    } finally {
      await fUnreachable.session.close();
    }

    const fRevoked = remoteSubagentFixture([], 'pi');
    try {
      expect(await fRevoked.session.send('run durable pi subagent')).toMatchObject({ accepted: true });
      fRevoked.deliver({
        t: 'state',
        state: {
          turnRunning: false,
          pendingWake: 1,
          backgroundTasks: [
            { taskId: 'pi-durable-2', taskType: 'pi_subagent', toolUseId: 'pi-durable-2' },
          ],
        },
      });
      fRevoked.deliver({
        t: 'event',
        event: { type: 'done', source: 'pi', turnContinuationId: 21, data: { status: 'completed' } },
      });
      await vi.waitFor(() => expect(fRevoked.seen.some((e) => e.turnContinuationId === 21)).toBe(true));

      fRevoked.deliver({ t: 'closed', reason: 'access-revoked' });
      await vi.waitFor(() =>
        expect(fRevoked.seen.some((e) => e.type === 'done' && e.turnContinuationId === undefined)).toBe(true),
      );

      expect(fRevoked.controller.handle.listBackgroundTasks?.()).toEqual([]);
      expect(fRevoked.controller.handle.countPendingWakeContinuations?.()).toBe(0);
      expect(fRevoked.controller.isQuiet()).toBe(true);
      expect(fRevoked.session.getTurnContinuationCancellationReason(21)).toBe('bridge_aborted');
      expect(fRevoked.seen.filter((e) => e.type === 'agent_task_update')).toEqual([]);
    } finally {
      await fRevoked.session.close();
    }
  });

  it('preserves a settled codex continuation claim across queued status and done boundary events', async () => {
    const f = remoteSubagentFixture([], 'codex');
    const observedAtIntermediateDone: Array<{ state: string | null; terminal: ReturnType<typeof f.session.getObservedCurrentTurnTerminal> }> = [];
    const unsubscribe = f.session.onEvent((event) => {
      if (event.type === 'done' && event.turnContinuationId === 31) {
        observedAtIntermediateDone.push({
          state: f.session.beginTurnContinuationWait(31),
          terminal: f.session.getObservedCurrentTurnTerminal(),
        });
      }
    });
    try {
      expect(await f.session.send('codex continuation burst')).toMatchObject({ accepted: true });
      const burst = [
        { t: 'event', event: { type: 'status', source: 'codex', turnContinuationId: 31, data: { status: 'Done', isRunning: false } } },
        { t: 'event', event: { type: 'done', source: 'codex', turnContinuationId: 31, data: { result: 'intermediate' } } },
        { t: 'event', event: { type: 'text', source: 'codex', data: { text: 'final answer', final: true } } },
        { t: 'event', event: { type: 'error', source: 'codex', data: { message: 'continuation failed', isTerminal: true } } },
      ];
      f.client.onData(Buffer.from(burst.map((item) => JSON.stringify(item) + '\n').join('')), false);

      await vi.waitFor(() =>
        expect(f.seen.some((e) => e.type === 'error' && (e.data as { message?: string }).message === 'continuation failed')).toBe(true),
      );
      expect(observedAtIntermediateDone).toEqual([
        { state: 'active', terminal: { kind: 'none' } },
      ]);
      expect(f.seen).toContainEqual(
        expect.objectContaining({
          type: 'text',
          data: expect.objectContaining({ text: 'final answer' }),
        }),
      );
      expect(f.session.getObservedCurrentTurnTerminal()).toMatchObject({ kind: 'error' });
      expect(f.session.beginTurnContinuationWait(31)).toBeNull();
    } finally {
      unsubscribe();
      await f.session.close();
    }
  });
});
