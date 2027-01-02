import { describe, expect, it, vi } from 'vitest';
import { VOICE_DICTATION_INPUT_NOTE } from '@cindy/maker-shared/message-source';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { DEVICE_INPUT_ORIGIN, stampLocalRendererInput } from '../mobileClientPromptNote.js';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createAsyncQuestionInputDispatcher, submitIpcQuestionAnswer } from '../asyncQuestionInput.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { TurnDispatchRejectedError, type Session } from '@cindy/maker-core';

function setup(agentKind = 'codex') {
  const session = {
    id: 'session-1',
    agentKind,
    capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
    steer: vi.fn(async (_message: unknown, opts?: { beforeProviderStart?: () => Promise<void>; onProviderDispatch?: () => void }) => {
      await opts?.beforeProviderStart?.();
      opts?.onProviderDispatch?.();
    }),
  };
  const deps: MakerSteerTransactionDeps = {
    maker: {
      getSession: () => session as never,
      getSessionMeta: async () => ({ title: 't' }),
    },
    assertInputAllowed: async () => undefined,
    assertInputCurrent: () => undefined,
    prepareUserMessageForAgent: async (_id, message) => message as never,
    readReplyQuoteNote: async () => null,
    readAutoReviewHistory: async () => [],
    readSessionSource: async () => null,
    getHostSourceDevice: () => ({ deviceId: 'mac-1', name: 'Mac' }),
    getResolvedMainLocale: () => 'zh-CN',
    getMainClassicalStyle: () => 'plain',
    wireNoteMemory: createWireNoteMemory(),
    inputHandoffSteerNote: () => null,
    inputHandoffNoteDelivered: () => undefined,
    mcpAppModelContext: async () => ({ text: '', assertCurrent: async () => {}, consume: () => {} }),
    publishUiSessionIntervention: () => undefined,
    log: { info: () => undefined, warn: () => undefined, debug: () => undefined },
  };
  return { session, deps, steer: createMakerSteerTransaction(deps) };
}

const steeredAt = (session: ReturnType<typeof setup>['session'], index: number) =>
  (session.steer.mock.calls[index] as unknown[] | undefined)?.[0];

