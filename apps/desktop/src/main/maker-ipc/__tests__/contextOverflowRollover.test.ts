import { acceptedAttachmentReplay } from '../attachmentReplay.js';
import { replayContextRecoveryWithPorts, type ReplayContextRecoveryPorts } from '../contextRecoveryAssembly.js';
import { normalizeUserMessage } from '../normalizeAttachments.desktop.js';
import { describe, expect, it, vi } from 'vitest';
import { CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON, CODEX_HISTORY_OVERSIZED_REASON, CONTEXT_OVERFLOW_REASON, UNSUPPORTED_REQUEST_OPTION_REASON } from '@cindy/maker-core';

import {
  CODEX_HISTORY_CONTINUE_MESSAGE,
  canContinueContextRecovery,
  createContextOverflowRollover,
  effectiveContextWindow,
  effectivePiContextWindow,
  findLatestRebuildableError,
  holdsContextRecoveryBroadcast,
  hasModelWindowContextToProtect,
  lookupVerifiedContextWindow,
  isContextOverflowErrorData,
  isOversizedHistoryErrorData,
  isPiPromptRpcTimeoutError,
  persistedUserContentToWireMessage,
  planContextOverflowRollover,
  shouldRebuildForContextPressure,
  shouldRebuildForModelWindowSwitch,
  shouldRebuildPiNativeSession,
  type ContextOverflowRolloverDeps,
  type OverflowSourceMessage,
  withReplaySourceNotes,
} from '../contextOverflowRollover';
import { buildHandoffText } from '../agentHandoff';

function msg(
  role: string,
  content: unknown,
  clientId: string,
  createdAt = 0,
): OverflowSourceMessage {
  return { role, content, clientId, createdAt };
}

describe('isContextOverflowErrorData', () => {
  it('accepts the stable reason and the xAI prompt-length phrasing', () => {
    expect(isContextOverflowErrorData({ reason: 'context-overflow', message: 'nope' })).toBe(true);
    expect(
      isContextOverflowErrorData({
        message:
          'API Error: 400 litellm.BadRequestError: XaiException - {"code":"invalid-argument","error":"This model\'s maximum prompt length is 500000 but the request contains 637815 tokens."}',
      }),
    ).toBe(true);
  });

  it('rejects generic invalid-argument and other 4xx families', () => {
    expect(
      isContextOverflowErrorData({
        message: '{"code":"invalid-argument","error":"unsupported field: foo"}',
      }),
    ).toBe(false);
    expect(
      isContextOverflowErrorData({ message: 'Rate limit exceeded: too many tokens per minute' }),
    ).toBe(false);
  });

  it('treats Codex remote compact encrypted-content 400 as rebuildable', () => {
    expect(isContextOverflowErrorData({
      reason: 'remote-compact-encrypted-content',
      message: 'Error running remote compact task',
    })).toBe(true);
    expect(
      isContextOverflowErrorData({
        message:
          'Error running remote compact task: { "type": "error", "error": { "code": "invalid_encrypted_content" } }',
      }),
    ).toBe(true);
    expect(
      isContextOverflowErrorData({
        message:
          'Encrypted content could not be decrypted or parsed. code=invalid_encrypted_content',
      }),
    ).toBe(false);
  });
});

// The broadcast hold the desktop's delivery and the Node Host share: only a terminal overflow-class
// error of a local task is held for recovery; a remote task, a retried error or another error is not.
describe('holdsContextRecoveryBroadcast', () => {
  const local = { remoteHostId: null };
  const error = (data: Record<string, unknown>) => ({ type: 'error', data } as never);
  it.each([
    ['previous compaction model denied', { reason: CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON }],
    ['context overflow', { reason: CONTEXT_OVERFLOW_REASON, message: 'prompt is too long' }],
    ['oversized history', { reason: CODEX_HISTORY_OVERSIZED_REASON, message: 'history too large' }],
    ['unsupported request option', { reason: UNSUPPORTED_REQUEST_OPTION_REASON, message: 'option refused' }],
  ])('holds a terminal %s error of a local task', (_kind, data) => {
    expect(holdsContextRecoveryBroadcast(local, error(data))).toBe(true);
  });
  it('does not hold a remote task, a retried error or another error', () => {
    const overflow = { reason: CONTEXT_OVERFLOW_REASON, message: 'prompt is too long' };
    expect(holdsContextRecoveryBroadcast({ remoteHostId: 'ssh-host' }, error(overflow))).toBe(false);
    expect(holdsContextRecoveryBroadcast(local, error({ ...overflow, willRetry: true }))).toBe(false);
    expect(holdsContextRecoveryBroadcast(local, error({ message: 'boom', reason: 'sdk_crash' }))).toBe(false);
  });
});

describe('effectiveContextWindow', () => {
  it('uses the running route report when the current catalog window is unverified', () => {
    expect(effectiveContextWindow('gpt-5.6-sol', 258_400, null)).toBe(258_400);
  });

  it('keeps a verified route window authoritative over an inflated runtime report', () => {
    expect(effectiveContextWindow('gpt-5.6-sol', 1_000_000, 372_000)).toBe(372_000);
  });

  it('switches the reported 258400-token task directly to a verified larger window', () => {
    const currentContextWindow = effectiveContextWindow('gpt-5.6-sol', 258_400, null);

    expect(
      shouldRebuildForModelWindowSwitch({
        contextTokens: 90_789,
        currentContextWindow,
        targetContextWindow: 372_000,
      }),
    ).toBe(false);
  });
});

describe('hasModelWindowContextToProtect', () => {
  it('skips the window gate only for authoritative empty context', () => {
    expect(hasModelWindowContextToProtect(true, 0)).toBe(false);
    expect(hasModelWindowContextToProtect(true, 90_789)).toBe(true);
    expect(hasModelWindowContextToProtect(true, -1)).toBe(true);
    expect(hasModelWindowContextToProtect(true, Number.NaN)).toBe(true);
    expect(hasModelWindowContextToProtect(false, 0)).toBe(true);
  });
});

describe('shouldRebuildPiNativeSession', () => {
  it('treats a PI prompt RPC timeout as an unhealthy native session', () => {
    expect(isPiPromptRpcTimeoutError({ message: 'pi rpc timeout after 30000ms: prompt' })).toBe(
      true,
    );
    expect(shouldRebuildPiNativeSession({ message: 'pi rpc timeout after 30000ms: prompt' })).toBe(
      true,
    );
  });

  it('treats Grok 4 remaining-window pressure as a rebuild even if the DB window is inflated', () => {
    expect(effectivePiContextWindow('x-ai/grok-4.6', 1_050_000)).toBe(500_000);
    expect(effectivePiContextWindow('x-ai/grok-4.6', 1_050_000, 500_000)).toBe(500_000);
    expect(
      lookupVerifiedContextWindow(
        (_agentKind, id) => (id === 'grok-4.6' ? 500_000 : null),
        'x-ai/grok-4.6',
      ),
    ).toBe(500_000);
    expect(shouldRebuildForContextPressure(553_582, 1_050_000)).toBe(false);
    expect(
      shouldRebuildForContextPressure(
        553_582,
        effectivePiContextWindow('x-ai/grok-4.6', 1_050_000),
      ),
    ).toBe(true);
    expect(shouldRebuildForContextPressure(400_000, 500_000)).toBe(false);
    expect(shouldRebuildForContextPressure(400_000, 500_000, 75)).toBe(false);
    expect(shouldRebuildForContextPressure(450_000, 500_000)).toBe(false);
    expect(shouldRebuildForContextPressure(500_000, 500_000)).toBe(true);
  });

  it('resolves a verified window with the session agent and explicit provider', () => {
    const resolve = vi.fn((agentKind: string, modelId: string, providerId: string | null) =>
      agentKind === 'codex' && modelId === 'gpt-5.6' && providerId === 'xd' ? 372_000 : null,
    );

    expect(lookupVerifiedContextWindow(resolve, 'gpt-5.6', 'xd', 'codex')).toBe(372_000);
    expect(resolve).toHaveBeenCalledWith('codex', 'gpt-5.6', 'xd');
    expect(resolve).not.toHaveBeenCalledWith('codex', 'gpt-5.6', 'xai');
  });

  it('does not borrow the xAI route when the session provider is unresolved', () => {
    const resolve = vi.fn((_agentKind: string, _modelId: string, providerId: string | null) =>
      providerId === 'xai' ? 500_000 : null,
    );

    expect(lookupVerifiedContextWindow(resolve, 'grok-4.6')).toBeNull();
    expect(resolve).toHaveBeenCalledWith('pi', 'grok-4.6', null);
    expect(resolve).not.toHaveBeenCalledWith('pi', 'grok-4.6', 'xai');
  });

  it('does not rebuild on other PI RPC timeouts', () => {
    expect(
      shouldRebuildPiNativeSession({ message: 'pi rpc timeout after 30000ms: set_model' }),
    ).toBe(false);
  });

  it('finds a trailing prompt-timeout error as the reason to skip resume', () => {
    expect(
      findLatestRebuildableError([
        msg('user', '还有建议吗', 'u1'),
        msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
      ]),
    ).toEqual({ message: 'pi rpc timeout after 30000ms: prompt' });
    expect(
      findLatestRebuildableError([
        msg('user', '还有建议吗', 'u1'),
        msg('assistant', '这是回答', 'a1'),
      ]),
    ).toBeNull();
    expect(
      findLatestRebuildableError(
        [
          msg('user', '继续', 'u1'),
          msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
        ],
        false,
      ),
    ).toBeNull();
    expect(
      findLatestRebuildableError([
        msg('user', '继续', 'u1'),
        msg('error', { reason: 'codex_history_oversized', message: 'oversized' }, 'e1'),
      ]),
    ).toEqual({ reason: 'codex_history_oversized', message: 'oversized' });
    expect(isOversizedHistoryErrorData({ reason: 'codex_history_oversized' })).toBe(true);
  });
});

describe('planContextOverflowRollover', () => {
  it('cuts handoff before the failed user message and keeps that row for wire replay', () => {
    const plan = planContextOverflowRollover([
      msg('user', '先做 A', 'u1', 1),
      msg('assistant', '做完 A', 'a1', 2),
      msg('user', '再做 B', 'u2', 3),
    ]);
    expect(plan).toMatchObject({
      action: 'rebuild',
      sourceUserClientId: 'u2',
      sourceUserContent: '再做 B',
    });
    if (plan.action !== 'rebuild') throw new Error('expected rebuild');
    expect(plan.handoffMessages.map((item) => item.clientId)).toEqual(['u1', 'a1']);
  });

  it('stops when the overflowing turn already produced assistant text or tools', () => {
    expect(
      planContextOverflowRollover([
        msg('user', '改文件', 'u1'),
        msg('tool_use', { toolName: 'Edit', input: { file_path: '/repo/a.ts' } }, 't1'),
      ]).action,
    ).toBe('stop');
    expect(
      planContextOverflowRollover([msg('user', '继续', 'u1'), msg('assistant', '先说一句', 'a1')]),
    ).toMatchObject({ action: 'stop', reason: 'has-side-effects' });
    expect(
      planContextOverflowRollover([
        msg('user', '问你一个问题', 'u1'),
        msg('ask_user', { prompt: '选哪个?' }, 'q1'),
      ]),
    ).toMatchObject({ action: 'stop', reason: 'has-side-effects' });
  });

  it('does not treat a later error card as side effects', () => {
    const plan = planContextOverflowRollover([
      msg('user', '继续', 'u1'),
      msg('error', 'context overflow', 'e1'),
    ]);
    expect(plan.action).toBe('rebuild');
  });

  it('keeps per-row source metadata so the rebuilt handoff still names who sent each message', () => {
    const plan = planContextOverflowRollover([
      {
        ...msg('user', JSON.stringify({ orcaSource: 'worker', content: '报告完成' }), 'u1', 1),
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Backend', senderSessionId: 'ws-1' } },
      },
      msg('assistant', '收到', 'a1', 2),
      {
        ...msg('user', '早报', 'u2', 3),
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: '每日早报' } },
      },
    ]);
    if (plan.action !== 'rebuild') throw new Error('expected rebuild');
    const handoff = buildHandoffText(plan.handoffMessages, {
      fromLabel: 'Codex',
      toLabel: 'Codex',
      reason: 'context-overflow',
    });
    expect(handoff).toContain('[User · 来自 Orca Worker「Backend」(session_id: ws-1)]\n报告完成');
    // 溢出那一条留给 wire 重放, 不进交接。
    expect(handoff).not.toContain('每日早报');
  });

  it('refuses a second rollover of the same user message', () => {
    expect(planContextOverflowRollover([msg('user', '继续', 'u1')], 'u1')).toMatchObject({
      action: 'stop',
      reason: 'already-rolled',
    });
  });
});

