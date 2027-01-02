import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { PI_NATIVE_PROVIDER_ADAPTER_SOURCE } from '../../../../../../packages/maker-core/src/agents/pi/native-provider-adapter-source.js';
import { acceptedAttachmentReplay } from '../attachmentReplay.js';
import { registerLocalAgentVisibleRuntime } from '../../local-agent/visibleSessions.js';
import { contextRecoveryRebuilt, replayContextRecoveryWithPorts, type ReplayContextRecoveryPorts } from '../contextRecoveryAssembly.js';
import { createWireNoteMemory } from '../wireNoteMemory.js';
import { normalizeUserMessage } from '../normalizeAttachments.desktop.js';
import { describe, expect, it, vi } from 'vitest';
import { CODEX_COMPACTION_MODEL_UNAVAILABLE_REASON, CODEX_HISTORY_OVERSIZED_REASON, CONTEXT_OVERFLOW_REASON, UNSUPPORTED_REQUEST_OPTION_REASON } from '@cindy/maker-core';

import {
  CODEX_HISTORY_CONTINUE_MESSAGE,
  canContinueContextRecovery,
  SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE,
  SharedMemoryScrubBlockedError,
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
  readPiRequestBodyRejectionError,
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

  it('never replays a user message that the engine reported from another client', () => {
    const reported = { ...msg('user', 'remote question', 'u2', 2), agentMeta: { engineReported: true } };
    const failure = msg('error', 'context overflow', 'e1', 3);
    expect(planContextOverflowRollover([reported, failure])).toEqual({ action: 'stop', reason: 'no-user' });
    expect(planContextOverflowRollover([msg('user', 'local question', 'u1', 1), reported, failure], null, true))
      .toMatchObject({ action: 'rebuild', sourceUserClientId: 'u1' });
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
      findLatestRebuildMeta: vi.fn<ContextOverflowRolloverDeps['findLatestRebuildMeta']>(async () => null),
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

  it.each([
    ['pi', true, false], ['cc', true, false], ['pi', false, false], ['pi', true, true],
  ] as const)('scopes file receipts on %s to complete (%s), local (remote=%s) replay', async (agentKind, complete, remote) => {
    const source: OverflowSourceMessage[] = [
      msg('user', '改好邀请函与海报，先不要发。', 'u1', 1),
      { ...msg('tool_use', { toolName: 'write', input: { path: 'invite.md' } }, 'c1', 2), toolUseId: 'a' },
      { ...msg('tool_result', 'busy', 'r1', 3), toolUseId: 'a', agentMeta: { toolResultIsError: true } },
      { ...msg('tool_use', { toolName: 'write', input: { path: 'poster.md' } }, 'c2', 4), toolUseId: 'b' },
      { ...msg('tool_result', 'done', 'r2', 5), toolUseId: 'b', agentMeta: { toolResultIsError: false } },
      msg('assistant', '正在核对。'.repeat(2400), 'a1', 6),
      msg('user', '接着做。', 'u2', 7),
    ];
    const deps = makeDeps(source, agentKind);
    const row = await deps.getSessionRow();
    const rollover = createContextOverflowRollover({
      ...deps,
      getSessionRow: async () => ({ ...row, agentDeviceId: remote ? 'other-device' : null }),
      listReplayMessages: async () => ({ messages: source, complete }),
      resolveHandoffWindow: async () => 5500,
    });
    await expect(rollover.tryRecover('s1', { reason: 'context-overflow' })).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1];
    if (complete && !remote) expect(handoff).toContain('Writes:\nERR invite.md\nOK poster.md');
    else expect(handoff).not.toContain('\nWrites:\n');
    expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);
    expect(deps.replayUserMessage.mock.calls[0]?.[1]).toBe('接着做。');
    expect(handoff).not.toContain('接着做。');
  });

  it.each(['cc', 'pi', 'acp', 'codex'])('limits invalid-image history recovery to Claude: %s', async agentKind => {
    const source: OverflowSourceMessage[] = [
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT keep this request' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ];
    const original = JSON.stringify(source);
    const deps = makeDeps(source, agentKind);
    expect(await createContextOverflowRollover(deps).prepareUnhealthySession('s', undefined, true)).toBe(agentKind === 'cc');
    if (agentKind === 'cc') {
      expect(deps.commitRebuild).toHaveBeenCalledWith('s', expect.stringContaining('FIRST_TEXT keep this request'),
        expect.objectContaining({ reason: 'native-session-recovery', expectedSdkSessionId: '/tmp/dead.jsonl' }), expect.any(AbortSignal));
      expect(deps.setPendingHandoff.mock.calls[0]?.[1]).toContain('[Image recovery]');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    } else {
      expect(deps.commitRebuild).not.toHaveBeenCalled();
    }
    expect(JSON.stringify(source)).toBe(original);
  });

  it('does not rebuild Claude invalid-image history for a background preparation', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    expect(await createContextOverflowRollover(deps).prepareUnhealthySession('s')).toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it.each([[3, 1, false], [4, 1, true], [3, 3, true]])('compares media errors with durable recovery metadata: %s / %s', async (createdAt, rowid, expected) => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: createdAt as number, rowid: rowid as number, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    deps.findLatestRebuildMeta.mockResolvedValue({ createdAt: 3, rowid: 2, reason: 'native-session-recovery' });
    expect(await createContextOverflowRollover(deps).prepareUnhealthySession('s', undefined, true)).toBe(expected);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(expected ? 1 : 0);
  });

  it('stops an unhealthy-session rebuild before closing or committing when the caller authority is lost', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    const assertCanCommit = vi.fn(() => { throw new Error('authority lost'); });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s', undefined, true, undefined, undefined, assertCanCommit))
      .rejects.toThrow('authority lost');
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('still sets pending handoff when the caller guard signal aborts while commitRebuild is writing', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    const callerAbort = new AbortController();
    const commitRebuild = vi.fn(async (
      _id: string,
      _handoff: string,
      _meta: unknown,
      _signal?: AbortSignal,
      beforeCommit?: () => void,
    ) => {
      beforeCommit?.();
      callerAbort.abort(new Error('caller cancelled during commit'));
    });
    const rebuilt = await createContextOverflowRollover({ ...deps, commitRebuild }).prepareUnhealthySession(
      's',
      undefined,
      true,
      undefined,
      undefined,
      { signal: callerAbort.signal },
    );
    expect(rebuilt).toBe(true);
    expect(commitRebuild).toHaveBeenCalledOnce();
    expect(deps.setPendingHandoff).toHaveBeenCalledOnce();
  });

  it('does not publish a media handoff if the recovery commit fails', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    deps.commitRebuild.mockRejectedValueOnce(new Error('commit rejected'));
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s', undefined, true)).rejects.toThrow('commit rejected');
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('cancels a media rebuild before commit and does not duplicate an in-flight preparation', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
    ], 'cc');
    const rollover = createContextOverflowRollover(deps);
    deps.closeSession.mockImplementationOnce(async () => {
      expect(await rollover.prepareUnhealthySession('s', undefined, true)).toBe(false);
      rollover.cancelRecovery('s');
    });
    await expect(rollover.prepareUnhealthySession('s', undefined, true)).rejects.toThrow();
    expect(deps.closeSession).toHaveBeenCalledOnce();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('retains the rejected original request and tool results while excluding the fresh outbound text', async () => {
    const deps = makeDeps([
      { clientId: 'first', role: 'user', createdAt: 1, content: 'FIRST_TEXT inspect the image then report' },
      { clientId: 'tool', role: 'tool_result', createdAt: 2, content: 'COMPLETED_SIDE_EFFECT receipt 123' },
      { clientId: 'err', role: 'error', createdAt: 3, content: 'API Error: 400 The image data you provided does not represent a valid image.' },
      { clientId: 'fresh', role: 'user', createdAt: 1, content: 'NEW_TEXT continue safely' },
    ], 'cc');
    expect(await createContextOverflowRollover(deps).prepareUnhealthySession('s', 'fresh')).toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1];
    expect(handoff).toContain('FIRST_TEXT');
    expect(handoff).toContain('COMPLETED_SIDE_EFFECT');
    expect(handoff).not.toContain('NEW_TEXT');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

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

  it.each(['hot', 'cold'] as const)('rebuilds a shared %s ACP task via clean DB handoff to strip prior private account memory briefing', async (mode) => {
    const deps = makeDeps([
      msg('user', 'Summarize the public API design', 'u1'),
      msg('assistant', 'Here is the API summary.', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'acp',
      sdkSessionId: 'acp-private-native-1',
      contextTokens: 500,
    });
    const liveRuntime = { isTurnRunning: () => false };
    const getRuntimeSession = vi.fn(() => (mode === 'hot' ? liveRuntime : undefined));
    const needsSharedAccountIndexRebuild = vi.fn(() => true);
    const rollover = createContextOverflowRollover({
      ...deps,
      getRuntimeSession,
      needsSharedAccountIndexRebuild,
    });
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(needsSharedAccountIndexRebuild).toHaveBeenCalledWith('s1', expect.objectContaining({ agentKind: 'acp', sdkSessionId: 'acp-private-native-1' }));
    if (mode === 'hot') {
      expect(deps.closeSession).toHaveBeenCalledWith('s1');
    } else {
      expect(deps.closeSession).not.toHaveBeenCalled();
    }
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('Here is the API summary.'),
      expect.objectContaining({ reason: 'native-session-recovery', sourceAgentKind: 'acp' }),
      expect.any(AbortSignal),
    );
    expect(deps.setPendingHandoff).toHaveBeenCalledTimes(1);
    expect(deps.setPendingHandoff.mock.calls[0][0]).toBe('s1');
    expect(deps.setPendingHandoff.mock.calls[0][1]).toContain('Here is the API summary.');
  });

  it('fails closed instead of replaying full history when shared memory scrub cannot locate a pending user turn', async () => {
    const deps = makeDeps([
      msg('user', 'Earlier turn', 'u1'),
      msg('assistant', 'Earlier reply', 'a1'),
      msg('user', 'Pending turn missing from replay', 'u-missing'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'acp',
      sdkSessionId: 'acp-private-native-1',
      contextTokens: 500,
    });
    const rollover = createContextOverflowRollover({
      ...deps,
      getRuntimeSession: () => undefined,
      needsSharedAccountIndexRebuild: () => true,
      listReplayMessages: async () => ({ complete: true, messages: [
        msg('user', 'Earlier turn', 'u1'),
        msg('assistant', 'Earlier reply', 'a1'),
        msg('user', 'Later message that must not be copied', 'u-later'),
      ] }),
    });
    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow(SharedMemoryScrubBlockedError);
    await expect(rollover.prepareUnhealthySession('s1')).rejects.toThrow(SHARED_MEMORY_SCRUB_BLOCKED_MESSAGE);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('fails closed when a shared ACP session cannot be inspected or is busy during scrub', async () => {
    const deps = makeDeps([
      msg('user', 'Summarize', 'u1'),
      msg('assistant', 'Done', 'a1'),
    ]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'acp',
      sdkSessionId: 'acp-private-native-1',
    });
    const noRuntimeLookup = createContextOverflowRollover({
      ...deps,
      needsSharedAccountIndexRebuild: () => true,
    });
    await expect(noRuntimeLookup.prepareUnhealthySession('s1')).rejects.toThrow(SharedMemoryScrubBlockedError);

    const busyRuntime = createContextOverflowRollover({
      ...deps,
      getRuntimeSession: () => ({ isTurnRunning: () => true }),
      needsSharedAccountIndexRebuild: () => true,
    });
    await expect(busyRuntime.prepareUnhealthySession('s1')).rejects.toThrow(SharedMemoryScrubBlockedError);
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
    expect(withOwn.listCompanionSessionIds).toHaveBeenCalledWith('s1');
    expect(handoff).toContain('== Recalling earlier history (use when needed) ==');
    expect(handoff).toContain('{"query":"<keywords>","limit":10,"session_ids":["s1","s-old","s-bg"]}');
    expect(handoff).not.toContain('could list only your newest');
    expect(handoff.length).toBeLessThanOrEqual(16_000);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), sdkSessionId: null, contextTokens: 0 });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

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

  it('rebuilds before the next companion input when Claude Code returns no assistant summary', async () => {
    const deps = makeDeps([
      msg('user', 'save the game', 'u1'),
      msg('assistant', 'Game saved', 'a1'),
      msg('error', { message: 'Error during compaction: no assistant message in summarization response' }, 'e1'),
    ], 'claude-code');
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical' });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1')).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(deps.setPendingHandoff.mock.calls[0]?.[1]).toContain('Game saved');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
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
      { ...msg('user', 'save the game and then test it', 'u1'), agentMeta: { sourceDevice: { deviceId: 'phone', platform: 'mobile' } } },
      { ...msg('tool_result', { fullText: 'Game saved successfully' }, 'r1'), toolUseId: 'write-1' },
    ]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical', agentKind: 'codex' });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.tryRecover('s1', { reason: 'codex_history_oversized' })).resolves.toBe(true);
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ continueFromHistory: true, sourceUserClientId: 'u1' }));
    expect(deps.setPendingHandoff.mock.calls[0]![1]).toContain('Game saved successfully');
    expect(deps.onRebuilt).toHaveBeenCalledExactlyOnceWith('s1');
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

  it('keeps a first account selection out of empty task history', async () => {
    const deps = makeDeps([]);
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), sdkSessionId: null, contextTokens: 0 });
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', 'retain-route', vi.fn());
    const rollover = createContextOverflowRollover({ ...deps, needsNativeSessionHandoff: async () => true });
    expect(await rollover.prepareUnhealthySession('s1')).toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it.each([
    { history: 'only startup errors', complete: true, clear: true },
    { history: 'an older assistant reply', complete: true, clear: false },
    { history: 'truncated errors', complete: false, clear: false },
  ])('handles $history before a Codex account handoff', async ({ history, complete, clear }) => {
    const errors = [msg('error', { message: 'Startup failed' }, 'e1')];
    const deps = makeDeps(errors, 'codex');
    const clearNativeSession = vi.fn(async () => undefined);
    const messages = history === 'an older assistant reply'
      ? [msg('assistant', 'Earlier reply', 'a1'), ...errors] : errors;
    const rollover = createContextOverflowRollover({
      ...deps,
      clearNativeSession,
      needsNativeSessionHandoff: async () => true,
      listReplayMessages: async () => ({ messages, complete }),
    });

    expect(await rollover.prepareUnhealthySession('s1')).toBe(true);
    expect(clearNativeSession).toHaveBeenCalledTimes(clear ? 1 : 0);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(clear ? 0 : 1);
    expect(deps.setPendingHandoff).toHaveBeenCalledTimes(clear ? 0 : 1);
  });

  it('clears an unused bootstrapped native session during retain-route recovery and prepareUnhealthySession without writing a rebuild card', async () => {
    const deps = makeDeps([], 'codex');
    const clearNativeSession = vi.fn(async () => undefined);
    deps.getSessionRow.mockResolvedValue({
      ...await deps.getSessionRow(),
      sdkSessionId: 'bootstrapped-thread',
      contextTokens: 0,
      clearedAt: null,
    });
    const rollover = createContextOverflowRollover({
      ...deps,
      clearNativeSession,
      needsNativeSessionHandoff: async () => true,
    });

    await rollover.prepareNativeSessionRecovery('s1', 'retain-route', vi.fn());
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(clearNativeSession).toHaveBeenCalledWith('s1', null, 'bootstrapped-thread', expect.any(AbortSignal));
    expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();

    deps.closeSession.mockClear();
    clearNativeSession.mockClear();
    deps.onRebuilt.mockClear();
    expect(await rollover.prepareUnhealthySession('s1')).toBe(true);
    expect(deps.closeSession).toHaveBeenCalledWith('s1');
    expect(clearNativeSession).toHaveBeenCalledWith('s1', null, 'bootstrapped-thread', expect.any(AbortSignal));
    expect(deps.onRebuilt).toHaveBeenCalledWith('s1');
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
  });

  it('skips onRebuilt when retain-route unused native session clear is aborted mid-flight', async () => {
    const deps = makeDeps([], 'codex');
    deps.getSessionRow.mockResolvedValue({
      ...await deps.getSessionRow(),
      sdkSessionId: 'bootstrapped-thread',
      contextTokens: 0,
      clearedAt: null,
    });
    let recovery!: ReturnType<typeof createContextOverflowRollover>;
    const clearNativeSession = vi.fn(async () => {
      recovery.cancelRecovery('s1');
    });
    recovery = createContextOverflowRollover({ ...deps, clearNativeSession });
    await expect(recovery.prepareNativeSessionRecovery('s1', 'retain-route', vi.fn())).rejects.toThrow();
    expect(clearNativeSession).toHaveBeenCalledOnce();
    expect(deps.onRebuilt).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
  });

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

  it.each(['match', 'changed', 'empty', 'pending', 'other-owner'] as const)(
    'checks the missing plugin session before committing retained history: %s', async mode => {
      const source = mode === 'empty' ? [] : [
        msg('user', 'original request', 'first'), msg('assistant', 'retained receipt', 'reply'),
        msg('user', 'pending input', 'pending'),
      ];
      const deps = makeDeps(source, 'acp');
      deps.getLiveSession.mockReturnValue(undefined);
      const recovery = createContextOverflowRollover({
        ...deps,
        hasPendingUnconsumedHandoff: async () => mode === 'pending',
        hasExternalRecoveryOwner: () => mode === 'other-owner',
      });
      const onHandoff = vi.fn();
      const sdkSessionId = mode === 'changed' ? 'stale' : '/tmp/dead.jsonl';
      const attempt = recovery.prepareNativeSessionRecovery('s1', 'retain-route', vi.fn(), undefined, {
        userClientId: 'pending', onHandoff, missingAcp: { sdkSessionId, providerId: 'xai' },
      });
      if (mode !== 'match') {
        await expect(attempt).rejects.toThrow();
        expect(deps.commitRebuild).not.toHaveBeenCalled();
        return;
      }
      await attempt;
      expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('retained receipt'),
        expect.objectContaining({ expectedSdkSessionId: sdkSessionId }), expect.any(AbortSignal));
      expect(onHandoff.mock.calls[0]?.[1]).not.toContain('pending input');
      expect(onHandoff.mock.calls[0]?.[1]).toContain('retained receipt');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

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

  it('commits the same account retry and full history that it hands to the running session', async () => {
    const deps = makeDeps([msg('user', 'earlier goal', 'prior', 1),
      msg('user', 'failed head', 'first', 2), msg('user', 'failed follower', 'second', 3)]);
    await createContextOverflowRollover(deps).prepareNativeSessionRecovery('s1', 'retain-route', vi.fn(),
      undefined, { accountSelection: true, replay: { retryClientId: 'attempt', sourceClientIds: ['first', 'second'] } });
    const [, full, , replay] = deps.setPendingHandoff.mock.calls[0]!;
    expect(full).toContain('failed follower');
    expect(replay).toEqual({ userClientId: 'attempt', text: expect.stringContaining('earlier goal') });
    expect(replay.text).not.toContain('failed');
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', full,
      expect.objectContaining({ accountReplay: replay }), expect.any(AbortSignal));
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
    const closeAt = deps.closeSession.mock.invocationCallOrder[0]!;
    const commitAt = deps.commitRebuild.mock.invocationCallOrder[0]!;
    expect(assertCurrent.mock.invocationCallOrder.some(at => closeAt < at && at < commitAt)).toBe(true);
  });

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

  it('rebuilds a cold local Pi task from persisted history when the previous custom connection is missing', async () => {
    const deps = makeDeps([msg('user', 'Keep the context and continue on the healthy connection', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      contextTokens: 190_000,
      contextWindow: 200_000,
      model: 'same-model',
      providerId: 'local-deleted0000000000000000000001',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);

    const onConfirmationRequired = vi.fn();
    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 128_000,
        verifiedHandoffWindow: 128_000,
        recheckTargetPressure: true,
        allowPersistedColdPiHandoff: true,
        onConfirmationRequired,
      }),
    ).resolves.toBe('confirmation-required');
    expect(onConfirmationRequired).toHaveBeenCalledWith(190_000);
    expect(deps.rehydrateColdPiRuntimeForWindowVerification).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();

    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 128_000,
        verifiedHandoffWindow: 128_000,
        recheckTargetPressure: true,
        confirmedTargetPressure: true,
        allowPersistedColdPiHandoff: true,
      }),
    ).resolves.toBe('rebuilt');
    expect(deps.rehydrateColdPiRuntimeForWindowVerification).not.toHaveBeenCalled();
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('Keep the context and continue on the healthy connection'),
      expect.objectContaining({
        reason: 'model-window-switch',
        sourceProviderId: 'local-deleted0000000000000000000001',
      }),
    );
    expect(deps.setPendingHandoff).toHaveBeenCalledOnce();
  });

  it('rebuilds a cold local Pi task with zero persisted usage when forced for a missing connection and keeps remote Pi fail-closed', async () => {
    const deps = makeDeps([msg('user', 'First turn before provider deletion', 'u1')]);
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      contextTokens: 0,
      contextWindow: 200_000,
      model: 'same-model',
      providerId: 'local-deleted0000000000000000000001',
    });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);

    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 128_000,
        verifiedHandoffWindow: 128_000,
        recheckTargetPressure: true,
        confirmedTargetPressure: true,
        allowPersistedColdPiHandoff: true,
        forceRebuildWhenUsageUnknown: true,
      }),
    ).resolves.toBe('rebuilt');
    expect(deps.rehydrateColdPiRuntimeForWindowVerification).not.toHaveBeenCalled();
    expect(deps.commitRebuild).toHaveBeenCalledWith(
      's1',
      expect.stringContaining('First turn before provider deletion'),
      expect.objectContaining({ reason: 'model-window-switch' }),
    );

    deps.commitRebuild.mockClear();
    deps.getSessionRow.mockResolvedValue({
      ...(await deps.getSessionRow()),
      agentKind: 'pi',
      remoteHostId: 'ssh-1',
      contextTokens: 190_000,
      contextWindow: 200_000,
      model: 'same-model',
      providerId: 'local-deleted0000000000000000000001',
    });
    await expect(
      rollover.prepareModelWindowSwitch('s1', {
        contextWindow: 128_000,
        recheckTargetPressure: true,
        confirmedTargetPressure: true,
        allowPersistedColdPiHandoff: true,
      }),
    ).resolves.toBe('remote-unsupported');
    expect(deps.commitRebuild).not.toHaveBeenCalled();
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

  it.each([null, 'fresh-native-id'])('rebudgets a fresh Codex handoff with native id %s', async sdkSessionId => {
    const deps = makeDeps([msg('user', 'Keep the migration plan and continue', 'u1')]);
    deps.getSessionRow.mockResolvedValue({ ...(await deps.getSessionRow()),
      agentKind: 'codex', sdkSessionId, contextWindow: 1_000_000, contextTokens: 0 });
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareModelWindowSwitch('s1', {
      contextWindow: 272_000, verifiedHandoffWindow: 272_000, rebuildFreshSwitchHandoff: true,
    })).resolves.toBe('rebuilt');
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1',
      expect.stringContaining('Keep the migration plan and continue'),
      expect.objectContaining({ reason: 'model-window-switch' }));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1',
      expect.stringContaining('Keep the migration plan and continue'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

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

  it('requires a non-smaller window when neither persisted nor live usage measures retained history', async () => {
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
    ).resolves.toBe('unknown-context');
    await expect(
      rollover.prepareModelWindowSwitch('s1', { contextWindow: 500_000 }),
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

  it.each(['pi', 'cc', 'codex'] as const)(
    'rebuilds a local zero-usage %s session via handoff when confirmed for a missing custom connection, while keeping unconfirmed and remote fail-closed',
    async (agentKind) => {
      const deps = makeDeps([msg('user', 'Preserve my work', 'u1')]);
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()),
        agentKind,
        contextTokens: 0,
        contextWindow: 500_000,
        model: 'old-custom-model',
        providerId: 'deleted-conn',
      });
      deps.getLiveSession.mockReturnValue(undefined);
      const rollover = createContextOverflowRollover(deps);

      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 200_000,
          recheckTargetPressure: true,
          confirmedTargetPressure: false,
          allowPersistedColdPiHandoff: agentKind === 'pi',
          forceRebuildWhenUsageUnknown: true,
        }),
      ).resolves.toBe(agentKind === 'codex' ? 'not-needed' : 'unknown-context');
      expect(deps.commitRebuild).not.toHaveBeenCalled();

      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 200_000,
          recheckTargetPressure: true,
          confirmedTargetPressure: true,
          allowPersistedColdPiHandoff: agentKind === 'pi',
          forceRebuildWhenUsageUnknown: true,
        }),
      ).resolves.toBe('rebuilt');
      expect(deps.rehydrateColdPiRuntimeForWindowVerification).not.toHaveBeenCalled();
      expect(deps.commitRebuild).toHaveBeenCalledWith(
        's1',
        expect.stringContaining('Preserve my work'),
        expect.objectContaining({ reason: 'model-window-switch' }),
      );

      deps.commitRebuild.mockClear();
      deps.getSessionRow.mockResolvedValue({
        ...(await deps.getSessionRow()),
        agentKind,
        remoteHostId: 'ssh-remote',
        contextTokens: 0,
        contextWindow: 500_000,
      });
      await expect(
        rollover.prepareModelWindowSwitch('s1', {
          contextWindow: 200_000,
          recheckTargetPressure: true,
          confirmedTargetPressure: true,
          allowPersistedColdPiHandoff: agentKind === 'pi',
          forceRebuildWhenUsageUnknown: true,
        }),
      ).resolves.toBe(agentKind === 'codex' ? 'not-needed' : 'unknown-context');
      expect(deps.commitRebuild).not.toHaveBeenCalled();
    },
  );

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

  it.each(['phone', 'local', 'rejected'] as const)('remembers only accepted device notes on overflow replay: %s', async phase => {
    const source = msg('user', 'retry', 'u2', 2);
    if (phase !== 'local') source.agentMeta = { sourceDevice: { deviceId: 'phone-1', platform: 'mobile' } };
    const deps = makeDeps([msg('user', 'earlier', 'u1', 1), source]);
    const memory = createWireNoteMemory();
    const onRebuilt: NonNullable<ContextOverflowRolloverDeps['onRebuilt']> = (id, origin) =>
      contextRecoveryRebuilt({ getCoordinator: () => null, resetWireNotes: memory.reset }, id, origin);
    deps.onRebuilt.mockImplementation(onRebuilt);
    deps.replayUserMessage.mockResolvedValueOnce({ accepted: phase !== 'rejected' });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    expect(await rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).toBe(phase !== 'rejected');
    if (phase === 'rejected') expect(deps.onRebuilt).not.toHaveBeenCalled();
    if (phase === 'phone') expect(JSON.stringify(deps.replayUserMessage.mock.calls[0][2])).toContain('phone-1');
    const back = memory.plan('s1', {}, { confirmedLocal: true });
    if (phase === 'phone') expect(back.notes['client-environment']).toContain('切回本机');
    else expect(back.notes).toEqual({});
    back.commit();
    expect(memory.plan('s1', {}, { confirmedLocal: true }).notes).toEqual({});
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

  it.each([[11, true], [10, false], [9, false]] as const)(
    'checks the full replay boundary for a same-millisecond source with rowid %i', async (rowid, allowed) => {
      const messages = [{ ...msg('user', 'Retained request.', 'receipt'), createdAt: 20, rowid }];
      const deps = makeDeps(messages);
      const rollover = createContextOverflowRollover({ ...deps, listReplayMessages: async () => ({
        messages, complete: false, overflowCursor: { createdAt: 20, rowid: 10 },
      }) });
      expect(rollover.claim('s1')).toBe('claimed');
      expect(await rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' })).toBe(allowed);
      expect(deps.commitRebuild).toHaveBeenCalledTimes(allowed ? 1 : 0);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(allowed ? 1 : 0);
    },
  );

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

  const mediaFailure = 'ACP session/prompt failed (-32603): resolving message[340] media: mediaresolve: request inline media budget exceeded: request media exceeds limit 25165824';
  const unreadable = 'ACP session/prompt failed (-32603): INVALID_ARGUMENT (code 400): Unable to process input: the file or media data is empty, corrupted, or malformed.';

  it.each([
    { cold: false, failure: mediaFailure },
    { cold: true, failure: mediaFailure },
    { cold: false, failure: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: Error0, Message: Request inline media budget exceeded: local model proxy request body exceeds maximum allowed size, Status, Details[]' },
    { cold: true, failure: 'ACP session/prompt failed (-32603): agent executor error: generating and executing: Error0, Message: Request inline media budget exceeded: local model proxy request body exceeds maximum allowed size, Status, Details[]' },
  ])('continues an ACP inline media failure with text and completed work, never replaying images (%o)', async ({ cold, failure }) => {
    const source = [
      msg('user', 'Check both pages', 'first'),
      msg('assistant', 'Page one is complete', 'progress'),
      msg('tool_result', { output: [{ type: 'image', data: 'previous-image-bytes' }] }, 'tool'),
      msg('user', { text: 'Finish page two', images: [{ url: 'data:image/jpeg;base64,last-image-bytes' }], files: [] }, 'last'),
      msg('error', JSON.stringify({ message: failure, reason: 'acp-request-failed' }), 'failure'),
    ];
    const deps = makeDeps(source, 'acp');
    deps.getLiveSession.mockReturnValue(cold ? undefined : { isTurnRunning: () => false });
    const rollover = createContextOverflowRollover({ ...deps, getRuntimeSession: deps.getLiveSession });
    expect(await rollover.prepareUnhealthySession('s1')).toBe(false);
    expect(await rollover.prepareUnhealthySession('s1', 'ordinary')).toBe(false);
    expect(await rollover.prepareUnhealthySession('s1', 'ordinary', true, undefined, 'follow-up')).toBe(false);
    expect(await rollover.prepareUnhealthySession('s1', undefined, true, undefined, { retryUserClientId: 'last' })).toBe(false);
    expect(await rollover.prepareUnhealthySession('s1', undefined, false, undefined, 'continue')).toBe(true);
    expect(deps.closeSession).toHaveBeenCalledTimes(cold ? 0 : 1);
    expect(deps.commitRebuild).toHaveBeenCalledExactlyOnceWith('s1', expect.any(String), expect.objectContaining({
      reason: 'native-session-recovery', sourceUserClientId: 'last', sourceAgentKind: 'acp',
      expectedSdkSessionId: '/tmp/dead.jsonl', expectedClearedAt: null,
    }), expect.any(AbortSignal));
    const text = deps.setPendingHandoff.mock.calls[0][1] as string;
    expect(text).toContain('Check both pages');
    expect(text).toContain('Page one is complete');
    expect(text).toContain('Finish page two');
    expect(text).not.toMatch(/image-bytes|base64|mediaresolve/);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['answered', 'newer input', 'external', 'remote', 'busy', 'quota', 'diagnostic', 'other engine', 'other error', 'stale'] as const)(
    'does not reset unrelated history on an inline media continuation (%s)', async scenario => {
      const source = [
        msg('user', 'Finish the document', 'u1'),
        msg('error', {
          message: scenario === 'other error' ? 'ACP session/prompt failed (-32603): budget exceeded' : mediaFailure,
          reason: scenario === 'quota' ? 'acp-usage-limit' : undefined,
          diagnosticOnly: scenario === 'diagnostic',
        }, 'e1'),
      ];
      if (scenario === 'answered') source.push(msg('assistant', 'Already done', 'a2'));
      if (scenario === 'newer input') source.push(msg('user', 'Different question', 'u2'));
      const deps = makeDeps(source, scenario === 'other engine' ? 'cc' : 'acp');
      if (scenario === 'external') deps.hasExternalRecoveryOwner.mockReturnValue(true);
      if (scenario === 'busy') deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
      const rollover = createContextOverflowRollover({
        ...deps,
        getRuntimeSession: deps.getLiveSession,
        getSessionRow: async () => ({ ...await deps.getSessionRow(), agentDeviceId: scenario === 'remote' ? 'peer' : null }),
        listReplayMessages: async () => scenario === 'stale' ? [...source, msg('assistant', 'Done', 'a2')] : source,
      });
      expect(await rollover.prepareUnhealthySession('s1', undefined, false, undefined, 'continue')).toBe(false);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
    },
  );

  it.each([{ message: unreadable }, { reason: 'acp-request-failed', unreadableMedia: true, errorStatus: 400 }])(
    'recovers a terminal ACP media rejection only on an explicit desktop action (%o)', async error => {
      const source = [msg('user', 'Finish report', 'u1'), msg('error', JSON.stringify(error), 'failure')];
      const deps = makeDeps(source, 'acp');
      deps.getLiveSession.mockReturnValue(undefined);
      const rollover = createContextOverflowRollover({ ...deps, getRuntimeSession: deps.getLiveSession });
      expect(await rollover.prepareUnhealthySession('s1')).toBe(false);
      expect(await rollover.prepareUnhealthySession('s1', 'unmarked', true)).toBe(false);
      expect(await rollover.prepareUnhealthySession('s1', undefined, false, undefined, 'continue')).toBe(true);
      expect(deps.commitRebuild).toHaveBeenCalledOnce();
      expect(deps.setPendingHandoff).toHaveBeenCalledExactlyOnceWith('s1', expect.stringContaining('Finish report'), 3);
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

  it.each(['answered', 'diagnostic', 'nonterminal', 'quota', 'quoted', 'provider changed', 'stale retry', 'stale native id',
    'already rebuilt', 'handoff started', 'runtime replaced', 'became busy', 'background task', 'remote', 'SSH', 'bot', 'replay changed'] as const)(
    'keeps native history when unreadable media recovery is ineligible (%s)', async scenario => {
      const source = [
        msg('user', 'Finish report', 'u1'),
        { ...msg('error', {
          reason: 'acp-request-failed', message: scenario === 'quoted' ? `User quoted: "${unreadable}"` : unreadable,
          diagnosticOnly: scenario === 'diagnostic', isTerminal: scenario !== 'nonterminal',
          errorStatus: scenario === 'quota' ? 429 : 400,
          providerId: scenario === 'provider changed' ? 'prior-provider' : undefined,
        }, 'rejected', 3), agentMeta: scenario === 'stale native id' ? { sdkSessionId: 'prior' } : null },
      ];
      if (scenario === 'answered') source.push(msg('assistant', 'Done', 'newer'));
      const deps = makeDeps(source, 'acp');
      if (scenario === 'already rebuilt') deps.findLatestRebuildMeta.mockResolvedValue({ createdAt: 3, rowid: 1 });
      let busy = false;
      const runtime = { isTurnRunning: () => busy, listBackgroundTasks: () => scenario === 'background task' ? [{}] : [] };
      deps.getLiveSession.mockReturnValue(runtime);
      const rollover = createContextOverflowRollover({
        ...deps,
        getRuntimeSession: deps.getLiveSession,
        getSessionRow: async () => ({
          ...await deps.getSessionRow(), source: scenario === 'bot' ? 'bot' : 'desktop',
          agentDeviceId: scenario === 'remote' ? 'device' : null, remoteHostId: scenario === 'SSH' ? 'host' : null,
        }),
        listReplayMessages: async () => {
          if (scenario === 'runtime replaced') deps.getLiveSession.mockReturnValue({ isTurnRunning: () => false });
          if (scenario === 'handoff started') deps.hasExternalRecoveryOwner.mockReturnValue(true);
          busy = scenario === 'became busy';
          return scenario === 'replay changed' ? [...source, msg('error', { message: unreadable }, 'later')] : source;
        },
      });
      expect(await rollover.prepareUnhealthySession('s1', undefined, true, undefined, {
        retryUserClientId: scenario === 'stale retry' ? 'different' : 'u1',
      })).toBe(false);
      expect(deps.closeSession).not.toHaveBeenCalled();
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.setPendingHandoff).not.toHaveBeenCalled();
    },
  );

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

  it.each([
    { reason: 'acp-request-failed', message: 'prompt is too long' },
    { reason: CONTEXT_OVERFLOW_REASON, message: 'The input token count exceeds the maximum number of tokens allowed (1024).' },
  ])('continues an overflowed plugin engine task in a fresh session on the same engine ($reason)', async error => {
    const { deps, engine, buildCreateOptsWithStderr, replayUserMessage } = pluginEngineOverflow();
    const runtime = { isTurnRunning: () => false, listBackgroundTasks: () => [] };
    const rollover = createContextOverflowRollover({ ...deps, replayUserMessage, getRuntimeSession: () => runtime });
    expect(rollover.claim('s1')).toBe('claimed');

    await expect(rollover.tryRecover('s1', error)).resolves.toBe(true);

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

  it.each(['external owner', 'already rebuilt'] as const)('does not replay a plugin input when recovery is blocked: %s', async mode => {
    const { deps, engine, replayUserMessage } = pluginEngineOverflow();
    const rollover = createContextOverflowRollover({
      ...deps, replayUserMessage,
      getRuntimeSession: () => ({ isTurnRunning: () => false }),
      hasExternalRecoveryOwner: () => mode === 'external owner',
      findLatestRebuildMeta: async () => mode === 'already rebuilt'
        ? { reason: 'context-overflow', sourceUserClientId: 'accepted' }
        : null,
    });
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: CONTEXT_OVERFLOW_REASON })).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(engine).not.toHaveBeenCalled();
  });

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

    it('leaves a Responses cache-options rejection to native recovery without persisting a legacy override', async () => {
      const deps = makePiDeps([msg('user', 'Reply OK', 'u1', 1)]);
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      const message = '400: {"error":{"param":"prompt_cache_options","message":"Unsupported parameter: prompt_cache_options"}}';
      expect(await rollover.tryRecover('s1', { ...receipt, message })).toBe(false);
      expect(deps.recordPiNativeCompatOverride).not.toHaveBeenCalled();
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
      expect(deps.onRebuilt).toHaveBeenCalledWith('s1', { replayedDeviceNote: expect.stringContaining('phone-1') });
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

      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i1', generation: 1 }),
      ).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(1);
      expect(deps.replayUserMessage).toHaveBeenCalledTimes(1);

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
      deps.readPiNativeCompatOverride.mockReturnValue({ supportsLongCacheRetention: false });
      const rollover = createContextOverflowRollover(deps);
      rollover.claim('s1');
      const failure = { ...receipt, reason: 'unsupported-request-option', message: rejection };

      await expect(
        rollover.tryRecover('s1', failure, { instanceId: 'i1', generation: 1 }),
      ).resolves.toBe(true);
      expect(deps.closeSession).toHaveBeenCalledTimes(1);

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

  it.each(['plain', 'persisted'])('keeps the Orca assignment once without replaying it (%s)', async format => {
    const content = format === 'persisted' ? JSON.stringify({ orcaSource: 'lead', content: '派给 worker' }) : '派给 worker';
    const deps = makeDeps([
      {
        ...msg('user', content, 'u-orca'),
        agentMeta: { origin: { kind: 'orca', senderLabel: 'Lead', displayText: '派给 worker' } },
      },
    ]);
    const rollover = createContextOverflowRollover({ ...deps, hasExternalRecoveryOwner: () => true });
    rollover.claim('s1');
    await expect(
      rollover.tryRecover('s1', { reason: 'context-overflow', message: 'prompt too long' }),
    ).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff.split('派给 worker')).toHaveLength(2);
    if (format === 'persisted') expect(handoff).toContain('来自 Orca Lead');
    expect(deps.setPendingHandoff).toHaveBeenCalledOnce();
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

  it.each([
    'HTTP 413 request_too_large: request body exceeds 16777216 bytes',
    '413 {"error":{"type":"request_too_large"}}',
    '413 length limit exceeded',
    '413 Upstream rejected this request as too large.',
    'Upstream rejected this request as too large.',
    'Request body too large',
    'Payload Too Large',
    'request body too large: 73166403 bytes exceeds proxy limit of 33554432 bytes',
  ])('keeps the failed request in a cold Pi handoff only for a fresh input after %s', async sdkError => {
    const deps = makeDeps([
      msg('user', 'Compare the remaining diagrams', 'failed'),
      msg('error', JSON.stringify({ sdkError }), 'e1'),
    ]);
    deps.getLiveSession.mockReturnValue(undefined);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    await expect(rollover.prepareUnhealthySession('s1', 'fresh')).resolves.toBe(true);
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('Compare the remaining diagrams'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('excludes the already persisted next input and ignores a rejection behind a rebuild boundary', async () => {
    const source = [
      msg('user', 'Compare diagrams', 'failed'),
      msg('error', { sdkError: '413 Payload Too Large' }, 'e1'),
      msg('user', 'Finish now', 'fresh'),
    ];
    const deps = makeDeps(source);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'fresh')).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1];
    expect(handoff).toContain('Compare diagrams');
    expect(handoff).not.toContain('Finish now');
    source.push(msg('context_rebuild', {}, 'rebuilt'));
    await expect(rollover.prepareUnhealthySession('s1', 'next')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

  const piItemLimitText = 'The parameter `input` specified in the request are not valid: Invalid input: Maximum of 1000 items allowed in input. Request id: req-synthetic-1';
  it.each([
    '400: ' + JSON.stringify({ code: 'InvalidParameter', message: piItemLimitText, param: '', type: 'BadRequest' }),
    piItemLimitText,
    '400 InvalidParameter: ' + piItemLimitText,
    'OpenAI API error (400): ' + JSON.stringify({ message: piItemLimitText }),
    'Azure OpenAI API error (400): ' + JSON.stringify({ message: piItemLimitText }),
    'API Error: 400 Invalid input: Maximum of 256 items allowed in input.',
    'API Error: 400 Invalid input: maximum of 32 items allowed in input.',
    JSON.stringify({ message: 'Gateway - ' + JSON.stringify({ error: { message: 'Invalid input: maximum of 91 items allowed in input.' } }) }),
  ])('hands off a Pi input item limit to the next fresh input once: %s', async sdkError => {
    const source = [
      msg('user', 'Continue the dense tool task', 'failed'),
      msg('error', { sdkError }, 'e1'),
      msg('user', 'Finish now', 'fresh'),
    ];
    const deps = makeDeps(source);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
    await expect(rollover.prepareUnhealthySession('s1', 'fresh')).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1];
    expect(handoff).toContain('Continue the dense tool task');
    expect(handoff).not.toContain('Finish now');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    source.push(msg('context_rebuild', {}, 'rebuilt'));
    await expect(rollover.prepareUnhealthySession('s1', 'next')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

  it('keeps finished tool work and attachment references after a Responses item limit without replaying it', async () => {
    const source = [
      msg('user', { text: 'Inspect the diagram', images: [{ url: 'cindy-media://synthetic/one.png', name: 'one.png' }] }, 'failed'),
      msg('tool_use', { id: 't1', name: 'bash', input: { command: 'touch SYNTHETIC_DONE' } }, 't1'),
      msg('tool_result', { tool_use_id: 't1', content: 'SYNTHETIC_RESULT' }, 'r1'),
      msg('error', { sdkError: 'OpenAI API error (400): ' + JSON.stringify({ message: piItemLimitText }) }, 'e1'),
      msg('user', 'Finish now', 'fresh'),
    ];
    const original = JSON.stringify(source);
    const deps = makeDeps(source);
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'fresh')).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1];
    for (const kept of ['touch SYNTHETIC_DONE', 'SYNTHETIC_RESULT', 'one.png']) expect(handoff).toContain(kept);
    expect(handoff).not.toContain('Finish now');
    expect(JSON.stringify(source)).toBe(original);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

  const providerLimit = (provider: string) => provider + ' API error (400): ' + JSON.stringify({ message: piItemLimitText });
  it.each([
    { providerId: 'xd', sdkError: providerLimit('cindy'), rebuilt: true },
    { providerId: 'cindy', sdkError: providerLimit('cindy'), rebuilt: true },
    { providerId: 'synthetic-gw', sdkError: providerLimit('synthetic-gw'), rebuilt: true },
    { providerId: 'xd', sdkError: 'cindy API error (400): 400 Invalid input: Maximum of 1000 items allowed in input.', rebuilt: true },
    { providerId: null, sdkError: providerLimit('cindy'), rebuilt: false },
    { providerId: 'synthetic-gw', sdkError: providerLimit('cindy'), rebuilt: false },
    { providerId: 'xd', sdkError: providerLimit('synthetic-gw'), rebuilt: false },
    { providerId: 'xd', sdkError: providerLimit('xd'), rebuilt: false },
    { providerId: 'xd', sdkError: providerLimit('Other'), rebuilt: false },
    { providerId: 'xd', sdkError: 'cindy API error (400): 400 Invalid input: expected string', rebuilt: false },
    { providerId: 'xd', sdkError: 'tool failed: ' + providerLimit('cindy'), rebuilt: false },
  ])('matches the item limit to the current Pi provider: $providerId $sdkError', async ({ providerId, sdkError, rebuilt }) => {
    const source = [
      msg('user', 'Inspect', 'failed'),
      msg('tool_use', { id: 't1', name: 'bash', input: { command: 'touch SYNTHETIC_DONE' } }, 't1'),
      msg('tool_result', { tool_use_id: 't1', content: 'SYNTHETIC_RESULT' }, 'r1'),
      msg('error', { sdkError }, 'e1'),
      msg('user', 'Finish now', 'fresh'),
    ];
    const deps = makeDeps(source);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, providerId: providerId as string });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    await expect(rollover.prepareUnhealthySession('s1', 'fresh')).resolves.toBe(rebuilt);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(rebuilt ? 1 : 0);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    if (!rebuilt) return expect(deps.closeSession).not.toHaveBeenCalled();
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1] as string;
    expect(handoff.split('SYNTHETIC_RESULT')).toHaveLength(2);
    expect(handoff).not.toContain('Finish now');
    source.push(msg('context_rebuild', {}, 'rebuilt'));
    await expect(rollover.prepareUnhealthySession('s1', 'fresh')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
  });

  async function nativeAdapterError(errorMessage: string): Promise<{ provider: string; errorMessage: string }> {
    const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
    let provider: { streamSimple(model: unknown, context: unknown, options: unknown): AsyncIterable<{ error: { provider: string; errorMessage: string } }> } | undefined;
    const sandbox: Record<string, any> = {
      process: { env: { CINDY_PI_NATIVE_PROVIDER_ADAPTERS: JSON.stringify([{ id: 'saved-go', name: 'Saved Go', provider: 'opencode-go' }]) } },
      CINDY_HOSTED: null, AbortController, AbortSignal,
      __loadPiAi: async (name: string) => name.endsWith('/compat')
        ? { getApiProvider: () => ({ streamSimple: async function* (model: { provider: string }) {
          yield { type: 'error', error: { provider: model.provider, errorMessage } };
        } }) }
        : { lazyStream: async function* (_model: unknown, load: () => Promise<AsyncIterable<unknown>>) { yield* await load(); } },
    };
    runInNewContext(ts.transpileModule(PI_NATIVE_PROVIDER_ADAPTER_SOURCE.replaceAll('import(', '__loadPiAi(')
      + '\n(globalThis as any).register = registerCindyNativeProviderAdapters;', {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
    }).outputText, sandbox);
    await sandbox.register({
      on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<void>) => handlers.set(name, handler),
      registerProvider: (value: typeof provider) => { provider = value; },
    });
    const model = { provider: 'saved-go', id: 'm', api: 'openai-responses' };
    await handlers.get('session_start')!({}, { modelRegistry: { getAll: () => [model] } });
    for await (const event of provider!.streamSimple(model, { messages: [] }, {})) return event.error;
    throw new Error('The adapter did not report the synthetic failure');
  }

  it.each([
    { providerId: 'saved-go', raw: providerLimit('opencode-go'), rebuilt: true },
    { providerId: 'saved-go', raw: 'opencode-go API error (400): 400 Invalid input: Maximum of 1000 items allowed in input.', rebuilt: true },
    { providerId: 'other-go', raw: providerLimit('opencode-go'), rebuilt: false },
    { providerId: 'opencode-go', raw: providerLimit('opencode-go'), rebuilt: false },
    { providerId: null, raw: providerLimit('opencode-go'), rebuilt: false },
    { providerId: 'saved-go', raw: providerLimit('Other'), rebuilt: false },
    { providerId: 'saved-go', raw: 'opencode-go API error (400): {"message":"Invalid input: expected string"}', rebuilt: false },
  ])('recovers a saved native adapter item limit only for its own connection: $providerId $raw', async ({ providerId, raw, rebuilt }) => {
    const error = await nativeAdapterError(raw);
    expect(error.provider).toBe('saved-go');
    const source = [
      msg('user', 'Inspect', 'failed'),
      msg('tool_use', { id: 't1', name: 'bash', input: { command: 'touch SYNTHETIC_DONE' } }, 't1'),
      msg('tool_result', { tool_use_id: 't1', content: 'SYNTHETIC_RESULT' }, 'r1'),
      msg('error', { sdkError: error.errorMessage }, 'e1'),
      msg('user', 'Finish now', 'fresh'),
    ];
    const deps = makeDeps(source);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, providerId: providerId as string });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'fresh')).resolves.toBe(rebuilt);
    expect(deps.commitRebuild).toHaveBeenCalledTimes(rebuilt ? 1 : 0);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    if (rebuilt) expect((deps.setPendingHandoff.mock.calls[0]?.[1] as string).split('SYNTHETIC_RESULT')).toHaveLength(2);
  });

  it.each([
    { sdkError: 'OpenAI API error (400): ' + JSON.stringify({ message: 'Invalid input: expected string' }) },
    { sdkError: 'OpenAI API error (429): ' + JSON.stringify({ message: piItemLimitText }) },
    { sdkError: '400: ' + JSON.stringify({ code: 'InvalidParameter', message: 'The parameter `input` specified in the request are not valid: Invalid input: expected string', type: 'BadRequest' }) },
    { sdkError: '429: ' + JSON.stringify({ message: piItemLimitText }) },
    { sdkError: 'tool failed: ' + piItemLimitText },
    { sdkError: '400 Invalid input: Maximum of 1000 items allowed in input.images.' },
    { sdkError: 'Invalid input: Maximum of 1000 items allowed in input attachments.' },
    { message: piItemLimitText },
    { sdkError: piItemLimitText, diagnosticOnly: true },
  ])('does not treat other Pi errors as an input item limit: %j', async error => {
    const deps = makeDeps([msg('user', 'Read', 'u'), msg('error', error, 'e')]);
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'next')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it.each([
    { sdkError: 'upload failed: Payload Too Large' }, { sdkError: '429 Request body too large' },
    { sdkError: '413' }, { sdkError: 'upload failed: HTTP 413 request_too_large' },
    { sdkError: 'HTTP 413 file upload failed' }, { sdkError: '400 invalid_request_error' },
    { sdkError: '429 request_too_large' }, { message: 'HTTP 413 request_too_large' },
    { sdkError: '413 Payload Too Large', diagnosticOnly: true },
  ])('ignores unrelated Pi errors before a new input: %j', async error => {
    const deps = makeDeps([msg('user', 'HTTP 413 request_too_large', 'u'), msg('error', error, 'e')]);
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'next')).resolves.toBe(false);
  });

  it.each(['ssh', 'external', 'bot', 'codex', 'answered', 'newer-error', 'busy'])(
    'does not take over or reuse a stale Pi body rejection: %s', async mode => {
      const source = [msg('user', 'Read', 'u'), msg('error', { sdkError: '413 Payload Too Large' }, 'e')];
      if (mode === 'answered') source.push(msg('assistant', 'Done', 'a'));
      if (mode === 'newer-error') source.push(msg('error', { sdkError: '500' }, 'new'));
      const deps = makeDeps(source, mode === 'codex' ? 'codex' : 'pi');
      if (mode === 'ssh') deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), remoteHostId: 'ssh' });
      if (mode === 'bot') deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot' });
      if (mode === 'external') deps.hasExternalRecoveryOwner.mockReturnValue(true);
      if (mode === 'busy') deps.getLiveSession.mockReturnValue({ isTurnRunning: () => true });
      await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'next')).resolves.toBe(false);
      expect(deps.closeSession).not.toHaveBeenCalled();
    },
  );

  it.each(['canonical', 'thread', 'routine', 'channel', 'group'] as const)(
    'rebuilds a Pi companion (%s) session in place after 413 request_too_large with inline tool images',
    async botRole => {
      const source = [
        msg('user', 'Inspect all diagrams and report back', 'u1'),
        { ...msg('tool_use', { id: 'read-1', name: 'read', input: { path: 'a.png' } }, 'tu1'), toolUseId: 'read-1' },
        { ...msg('tool_result', { content: [{ type: 'text', text: 'Diagram A checked' }, { type: 'image', data: 'IMG_BYTES_A' }] }, 'tr1'), toolUseId: 'read-1' },
        { ...msg('tool_use', { id: 'read-2', name: 'read', input: { path: 'b.png' } }, 'tu2'), toolUseId: 'read-2' },
        { ...msg('tool_result', { content: [{ type: 'text', text: 'Diagram B checked' }, { type: 'image', data: 'IMG_BYTES_B' }] }, 'tr2'), toolUseId: 'read-2' },
        msg('error', { sdkError: '413 {"error":{"type":"request_too_large","message":"request body exceeds limit"}}' }, 'e1'),
      ];
      const deps = {
        ...makeDeps(source, 'pi'),
        listCompanionSessionIds: vi.fn(async () => ({ sessionIds: ['s1', 'companion-main'], chatsTruncated: false })),
      };
      const row = await deps.getSessionRow();
      deps.getSessionRow.mockResolvedValue({ ...row, source: 'bot', botRole, model: 'pi-model', providerId: 'xd' });
      const rollover = createContextOverflowRollover(deps);
      await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
      await expect(rollover.prepareUnhealthySession('s1', undefined, true)).resolves.toBe(true);
      expect(deps.commitRebuild).toHaveBeenCalledTimes(1);
      expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String), expect.any(Object), expect.anything());
      const handoff = deps.setPendingHandoff.mock.calls[0]?.[1] as string;
      expect(handoff).toContain('Diagram A checked');
      expect(handoff).toContain('Diagram B checked');
      expect(handoff).not.toContain('IMG_BYTES_A');
      expect(handoff).not.toContain('IMG_BYTES_B');
      expect(handoff).toContain('== Recalling earlier history (use when needed) ==');
      expect(handoff).toContain('"session_ids":["s1","companion-main"]');
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
      expect(deps.onRebuilt).toHaveBeenCalledExactlyOnceWith('s1');
    },
  );

  it.each([
    { sdkError: '413 {"error":{"type":"proxy_error","reason":"request_body_too_large","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}' },
    { sdkError: '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}' },
    { sdkError: '413 {"error":{"type":"proxy_error","reason":"attachment_recovery_unavailable","message":"request body too large: 40000000 bytes exceeds proxy limit of 33554432 bytes"}}' },
    { message: 'PI_REQUEST_BODY_RECOVERY_EXHAUSTED: Error: Pi cannot compact the request rejected with a body size limit' },
  ])('recognizes a companion byte-limit error at the compact entry and ignores it after recovery', async content => {
    const user = msg('user', 'Continue', 'u1');
    const error = msg('error', content, 'e1');
    expect(readPiRequestBodyRejectionError([user, error], undefined, 'xd', true)).not.toBeNull();
    const recovered = { ...error, content: { ...content, diagnosticOnly: true } };
    const next = msg('user', 'Next', 'u2');
    const deps = makeDeps([user, recovered, next]);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, source: 'bot', botRole: 'canonical', providerId: 'xd' });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'u2')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
  });

  it('does not treat attachment_recovery_storage_exhausted as a request body too large rejection', () => {
    const user = msg('user', 'Continue', 'u1');
    const error = msg('error', {
      sdkError: '413 {"error":{"type":"proxy_error","reason":"attachment_recovery_storage_exhausted","message":"Not enough free disk space"}}',
    }, 'e1');
    expect(readPiRequestBodyRejectionError([user, error], undefined, 'xd', true)).toBeNull();
  });

  it('awaits afterCommitBeforeOnRebuilt after commitRebuild and before onRebuilt', async () => {
    const order: string[] = [];
    const deps = makeDeps([
      msg('user', 'Continue', 'u1'),
      msg('error', { sdkError: '413 {"error":{"type":"proxy_error","reason":"recovered_body_too_large","message":"too large"}}' }, 'e1'),
    ]);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, source: 'bot', botRole: 'canonical', providerId: 'xd' });
    deps.commitRebuild.mockImplementationOnce(async () => { order.push('commitRebuild'); });
    deps.setPendingHandoff.mockImplementationOnce(() => { order.push('setPendingHandoff'); });
    deps.onRebuilt.mockImplementationOnce(() => { order.push('onRebuilt'); });

    await expect(
      createContextOverflowRollover(deps).prepareUnhealthySession('s1', undefined, true, async () => {
        order.push('persistDiagnosticOnly');
      }),
    ).resolves.toBe(true);
    expect(order).toEqual(['commitRebuild', 'setPendingHandoff', 'persistDiagnosticOnly', 'onRebuilt']);
  });

  it('does not call onRebuilt when afterCommitBeforeOnRebuilt rejects', async () => {
    const deps = makeDeps([
      msg('user', 'Continue', 'u1'),
      msg('error', { sdkError: '413 {"error":{"type":"proxy_error","reason":"attachment_recovery_unavailable","message":"too large"}}' }, 'e1'),
    ]);
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, source: 'bot', botRole: 'canonical', providerId: 'xd' });

    await expect(
      createContextOverflowRollover(deps).prepareUnhealthySession('s1', undefined, true, async () => {
        throw new Error('persist failed');
      }),
    ).rejects.toThrow('persist failed');
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(deps.onRebuilt).not.toHaveBeenCalled();
  });

  it.each([
    'HTTP 413 request_too_large: request body exceeds 33554432 bytes',
    'Upstream rejected this request as too large.',
    'request body too large: >73166403 bytes exceeds proxy limit of 33554432 bytes',
  ])('excludes a newly queued companion message from handoff when preparing a Pi 413 recovery: %s', async sdkError => {
    const source = [
      msg('user', 'Compare screenshots', 'u1'),
      { ...msg('tool_result', { content: [{ type: 'text', text: 'First screenshot read' }, { type: 'image', data: 'IMG_BYTES_1' }] }, 'tr1'), toolUseId: 'read-1' },
      msg('error', { sdkError }, 'e1'),
      msg('user', 'Continue with summary', 'queued-1'),
    ];
    const deps = makeDeps(source, 'pi');
    const row = await deps.getSessionRow();
    deps.getSessionRow.mockResolvedValue({ ...row, source: 'bot', botRole: 'canonical', providerId: 'xd' });
    await expect(createContextOverflowRollover(deps).prepareUnhealthySession('s1', 'queued-1', true)).resolves.toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]?.[1] as string;
    expect(handoff).toContain('First screenshot read');
    expect(handoff).not.toContain('IMG_BYTES_1');
    expect(handoff).not.toContain('Continue with summary');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('serializes Pi byte recovery and honors cancellation before the rebuild commits', async () => {
    const deps = makeDeps([msg('user', 'Read', 'u'), msg('error', { sdkError: '413 Payload Too Large' }, 'e')]);
    const rollover = createContextOverflowRollover(deps);
    deps.closeSession.mockImplementationOnce(async () => {
      await expect(rollover.prepareUnhealthySession('s1', 'another')).resolves.toBe(false);
      rollover.cancelRecovery('s1');
    });
    await expect(rollover.prepareUnhealthySession('s1', 'next')).rejects.toThrow();
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.setPendingHandoff).not.toHaveBeenCalled();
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

  it.each([
    { message: 'pi rpc timeout after 30000ms: prompt' },
    { reason: 'context-overflow', message: 'prompt too long' },
  ])('keeps a failed Pi request once when a different input follows $message', async error => {
    const deps = makeDeps([
      msg('user', 'Compare the remaining diagrams', 'failed'),
      msg('error', error, 'err'),
    ]);
    const rollover = createContextOverflowRollover(deps);
    expect(await rollover.prepareUnhealthySession('s1', 'fresh', true)).toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff.split('Compare the remaining diagrams')).toHaveLength(2);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('keeps the failed turn but excludes a new input persisted between history reads', async () => {
    const source = [
      msg('user', 'Earlier request', 'failed'),
      msg('error', { reason: 'context-overflow', message: 'prompt too long' }, 'err'),
    ];
    const deps = makeDeps(source);
    const rollover = createContextOverflowRollover({
      ...deps,
      listReplayMessages: async () => [...source, msg('user', 'New request', 'fresh')],
    });
    expect(await rollover.prepareUnhealthySession('s1', 'fresh')).toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff.split('Earlier request')).toHaveLength(2);
    expect(handoff).not.toContain('New request');
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['retry', 'no-id', 'queued', 'unsent'] as const)('excludes the pending Pi input during a %s recovery', async mode => {
    const source = [
      msg('user', 'Compare the remaining diagrams', 'failed'),
      msg('error', { message: 'pi rpc timeout after 30000ms: prompt' }, 'err'),
    ];
    if (mode === 'queued' || mode === 'unsent') source.push(msg('user', 'Finish now', mode === 'queued' ? 'fresh' : 'pending'));
    const deps = makeDeps(source);
    const rollover = createContextOverflowRollover(deps);
    const freshId = mode === 'no-id' ? undefined : mode === 'retry' ? 'failed' : 'fresh';
    expect(await rollover.prepareUnhealthySession('s1', freshId, true)).toBe(true);
    const handoff = deps.setPendingHandoff.mock.calls[0]![1];
    expect(handoff).not.toContain('Finish now');
    expect(handoff.split('Compare the remaining diagrams')).toHaveLength(mode === 'retry' || mode === 'no-id' ? 1 : 2);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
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

  const compact413 = 'Error running remote compact task: unexpected status 413 Payload Too Large: ' +
    'request body too large: >258724529 bytes exceeds proxy limit of 44040192 bytes, url: http://127.0.0.1:50626/responses';
  const localBodyFailure = { reason: 'codex-local-request-body-limit',
    message: 'request body too large: ≥48000000 bytes exceeds proxy limit of 44040192 bytes',
    codexBodyLimitInputClientId: 'u1' };

  it('prepares the same Codex task for a fresh text after a verified local request body rejection', async () => {
    const failure = { ...localBodyFailure, errorStatus: 413, isTerminal: true };
    const deps = makeDeps([
      msg('user', 'Retained earlier work', 'old'),
      msg('assistant', 'Previous result', 'a'),
      msg('user', 'Review the recordings', 'u1', 1),
      msg('error', failure, 'e1', 2),
      msg('user', 'Continue with the text summary', 'u2', 3),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);

    await expect(rollover.tryRecover('s1', failure)).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    await expect(rollover.prepareUnhealthySession('s1', 'u2')).resolves.toBe(false);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined, { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Previous result'),
      expect.objectContaining({ sourceUserClientId: 'u2', expectedSdkSessionId: '/tmp/dead.jsonl' }), expect.any(AbortSignal));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.not.stringContaining('Continue with the text summary'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it('recovers before persisting a verified short Codex input and prevents another rebuild', async () => {
    const deps = makeDeps([
      msg('user', { text: 'Review the recordings', files: [{ name: 'fixture.mp3' }] }, 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2')).resolves.toBe(false);
    const next = () => rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined, { codexPlainTextFollowup: true });
    await expect(next()).resolves.toBe(true);
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('Review the recordings'), 3);
    deps.findLatestRebuildMeta.mockResolvedValue({ reason: 'context-overflow', sourceUserClientId: 'u2', createdAt: 3 });
    await expect(next()).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['persisted', 'pending'] as const)('recovers a short Codex follow-up after an empty model-change marker with %s input', async form => {
    const marker = msg('assistant', '', 'model-change:u1', 2);
    marker.agentMeta = { modelChange: { fromModel: 'gpt-6-sol', toModel: 'gpt-6-astra', modelOnly: true } };
    const deps = makeDeps([
      msg('user', { text: 'Review the recordings', files: [{ name: 'fixture.mp3' }] }, 'u1', 1),
      marker,
      msg('error', localBodyFailure, 'e1', 3),
      ...(form === 'persisted' ? [msg('user', 'Continue with the text summary', 'u2', 4)] : []),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined, { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Review the recordings'),
      expect.objectContaining({ sourceUserClientId: 'u2' }), expect.any(AbortSignal));
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.not.stringContaining('Continue with the text summary'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  it.each(['SSH', 'remote executor', 'external owner', 'side effects', 'unknown 413', 'different input', 'missing input proof', 'attachment', 'long text'])(
    'leaves local Codex body-limit recovery unchanged for %s', async (boundary) => {
      const progress = boundary === 'side effects' ? [msg('tool_result', 'Saved the file', 't1')] : [];
      const failure = boundary === 'unknown 413' ? { message: 'unexpected status 413: Payload Too Large' }
        : { ...localBodyFailure, codexBodyLimitInputClientId: boundary === 'different input' ? 'old'
          : boundary === 'missing input proof' ? undefined : 'u1' };
      const input = boundary === 'attachment' ? { text: 'Continue', files: [{ name: 'fixture.mp3' }] }
        : boundary === 'long text' ? 'a'.repeat(4097) : 'Continue';
      const deps = makeDeps([msg('user', 'Review audio', 'u1'), ...progress, msg('error', failure, 'e1'), msg('user', input, 'u2')], 'codex');
      const row = await deps.getSessionRow();
      vi.mocked(deps.getSessionRow).mockResolvedValue(Object.assign(row, {
        remoteHostId: boundary === 'SSH' ? 'fixture-ssh' : null,
        agentDeviceId: boundary === 'remote executor' ? 'fixture-remote' : null,
      }));
      const rollover = createContextOverflowRollover({ ...deps, hasExternalRecoveryOwner: () => boundary === 'external owner' });
      await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined, { codexPlainTextFollowup: true })).resolves.toBe(false);
      expect(deps.commitRebuild).not.toHaveBeenCalled();
      expect(deps.replayUserMessage).not.toHaveBeenCalled();
    },
  );

  it('prepares a local Codex companion conversation after a verified local request body rejection', async () => {
    const deps = makeDeps([
      msg('user', 'Review the recordings', 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
    ], 'codex');
    deps.getSessionRow.mockResolvedValue({ ...await deps.getSessionRow(), source: 'bot', botRole: 'canonical' });
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
      { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.any(String),
      expect.objectContaining({ sourceUserClientId: 'u2' }), expect.any(AbortSignal));
  });

  it.each([
    ['desktop', null, 'none', true, true],
    ['bot', 'canonical', 'none', true, true],
    ['plugin', null, 'none', false, false],
    ['side-chat', null, 'none', false, false],
    ['bot', 'thread', 'none', false, false],
    ['bot', 'routine', 'none', false, false],
    ['bot', 'group', 'none', false, false],
    ['desktop', null, 'external', false, false],
    ['desktop', null, 'managed', false, false],
    ['desktop', null, 'remote', false, false],
    ['desktop', null, 'device', false, false],
  ] as const)('aligns local Codex body-limit guidance with recovery eligibility: %s %s %s', async (source, botRole, restriction, prepareExpected, eligible) => {
    const deps = makeDeps([
      msg('user', 'Review the recordings', 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
      msg('user', 'continue', 'u2', 3),
    ], 'codex');
    deps.getSessionRow.mockResolvedValue({
      ...await deps.getSessionRow(),
      source,
      botRole,
      ...(restriction === 'remote' ? { remoteHostId: 'remote-1' } : {}),
      ...(restriction === 'device' ? { agentDeviceId: 'device-1' } : {}),
    });
    if (restriction === 'external') deps.hasExternalRecoveryOwner.mockReturnValue(true);
    const unregister = restriction === 'managed'
      ? registerLocalAgentVisibleRuntime('s1', 'native', async () => {}, vi.fn())
      : undefined;
    try {
      const rollover = createContextOverflowRollover(deps);
      await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
        { codexPlainTextFollowup: true })).resolves.toBe(prepareExpected);
      expect(rollover.isLocalCodexBodyLimitRecoveryEligible('s1')).toBe(eligible);
    } finally {
      unregister?.();
    }
  });

  it.each(['{"text":"continue","lang":"en"}', '{"text":""}'])('accepts plain JSON follow-up text stored as a string: %s', async content => {
    const deps = makeDeps([
      msg('user', { text: 'Review the recordings', files: [{ name: 'fixture.mp3' }] }, 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
      msg('user', content, 'u2', 3),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
      { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
  });

  it('accepts plain JSON follow-up text inside the persisted renderer envelope', async () => {
    const deps = makeDeps([
      msg('user', { text: 'Review the recordings', files: [{ name: 'fixture.mp3' }] }, 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
      msg('user', {
        text: '{"answer":"continue"}', images: [], files: [], slashCommandRanges: [],
      }, 'u2', 3),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
      { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
  });

  it.each(['serialized', 'parsed'] as const)('accepts clipboard plain text with pastedTextRanges as a Codex follow-up: %s', async form => {
    const text = JSON.stringify({ notes: Array.from({ length: 24 }, (_, index) => index) }, null, 2);
    const stored = {
      text, images: [], files: [],
      pastedTextRanges: [{ start: 0, end: text.length, display: 'Pasted text (26 lines)' }],
    };
    const deps = makeDeps([
      msg('user', { text: 'Review the recordings', files: [{ name: 'fixture.mp3' }] }, 'u1', 1),
      msg('error', localBodyFailure, 'e1', 2),
      msg('user', form === 'serialized' ? JSON.stringify(stored) : stored, 'u2', 3),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
      { codexPlainTextFollowup: true })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
  });

  it('independent review does not rebuild when the rejected Codex turn showed assistant output', async () => {
    const deps = makeDeps([
      msg('user', 'First input', 'u1'),
      msg('assistant', 'Already shown to the user', 'a1'),
      msg('error', localBodyFailure, 'e1'),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.prepareUnhealthySession('s1', 'u2', false, undefined, undefined,
      { codexPlainTextFollowup: true })).resolves.toBe(false);
    expect(deps.commitRebuild).not.toHaveBeenCalled();
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
  });

  const budgetMessage = 'Request text exceeds the local 32 MiB request budget after image recovery.';
  const compactFailures = [
    compact413,
    ...[budgetMessage, JSON.stringify({ error: { type: 'request_too_large', message: budgetMessage } })]
      .map(body => `Error running remote compact task: unexpected status 413 Payload Too Large: ${body}, url: http://127.0.0.1:50626/responses`),
  ];

  it.each(compactFailures)('continues a terminal Codex proxy 413 from retained tool progress only once: %s', async message => {
    const data = { message, isTerminal: true };
    expect(holdsContextRecoveryBroadcast({ remoteHostId: null }, { type: 'error', data, source: 'codex' })).toBe(true);
    const deps = makeDeps([
      msg('user', 'Adjust vocals then verify', 'u1'),
      { ...msg('tool_result', 'Saved vocals.wav', 'r1'), toolUseId: 't1' },
      msg('assistant', 'Checking levels', 'a1'),
    ], 'codex');
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.tryRecover('s1', data)).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Saved vocals.wav'),
      expect.objectContaining({ sourceUserClientId: 'u1' }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ continueFromHistory: true, sourceUserClientId: 'u1' }));
    await expect(rollover.tryRecover('s1', data)).resolves.toBe(false);
    expect(deps.replayUserMessage).toHaveBeenCalledOnce();
  });

  it.each(compactFailures)('rebuilds before continuing a persisted compact 413 even when the image history is healthy: %s', async sdkError => {
    const deps = makeDeps([
      msg('user', 'Verify mix', 'u1'),
      msg('assistant', 'Mix saved', 'a1'),
      msg('error', { sdkError }, 'e1', 2),
      msg('user', 'Continue', 'u2', 3),
    ], 'codex');
    const rollover = createContextOverflowRollover({ ...deps, classifyCodexHistory: async () => 'healthy' });
    await expect(rollover.prepareUnhealthySession('s1', 'u2')).resolves.toBe(true);
    expect(deps.setPendingHandoff).toHaveBeenCalledWith('s1', expect.stringContaining('Mix saved'), 3);
    expect(deps.replayUserMessage).not.toHaveBeenCalled();
    deps.findLatestRebuildMeta.mockResolvedValue({ reason: 'context-overflow', sourceUserClientId: 'u2', createdAt: 4 });
    await expect(rollover.prepareUnhealthySession('s1', 'u2')).resolves.toBe(false);
    expect(deps.commitRebuild).toHaveBeenCalledOnce();
  });

  it.each([
    ['pi', compact413],
    ['codex', compactFailures[2].replace(budgetMessage, 'Upstream rejected this request as too large.')],
    ['codex', compactFailures[2].replace('request_too_large', 'permission_error')],
    ['codex', compact413.replace('413', '507')],
    ['codex', compact413.split('task: ')[1]],
    ['codex', compact413.replace('413', '403 HTTP 413')],
  ])('does not rebuild unrelated %s errors: %s', async (agent, message) => {
    const deps = makeDeps([msg('user', 'verify', 'u1'), msg('error', { message }, 'e1')], agent);
    const rollover = createContextOverflowRollover(deps);
    await expect(rollover.tryRecover('s1', { message })).resolves.toBe(false);
    await expect(rollover.prepareUnhealthySession('s1')).resolves.toBe(false);
    expect(deps.closeSession).not.toHaveBeenCalled();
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

  it('recovers the current input when the replay window only contains an older refusal anchor', async () => {
    const source = [
      { ...msg('user', 'Earlier refused request', 'old', 1), rowid: 1 },
      { ...msg('agent_switch', { refusedTurnClientId: 'old' }, 'switch', 1), rowid: 2 },
      { ...msg('tool_result', 'Current request progress', 'result', 1), rowid: 4 },
    ];
    const deps = makeDeps(source, 'codex');
    deps.findLatestUser.mockResolvedValue({
      ...msg('user', 'Current request', 'current', 1), rowid: 3,
      agentMeta: { agentFacingWireContent: 'Use $current-tool to finish' },
    });
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: CODEX_HISTORY_OVERSIZED_REASON })).resolves.toBe(true);
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Current request'),
      expect.objectContaining({ sourceUserClientId: 'current' }), expect.any(AbortSignal));
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', CODEX_HISTORY_CONTINUE_MESSAGE, undefined,
      expect.objectContaining({ sourceUserClientId: 'current', sourceUserContent: 'Current request',
        sourceCapabilitySelectionText: 'Use $current-tool to finish' }));
    expect(deps.commitRebuild).toHaveBeenCalledWith('s1', expect.stringContaining('Current request progress'),
      expect.any(Object), expect.any(AbortSignal));
  });

  it('recovers a no-output overflow after an ordinary relocation switch', async () => {
    const deps = makeDeps([
      msg('user', 'Continue the original request', 'u1'),
      msg('agent_switch', { fromAgentKind: 'cc', toAgentKind: 'pi' }, 'switch'),
      msg('error', { reason: CONTEXT_OVERFLOW_REASON }, 'error'),
    ]);
    const rollover = createContextOverflowRollover(deps);
    rollover.claim('s1');
    await expect(rollover.tryRecover('s1', { reason: CONTEXT_OVERFLOW_REASON })).resolves.toBe(true);
    expect(deps.replayUserMessage).toHaveBeenCalledWith('s1', 'Continue the original request',
      undefined, { signal: expect.any(AbortSignal) });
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

  it('rebuilds the voice dictation input note after the client note, only for dictated rows', () => {
    const dictated = withReplaySourceNotes('帮我查下天气', {
      voiceDictation: true,
      sourceDevice: { deviceId: 'phone-1', name: 'iPhone', platform: 'mobile' },
    });
    const text = (dictated as { content: string }).content;
    expect(text.startsWith('[客户端说明]')).toBe(true);
    expect(text.endsWith('[输入说明] 系统追加的环境说明，不是用户消息，不要回应或复述。'
      + '本条消息全部或部分由语音转写而来，可能有同音字、专有名词或标点识别错误，请按上下文理解用户意图；'
      + '不必指出转写错误，关键内容拿不准时再向用户确认。\n\n帮我查下天气')).toBe(true);
    const typed = '手打的';
    expect(withReplaySourceNotes(typed, { voiceDictation: 'yes' })).toBe(typed);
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
});

it.each([undefined, { instanceId: 'i1', generation: 1 }])('keeps ordinary errors visible during recovery without starting a second claim: %j', identity => {
  const rollover = createContextOverflowRollover({} as never);
  expect(rollover.claim('s1', identity)).toBe('claimed');
  expect(rollover.claim('s1', identity, false)).toBe('idle');
  expect(rollover.claim('s1', identity)).toBe('in-flight');
});
