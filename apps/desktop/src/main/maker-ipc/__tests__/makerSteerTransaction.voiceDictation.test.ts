import { describe, expect, it, vi } from 'vitest';
import { VOICE_DICTATION_INPUT_NOTE } from '@cindy/maker-shared/message-source';
import { createMakerSteerTransaction, type MakerSteerTransactionDeps } from '../makerSteerTransaction.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { stampLocalRendererInput } from '../mobileClientPromptNote.js';

function setup(agentKind = 'codex') {
  const session = {
    id: 'session-1',
    agentKind,
    capabilities: { sameTurnSteer: { supported: true } },
    isTurnRunning: () => true,
    getTurnGeneration: () => 1,
    steer: vi.fn(async () => undefined),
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
  return { session, steer: createMakerSteerTransaction(deps) };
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