describe('shouldRebuildForModelWindowSwitch', () => {
  it.each([
    [244_799, 272_000, false],
    [244_800, 272_000, true],
    [271_999, 272_000, true],
    [272_000, 272_000, true],
    [449_999, 272_000, true],
    [450_000, 272_000, true],
    [179_999, 200_000, false],
    [180_000, 200_000, true],
  ] as const)(
    'assesses 500K → %i at the unified 90%% target boundary (%i tokens)',
    (contextTokens, targetContextWindow, expected) => {
      expect(
        shouldRebuildForModelWindowSwitch({
          contextTokens,
          currentContextWindow: 500_000,
          targetContextWindow,
        }),
      ).toBe(expected);
    },
  );

  it('does not rebuild for equal or larger target windows', () => {
    expect(
      shouldRebuildForModelWindowSwitch({
        contextTokens: 450_000,
        currentContextWindow: 500_000,
        targetContextWindow: 500_000,
      }),
    ).toBe(false);
    expect(
      shouldRebuildForModelWindowSwitch({
        contextTokens: 450_000,
        currentContextWindow: 500_000,
        targetContextWindow: 1_000_000,
      }),
    ).toBe(false);
  });
});

describe('createContextOverflowRollover', () => {
  function makeDeps(source: OverflowSourceMessage[], agentKind = 'pi') {
    return {
      getSessionRow: vi.fn(
        async (): Promise<{
          status: string;
          source?: string;
          botRole?: string | null;
          agentKind: string;
          remoteHostId: string | null;
          clearedAt: number | null;
          sdkSessionId: string | null;
          contextTokens: number;
          contextWindow: number;
          model: string;
          providerId: string;
          workingDir?: string | null;
        }> => ({
          status: 'active',
          source: 'desktop',
          agentKind,
          remoteHostId: null,
          clearedAt: null,
          sdkSessionId: '/tmp/dead.jsonl',
          contextTokens: 0,
          contextWindow: 200_000,
          model: 'x-ai/grok-4.6',
          providerId: 'xai',
        }),
      ),
      listMessages: vi.fn(async () => source),
      findLatestUser: vi.fn(async (): Promise<OverflowSourceMessage | null> => null),
      findLatestRebuildMeta: vi.fn(async () => null),
      getLiveSession: vi.fn(
        (): {
          instanceId?: string;
          getTurnGeneration?(): number;
          isTurnRunning(): boolean;
          listBackgroundTasks?(): ReadonlyArray<unknown>;
          getUsageSnapshot?: () => {
            contextTokens: number;
            contextWindow: number;
            needsRollover?: boolean;
          };
        } | undefined => ({ isTurnRunning: () => false }),
      ),
      rehydrateColdPiRuntimeForWindowVerification: vi.fn(async () => undefined),
      closeSession: vi.fn(async () => undefined),
      getAutoCompactThresholdPct: undefined as (() => number | undefined) | undefined,
      resolveVerifiedWindow: vi.fn((): number | null => null),
      drainPersistQueue: vi.fn(async () => undefined),
      commitRebuild: vi.fn(async () => undefined),
      setPendingHandoff: vi.fn(),
      readPendingHandoffGeneration: vi.fn(() => 3),
      replayUserMessage: vi.fn<ContextOverflowRolloverDeps['replayUserMessage']>(async () => ({ accepted: true })),
      readPiNativeCompatOverride: vi.fn((): Record<string, unknown> | undefined => undefined),
      recordPiNativeCompatOverride: vi.fn(async () => true),
      hasExternalRecoveryOwner: vi.fn(() => false),
      onRebuilt: vi.fn(),
      withCloseSuppressed: async <T>(_sessionId: string, fn: () => Promise<T>) => fn(),
      log: { info: vi.fn(), warn: vi.fn() },
    };
  }

  // L343 / unit. The claim/recovery entry hands the active turn to the recovery
  // callback for a context-limit rejection. Both the current input and prior
  // history can fill the context. Other terminal classes leave the turn unset.
  it.each([
    ['recoverable context overflow', { reason: CONTEXT_OVERFLOW_REASON, message: 'prompt is too long' }, true],
    ['oversized Codex history', { reason: CODEX_HISTORY_OVERSIZED_REASON }, false],
    ['remote compact', { reason: 'remote-compact-encrypted-content', message: 'context_length_exceeded' }, false],
    ['unavailable compact model', { reason: CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON }, false],
    ['unsupported option', { reason: UNSUPPORTED_REQUEST_OPTION_REASON }, false],
    ['ordinary failure', { reason: 'provider-timeout' }, false],
  ] as const)('classifies claimed recovery failures for notice eligibility: %s', async (_kind, errorData, shouldMark) => {
    const deps = makeDeps([]);
    const getRecoveryAbortSignal = vi.fn(() => AbortSignal.abort());
    const rollover = createContextOverflowRollover({ ...deps, getRecoveryAbortSignal });
    const turn = { instanceId: 'same-runtime', generation: 2, inputClientId: 'accepted' };
    expect(rollover.claim('s', turn)).toBe('claimed');
    expect(await rollover.tryRecover('s', errorData, turn)).toBe(true);
    expect(getRecoveryAbortSignal).toHaveBeenCalledExactlyOnceWith('s', shouldMark ? turn : undefined);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Unit, PR #11352: a 200K BYOK display/default window in the row and live
  // snapshot is not proof of route capacity. A restart must keep the 16K cap.
  it('does not enlarge rebuild history from an unverified snapshot window', async () => {
    const deps = makeDeps([
      msg('user', 'Keep the long reply', 'u1'),
      msg('assistant', 'ordinary ASCII output\n'.repeat(1_500), 'a1'),
    ]);
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 0, contextWindow: 200_000 }),
    });
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff: async () => true });
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    const commit = deps.commitRebuild.mock.calls[0] as unknown as [string, string, { handoffCoverage: string }];
    expect(commit[1].length).toBeLessThanOrEqual(16_000);
    expect(commit[2].handoffCoverage).toBe('condensed');
  });

  // Unit, 2026-11-11: a paused account needs handoff even with a healthy or
  // empty context. Existing tests required overflow. Verify no replay/close while busy.
  it.each([false, true])('hands off a paused account before sending (empty=%s)', async empty => {
    const deps = makeDeps(empty ? [] : [msg('user', 'Keep this goal', 'u1'), msg('assistant', 'Finished step one', 'a1')]);
    const needsNativeSessionHandoff = vi.fn(async () => true);
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff });
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
    expect(await rollover.prepareUnhealthySession('s1')).toBe(false);
    expect(needsNativeSessionHandoff).not.toHaveBeenCalled();
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => false });
    expect(await rollover.prepareUnhealthySession('s1')).toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String), expect.objectContaining({ reason: 'native-session-recovery' }), expect.any(AbortSignal));
    if (!empty) expect(deps.setPendingHandoff.mock.calls[0][1]).toContain('Finished step one');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('preserves the original runtime if no replacement account is available', async () => {
    const deps = makeDeps([msg('user', 'Keep working', 'u1')]);
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff: async () => { throw new Error('No subscription account is available'); } });
    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow('No subscription account');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it.each(['cc', 'pi'])('recovers a full %s companion through the ordinary Session guard, retaining outcomes without replay', async (agentKind) => {
    const deps = makeDeps([
      msg('user', 'Keep the game keyboard accessible', 'u1'),
      { ...msg('tool_use', { toolName: 'Write', input: { file_path: '/game/index.html' } }, 't1'), toolUseId: 'write-1' },
      { ...msg('tool_result', { fullText: 'Saved index.html; keyboard test passed' }, 'r1'), toolUseId: 'write-1' },
      msg('assistant', 'Keyboard controls are ready. Next: add touch controls.', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), agentKind, source: 'bot', botRole: 'canonical', contextTokens: 200_000 });
    const withOwn = { ...deps, listCompanionSessionIds: vi.fn(async () => ({ sessionIds: ['s1', 's-old', 's-bg'], chatsTruncated: false })) };
    const rollover = createContextOverflowRollover(withOwn);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]![1] as string;
    expect(handoff).toContain('Keep the game keyboard accessible');
    expect(handoff).toContain('Saved index.html; keyboard test passed');
    expect(handoff).toContain('Next: add touch controls');
    // 伙伴主对话用"按需回忆"口径:宿主把自有会话 id 写进指引,第一步按 session_ids 限定。
    expect(withOwn.listCompanionSessionIds).toHaveBeenCalledWith('s1');
    expect(handoff).toContain('== Recalling earlier history (use when needed) ==');
    expect(handoff).toContain('{"query":"<keywords>","limit":10,"session_ids":["s1","s-old","s-bg"]}');
    expect(handoff).not.toContain('could list only your newest');
    expect(handoff.length).toBeLessThanOrEqual(16_000);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    // Persisted reset prevents another checkpoint after a cold restart.
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), sdkSessionId: null, contextTokens: 0 });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

  // Product decision 2026-10-23: companion age / token checkpoints must not
  // replace a healthy native session, regardless of the input channel.
  it.each(['cc', 'pi', 'codex'])('keeps healthy %s companion contexts for native compaction across repeated sends', async (agentKind) => {
    for (const botRole of ['canonical', 'thread', 'channel', 'group']) {
      const old = Date.now() - 48 * 60 * 60 * 1000;
      const source = [msg('user', 'Keep the plan', 'u1', old), msg('assistant', 'Plan retained', 'a1', old + 1)];
      const deps = makeDeps(source);
      const rollover = createContextOverflowRollover(deps);
      for (const contextTokens of [20_000, 140_000, 180_000, 199_999]) {
        deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), agentKind, source: 'bot', botRole, contextTokens });
        await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
        source.push(msg('user', '[UI_ACTION_TRIGGER] continue', 'background'));
        await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
        source.push(msg('user', 'A new question today', 'human', Date.now()));
        await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
      }
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.setPendingHandoff).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    }
  });

  it('recovers with current-session history when companion recall lookup fails', async () => {
    const deps = {
      ...makeDeps([msg('user', 'Keep going', 'u1'), msg('assistant', 'On it', 'a1')]),
      listCompanionSessionIds: vi.fn(async (): Promise<{ sessionIds: string[]; chatsTruncated: boolean }> => { throw new Error('db'); }),
    };
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', contextTokens: 200_000 });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.setPendingHandoff.mock.calls[0]![1] as string).toContain('"session_ids":["s1"]}');
  });

  it.each([
    ['desktop', null, 180_000], ['bot', 'delegation', 180_000], ['bot', 'history', 180_000],
    ['bot', null, 180_000], ['bot', 'canonical', 179_999], ['bot', 'channel', 179_999],
    ['bot', 'group', 179_999], ['bot', 'canonical', 0],
  ] as const)('leaves healthy / non-chat bot contexts alone: %s %s %s', async (source, botRole, contextTokens) => {
    const deps = makeDeps([msg('user', 'hello', 'u1'), msg('assistant', 'hello', 'a1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source, botRole, contextTokens });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    ['Error running remote compact task: summarization produced empty response', true],
    ['Error running remote compact task: invalid_request_error', true],
    ['Error during compaction: invalid-argument', true],
    ['Error running remote compact task: connection timed out', false],
    ['Error running remote compact task: HTTP 401 unauthorized', false],
    ['Error running remote compact task: HTTP 429 usage limit exceeded', false],
    ['summarization produced empty response', false],
    ['invalid_request_error', false],
  ])('new companion input handles only proven compact failures: %s', async (message, expected) => {
    const deps = makeDeps([msg('user', 'save the game', 'u1'), msg('assistant', 'Saved', 'a1'), msg('error', { message }, 'e1')]);
    const row = { ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', agentKind: 'codex' };
    deps.getSessionRow.mockResolvedValue(row);
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(expected);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    // The new policy is scoped to companions, not all ordinary/manual compaction.
    deps.getSessionRow.mockResolvedValue({ ...row, source: 'desktop', botRole: null });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(false);
  });

  it.each(['healthy', 'unknown', 'oversized'] as const)('does not scan healthy companion history for speculative rebuilds: %s', async (health) => {
    const deps = makeDeps([msg('user', 'continue the game', 'u1'), msg('assistant', 'ready', 'a1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', agentKind: 'codex' });
    const classifyCodexHistory = vi.fn(async () => health);
    await expect(createContextOverflowRollover({ ...deps, classifyCodexHistory }).prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(classifyCodexHistory).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('continues a direct companion image failure once without replaying a completed tool', async () => {
    const deps = makeDeps([
      msg('user', 'save the game and then test it', 'u1'),
      { ...msg('tool_result', { fullText: 'Game saved successfully' }, 'r1'), toolUseId: 'write-1' },
    ]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', agentKind: 'codex' });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ continueFromHistory: true, sourceUserClientId: 'u1' }));
    expect(deps.setPendingHandoff.mock.calls[0]![1]).toContain('Game saved successfully');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
  });

  it.each(['group', 'delegation', null])('does not take over noncanonical Bot recovery: %s', async (botRole) => {
    const deps = makeDeps([msg('user', 'continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole, agentKind: 'codex' });
    expect(canContinueContextRecovery(await deps.getSessionRow())).toBe(false);
    await expect(createContextOverflowRollover(deps).tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it('keeps a companion external-dispatch turn with its original owner', async () => {
    const deps = makeDeps([{ ...msg('user', 'scheduled work', 'u1'), agentMeta: { origin: { kind: 'scheduler' } } }]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', agentKind: 'codex' });
    await expect(createContextOverflowRollover(deps).tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it('does not rebuild a full context while native background execution is still active', async () => {
    const deps = makeDeps([msg('user', 'continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', contextTokens: 200_000 });
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => false, listBackgroundTasks: () => [{ id: 'active' }] });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it.each(['history', 'close'])('stopping companion preparation during %s forbids a late rebuild', async (stage) => {
    const deps = makeDeps([msg('user', 'continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', contextTokens: 200_000 });
    const rollover = createContextOverflowRollover(deps);
    if (stage === 'history') deps.listMessages.mockImplementation(async () => { rollover.cancelRecovery('s1'); return [msg('user', 'continue', 'u1')]; });
    else deps.closeSession.mockImplementation(async () => { rollover.cancelRecovery('s1'); });
    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    if (stage === 'history') expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it('manual restart retains tool outcomes and strips image bodies even after a partial reply', async () => {
    const deps = makeDeps([
      msg('user', 'create the game', 'u1'),
      { ...msg('tool_result', { content: [{ type: 'text', text: 'Build completed; preview ready' }, { type: 'image', data: 'IMAGE_BYTES' }] }, 'r1'), toolUseId: 'build-1' },
      msg('assistant', 'Checking the preview next', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical' });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', null, vi.fn());
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff).toContain('Build completed; preview ready');
    expect(handoff).not.toContain('IMAGE_BYTES');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // 「消息平台」页对 IM 专线点「重新开始」走同一条显式重启: 交接要按伙伴对话口径(与空闲间隔
  // 刷新一致)带按需回忆指引, 不能像普通任务那样退化成无回忆的交接。
  it('explicit restart of an IM channel lane writes the companion handoff with recall guidance', async () => {
    const deps = makeDeps([msg('user', 'group asked about the release', 'u1', 1), msg('assistant', 'Release is Friday', 'a1', 2)]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'channel' });
    const withOwn = { ...deps, listCompanionSessionIds: vi.fn(async () => ({ sessionIds: ['s1', 's-main'], chatsTruncated: false })) };
    await createContextOverflowRollover(withOwn).prepareNativeSessionRecovery('s1', null, vi.fn());
    const handoff = deps.setPendingHandoff.mock.calls[0]![1] as string;
    expect(handoff).toContain('Release is Friday');
    expect(handoff).toContain('== Recalling earlier history (use when needed) ==');
    expect(handoff).toContain('"session_ids":["s1","s-main"]');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['cc', 'codex', 'pi'] as const)('explicit Bot restart replaces a running %s context without replay', async (agentKind) => {
    const deps = makeDeps([msg('user', 'keep my request', 'u1', 1)]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', agentKind });
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
    deps.closeSession.mockImplementation(async () => {
      deps.listMessages.mockResolvedValue([
        msg('user', 'keep my request', 'u1', 1),
        msg('assistant', 'saved before close', 'a1', 2),
      ]);
    });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', null, vi.fn());
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('saved before close'),
      expect.objectContaining({ reason: 'native-session-recovery', sourceAgentKind: agentKind }));
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String),
      expect.not.objectContaining({ replacementRoute: expect.anything() }));
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Unit: first dispatch can select another account before there is anything to hand off.
  it('keeps a first account selection out of empty task history', async () => {
    const deps = makeDeps([]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), sdkSessionId: null, contextTokens: 0 });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', 'retain-route', vi.fn());
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff: async () => true });
    expect(await rollover.prepareUnhealthySession('s1')).toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  // Regression (unit): once sdkSessionId is already null and no live runtime exists, repeated
  // prepareUnhealthySession calls on a session with prior messages must not invoke handoff probes
  // or append duplicate context_rebuild entries.
  it('does not rebuild a cold session with cleared sdkSessionId even when history exists', async () => {
    const deps = makeDeps([
      msg('user', 'Keep working on the PR', 'u1'),
      msg('assistant', 'Checked CI status.', 'a1'),
    ], 'codex');
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), sdkSessionId: null, contextTokens: 0 });
    deps.getLiveSession.mockReturnValue(undefined);
    const needsNativeSessionHandoff = vi.fn(async () => true);
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff });
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(needsNativeSessionHandoff).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  // Unit: account recovery sends the accepted input again. Its handoff must
  // omit that exact row once while the persisted context survives a stopped retry.
  it('keeps full saved context but omits the exact input from its account retry handoff', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', content: 'phrase-in-prior-turn', createdAt: 1 },
      { clientId: 'reply', role: 'assistant', content: 'prior-answer', createdAt: 2 },
      { clientId: 'retry', role: 'user', content: 'exact-interrupted-input', createdAt: 3 },
    ]);
    const onHandoff = vi.fn();
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', 'retain-route', vi.fn(),
      undefined, { userClientId: 'retry', onHandoff });
    expect(onHandoff).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('exact-interrupted-input'), expect.stringContaining('prior-answer'));
    expect(onHandoff.mock.calls[0]![1]).not.toContain('exact-interrupted-input');
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1',
      expect.stringContaining('exact-interrupted-input'), expect.anything(), expect.any(AbortSignal));
  });

  it('can restart a Bot before a native handle was ever created', async () => {
    const deps = makeDeps([]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', sdkSessionId: null, contextTokens: 0 });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', null, vi.fn());
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('does not reset history bindings or publish success when the old Bot cannot close', async () => {
    const deps = makeDeps([msg('user', 'keep', 'u1', 1)]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot' });
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
    deps.closeSession.mockRejectedValueOnce(new Error('close failed'));
    const recovery = createContextOverflowRollover(deps);
    await expect(recovery.prepareNativeSessionRecovery('s1', null, vi.fn())).rejects.toThrow('close failed');
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    await recovery.prepareNativeSessionRecovery('s1', null, vi.fn());
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
  });

  it.each(['cc', 'codex', 'pi'] as const)('native recovery carries %s history and the full target route without replay', async (agentKind) => {
    const deps = makeDeps([msg('user', 'KEEP_CONTEXT', 'u1', 1), msg('assistant', 'already finished', 'a1', 2)]);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, agentKind });
    const target = { model: 'gpt-6-astra', providerId: 'openai', effort: 'high', fastMode: false };
    const assertCurrent = vi.fn();
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', target, assertCurrent);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('KEEP_CONTEXT'), expect.objectContaining({
      reason: 'native-session-recovery', sourceAgentKind: agentKind,
      replacementRoute: { ...target, expectedSdkSessionId: row.sdkSessionId },
    }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('already finished'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    // A remote budget lookup can suspend the transaction after close. Recheck
    // the selection between close and the durable route/history write.
    const closeAt = deps.closeSession.mock.invocationCallOrder[0]!;
    const commitAt = deps.commitRebuild.mock.invocationCallOrder[0]!;
    expect(assertCurrent.mock.invocationCallOrder.some(at => closeAt < at && at < commitAt)).toBe(true);
  });

  // Unit: disabling an account carries ordinary task context, including completed
  // tools, without replay; earlier recovery coverage only allowed Bot restart or a route change.
  it.each(['native-a', null])('retains ordinary task history for an account switch with native id %s', async sdkSessionId => {
    const deps = makeDeps([
      msg('user', 'continue building the game', 'u1'),
      { ...msg('tool_result', { fullText: 'Saved zombie model successfully' }, 'r1'), toolUseId: 'save-1' },
      msg('assistant', 'Next: verify the scene', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'desktop', sdkSessionId });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', 'retain-route', vi.fn());
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff).toContain('continue building the game');
    expect(handoff).toContain('Saved zombie model successfully');
    expect(handoff).toContain('Next: verify the scene');
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String),
      expect.not.objectContaining({ replacementRoute: expect.anything() }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Regression #9964: an idle root turn can still own background builds/tests.
  // Earlier recovery tests only covered foreground work; closing here kills that work.
  it.each(['retain-route', { model: 'new-model', providerId: 'openai', effort: null, fastMode: false }] as const)(
    'does not close background work during native recovery (%j)', async target => {
      const deps = makeDeps([msg('user', 'keep the build running', 'u1')]);
      deps.getLiveSession.mockReturnValue({ isTurnRunning: () => false, listBackgroundTasks: () => [{}] });
      await expect(createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', target, vi.fn()))
        .rejects.toThrow('running');
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    });

  // Review of #12242: a plugin engine task's runtime is not a built-in live session, so an account
  // handoff left it open and the next send still ran on the old account. Minimal input: no built-in
  // live session, an idle (then a busy) runtime seen only by the any-engine lookup.
  it('retires a plugin engine runtime before committing an account handoff, and never a busy one', async () => {
    const deps = makeDeps([msg('user', 'keep this context', 'u1')]);
    deps.getLiveSession.mockReturnValue(undefined);
    const idle = { isTurnRunning: () => false, listBackgroundTasks: () => [] };
    await createContextOverflowRollover({ ...deps, getRuntimeSession: () => idle })
      .prepareNativeSessionRecovery('s1', 'retain-route', vi.fn());
    expect(deps.closeSession).toHaveBeenCalledExactlyOnceWith('s1');
    expect(deps.closeSession.mock.invocationCallOrder[0]!).toBeLessThan(deps.commitRebuild.mock.invocationCallOrder[0]!);

    const busy = makeDeps([msg('user', 'keep this context', 'u1')]);
    busy.getLiveSession.mockReturnValue(undefined);
    await expect(createContextOverflowRollover({ ...busy, getRuntimeSession: () => ({ isTurnRunning: () => true }) })
      .prepareNativeSessionRecovery('s1', 'retain-route', vi.fn())).rejects.toThrow('running');
    expect(busy.closeSession).not.toHaveBeenCalled();
    expect(busy.commitRebuild).not.toHaveBeenCalled();
  });

  it('does not commit an account handoff after the user stops recovery', async () => {
    const deps = makeDeps([msg('user', 'keep this context', 'u1')]);
    const recovery = createContextOverflowRollover(deps);
    deps.closeSession.mockImplementationOnce(async () => { recovery.cancelRecovery('s1'); });
    await expect(recovery.prepareNativeSessionRecovery('s1', 'retain-route', vi.fn())).rejects.toThrow();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('keeps the original native binding when the recorded conversation cannot be loaded', async () => {
    const deps = makeDeps([]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), contextTokens: 1200 });
    await expect(createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', {
      model: 'gpt-6-astra', providerId: 'openai', effort: null, fastMode: false,
    }, vi.fn())).rejects.toThrow('Cindy history is unavailable');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it.each(['commit', 'owner', 'busy'] as const)('native recovery failure at %s does not publish a handoff and remains retryable', async (failure) => {
    const deps = makeDeps([msg('user', 'keep', 'u1', 1)]);
    const assertCurrent = vi.fn();
    if (failure === 'commit') deps.commitRebuild.mockRejectedValueOnce(new Error('disk full'));
    if (failure === 'owner') assertCurrent.mockImplementationOnce(() => { throw new Error('owner changed'); });
    if (failure === 'busy') deps.getLiveSession.mockReturnValueOnce({ isTurnRunning: () => true });
    const recovery = createContextOverflowRollover(deps);
    const target = { model: 'gpt-6-astra', providerId: 'openai', effort: 'high', fastMode: true };
    await expect(recovery.prepareNativeSessionRecovery('s1', target, assertCurrent)).rejects.toThrow();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    await recovery.prepareNativeSessionRecovery('s1', target, assertCurrent);
    expect(deps.setPendingHandoff).toHaveBeenCalledOnce();
  });

  it.each(['cc', 'pi'] as const)(
    'rebuilds %s native context before a pressured 500K → 272K model switch',
    async (agentKind) => {
      // #9973, unit: exercise the real smaller-window entry with an early long
      // request; the former two short rows never exercised lossy early history.
      const initial = `${'background '.repeat(25)}Keep the production database read-only.${'context '.repeat(25)}`;
      const deps = makeDeps([
        msg('user', initial, 'initial', 0),
        ...Array.from({ length: 3 }, (_, i) => [
          msg('user', `Progress ${i}`, `early-u${i}`, i + 1),
          msg('assistant', 'Checking', `early-a${i}`, i + 1),
        ]).flat(),
        msg('user', '先做 A', 'u1', 1),
        msg('assistant', '做完 A', 'a1', 2),
      ]);
      deps.getSessionRow.mockResolvedValue({
        status: 'active',
        agentKind,
        remoteHostId: null,
        clearedAt: null,
        sdkSessionId: '/tmp/live-session',
        contextTokens: 244_800,
        contextWindow: 500_000,
        model: 'wide-model',
        providerId: 'xd',
      });
      const rollover = createContextOverflowRollover(deps);

      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 272_000,
        }),
      ).resolves.toBe('rebuilt');

      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.closeSession.mock.invocationCallOrder[0]!).toBeLessThan(
        deps.commitRebuild.mock.invocationCallOrder[0]!,
      );
      expect(deps.commitRebuild).toHaveBeenCalledWith(
        's1',
        expect.any(String),
        expect.objectContaining({
          reason: 'model-window-switch',
          sourceAgentKind: agentKind,
          sourceModel: 'wide-model',
        }),
      );
      const commitCalls = deps.commitRebuild.mock.calls as unknown as Array<[string, string]>;
      const handoff = String(commitCalls[0]?.[1] ?? '');
      expect(handoff).toContain(initial);
      expect(handoff).toContain('switching to a model with a smaller context window');
      expect(handoff).not.toContain("exceeded the model's context window");
      expect(deps.setPendingHandoff).toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

  it('prefers the verified live Pi runtime window over a stale directory window', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      contextTokens: 300_000,
      contextWindow: 200_000,
      model: 'runtime-wide-model',
      providerId: 'xd',
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 300_000, contextWindow: 1_000_000 }),
    });
    deps.resolveVerifiedWindow.mockReturnValue(200_000);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('rebuilt');
    expect(deps.resolveVerifiedWindow).toHaveBeenCalledWith(
      'pi',
      'runtime-wide-model',
      'xd',
    );
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ reason: 'model-window-switch' }),
    );
  });

  it.each([244_800, 300_000])(
    'requires confirmation at %i tokens before rebuilding pressure revealed by Pi final-window verification',
    async (contextTokens) => {
      const deps = makeDeps([msg('user', '继续', 'u1')]);
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()),
        agentKind: 'pi',
        contextTokens,
        contextWindow: 500_000,
      });
      deps.getLiveSession.mockReturnValue({
        isTurnRunning: () => false,
        getUsageSnapshot: () => ({ contextTokens, contextWindow: 272_000 }),
      });
      const rollover = createContextOverflowRollover(deps);
      const onConfirmationRequired = vi.fn();

      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 272_000,
          recheckTargetPressure: true,
          onConfirmationRequired,
        }),
      ).resolves.toBe('confirmation-required');
      expect(onConfirmationRequired).toHaveBeenCalledWith(contextTokens);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();

      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 272_000,
          recheckTargetPressure: true,
          confirmedTargetPressure: true,
        }),
      ).resolves.toBe('rebuilt');
      expect(deps.commitRebuild).toHaveBeenCalledWith(
        's1',
        expect.any(String),
        expect.objectContaining({ reason: 'model-window-switch' }),
      );
    },
  );

  it('requires an exact confirmation before rebuilding a 1M Claude task for a 200K subscription route', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'cc',
      contextTokens: 180_000,
      contextWindow: 1_000_000,
      model: 'claude-opus',
      providerId: 'xd',
    });
    deps.resolveVerifiedWindow.mockReturnValue(1_000_000);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 200_000,
        recheckTargetPressure: true,
      }),
    ).resolves.toBe('confirmation-required');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();

    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 200_000,
        recheckTargetPressure: true,
        confirmedTargetPressure: true,
      }),
    ).resolves.toBe('rebuilt');
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
    const commitCalls = deps.commitRebuild.mock.calls as unknown as Array<[string, string]>;
    expect(String(commitCalls[0]?.[1] ?? '')).toContain(
      'switching to a model with a smaller context window',
    );
    expect(deps.setPendingHandoff).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('does not rebuild after Pi final-window verification below the pressure line', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      contextTokens: 200_000,
      contextWindow: 500_000,
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 200_000, contextWindow: 272_000 }),
    });
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 272_000,
        recheckTargetPressure: true,
      }),
    ).resolves.toBe('not-needed');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it('rehydrates cold Pi before using its runtime-verified window', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      sdkSessionId: '/tmp/cold-pi-session.jsonl',
      contextTokens: 300_000,
      contextWindow: 200_000,
      model: 'runtime-wide-model',
      providerId: 'xd',
    });
    deps.getLiveSession.mockReturnValueOnce(undefined).mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 0, contextWindow: 1_000_000 }),
    });
    deps.resolveVerifiedWindow.mockReturnValue(200_000);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('rebuilt');
    expect(deps.rehydrateColdPiRuntimeForWindowVerification).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ reason: 'model-window-switch' }),
    );
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('keeps a provenance-less persisted Pi window fail-closed', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      contextTokens: 300_000,
      contextWindow: 200_000,
      model: 'unknown-model',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    deps.resolveVerifiedWindow.mockReturnValue(200_000);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('unknown-context');
    expect(deps.rehydrateColdPiRuntimeForWindowVerification).toHaveBeenCalledWith('s1');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('rebuilds a pressured cold local session before its persisted SDK session can resume', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'cc',
      sdkSessionId: '/tmp/cold-session.jsonl',
      contextTokens: 300_000,
      contextWindow: 500_000,
      model: 'wide-model',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('rebuilt');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ reason: 'model-window-switch' }),
    );
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Quota fallback regression (unit): unknown old capacity is not a reason to
  // block a known overfull target; preserve history through the real handoff.
  it.each([10_000, 300_000])('continues a Claude switch with unknown old window and %s tokens', async contextTokens => {
    const deps = makeDeps([msg('user', 'Keep the migration plan and continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()),
      agentKind: 'cc', contextWindow: 0, contextTokens, model: 'uncatalogued-model' });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareModelWindowSwitch('s1', {
      contextWindow: 200_000, recheckTargetPressure: true, confirmedTargetPressure: true,
    })).resolves.toBe(contextTokens > 200_000 ? 'rebuilt' : 'not-needed');
    if (contextTokens > 200_000) {
      expect(deps.commitRebuild).toHaveBeenCalledWith('s1',
        expect.stringContaining('Keep the migration plan and continue'),
        expect.objectContaining({ reason: 'model-window-switch' }));
    } else expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('fails closed for a pressured cold SSH session without closing or rebuilding it', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      remoteHostId: 'remote-1',
      sdkSessionId: '/tmp/remote-cold-session.jsonl',
      contextTokens: 300_000,
      contextWindow: 500_000,
      model: 'wide-model',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('remote-unsupported');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it.each([
    [500_000, 0, 'not-needed'],
    [600_000, 0, 'not-needed'],
    [272_000, 244_799, 'not-needed'],
    [272_000, 244_800, 'remote-unsupported'],
  ] as const)(
    'uses persisted cold SSH Pi facts for target %i at usage %i before deciding remote rebuild support',
    async (targetContextWindow, contextTokens, expected) => {
      const deps = makeDeps([msg('user', '继续', 'u1')]);
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()),
        agentKind: 'pi',
        remoteHostId: 'remote-1',
        sdkSessionId: '/tmp/remote-cold-pi-session.jsonl',
        contextTokens,
        contextWindow: 500_000,
        model: 'wide-model',
      });
      deps.getLiveSession.mockReturnValue(undefined);
      const rollover = createContextOverflowRollover(deps);

      await expect(
        rollover.prepareModelWindowSwitch('s1', { contextWindow: targetContextWindow }),
      ).resolves.toBe(expected);
      expect(deps.rehydrateColdPiRuntimeForWindowVerification).not.toHaveBeenCalled();
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

  it('falls back to persisted usage when a lazy live snapshot still reports placeholder zero', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      contextTokens: 300_000,
      contextWindow: 500_000,
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 0, contextWindow: 500_000 }),
    });
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('rebuilt');
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ reason: 'model-window-switch' }),
    );
  });

  it('keeps a persisted and live zero as authoritative empty usage', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      contextTokens: 0,
      contextWindow: 500_000,
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 0, contextWindow: 500_000 }),
    });
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
    ).resolves.toBe('not-needed');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it.each([
    [244_799, 'not-needed', false],
    [244_800, 'rebuilt', true],
  ] as const)(
    'uses authoritative positive live usage %i at the 90%% boundary',
    async (contextTokens, expected, rebuilt) => {
      const deps = makeDeps([msg('user', '继续', 'u1')]);
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()),
        contextTokens: 300_000,
        contextWindow: 500_000,
      });
      deps.getLiveSession.mockReturnValue({
        isTurnRunning: () => false,
        getUsageSnapshot: () => ({ contextTokens, contextWindow: 500_000 }),
      });
      const rollover = createContextOverflowRollover(deps);

      await expect(
        rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 }),
      ).resolves.toBe(expected);
      expect(deps.closeSession).toHaveBeenCalledTimes(rebuilt ? 1 : 0);
      expect(deps.commitRebuild).toHaveBeenCalledTimes(rebuilt ? 1 : 0);
    },
  );

  it('does not retire the native session below the target pressure line', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      contextTokens: 244_799,
      contextWindow: 500_000,
    });
    const beforeClose = vi.fn();
    const rollover = createContextOverflowRollover(deps);
    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 272_000,
        beforeClose,
      }),
    ).resolves.toBe('not-needed');
    expect(beforeClose).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it('fails closed without mutating a busy or remote pressured session', async () => {
    const busyDeps = makeDeps([msg('user', '继续', 'u1')]);
    busyDeps.getSessionRow.mockResolvedValue({
      ...(await busyDeps.getSessionRow()),
      contextTokens: 244_800,
      contextWindow: 500_000,
    });
    busyDeps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
    const busy = createContextOverflowRollover(busyDeps);
    await expect(
      busy.prepareModelWindowSwitch('s1', {
        contextWindow: 272_000,
      }),
    ).resolves.toBe('busy');
    expect(busyDeps.closeSession).not.toHaveBeenCalled();

    const remoteDeps = makeDeps([msg('user', '继续', 'u1')]);
    remoteDeps.getSessionRow.mockResolvedValue({
      ...(await remoteDeps.getSessionRow()),
      remoteHostId: 'remote-1',
      contextTokens: 244_800,
      contextWindow: 500_000,
    });
    const remote = createContextOverflowRollover(remoteDeps);
    await expect(
      remote.prepareModelWindowSwitch('s1', {
        contextWindow: 272_000,
      }),
    ).resolves.toBe('remote-unsupported');
    expect(remoteDeps.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    'Error running remote compact task: { "type": "error", "error": { "code": "invalid_encrypted_content" } }',
    'CINDY_ENCRYPTED_COMPACTION_INCOMPATIBLE',
  ])('rebuilds proven Codex compaction failures without a context-overflow reason key: %s', async (message) => {
    const deps = makeDeps([
      msg('user', '先做 A', 'u1', 1),
      msg('assistant', '做完 A', 'a1', 2),
      msg('user', '再做 B', 'u2', 3),
    ]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: 'thread-1',
      contextTokens: 12_000,
      contextWindow: 200_000,
      model: 'gpt-5.6-sol',
      providerId: 'openai',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', {
        message,
      }),
    ).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        sourceAgentKind: 'codex',
      }),
      expect.any(AbortSignal),
    );
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', '再做 B', undefined, { signal: expect.any(AbortSignal) });
  });

  it('rebuilds once, injects handoff, and wire-replays the same user content', async () => {
    const deps = makeDeps([
      msg('user', '先做 A', 'u1', 1),
      msg('assistant', '做完 A', 'a1', 2),
      msg('user', '再做 B', 'u2', 3),
    ]);
    const rollover = createContextOverflowRollover(deps);
    expect(rollover.claim('s1')).toBe('claimed');
    expect(rollover.claim('s1')).toBe('in-flight');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.stringContaining("exceeded the model's context window"),
      expect.objectContaining({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        sourceAgentKind: 'pi',
        sourceModel: 'x-ai/grok-4.6',
        sourceProviderId: 'xai',
        expectedClearedAt: null,
      }),
      expect.any(AbortSignal),
    );
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.any(String), 3);
    expect(deps.setPendingHandoff.mock.calls[0]?.[1]).toContain('先做 A');
    expect(deps.setPendingHandoff.mock.calls[0]?.[1]).not.toContain('再做 B');
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', '再做 B', undefined, { signal: expect.any(AbortSignal) });
    expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
    expect(deps.replayUserMessage.mock.invocationCallOrder[0]).toBeLessThan(
      deps.onRebuilt.mock.invocationCallOrder[0],
    );
  });

  function recoveryReplayPorts(engine: ReturnType<typeof vi.fn>, pi = false) {
    const restoredIntent = { text: 'previously authored intent' };
    const replayPorts = {
      getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: () => ({
        limit: async () => [{ workingDir: '/fixture', agentKind: pi ? 'pi' : 'cc' }],
      }) }) }) } }),
      sessions: {}, eq: vi.fn(), dbToMakerAgentKind: () => pi ? 'pi' : 'claude-code',
      buildCreateOptsWithStderr: () => ({ extraDirs: [], writableDirs: [] }),
      withCindyMakeProjectUse: (_home: string, _dir: string, run: () => Promise<unknown>) => run(),
      app: { getPath: () => '/fixture' }, persistedUserContentToWireMessage,
      readAutoReviewHistory: vi.fn(async () => []), restoreAutoReviewUserIntent: vi.fn(() => restoredIntent),
      readContextRecoverySession: async () => ({ status: 'active' }), canContinueContextRecovery: () => true,
      isHeadlessGhostSetupTurn: () => false, bindingStore: { findByTarget: () => null },
      PI_CACHE_RECOVERY_EXPECTATION: Symbol(), INHERITED_CAPABILITY_SELECTION: Symbol(),
      AUTO_REVIEW_SOURCE_CONTENT: Symbol(), AUTO_REVIEW_USER_INTENT: Symbol(),
      readAutoReviewUserText: () => 'retained text',
      sendToAgentAcceptedUnlocked: vi.fn(async (id: string, wire: Parameters<typeof normalizeUserMessage>[1], _create: unknown, opts: unknown) => {
        engine(await normalizeUserMessage(id, wire, acceptedAttachmentReplay(opts)));
        return { accepted: true };
      }),
    };
    return { replayPorts, restoredIntent };
  }

  // L337 / unit: handoff has committed; dropping the entire accepted turn strands recovery.
  it('replays surviving text once after a cached history image has been cleaned', async () => {
    const url = 'cindy-media://blobs/' + 'a'.repeat(64) + '.png';
    const deps = makeDeps([msg('user', JSON.stringify({ text: 'retained text', images: [{ url }] }), 'accepted')]);
    const engine = vi.fn();
    const { replayPorts } = recoveryReplayPorts(engine);
    const rollover = createContextOverflowRollover({ ...deps, replayUserMessage: (...args) =>
      replayContextRecoveryWithPorts(replayPorts as unknown as ReplayContextRecoveryPorts, ...args) });
    expect(rollover.claim('s1')).toBe('claimed');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(engine).toHaveBeenCalledExactlyOnceWith({ type: 'user', content: [{ type: 'text', text: 'retained text' }] });
  });

  // Unit, docs/plans/acp-plugin-bridge.md (overflow continuation on plugin engines): getLiveSession hides a
  // plugin engine runtime, so recovery committed a rebuild beside the still-open overflowing session (marked
  // as Claude Code) and the replay was refused, leaving a handoff queued into the old session. Minimal input:
  // a plugin engine task whose turn overflowed, its runtime visible only to the any-engine lookup.
  const PLUGIN_PROVIDER = 'acp-plugin:dsh-acp:dsh';
  function pluginEngineOverflow() {
    const deps = makeDeps([msg('user', 'retained text', 'accepted')], 'acp');
    deps.getSessionRow.mockResolvedValue({ ...deps.getSessionRow.getMockImplementation()!(), agentKind: 'acp',
      providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', contextWindow: 0 } as never);
    deps.getLiveSession.mockReturnValue(undefined);
    const engine = vi.fn();
    const { replayPorts } = recoveryReplayPorts(engine);
    const buildCreateOptsWithStderr = vi.fn((opts: Record<string, unknown>) => ({ ...opts, extraDirs: [], writableDirs: [] }));
    const ports = {
      ...replayPorts,
      getDbClient: () => ({ drizzle: { select: () => ({ from: () => ({ where: () => ({
        limit: async () => [{ workingDir: '/fixture', agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', fastMode: false }],
      }) }) }) } }),
      buildCreateOptsWithStderr,
    };
    const replayUserMessage: ContextOverflowRolloverDeps['replayUserMessage'] = (...args) =>
      replayContextRecoveryWithPorts(ports as unknown as ReplayContextRecoveryPorts, ...args);
    return { deps, engine, buildCreateOptsWithStderr, replayUserMessage };
  }

  it('continues an overflowed plugin engine task in a fresh session on the same engine', async () => {
    const { deps, engine, buildCreateOptsWithStderr, replayUserMessage } = pluginEngineOverflow();
    const runtime = { isTurnRunning: () => false, listBackgroundTasks: () => [] };
    const rollover = createContextOverflowRollover({ ...deps, replayUserMessage, getRuntimeSession: () => runtime });
    expect(rollover.claim('s1')).toBe('claimed');

    await expect(rollover.tryRecover('s1', { reason: 'acp-request-failed', message: 'prompt is too long' })).resolves.toBe(true);

    expect(deps.closeSession).toHaveBeenCalledExactlyOnceWith('s1');
    expect(deps.closeSession.mock.invocationCallOrder[0]!).toBeLessThan(deps.commitRebuild.mock.invocationCallOrder[0]!);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String), expect.objectContaining({
      reason: 'context-overflow', sourceAgentKind: 'acp', sourceProviderId: PLUGIN_PROVIDER,
    }), expect.any(AbortSignal));
    expect(buildCreateOptsWithStderr).toHaveBeenCalledWith(expect.objectContaining({
      agentKind: 'acp', providerId: PLUGIN_PROVIDER, model: 'deepseek-v4-pro', fastMode: false,
    }));
    expect(engine).toHaveBeenCalledOnce();
  });

  // Unit: an IM message identified by the persisted imSource belongs to its channel on overflow.
  it('prepares a fresh plugin session for the IM owner to retry', async () => {
    const { deps, engine, replayUserMessage } = pluginEngineOverflow();
    deps.listMessages.mockResolvedValue([{
      ...msg('user', 'from IM', 'accepted'),
      agentMeta: { imSource: { im: 'feishu' } },
    }]);
    const runtime = { isTurnRunning: () => false, listBackgroundTasks: () => [] };
    const rollover = createContextOverflowRollover({ ...deps, replayUserMessage, getRuntimeSession: () => runtime });
    rollover.claim('s1');

    await expect(rollover.tryRecover('s1', { reason: 'acp-request-failed', message: 'prompt is too long' })).resolves.toBe(true);

    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(engine).not.toHaveBeenCalled();
  });

  // Same rule: a busy runtime, or a host without the any-engine lookup, rebuilds nothing.
  it.each([
    ['a busy plugin engine runtime', { getRuntimeSession: () => ({ isTurnRunning: () => true }) }],
    ['no any-engine runtime lookup', {}],
  ])('leaves a plugin engine task untouched with %s', async (_case, extra) => {
    const { deps, engine, replayUserMessage } = pluginEngineOverflow();
    const rollover = createContextOverflowRollover({ ...deps, replayUserMessage, ...extra });
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'acp-request-failed', message: 'prompt is too long' })).resolves.toBe(false);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(engine).not.toHaveBeenCalled();
  });

  it('keeps coordinator recovery when replay is rejected', async () => {
    const deps = makeDeps([msg('user', '再做 B', 'u2')]);
    deps.replayUserMessage.mockResolvedValue({ accepted: false });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.onRebuilt).not.toHaveBeenCalled();
  });

  describe('pi provider compat self-heal', () => {
    const receipt = { piCacheRecoverySafe: true, piCacheCompatibility: { providerId: 'opencode-go', modelId: 'glm-5.3-flash', wireModelId: 'glm-5.3-flash', routeKey: 'a'.repeat(64), applied: false } };
    const rejection =
      '400: {"param":"prompt_cache_retention","type":"invalid_request_error","message":'
      + '"Error from provider (Console Go): Upstream request failed: [invalid_request_error] '
      + 'prompt_cache_retention is not supported by this endpoint; use prompt_cache_options"}';

    function makePiDeps(source: OverflowSourceMessage[]) {
      const deps = makeDeps(source);
      deps.getSessionRow.mockResolvedValue({
        status: 'active',
        source: 'desktop',
        agentKind: 'pi',
        remoteHostId: null,
        clearedAt: null,
        sdkSessionId: '/tmp/glm.jsonl',
        contextTokens: 0,
        contextWindow: 1_000_000,
        model: 'glm-5.3-flash',
        providerId: 'opencode-go',
      });
      return deps;
    }

    // L337 / unit: Pi retains its input and history permissions after cache compatibility repair.
    it('replays accepted Pi history with a cleaned image after a provider compatibility repair', async () => {
      const source = JSON.stringify({ text: 'retained text', images: [{ url: 'cindy-media://blobs/' + 'd'.repeat(64) + '.png' }] });
      const deps = makePiDeps([msg('user', source, 'accepted', 1)]);
      const engine = vi.fn();
      const { replayPorts, restoredIntent } = recoveryReplayPorts(engine, true);
      const rollover = createContextOverflowRollover({ ...deps, replayUserMessage: (...args) =>
        replayContextRecoveryWithPorts(replayPorts as unknown as ReplayContextRecoveryPorts, ...args) });
      expect(rollover.claim('s1')).toBe('claimed');
      await expect(rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection })).resolves.toBe(true);
      expect(engine).toHaveBeenCalledExactlyOnceWith({ type: 'user', content: [{ type: 'text', text: 'retained text' }] });
      expect(replayPorts.restoreAutoReviewUserIntent).toHaveBeenCalledExactlyOnceWith([], { clientId: 'accepted', content: source });
      expect(replayPorts.sendToAgentAcceptedUnlocked.mock.calls[0][3]).toMatchObject({
        [replayPorts.PI_CACHE_RECOVERY_EXPECTATION]: receipt.piCacheCompatibility, retryUserClientId: 'accepted',
        [replayPorts.INHERITED_CAPABILITY_SELECTION]: 'retained text', [replayPorts.AUTO_REVIEW_USER_INTENT]: restoredIntent,
        [replayPorts.AUTO_REVIEW_SOURCE_CONTENT]: 'retained text',
      });
      expect(deps.commitRebuild).not.toHaveBeenCalled();
    });

    it('does not stack legacy rebuild or learning on a native cache recovery decision', async () => {
      const deps = makePiDeps([msg('user', 'Reply OK', 'u1', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      expect(await rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection,
        piCacheRecoveryHandled: true })).toBe(false);
      expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it.each([
      rejection,
      ...['prompt_cache_key', 'prompt_cache_retention'].map(field => '400: ' + JSON.stringify({
        code: null, message: `Validation: Unsupported parameter(s): \`${field}\``, param: null, type: 'invalid_request_error',
      })),
    ])('learns the per-model compat fix once and replays the failed turn: %s', async (rejection) => {
      const deps = makePiDeps([
        msg('user', '继续修这个 bug', 'u1', 1),
        msg('assistant', '改完了，正在跑测试', 'a1', 2),
        msg('user', '再跑一遍', 'u2', 3),
      ]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(true);

      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledWith(
        'opencode-go',
        'glm-5.3-flash',
        { supportsLongCacheRetention: false },
        'a'.repeat(64),
      );
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      // 重建用的 models.json 已去掉被拒收字段，重放同一轮用户消息即重试。
      expect(deps.replayUserMessage).toHaveBeenCalledWith(
        's1',
        '再跑一遍',
        undefined,
        expect.objectContaining({
          continueFromHistory: true,
          sourceUserContent: '再跑一遍',
          sourceUserClientId: 'u2',
        }),
      );
      expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
      // 不发布 context-overflow 式的手递手重建文案。
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    });

    it('preserves shared-member and device source notes on cache recovery', async () => {
      const source = msg('user', 'original text', 'u1', 1);
      source.agentMeta = { sharedTaskAuthor: { memberId: 'm-1', displayName: '张三' }, sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' } };
      const deps = makePiDeps([source]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      expect(await rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection })).toBe(true);
      const call = deps.replayUserMessage.mock.calls[0];
      expect(call?.[1]).toBe('original text');
      expect(JSON.stringify(call?.[2])).toContain('本条由共享任务成员「张三」');
      expect(JSON.stringify(call?.[2])).toContain('[客户端说明]');
      expect(JSON.stringify(call?.[2])).toContain('phone-1');
      expect(call?.[3]).toMatchObject({ continueFromHistory: true, sourceCapabilitySelectionText: 'original text' });
    });

    it.each([{ instanceId: 'i2', generation: 1 }, { instanceId: 'i1', generation: 2 }])('keeps a fast replay failure after a new terminal aborts old recovery: %j', async next => {
      const deps = makePiDeps([msg('user', 'original', 'u1', 1)]);
      deps.getLiveSession.mockReturnValue({ instanceId: 'i1', getTurnGeneration: () => 1, isTurnRunning: () => false });
      const rollover = createContextOverflowRollover(deps);
      const old = { instanceId: 'i1', generation: 1 };
      deps.replayUserMessage.mockImplementation(async () => {
        expect(rollover.claim('s1', old)).toBe('in-flight');
        expect(rollover.claim('s1', next)).toBe('idle');
        return { accepted: true };
      });
      expect(rollover.claim('s1', old)).toBe('claimed');
      expect(await rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }, old)).toBe(true);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
      expect(deps.onRebuilt).not.toHaveBeenCalled();
      expect(rollover.claim('s1', next)).toBe('claimed');
    });

    it('leaves non-target 400s to the normal error surface', async () => {
      const deps = makePiDeps([msg('user', '继续', 'u1', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', {
          message: '400: {"type":"invalid_request_error","message":"prompt_cache_retention conflicts with prompt_cache_options"}',
        }),
      ).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it.each(['late-instance', 'late-generation', 'changed-instance', 'changed-generation', 'new-input', 'cancel'])('does not retire or replay a changed source: %s', async (scenario) => {
      const source = [msg('user', 'original', 'u1', 1)];
      const deps = makePiDeps(source);
      let instanceId = 'i1';
      let generation = 1;
      deps.getLiveSession.mockImplementation(() => ({ instanceId, getTurnGeneration: () => generation, isTurnRunning: () => false }));
      deps.recordPiNativeCompatOverride.mockImplementation(async () => {
        if (scenario === 'changed-instance') instanceId = 'i2';
        if (scenario === 'changed-generation') generation = 2;
        if (scenario === 'new-input') source.push(msg('user', 'new input', 'u2', 2));
        if (scenario === 'cancel') rollover.cancelRecovery('s1');
        return true;
      });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      const result = rollover.tryRecover('s1', { ...receipt, message: rejection }, {
        instanceId: scenario === 'late-instance' ? 'old' : 'i1',
        generation: scenario === 'late-generation' ? 0 : 1,
      });
      // Cancellation is consumed by the existing recovery abort handler.
      await expect(result).resolves.toBe(scenario === 'cancel');
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
      if (scenario.startsWith('late')) expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
    });

    it.each(['missing-receipt', 'already-applied', 'wrong-provider', 'wrong-model'])('does not learn from an unverified route: %s', async (scenario) => {
      const deps = makePiDeps([msg('user', 'original', 'u1', 1)]);
      const route = { ...receipt.piCacheCompatibility };
      if (scenario === 'already-applied') route.applied = true;
      if (scenario === 'wrong-provider') route.providerId = 'another-connection';
      if (scenario === 'wrong-model') route.modelId = 'another-model';
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      await expect(rollover.tryRecover('s1', { message: rejection, piCacheCompatibility: scenario === 'missing-receipt' ? undefined : route, piCacheRecoverySafe: true })).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('learns but never replays output that has not reached persisted history', async () => {
      const deps = makePiDeps([msg('user', 'original', 'u1', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      await expect(rollover.tryRecover('s1', { ...receipt, message: rejection, piCacheRecoverySafe: false })).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledOnce();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('applies an already-learned override to a runtime that never had it', async () => {
      // 同一 provider/model 的另一个会话先学到并重建；本会话启动时的 models.json 还没
      // 有该覆盖，普通发送也不会刷新模型配置 —— 这里必须让它应用覆盖并重建一次。
      const deps = makePiDeps([
        msg('user', '继续修这个 bug', 'u1', 1),
        msg('assistant', '改完了，正在跑测试', 'a1', 2),
        msg('user', '再跑一遍', 'u2', 3),
      ]);
      deps.readPiNativeCompatOverride.mockReturnValue({ supportsLongCacheRetention: false });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(true);

      expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.replayUserMessage).toHaveBeenCalledWith(
        's1',
        '再跑一遍',
        undefined,
        expect.objectContaining({ continueFromHistory: true, sourceUserClientId: 'u2' }),
      );
      expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
    });

    it('does not rebuild a runtime that already rebuilt with the learned fix', async () => {
      const deps = makePiDeps([
        msg('user', '继续修这个 bug', 'u1', 1),
        msg('assistant', '改完了，正在跑测试', 'a1', 2),
        msg('user', '再跑一遍', 'u2', 3),
      ]);
      deps.readPiNativeCompatOverride.mockReturnValue({ supportsLongCacheRetention: false });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      const failure = { ...receipt, reason: 'unsupported-request-option', message: rejection };

      // 第一次：旧 runtime 应用磁盘上的覆盖并重建、重放。
      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i1', generation: 1 }),
      ).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(1);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);

      // 重建后的新一轮仍然收到同一类 400：覆盖没解决问题，直接交常规错误面，
      // 绝不再次 close/重放（否则同一条 400 会无限重建）。
      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i2', generation: 2 }),
      ).resolves.toBe(false);
      expect(deps.closeSession).toHaveBeenCalledTimes(1);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
      expect(deps.onRebuilt).toHaveBeenCalledTimes(1);
    });

    it('does not let one model rebuild block self-heal after a model switch', async () => {
      const row = {
        status: 'active',
        source: 'desktop',
        agentKind: 'pi',
        remoteHostId: null,
        clearedAt: null,
        sdkSessionId: '/tmp/glm.jsonl',
        contextTokens: 0,
        contextWindow: 1_000_000,
        model: 'glm-5.3-flash',
        providerId: 'opencode-go',
      };
      const deps = makePiDeps([
        msg('user', '继续修这个 bug', 'u1', 1),
        msg('assistant', '改完了，正在跑测试', 'a1', 2),
        msg('user', '再跑一遍', 'u2', 3),
      ]);
      deps.getSessionRow.mockResolvedValue(row);
      // 两个 pair 的覆盖都已被学到（另一个会话先学到的），唯一差别是本会话的重建历史。
      deps.readPiNativeCompatOverride.mockReturnValue({ supportsLongCacheRetention: false });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      const failure = { ...receipt, reason: 'unsupported-request-option', message: rejection };

      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i1', generation: 1 }),
      ).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(1);

      // 用户切到同 provider 的另一个模型：它的覆盖是别的会话后来学到的，本会话的
      // runtime 还没应用过 —— 不能被 glm 那次重建的记录挡住。
      row.model = 'other-model';
      failure.piCacheCompatibility = { ...receipt.piCacheCompatibility, modelId: 'other-model', wireModelId: 'other-model' };
      deps.listMessages.mockResolvedValue([msg('user', 'new input', 'u3', 4)]);
      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i2', generation: 2 }),
      ).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(2);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(2);
    });

    it('learns the fix but does not replay when the plan cannot replay', async () => {
      // 零产出守卫（无用户消息/已有副作用）不阻止学习：关掉旧 runtime 并把修正落盘，
      // 下一次发送重建时就生效。
      const deps = makePiDeps([
        msg('assistant', '已经改了文件', 'a1', 1),
        msg('error', { ...receipt, reason: 'unsupported-request-option', message: rejection }, 'e1', 2),
      ]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledWith(
        'opencode-go',
        'glm-5.3-flash',
        { supportsLongCacheRetention: false },
        'a'.repeat(64),
      );
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('learns the fix but leaves replay to an external dispatcher turn', async () => {
      // Orca/scheduler 派单轮次：正文经 wire 投影可能退化，且 owner 有自己的重试语义，
      // 不能代它重放（会双跑或空转）；仍要学习并关掉旧 runtime。
      const dispatched = { ...msg('user', '{"orcaSource":"lead","content":"do it"}', 'u1', 1),
        agentMeta: { origin: { kind: 'orca' } } };
      const deps = makePiDeps([dispatched]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledWith(
        'opencode-go',
        'glm-5.3-flash',
        { supportsLongCacheRetention: false },
        'a'.repeat(64),
      );
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
      expect(deps.onRebuilt).not.toHaveBeenCalled();
      // Persist before retiring the runtime: failed writes must leave it intact.
      expect(deps.recordPiNativeCompatOverride.mock.invocationCallOrder[0]).toBeLessThan(
        deps.closeSession.mock.invocationCallOrder[0],
      );
    });

    it('learns the fix but leaves replay to a headless/bound owner', async () => {
      const deps = makePiDeps([msg('user', '继续', 'u1', 1)]);
      deps.hasExternalRecoveryOwner.mockReturnValue(true);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledOnce();
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('preserves external ownership released during terminal processing', async () => {
      const deps = makePiDeps([msg('user', '继续', 'u1', 1)]);
      deps.hasExternalRecoveryOwner.mockReturnValue(true);
      deps.drainPersistQueue.mockImplementation(async () => {
        deps.hasExternalRecoveryOwner.mockReturnValue(false);
      });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(rollover.tryRecover('s1', {
        ...receipt, reason: 'unsupported-request-option', message: rejection,
      })).resolves.toBe(false);
      expect(deps.recordPiNativeCompatOverride).toHaveBeenCalledOnce();
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('does not replay when the learned override never reached disk', async () => {
      // 存储返回 false（键不合法/磁盘失败）时不能重放：闩锁永远为假，会无限重试同一个 400。
      const deps = makePiDeps([msg('user', '再跑一遍', 'u2', 1)]);
      deps.recordPiNativeCompatOverride.mockResolvedValue(false);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(false);
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
      expect(deps.onRebuilt).not.toHaveBeenCalled();
    });

    it('does not replay when persisting the learned override throws', async () => {
      const deps = makePiDeps([msg('user', '再跑一遍', 'u2', 1)]);
      deps.recordPiNativeCompatOverride.mockRejectedValue(new Error('disk full'));
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');

      await expect(
        rollover.tryRecover('s1', { ...receipt, reason: 'unsupported-request-option', message: rejection }),
      ).resolves.toBe(false);
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    });

    it('drops a repeated terminal error after the self-heal already replayed the turn', async () => {
      const deps = makePiDeps([msg('user', '再跑一遍', 'u2', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      await expect(
        rollover.tryRecover(
          's1',
          { ...receipt, reason: 'unsupported-request-option', message: rejection },
          { instanceId: 'inst-1', generation: 1 },
        ),
      ).resolves.toBe(true);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);

      // 同一轮重复终态 error（此时历史里已有重放产出的 assistant）：直接丢弃，
      // 不再 surface —— 否则已自动续跑的任务里会挂一张 400 错误卡。
      deps.listMessages.mockResolvedValue([
        msg('user', '再跑一遍', 'u2', 1),
        msg('assistant', '已经回复过了', 'a1', 2),
      ]);
      rollover.claim('s1');
      await expect(
        rollover.tryRecover(
          's1',
          { ...receipt, reason: 'unsupported-request-option', message: rejection },
          { instanceId: 'inst-1', generation: 1 },
        ),
      ).resolves.toBe(true);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
      expect(deps.onRebuilt).toHaveBeenCalledTimes(1);
    });

    it('surfaces a same-signature failure from the replayed turn (new turn identity)', async () => {
      // 重放产生的新一轮失败必须如实上报：不能因为 clientId 相同就被当成旧终态的重复投递。
      const deps = makePiDeps([msg('user', '再跑一遍', 'u2', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      await expect(
        rollover.tryRecover(
          's1',
          { ...receipt, reason: 'unsupported-request-option', message: rejection },
          { instanceId: 'inst-1', generation: 1 },
        ),
      ).resolves.toBe(true);

      deps.listMessages.mockResolvedValue([
        msg('user', '再跑一遍', 'u2', 1),
        msg('assistant', '重放又失败了', 'a1', 2),
      ]);
      rollover.claim('s1');
      await expect(
        rollover.tryRecover(
          's1',
          { ...receipt, reason: 'unsupported-request-option', message: rejection },
          { instanceId: 'inst-2', generation: 2 },
        ),
      ).resolves.toBe(false);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
    });
  });

  it('rebuilds scheduler/IM turns without generic replay so the owner retries', async () => {
    const deps = makeDeps([
      {
        ...msg('user', '心跳任务', 'u-sched'),
        agentMeta: { origin: { kind: 'scheduler', scheduleId: 'sch-1', scheduleName: 'PR 心跳' } },
      },
    ]);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.setPendingHandoff).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    expect(deps.onRebuilt).not.toHaveBeenCalled();
  });

  it('marks external-origin turns as skipGenericReplay in the plan', () => {
    const plan = planContextOverflowRollover([
      {
        ...msg('user', 'from im', 'u-im'),
        agentMeta: { origin: { kind: 'im', channel: 'feishu' } },
      },
    ]);
    expect(plan).toMatchObject({ action: 'rebuild', skipGenericReplay: true });
  });

  it('treats any origin.kind as an external owner, including orca', () => {
    expect(
      planContextOverflowRollover([
        {
          ...msg('user', 'from orca', 'u-orca'),
          agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead' } },
        },
      ]),
    ).toMatchObject({ action: 'rebuild', skipGenericReplay: true });
    expect(
      planContextOverflowRollover([msg('user', 'from cindy chat', 'u-user')]),
    ).toMatchObject({ action: 'rebuild', skipGenericReplay: false });
  });

  it('rebuilds orca turns without generic replay so the owner retries', async () => {
    const deps = makeDeps([
      {
        ...msg('user', '派给 worker', 'u-orca'),
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead', displayText: '派给 worker' } },
      },
    ]);
    const rollover = createContextOverflowRollover({ ...deps, hasExternalRecoveryOwner: () => true });
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    expect(deps.onRebuilt).not.toHaveBeenCalled();
  });

  it.each([
    ['pi', CONTEXT_OVERFLOW_REASON],
    ['codex', CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON],
  ])('does not replay %s input after tool side effects and %s', async (agentKind, reason) => {
    const deps = makeDeps([
      msg('user', '改文件', 'u1'),
      msg('tool_use', { toolName: 'Edit', input: { file_path: '/repo/a.ts' } }, 't1'),
    ], agentKind);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason }),
    ).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Regression: the empty model-switch divider used to count as a side effect.
  // Exercise the recovery entry point: only metadata may be ignored, never output.
  it.each([
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: true } }, true],
    ['Already sent the approval.', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: true } }, false],
    ['', null, false],
    ['', { modelChange: {} }, false],
    ['', { modelChange: { toModel: 'gpt-6-astra', modelOnly: true } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', modelOnly: true } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra' } }, false],
    ['', { modelChange: { fromModel: 1, toModel: 'gpt-6-astra', modelOnly: true } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: null, modelOnly: true } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: false } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: 1 } }, false],
    ['', { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: 'true' } }, false],
    ['', { modelChange: [] }, false],
  ])('recovers remote compact failure only for a pure model marker (%j)', async (content, agentMeta, expected) => {
    const deps = makeDeps([
      msg('user', 'Continue the pending work', 'u1'),
      { ...msg('assistant', content, 'm1'), agentMeta },
    ]);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', {
      message: 'Error running remote compact task: invalid_encrypted_content',
    })).resolves.toBe(expected);
    if (expected) {
      expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String), expect.objectContaining({ sourceUserClientId: 'u1' }), expect.anything());
      expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', 'Continue the pending work', undefined, expect.anything());
    } else {
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    }
  });

  it('rebuilds before send when the trailing error is a Codex remote compact encrypted-content 400', async () => {
    const compactError =
      'Error running remote compact task: { "type": "error", "error": { "code": "invalid_encrypted_content" } }';
    const deps = makeDeps([msg('user', '继续', 'u1'), msg('error', compactError, 'e1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: 'thread-1',
      contextTokens: 12_000,
      contextWindow: 200_000,
      model: 'gpt-5.6-sol',
      providerId: 'openai',
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('rebuilds before send when Grok context is already over the real window', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1'), msg('assistant', '好', 'a1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 553_582,
      contextWindow: 1_050_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
  });

  it('does not rebuild before send at the compact threshold when the window is not full', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1'), msg('assistant', '好', 'a1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 400_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    deps.getAutoCompactThresholdPct = vi.fn(() => 75);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it('rebuilds before send when occupancy is already full', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1'), msg('assistant', '好', 'a1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'cc',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead-cc',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['pi compact failed: 413', 'pi rpc timeout after 1000ms: compact', 'pi compact failed: upstream connection closed'])(
    'recovers a persisted Pi byte-limit compaction failure after its runtime closed: %s', async error => {
    const deps = makeDeps([
      msg('user', 'Continue', 'u1'),
      msg('error', JSON.stringify({ message: `PI_REQUEST_BODY_RECOVERY_EXHAUSTED: ${error}` }), 'e1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active', agentKind: 'pi', remoteHostId: null, clearedAt: null,
      sdkSessionId: '/tmp/pi-session', contextTokens: 0, contextWindow: 1_000_000,
      model: 'test-model', providerId: 'local-test',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('rebuilds before send when host auto-compact has latched a deterministic failure', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1'), msg('assistant', '好', 'a1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'cc',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead-cc',
      contextTokens: 437_712,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({
        contextTokens: 437_712,
        contextWindow: 500_000,
        needsRollover: true,
      }),
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('lets Codex handle full-window pressure natively while keeping the Claude guard', async () => {
    for (const agentKind of ['cc', 'codex'] as const) {
      const deps = makeDeps([msg('user', '继续', 'u1'), msg('assistant', '好', 'a1')]);
      deps.getSessionRow.mockResolvedValue({
        status: 'active',
        agentKind,
        remoteHostId: null,
        clearedAt: null,
        sdkSessionId: `/tmp/dead-${agentKind}`,
        contextTokens: 500_000,
        contextWindow: 500_000,
        model: 'model',
        providerId: 'xd',
      });
      const rollover = createContextOverflowRollover(deps);

      await expect(rollover.prepareUnhealthySession(`session-${agentKind}`)).resolves.toBe(agentKind === 'cc');
      expect(deps.commitRebuild).toHaveBeenCalledTimes(agentKind === 'cc' ? 1 : 0);
      deps.commitRebuild.mockClear();
    }
  });

  // Unit: the direct/Orca switch path must not bypass the native-first gate.
  // Both persisted and live usage can exceed the target without any native error.
  it.each([false, true])('preserves Codex history through shrink and send preflight (companion=%s)', async (companion) => {
    const deps = makeDeps([msg('user', 'Continue the task', 'u1'), msg('assistant', 'Progress', 'a1')]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), agentKind: 'codex',
      ...(companion ? { source: 'bot', botRole: 'canonical' } : {}),
      contextTokens: 480_000, contextWindow: 500_000 });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareModelWindowSwitch('s1', { contextWindow: 272_000 })).resolves.toBe('not-needed');
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('fails closed when a pre-send rebuild cannot commit', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1'),
      msg('error', { reason: 'context-overflow', message: 'Context window exceeded' }, 'e1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: 'dead-thread',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'gpt-5.6',
      providerId: 'xd',
    });
    deps.getAutoCompactThresholdPct = vi.fn(() => 75);
    deps.commitRebuild.mockRejectedValue(new Error('db unavailable'));
    const rollover = createContextOverflowRollover(deps);

    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow('db unavailable');
  });

  it('drains persist queue before reading messages on prepare', async () => {
    const order: string[] = [];
    const deps = makeDeps([
      msg('user', '还有建议吗', 'u1'),
      msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
    ]);
    deps.drainPersistQueue.mockImplementation(async () => {
      order.push('drain');
    });
    deps.listMessages.mockImplementation(async () => {
      order.push('list');
      return [
        msg('user', '还有建议吗', 'u1'),
        msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
      ];
    });
    const rollover = createContextOverflowRollover(deps);
    await rollover.prepareUnhealthySession('s1');
    expect(order[0]).toBe('drain');
    expect(order).toContain('list');
    expect(order.indexOf('drain')).toBeLessThan(order.indexOf('list'));
  });

  it('rebuilds a timed-out PI session before send without replaying', async () => {
    const deps = makeDeps([
      msg('user', '还有建议吗', 'u1'),
      msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
    ]);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).toHaveBeenCalled();
    expect(deps.setPendingHandoff).toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff.mock.calls[0]?.[1]).not.toContain('还有建议吗');
    expect(deps.setPendingHandoff.mock.calls[0]?.[1]).toContain('stopped responding to prompts');
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ reason: 'pi-prompt-timeout' }),
      expect.any(AbortSignal),
    );
  });

  it('omits a still-pending last user from prepare handoff', async () => {
    const deps = makeDeps([
      msg('user', '先做 A', 'u1'),
      msg('assistant', '好', 'a1'),
      msg('user', 'IM 待发', 'u-pending'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    const handoff = String(deps.setPendingHandoff.mock.calls[0]?.[1] ?? '');
    expect(handoff).toContain('先做 A');
    expect(handoff).not.toContain('IM 待发');
  });

  it('keeps a completed last user in prepare handoff', async () => {
    const deps = makeDeps([
      msg('user', '先做 A', 'u1'),
      msg('assistant', '已完成', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(String(deps.setPendingHandoff.mock.calls[0]?.[1] ?? '')).toContain('先做 A');
  });

  it('prefers live usage over a stale DB context snapshot', async () => {
    const deps = makeDeps([msg('user', '先做 A', 'u1'), msg('assistant', '好', 'a1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 1_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      getUsageSnapshot: () => ({ contextTokens: 500_000, contextWindow: 500_000 }),
    });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalled();
  });

  it('finds last user outside the bounded handoff window', async () => {
    const deps = makeDeps([
      msg('tool_use', { toolName: 'Edit' }, 't1'),
      msg('tool_result', { output: 'ok' }, 'tr1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'pi',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead.jsonl',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'x-ai/grok-4.6',
      providerId: 'xai',
    });
    deps.findLatestUser.mockResolvedValue(msg('user', '先做 A', 'u-old'));
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.any(String),
      expect.objectContaining({ sourceUserClientId: 'u-old' }),
      expect.any(AbortSignal),
    );
  });

  it('does not auto-replay a prompt RPC timeout as context-overflow', async () => {
    const deps = makeDeps([
      msg('user', '还有建议吗', 'u1'),
      msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'e1'),
    ]);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { message: 'pi rpc timeout after 30000ms: prompt' }),
    ).resolves.toBe(false);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('treats an unaccepted replay as recovery failure', async () => {
    const deps = makeDeps([msg('user', '再做 B', 'u2')]);
    deps.replayUserMessage.mockResolvedValue({ accepted: false });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(false);
  });

  it('rolls over a local Claude Code session on explicit overflow', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      agentKind: 'cc',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead-claude.jsonl',
      contextTokens: 0,
      contextWindow: 0,
      model: '',
      providerId: '',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
  });

  it.each([CONTEXT_OVERFLOW_REASON, CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON])('rolls over a local Codex session after %s', async reason => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: null,
      clearedAt: null,
      sdkSessionId: '/tmp/dead-codex-thread',
      contextTokens: 0,
      contextWindow: 0,
      model: '',
      providerId: '',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason }),
    ).resolves.toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
  });

  it('claims a rejected compaction input only once, even if saving the handoff fails', async () => {
    const deps = makeDeps([msg('user', 'continue', 'u1')], 'codex');
    deps.commitRebuild.mockRejectedValueOnce(new Error('save failed'));
    const rollover = createContextOverflowRollover(deps);
    const error = { reason: CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON };
    rollover.claim('s1');
    expect(await rollover.tryRecover('s1', error)).toBe(false);
    rollover.claim('s1');
    expect(await rollover.tryRecover('s1', error)).toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('leaves a denied compaction with the external owner of the input', async () => {
    const deps = makeDeps([msg('user', 'previous desktop input', 'u1')], 'codex');
    const rollover = createContextOverflowRollover({ ...deps, hasExternalRecoveryOwner: () => true });
    rollover.claim('s1');
    expect(await rollover.tryRecover('s1', { reason: CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON })).toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('keeps SSH remote sessions out of automatic rollover', async () => {
    const deps = makeDeps([msg('user', '继续', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      status: 'active',
      source: 'desktop',
      agentKind: 'codex',
      remoteHostId: 'remote-1',
      clearedAt: null,
      sdkSessionId: 'thread-1',
      contextTokens: 500_000,
      contextWindow: 500_000,
      model: 'gpt-5.6',
      providerId: 'xd',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');

    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it('rebuilds oversized history after tool execution and continues without replaying the request', async () => {
    const deps = makeDeps([
      msg('user', 'Send the report once, then check delivery', 'u1'),
      msg('tool_use', { toolUseId: 't1', toolName: 'send_report', input: { report: 'weekly' } }, 't1'),
      { ...msg('tool_result', 'Report sent: delivery id 42', 'r1'), toolUseId: 't1' },
      msg('assistant', 'Report sent; checking delivery', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()), agentKind: 'codex', sdkSessionId: 'fat-thread',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Report sent: delivery id 42'),
      expect.objectContaining({ sourceUserClientId: 'u1' }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ continueFromHistory: true, sourceUserClientId: 'u1' }));
  });

  it('inherits input intent and allows only one continuation per user input', async () => {
    const source = [
      { ...msg('user', '继续', 'u1'), agentMeta: { agentFacingWireContent: {
        type: 'user', content: [
          { type: 'text', text: 'Use $image-plugin to finish this image' },
          { type: 'image', path: '/retained/image.png' },
        ],
      } } },
      msg('assistant', 'Already changed files; still checking the result', 'a1'),
    ];
    const deps = makeDeps(source);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()), agentKind: 'codex', sdkSessionId: 'fat-thread',
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.replayUserMessage).toHaveBeenCalledWith(
      's1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      { signal: expect.any(AbortSignal), continueFromHistory: true, sourceUserContent: '继续', sourceUserClientId: 'u1',
        sourceCapabilitySelectionText: 'Use $image-plugin to finish this image' },
    );
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
    expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
    source.push(msg('user', 'Now check a different image', 'u2'));
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.replayUserMessage).toHaveBeenCalledTimes(2);
  });

  it('does not repeat a committed image recovery after a host restart', async () => {
    const deps = makeDeps([msg('user', 'finish the task', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const rollover = createContextOverflowRollover({
      ...deps,
      findLatestRebuildMeta: async () => ({ reason: 'context-overflow', sourceUserClientId: 'u1' }),
    });
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  // Issue 11637 review (Codex P1), guard: 溢出重建后重放的是同一条命令。说明被前置后命令
  // 不再位于开头，CLI 只当普通文本 —— 这一轮重放等于没发生，用户看到的是命令被吞掉。
  it('replays a catalog command without the rebuilt source notes', async () => {
    const command = msg('user', '/subtask-fork ping', 'u1');
    // 落库的是派发前的 agent-facing wire（说明在派发那一刻才前置，不进落库副本）。
    command.agentMeta = {
      sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' },
      agentFacingWireContent: { type: 'user', content: '/subtask-fork ping' },
    };
    const deps = makeDeps([command]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const readSessionCommandNames = vi.fn(async () => ['subtask-fork']);
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      readSessionCommandNames,
    } as never);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    expect(readSessionCommandNames).toHaveBeenCalledOnce();
    // 命令仍在开头，重放照旧交那份 payload，不另加 [客户端说明]。
    expect(deps.replayUserMessage.mock.calls[0]?.[2]).toEqual({ type: 'user', content: '/subtask-fork ping' });
    // Review (Codex P1): 重建后的 Claude 新运行时可能还没初始化完，清单再读一次会拿到
    // undefined —— 那就会重新前置交接段把命令顶开。旧会话已经确认过的清单必须传下去。
    expect(deps.replayUserMessage.mock.calls[0]?.[3]).toEqual(
      expect.objectContaining({ sessionCommandNames: ['subtask-fork'] }),
    );
  });

  // Review (Codex P2): 重放侧的命令豁免同样只给用户本人的输入。插件 / 任务 / 调度的
  // `/name` 不是用户点的，重放要照常补来源说明（留在普通文本里），否则插件能借重放
  // 调起 `explicit-only` 的 Skill。
  it('keeps a source-authored catalog command literal during replay', async () => {
    const command = msg('user', '/subtask-fork ping', 'u1');
    command.agentMeta = {
      sourcePlugin: { pluginId: 'p-1', name: 'Reviewer' },
      agentFacingWireContent: { type: 'user', content: '/subtask-fork ping' },
    };
    const deps = makeDeps([command]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      readSessionCommandNames: async () => ['subtask-fork'],
    } as never);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    const replayed = JSON.stringify(deps.replayUserMessage.mock.calls[0]?.[2]);
    expect(replayed).toContain('[消息来源]');
    expect(replayed).toContain('/subtask-fork ping');
  });

  // Review (Codex P2): 命令消息也可能带着一份会话引用（`SESSION_REFERENCE_DATA_V1` 块）。
  // 按信封重装只剩一行正文，引用就丢了；重放必须交回派发时那份 payload。
  it('replays a catalog command with its session reference block intact', async () => {
    const command = msg('user', '/subtask-fork ping', 'u1');
    command.agentMeta = {
      agentFacingWireContent: {
        type: 'user',
        content: [
          { type: 'text', text: '/subtask-fork ping' },
          { type: 'text', text: 'SESSION_REFERENCE_DATA_V1\njson_utf16_length=2\n{}\nEND_SESSION_REFERENCE_DATA_V1' },
        ],
      },
    };
    const deps = makeDeps([command]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      readSessionCommandNames: async () => ['subtask-fork'],
    } as never);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    expect(JSON.stringify(deps.replayUserMessage.mock.calls[0]?.[2])).toContain('SESSION_REFERENCE_DATA_V1');
  });

  // Review (Codex P1): 真实落库的原始输入是 `stringifyUserContent` 的
  // `{text, images, files, …}` 信封（agentHandoffHistory 解析后就是这个形状），
  // 不是裸字符串。判定若只认字符串 / wire 对象，这个形状取不到正文 → 照旧前置说明。
  it('replays a catalog command whose persisted content is an envelope', async () => {
    const command = msg('user', '/subtask-fork ping', 'u1');
    command.content = { text: '/subtask-fork ping', images: [], files: [] };
    command.agentMeta = { sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' } };
    const deps = makeDeps([command]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const readSessionCommandNames = vi.fn(async () => ['subtask-fork']);
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      readSessionCommandNames,
    } as never);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    expect(readSessionCommandNames).toHaveBeenCalledOnce();
    // 交回去的是原始输入（不带说明），不是加了 [客户端说明] 的那一份。
    expect(deps.replayUserMessage.mock.calls[0]?.[2]).toBe('/subtask-fork ping');
  });

  it('still notes a non-command replay and skips the roster read', async () => {
    const source = msg('user', '继续', 'u1');
    source.agentMeta = { sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' } };
    const deps = makeDeps([source]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const readSessionCommandNames = vi.fn(async () => ['subtask-fork']);
    deps.getLiveSession.mockReturnValue({
      isTurnRunning: () => false,
      readSessionCommandNames,
    } as never);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).resolves.toBe(true);
    expect(readSessionCommandNames).not.toHaveBeenCalled();
    expect(JSON.stringify(deps.replayUserMessage.mock.calls[0]?.[2])).toContain('[客户端说明]');
  });

  it('recovers the input identity outside a tool-heavy history window', async () => {
    const deps = makeDeps([
      { ...msg('tool_result', 'Saved revision 42', 'r1'), toolUseId: 't1' },
    ]);
    deps.findLatestUser.mockResolvedValue(msg('user', 'Save once then verify', 'u1'));
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Save once then verify'),
      expect.objectContaining({ sourceUserClientId: 'u1' }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ sourceUserClientId: 'u1' }));
  });

  it.each(['claimed', 'plan', 'close', 'commit', 'dispatch'] as const)(
    'cancels image recovery during %s without advancing the old request', async (phase) => {
      const deps = makeDeps([msg('user', 'old request', 'u1')]);
      deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
      const cancelAt = (point: string) => {
        if (phase === point) rollover.cancelRecovery('s1');
      };
      const rollover = createContextOverflowRollover({
        ...deps,
        findLatestRebuildMeta: async () => { cancelAt('plan'); return null; },
        closeSession: async () => { await deps.closeSession(); cancelAt('close'); },
        commitRebuild: async (...args) => {
          expect(args[3]?.aborted).toBe(false);
          await deps.commitRebuild();
          cancelAt('commit');
        },
        replayUserMessage: async (...args) => {
          await deps.replayUserMessage(...args);
          cancelAt('dispatch');
          expect(args[3]?.signal?.aborted).toBe(true);
          throw new Error('dispatch cancelled');
        },
      });
      rollover.claim('s1');
      cancelAt('claimed');
      await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(['claimed', 'plan'].includes(phase) ? 0 : 1);
      expect(deps.commitRebuild).toHaveBeenCalledTimes(['commit', 'dispatch'].includes(phase) ? 1 : 0);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(phase === 'dispatch' ? 1 : 0);
      expect(deps.onRebuilt).not.toHaveBeenCalled();
      expect(rollover.claim('s1')).toBe('claimed');
    },
  );

  it('honors the coordinator cancellation signal while closing the old runtime', async () => {
    const deps = makeDeps([msg('user', 'old request', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const cancellation = new AbortController();
    const rollover = createContextOverflowRollover({
      ...deps, getRecoveryAbortSignal: () => cancellation.signal,
      closeSession: async () => { cancellation.abort(); },
    });
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['slack-hook', 'telegram', undefined, 'bound', 'detached-active'])(
    'leaves oversized recovery to its external owner: %s', async (origin) => {
      const deps = makeDeps([msg('user', 'old desktop request', 'u1')]);
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()), agentKind: 'codex',
        source: origin === 'bound' || origin === 'detached-active' ? 'desktop' : origin,
      });
      let externalTurnActive = origin === 'bound' || origin === 'detached-active';
      const rollover = createContextOverflowRollover({
        ...deps, hasExternalRecoveryOwner: () => externalTurnActive,
      });
      rollover.claim('s1');
      const recovery = rollover.tryRecover('s1', { reason: 'codex_history_oversized' });
      externalTurnActive = false;
      await expect(recovery).resolves.toBe(false);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
    },
  );

  it.each([{ origin: { kind: 'scheduler' } }, { origin: { kind: 'orca' } }, { hookSource: 'im' }])(
    'does not rebuild or continue an externally authored input: %j', async (agentMeta) => {
      const deps = makeDeps([{ ...msg('user', 'external task', 'u1'), agentMeta }]);
      deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

  it.each(['plan', 'close', 'commit'] as const)('stops when an external owner takes over during %s', async (phase) => {
    const deps = makeDeps([msg('user', 'finish editing', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    let external = false;
    const rollover = createContextOverflowRollover({
      ...deps,
      hasExternalRecoveryOwner: () => external,
      findLatestRebuildMeta: async () => { if (phase === 'plan') external = true; return null; },
      closeSession: async () => { await deps.closeSession(); if (phase === 'close') external = true; },
      commitRebuild: async () => { await deps.commitRebuild(); if (phase === 'commit') external = true; },
    });
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.closeSession).toHaveBeenCalledTimes(phase === 'plan' ? 0 : 1);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(phase === 'commit' ? 1 : 0);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['commit', 'dispatch'] as const)('surfaces a %s failure without retrying automatically', async (phase) => {
    const deps = makeDeps([msg('user', 'finish editing', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    if (phase === 'commit') deps.commitRebuild.mockRejectedValue(new Error('owner changed before commit'));
    else deps.replayUserMessage.mockResolvedValue({ accepted: false });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.onRebuilt).not.toHaveBeenCalled();
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
    expect(deps.replayUserMessage).toHaveBeenCalledTimes(phase === 'commit' ? 0 : 1);
  });

  it('does not rebuild a running turn', async () => {
    const deps = makeDeps([msg('user', 'continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it.each(['healthy', 'oversized', 'unknown'] as const)('rechecks a persisted image error against the current thread: %s', async (health) => {
    const deps = makeDeps([
      msg('user', 'old request', 'u1'),
      msg('error', { reason: 'codex_history_oversized' }, 'e1'),
    ]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex', sdkSessionId: 'current-thread' });
    const classifyCodexHistory = vi.fn(async () => health);
    const rollover = createContextOverflowRollover({ ...deps, classifyCodexHistory });
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(health !== 'healthy');
    expect(classifyCodexHistory).toHaveBeenCalledWith('current-thread');
    expect(deps.commitRebuild).toHaveBeenCalledTimes(health === 'healthy' ? 0 : 1);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('does not close or rebuild when the owner changes during history inspection', async () => {
    const deps = makeDeps([msg('user', 'old request', 'u1'), msg('error', { reason: 'codex_history_oversized' }, 'e1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const rollover = createContextOverflowRollover({
      ...deps, classifyCodexHistory: async () => { throw new Error('owner changed'); },
    });
    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow('owner changed');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

  it('rebuilds image history before an explicit send without sending an extra continuation', async () => {
    const deps = makeDeps([
      msg('user', 'Save then verify', 'u1'),
      { ...msg('tool_result', 'Saved revision 42', 'r1'), toolUseId: 't1' },
      msg('error', { reason: 'codex_history_oversized' }, 'e1'),
    ]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()), agentKind: 'codex' });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Saved revision 42'),
      expect.objectContaining({ sourceUserClientId: 'u1' }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });
});

describe('persistedUserContentToWireMessage', () => {
  it('replays the retained agent-facing payload without projecting it to display text', () => {
    const wirePayload = {
      type: 'user' as const,
      content: [
        { type: 'text', text: '原始引用语义' },
        { type: 'text', text: 'SESSION_REFERENCE_DATA_V1\nquoted context' },
      ],
    };
    expect(
      persistedUserContentToWireMessage({
        text: '显示给用户的正文',
        agentFacingWireContent: wirePayload,
      }),
    ).toEqual(wirePayload);
  });

  it('projects structured references for legacy persisted messages', () => {
    const href = 'cindy://project/%2Frepos%2Fcindy';
    const text = `请处理 ${href}`;
    expect(
      persistedUserContentToWireMessage({
        text,
        agentReferences: [
          {
            kind: 'project',
            start: text.indexOf(href),
            end: text.indexOf(href) + href.length,
            href,
            name: 'src',
            workingDir: '/repo/src',
          },
        ],
        images: [],
        files: [],
      }),
    ).toBe(
      '请处理 [Referenced project]\nName: "src"\nWorking directory: "/repos/cindy"\n[/Referenced project]',
    );
  });
});

describe('withReplaySourceNotes', () => {
  it('rebuilds the source notes from agentMeta so replayed plugin / shared-member / remote input keeps its attribution', () => {
    const plugin = withReplaySourceNotes('run the report', {
      sourcePlugin: { pluginId: 'ghost-gh', name: 'GitHub' },
    });
    expect(plugin).toEqual({
      type: 'user',
      content: expect.stringContaining('[消息来源] 本条由插件「GitHub」(plugin_id: ghost-gh) 发送'),
    });
    const member = withReplaySourceNotes({ type: 'user', content: [{ type: 'text', text: 'hi' }] }, {
      sharedTaskAuthor: { memberId: 'm-1', displayName: '张三' },
      sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' },
    });
    const text = JSON.stringify(member);
    expect(text).toContain('本条由共享任务成员「张三」(member_id: m-1) 发送');
    expect(text).toContain('[客户端说明]');
    expect(text).toContain('phone-1');
  });

  it('leaves local input untouched and never hands a bare string back for re-parsing', () => {
    const wire = '{"a":1}';
    expect(withReplaySourceNotes(wire, {})).toBe(wire);
    expect(withReplaySourceNotes(wire, null)).toBe(wire);
    const withNote = withReplaySourceNotes(wire, { sourcePlugin: { pluginId: 'p' } });
    expect(typeof withNote).toBe('object');
  });

  it('rebuilds the live reply hint with the same session capability on replay', () => {
    const replayed = withReplaySourceNotes('reply body', {
      origin: { kind: 'session', senderSessionId: 'studio::source', senderSessionTitle: 'Source' },
    }, { agentKind: 'pi', supportsRemote: true });
    expect(JSON.stringify(replayed)).toContain('cindy_mcp_call_tool');
    expect(JSON.stringify(replayed)).toContain('studio::source');
  });

  it('adds no source note to hidden host instructions or auto-resume rows', () => {
    expect(
      withReplaySourceNotes('继续', { sourcePlugin: { pluginId: 'p' }, autoResume: true }),
    ).toBe('继续');
  });

  // Issue 11637 review (Codex P1): 溢出重放是第四条会前置说明的路径。命令被说明顶开后
  // CLI 只当普通文本，这一轮重放等于白跑。
  it('keeps a session command at the head of the replayed input', () => {
    const meta = { sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' } };
    const wire = '/subtask-fork ping';
    expect(withReplaySourceNotes(wire, meta, undefined, ['subtask-fork'])).toBe(wire);
    // 清单未知 / 清单外 / 非行首，都按旧行为加说明。
    expect(JSON.stringify(withReplaySourceNotes(wire, meta))).toContain('[客户端说明]');
    expect(JSON.stringify(withReplaySourceNotes(wire, meta, undefined, ['other']))).toContain('[客户端说明]');
    expect(JSON.stringify(withReplaySourceNotes('/compactness', meta, undefined, ['subtask-fork'])))
      .toContain('[客户端说明]');
  });

  // Review (Greptile P2): 带图片 / 文件的消息不是命令轮 —— 派发侧明确让它照旧加说明，
  // 重放侧若用「抽取纯文本」判定就会跳过说明，模型收到的上下文与首次发送不同。
  it('still notes a command-shaped replay that carries attachments', () => {
    const meta = { sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' } };
    const wire = {
      type: 'user' as const,
      content: [
        { type: 'text', text: '/subtask-fork ping' },
        { type: 'image', path: '/tmp/a.png' },
      ],
    };
    expect(JSON.stringify(withReplaySourceNotes(wire, meta, undefined, ['subtask-fork'])))
      .toContain('[客户端说明]');
    // mention 是元数据，命令仍在开头 —— 这一种仍不加说明。
    const withMention = {
      type: 'user' as const,
      content: [
        { type: 'text', text: '/subtask-fork @"docs/spec.md"' },
        { type: 'mention', path: 'docs/spec.md' },
      ],
    };
    expect(withReplaySourceNotes(withMention, meta, undefined, ['subtask-fork'])).toBe(withMention);
  });
});

it.each([undefined, { instanceId: 'i1', generation: 1 }])('keeps ordinary errors visible during recovery without starting a second claim: %j', identity => {
  const rollover = createContextOverflowRollover({} as never);
  expect(rollover.claim('s1', identity)).toBe('claimed');
  expect(rollover.claim('s1', identity, false)).toBe('idle');
  expect(rollover.claim('s1', identity)).toBe('in-flight');
});