describe('voice dictation note on steered input', () => {
  it('prepends the note on each dictated steer and leaves typed steers untouched', async () => {
    const { session, steer } = setup();
    await steer('session-1', '换成周五', { voiceDictation: true });
    await steer('session-1', '再加一项', { voiceDictation: true });
    await steer('session-1', '手打的', {});
    await steer('session-1', '乱填的', { voiceDictation: 'yes' });
    expect(steeredAt(session, 0)).toBe(`${VOICE_DICTATION_INPUT_NOTE}\n\n换成周五`);
    expect(steeredAt(session, 1)).toBe(`${VOICE_DICTATION_INPUT_NOTE}\n\n再加一项`);
    expect(steeredAt(session, 2)).toBe('手打的');
    expect(steeredAt(session, 3)).toBe('乱填的');
  });

  it('puts the client note before the input note', async () => {
    const { session, steer } = setup();
    await steer('session-1', '看下日志', {
      voiceDictation: true,
      sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' },
    });
    const sent = steeredAt(session, 0) as string;
    expect(sent.startsWith('[客户端说明]')).toBe(true);
    expect(sent.endsWith(`${VOICE_DICTATION_INPUT_NOTE}\n\n看下日志`)).toBe(true);
  });

  it('keeps a Claude Code native command at the start of the steer', async () => {
    const { session, steer } = setup('claude-code');
    await steer('session-1', '/compact', { voiceDictation: true });
    expect(steeredAt(session, 0)).toBe('/compact');
  });

  it('does not consume a return to desktop on a command or a rejected steer', async () => {
    const { session, steer } = setup('claude-code');
    const local = stampLocalRendererInput(undefined);
    await steer('session-1', 'phone', { fromMobileClient: true });
    await steer('session-1', '/compact', local);
    session.steer.mockRejectedValueOnce(new Error('rejected'));
    await expect(steer('session-1', 'try', local)).rejects.toThrow('rejected');
    await steer('session-1', 'retry', local);
    await steer('session-1', 'next', local);
    await steer('session-1', 'again', { fromMobileClient: true });
    expect(steeredAt(session, 1)).toBe('/compact');
    expect(steeredAt(session, 3)).toContain('切回本机');
    expect(steeredAt(session, 4)).toBe('next');
    expect(steeredAt(session, 5)).toBe(String(steeredAt(session, 0)).replace('phone', 'again'));
  });

  it.each(['Codex turn/steer did not acknowledge within 10000ms', 'provider disconnected'])(
    'reasserts local once after an unconfirmed phone steer even across unknown input: %s', async message => {
      const { session, steer } = setup();
      const local = stampLocalRendererInput(undefined);
      await steer('session-1', 'start', local);
      session.steer.mockImplementationOnce(async (_message, opts) => {
        opts?.onProviderDispatch?.();
        throw new Error(message);
      });
      await expect(steer('session-1', 'phone', { fromMobileClient: true })).rejects.toThrow(message);
      await steer('session-1', 'internal', { [DEVICE_INPUT_ORIGIN]: 'unknown' });
      await steer('session-1', 'back', local);
      await steer('session-1', 'again', local);
      expect(steeredAt(session, 0)).toBe('start');
      expect(steeredAt(session, 1)).toContain('[客户端说明]');
      expect(steeredAt(session, 2)).toBe('internal');
      expect(steeredAt(session, 3)).toContain('切回本机');
      expect(steeredAt(session, 4)).toBe('again');
    },
  );

  it('reannounces the same phone after an uncertain local correction without accepting the correction', async () => {
    const { session, steer } = setup();
    const phone = { fromMobileClient: true };
    await steer('session-1', 'phone', phone);
    session.steer.mockImplementationOnce(async (_message, opts) => {
      opts?.onProviderDispatch?.();
      throw new Error('Codex steer cancelled before acceptance; delivery uncertain (request already dispatched)');
    });
    await expect(steer('session-1', 'back', stampLocalRendererInput(undefined))).rejects.toThrow('delivery uncertain');
    await steer('session-1', 'retry', phone);
    await steer('session-1', 'again', phone);
    expect(steeredAt(session, 1)).toContain('切回本机');
    expect(steeredAt(session, 2)).toContain('[客户端说明]');
    expect(steeredAt(session, 3)).toBe('again');
  });

  it('does not infer a device change from an explicit rejection or pre-dispatch failure', async () => {
    const { session, steer } = setup();
    const phone = { fromMobileClient: true };
    const error = new TurnDispatchRejectedError('delivery uncertain was explicitly rejected');
    session.steer.mockImplementationOnce(async (_message, opts) => {
      opts?.onProviderDispatch?.();
      throw error;
    });
    await expect(steer('session-1', 'rejected', phone)).rejects.toThrow('explicitly rejected');
    await expect(steer('session-1', 'guarded', {
      ...phone, beforeProviderStart: async () => { throw new Error('guard did not acknowledge within 100ms'); },
    })).rejects.toThrow('guard did not acknowledge');
    await steer('session-1', 'local', stampLocalRendererInput(undefined));
    expect(steeredAt(session, 1)).toBe('local');
  });

  it('ignores a timeout in the final steer guard before provider dispatch', async () => {
    const { session, steer } = setup();
    const guard = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('guard did not acknowledge within 100ms'));
    session.steer.mockImplementationOnce(async (_message, opts) => {
      await opts?.beforeProviderStart?.();
      return undefined;
    });
    await expect(steer('session-1', 'phone', { fromMobileClient: true, beforeProviderStart: guard })).rejects.toThrow('guard');
    expect(guard).toHaveBeenCalledTimes(2);
    await steer('session-1', 'local', stampLocalRendererInput(undefined));
    expect(steeredAt(session, 1)).toBe('local');
  });

  it('uses the answering device for guarded question steers and commits only delivered transitions', async () => {
    const { session, deps } = setup();
    const prepare = vi.fn(deps.prepareUserMessageForAgent);
    const steer = createMakerSteerTransaction({ ...deps, prepareUserMessageForAgent: prepare });
    let signal = new AbortController();
    const queue = new AgentInputCoordinator({
      isTurnRunning: () => true, hasPendingInteraction: () => false, getAgentKind: () => 'codex',
      getTurnSessionIdentity: () => session, getTurnGeneration: session.getTurnGeneration,
      getSdkSessionId: async () => undefined, emitProjection: vi.fn(), touchUserSend: async () => {},
      closeSessionForRebuild: async () => {},
      sendToAgent: vi.fn(), abortSession: vi.fn(), createUserMessage: vi.fn(), steerToAgent: steer,
    });
    const dispatch = createAsyncQuestionInputDispatcher({
      maker: { getSession: () => session, getSessionMeta: async () => ({}) } as never,
      inputCoordinator: queue, noteAsyncQuestionReplyClientId() {}, noteUserAnswer() {},
      buildSessionControlInputItem: async ({ clientId, message, persistedContent }) => ({
        clientId, text: message, persistedContent, workingDir: '/', model: 'model', effort: 'medium', permissionMode: 'default',
        chatMessage: { clientId, content: persistedContent, role: 'user', createdAt: new Date(0).toISOString() },
        createOpts: { agentKind: 'codex', model: 'model', workingDir: '/' },
      }),
    });
    const runtime = Object.assign(session, { submitAsyncQuestionAnswer: async (requestId: string) => {
      await dispatch(session as unknown as Session, requestId, signal.signal, requestId, requestId, null);
      return true;
    } }) as unknown as Session;
    const answer = (id: string, renderer: boolean) => submitIpcQuestionAnswer(runtime, id, { kind: 'ask_user_question', answers: {} }, renderer);
    const phone = (id: string) => runDeviceLinkInvokeContext({ channel: 'maker:resolve-interaction', controllerDeviceId: 'phone', controllerPlatform: 'ios' }, () => answer(id, false));
    await answer('desktop-first', true);
    prepare.mockImplementationOnce(async (_id, message) => { signal.abort(); return message as never; });
    await expect(phone('stale-phone')).rejects.toThrow('Question session changed');
    signal = new AbortController();
    await phone('phone-first');
    await phone('phone-again');
    await answer('unknown', false);
    await answer('desktop-return', true);
    await answer('desktop-again', true);
    const payloads = session.steer.mock.calls.map((_, index) => JSON.stringify(steeredAt(session, index)));
    expect(payloads).toHaveLength(6);
    expect(payloads[0]).not.toContain('[客户端说明]');
    expect(payloads[1]).toContain('手机 (device_id: phone)');
    expect(payloads[2]).not.toContain('[客户端说明]');
    expect(payloads[3]).not.toContain('切回本机');
    expect(payloads[4]).toContain('切回本机');
    expect(payloads[5]).not.toContain('切回本机');
  });

  it('reports back only when the note was really prepended', async () => {
    const { steer } = setup('claude-code');
    const applied = vi.fn();
    await steer('session-1', '/compact', { voiceDictation: true, onVoiceDictationNoteApplied: applied });
    expect(applied).not.toHaveBeenCalled();
    await steer('session-1', '手打的', { onVoiceDictationNoteApplied: applied });
    expect(applied).not.toHaveBeenCalled();
    await steer('session-1', '换成周五', { voiceDictation: true, onVoiceDictationNoteApplied: applied });
    expect(applied).toHaveBeenCalledTimes(1);
  });

  it('dynamically reads ACP sendToSessionHint with initiatorSessionId on sourced steers and rejects stale turns', async () => {
    const { session, steer } = setup('acp');
    let helperEnabled = true;
    const readHint = vi.fn(async () => (helperEnabled ? { agentKind: 'acp' as const, supportsRemote: false } : undefined));
    Object.assign(session, {
      sendToSessionInitiatorId: 'initiator-1',
      sendToSessionHint: undefined,
      readSendToSessionHint: readHint,
    });

    await steer('session-1', '继续检查日志', {
      sourceOrigin: { kind: 'session', senderSessionId: 'initiator-1', senderLabel: 'Initiator' },
    });
    expect(readHint).toHaveBeenCalledTimes(1);
    expect(String(steeredAt(session, 0))).toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    helperEnabled = false;
    await steer('session-1', '再看一次', {
      sourceOrigin: { kind: 'session', senderSessionId: 'initiator-1', senderLabel: 'Initiator' },
    });
    expect(readHint).toHaveBeenCalledTimes(2);
    expect(String(steeredAt(session, 1))).not.toContain('发起方能在派出任务一览里看到你的状态，进度不用发回。');

    let turnGen = 1;
    session.getTurnGeneration = () => turnGen;
    readHint.mockImplementationOnce(async () => {
      turnGen = 2;
      return { agentKind: 'acp' as const, supportsRemote: false };
    });
    await expect(steer('session-1', '过期的插话', {
      sourceOrigin: { kind: 'session', senderSessionId: 'initiator-1', senderLabel: 'Initiator' },
    })).rejects.toThrow('[STALE_TURN]');
  });
});
