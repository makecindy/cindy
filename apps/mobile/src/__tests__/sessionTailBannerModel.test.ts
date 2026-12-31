import { beforeAll, describe, expect, it } from 'vitest';
import {
  APP_EXIT_INTERRUPTED_REASON,
  CONTINUE_AFTER_ERROR_PROMPT,
} from '@cindy/maker-shared/synthetic-trigger';
import {
  CONTEXT_OVERFLOW_REASON,
  PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE,
  PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON,
} from '@cindy/maker-shared/context-overflow-error';
import { i18n } from '@/i18n';
import { localizeAgentError } from '@/session/agentErrorI18n';
import { ACP_BYOK_PLUGIN_BINDING_REMOVED_MESSAGE, ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON, ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE } from '@cindy/maker-shared/error-redaction';
import {
  findRetryableDismissedErrorTailClientId,
  isSessionTailContinuationSuppressed,
  isContinuationQueueItem,
  resolveSessionTailBanner,
  type ResolveSessionTailBannerInput,
} from '@/session/sessionTailBannerModel';
import type { RemoteMessage } from '@/session/types';

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

function message(patch: Partial<RemoteMessage> & Pick<RemoteMessage, 'id' | 'role' | 'content' | 'createdAt'>): RemoteMessage {
  return {
    clientId: patch.id,
    sessionId: 's1',
    toolUseId: null,
    agentMeta: null,
    ...patch,
  };
}

function errorRow(id: string, createdAt: string, content: Record<string, unknown>): RemoteMessage {
  return message({ id, role: 'error', content: JSON.stringify(content), createdAt });
}

function baseInput(patch: Partial<ResolveSessionTailBannerInput> = {}): ResolveSessionTailBannerInput {
  return {
    messages: [],
    session: { activeTurnStartedAt: null, lastTurnEndedAt: null, clearedAt: null },
    projection: { error: null, credentialSwitchWait: null },
    isSessionStreaming: false,
    continuationInFlight: false,
    sessionMetadataSyncedForConnection: true,
    interruptAcked: false,
    hiddenErrorClientIds: new Set(),
    ...patch,
  };
}

describe('resolveSessionTailBanner — error-tail', () => {
  it('keeps a reserved workspace conflict actionable when restoring a task', () => {
    const state = resolveSessionTailBanner(baseInput({ messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
      reason: 'worktree-reservation-conflict', message: 'Unable to continue in an isolated checkout.',
    })] }));
    expect(state).toMatchObject({
      kind: 'error-tail', text: expect.stringMatching(/已全部保留.*仍未检出.*隐藏.*保留 \.git.*移出.*重试/), retryable: true,
    });
  });

  it.each(['', '[IPC_ERROR] '])('guides a buddy without a usable model to settings on its main computer (%s)', (prefix) => {
    const state = resolveSessionTailBanner(baseInput({ messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
      message: `${prefix}[PRECONDITION_FAILED] 请先选择已开启的伙伴模型`,
    })] }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      text: '伙伴的主力电脑上没有可用的伙伴模型。请在那台电脑的「设置 → 模型供应商 → 智能路由 → 伙伴的模型」中选一个已开启的模型，再重试原消息。',
      retryable: false,
    });
  });

  it.each([true, false])('localizes only the Host-confirmed update in the visible tail (%s)', (update) => {
    const state = resolveSessionTailBanner(baseInput({ messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
      reason: 'acp-agent-exited', message: update
        ? ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE : 'The agent process ended unexpectedly.',
    })] }));
    expect(state).toMatchObject({ kind: 'error-tail', reason: 'acp-agent-exited', text: i18n.t(update
      ? 'session.tail.acpPluginUpdateInterrupted' : 'session.tail.replyFailed'), retryable: true });
    if (update) expect(state && 'text' in state ? state.text : null)
      .toBe('引擎插件为更新而停止，本轮已中断。插件重启后，可在原任务继续。');
  });

  it('localizes Antigravity executor missing-tool-step failures on mobile and keeps them retryable', () => {
    const raw =
      'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED';
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { reason: 'acp-request-failed', message: raw })],
    }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      reason: 'acp-request-failed',
      rawError: raw,
      text: i18n.t('session.tail.acpExecutorStepInterrupted'),
      retryable: true,
    });
    expect(state && 'text' in state ? state.text : null).toContain('插件引擎内部执行状态异常');
  });
  it('preserves a Desktop BYOK binding removal reason and details on mobile', () => {
    const state = resolveSessionTailBanner(baseInput({ messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
      reason: ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON, message: ACP_BYOK_PLUGIN_BINDING_REMOVED_MESSAGE,
    })] }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      reason: ACP_BYOK_PLUGIN_BINDING_REMOVED_REASON,
      rawError: ACP_BYOK_PLUGIN_BINDING_REMOVED_MESSAGE,
      text: i18n.t('session.tail.replyFailed'),
      retryable: true,
    });
  });

  it('surfaces an undismissed trailing error row with retry semantics', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [
        message({ id: 'u1', role: 'user', content: { text: '跑任务' }, createdAt: '2026-01-01T00:00:01.000Z' }),
        errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'process exited unexpectedly' }),
      ],
    }));
    expect(state).toEqual({
      kind: 'error-tail',
      clientId: 'e1',
      text: i18n.t('session.tail.replyFailed'),
      rawError: 'process exited unexpectedly',
      reason: null,
      summaryKey: 'session.tail.replyFailed',
      continueKind: 'error',
      retryable: true,
    });
  });

  it('keeps a persisted error tail visible before current-connection metadata sync', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' })],
      sessionMetadataSyncedForConnection: false,
    }));
    expect(state).toMatchObject({ kind: 'error-tail', clientId: 'e1' });
  });

  it('maps legacy app-exit marker rows to the continue-task semantics', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
        message: 'interrupted',
        reason: APP_EXIT_INTERRUPTED_REASON,
      })],
    }));
    expect(state).toMatchObject({ kind: 'error-tail', continueKind: 'interrupted' });
  });

  it('replaces agent auth failures with guidance text and disables retry', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
        message: 'claude-code not authenticated: no_key',
      })],
    }));
    expect(state).toMatchObject({ kind: 'error-tail', retryable: false });
    expect((state as { text: string }).text).toContain('设置 → 模型供应商');
  });

  it('shows reasoning exhaustion details from a restored error tail', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('limit', '2026-01-01T00:00:02.000Z', {
        message: 'limit', reason: 'output-limit', outputLimit: { outputTokens: 131072, reasoningTokens: 131064 },
      })],
    }));
    expect(state).toMatchObject({ kind: 'error-tail', retryable: true });
    expect((state as { text: string }).text).toContain('131064');
    expect((state as { text: string }).text).toContain(i18n.t('session.tail.outputLimitReasoning'));
  });

  it('localizes a persisted output limit and keeps manual continuation available', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('limit', '2026-01-01T00:00:02.000Z', {
        message: 'Pi reached the model output limit.', reason: 'output-limit',
      })],
    }));
    expect(state).toMatchObject({
      kind: 'error-tail', text: i18n.t('session.tail.outputLimit'), retryable: true,
    });
  });

  it('localizes a tool-loop tail from its stable reason and structured details', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
        message: 'internal contract failure: missing_required_field',
        reason: 'tool_use_loop_detected',
        toolLoop: { kind: 'rotation', count: 16 },
      })],
    }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      text: i18n.t('session.tail.toolUseLoopDetectedRotationWithCount', { count: 16 }),
      retryable: true,
    });
    expect((state as { text: string }).text).not.toContain('missing_required_field');
  });

  it('disables retry for codex stale-thread and invalid-encrypted tail errors', () => {
    const stale = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
        message: 'stream error: Thread not found for id thr_123',
      })],
    }));
    expect(stale).toMatchObject({ kind: 'error-tail', retryable: false });
    expect((stale as { text: string }).text).toContain('新建任务');

    const encrypted = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e2', '2026-01-01T00:00:02.000Z', {
        message: 'response contains invalid_encrypted_content for this provider',
      })],
    }));
    expect(encrypted).toMatchObject({ kind: 'error-tail', retryable: false });
    expect((encrypted as { text: string }).text).toContain('加密');
  });

  it.each([
    ['Pi preflight from older history', CONTEXT_OVERFLOW_REASON, PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE, true],
    ['Pi preflight with a budget', CONTEXT_OVERFLOW_REASON,
      PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE + ' Estimated input: 270000 tokens. Available input: 265000 tokens (272000 window, 7000 reserved for output).', true],
    ['provider rejection', PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON, '400 context_length_exceeded: maximum context length exceeded', false],
    ['provider reason with Pi wording', PROVIDER_CONTEXT_LENGTH_EXCEEDED_REASON, PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE, false],
    ['generic overflow with a similar message', CONTEXT_OVERFLOW_REASON, PI_CONTEXT_WINDOW_ESTIMATE_MESSAGE + ' Contact support.', false],
  ])('localizes %s in the live error and restored tail', (_label, reason, rawError, preflight) => {
    const text = preflight
      ? '本地预估，加入工具结果后可能超过模型的上下文上限，因此未向模型发送这次请求。可以先压缩上下文再试，或新建任务并精简输入。'
      : i18n.t('session.tail.contextOverflow');
    const live = localizeAgentError(reason, null, rawError);
    const tail = resolveSessionTailBanner(baseInput({
      messages: [errorRow('overflow', '2026-01-01T00:00:02.000Z', { reason, message: rawError })],
    }));
    expect({ live, tail }).toEqual({
      live: text,
      tail: expect.objectContaining({ kind: 'error-tail', reason, rawError, text, retryable: false }),
    });
  });

  it.each(['context-overflow', 'context_length_exceeded'])('keeps concrete overflow guidance for %s', reason => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('overflow', '2026-01-01T00:00:02.000Z', {
        message: 'Error running remote compact task: maximum context length exceeded',
        reason,
      })],
    }));
    expect(state).toMatchObject({ kind: 'error-tail', text: i18n.t('session.tail.contextOverflow'), retryable: false });
    expect((state as { text: string }).text).not.toContain(i18n.t('session.tail.remoteCompactEncryptedContent'));
  });

  it.each([
    ['context-overflow', 'Error running remote compact task: invalid_encrypted_content'],
    ['remote-compact-encrypted-content', 'Error running remote compact task: invalid_encrypted_content'],
    ['context-overflow', 'Error running remote compact task'],
  ])(
    'keeps recovery available for a compact ciphertext failure (%s)',
    (reason, message) => {
      const state = resolveSessionTailBanner(baseInput({
        messages: [errorRow('compact', '2026-01-01T00:00:02.000Z', {
          message, reason,
        })],
      }));
      expect(state).toMatchObject({
        kind: 'error-tail', retryable: true,
        text: i18n.t('session.tail.remoteCompactEncryptedContent'),
      });
    },
  );

  it('does not fire when the error row is dismissed, superseded, or locally hidden', () => {
    const dismissed = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom', dismissed: true })],
    }));
    expect(dismissed).toBeNull();

    const superseded = resolveSessionTailBanner(baseInput({
      messages: [
        errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' }),
        message({ id: 'a1', role: 'assistant', content: '恢复后的回答', createdAt: '2026-01-01T00:00:03.000Z' }),
      ],
    }));
    expect(superseded).toBeNull();

    const hidden = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' })],
      hiddenErrorClientIds: new Set(['e1']),
    }));
    expect(hidden).toBeNull();
  });

  it('ignores trailing mobile-local system cards when locating the error tail', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [
        errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' }),
        message({
          id: 'mobile-system-pwd-123-abc',
          role: 'system',
          content: '',
          createdAt: '2026-01-01T00:00:03.000Z',
          systemCardType: 'pwd',
        }),
      ],
    }));
    expect(state).toMatchObject({ kind: 'error-tail', clientId: 'e1' });
  });

  it('suppresses the banner for live errors, streaming, waits, and in-flight continuations', () => {
    const messages = [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' })];
    expect(resolveSessionTailBanner(baseInput({
      messages,
      projection: { error: 'live 错误', credentialSwitchWait: null },
    }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({
      messages,
      projection: {
        error: null,
        credentialSwitchWait: { blockedBySessionIds: ['other'] },
      },
    }))).toBeNull();
    for (const autoResumePending of [{ reason: 'codex_reconnect_stalled' }, { recoveryAction: 'switch-source' }]) {
      expect(resolveSessionTailBanner(baseInput({
        messages,
        projection: { error: null, credentialSwitchWait: null, autoResumePending },
      }))).toBeNull();
    }
    expect(resolveSessionTailBanner(baseInput({ messages }))?.kind).toBe('error-tail');
    expect(isSessionTailContinuationSuppressed({
      projection: {
        error: null,
        credentialSwitchWait: null,
        autoResumePending: { reason: 'codex_reconnect_stalled' },
      },
      isSessionStreaming: false,
      continuationInFlight: false,
    })).toBe(true);
    expect(resolveSessionTailBanner(baseInput({ messages, isSessionStreaming: true }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({ messages, continuationInFlight: true }))).toBeNull();
  });

  it('classifies queue/settling items as continuations by exact prompt match only', () => {
    expect(isContinuationQueueItem({ text: CONTINUE_AFTER_ERROR_PROMPT })).toBe(true);
    expect(isContinuationQueueItem({ text: '普通消息' })).toBe(false);
    expect(isContinuationQueueItem({ text: '[UI_ACTION_TRIGGER] regenerate image' })).toBe(false);
  });
});

describe('findRetryableDismissedErrorTailClientId', () => {
  const overload = { message: 'The plugin engine service is temporarily busy.', reason: 'acp-overloaded' };
  it.each([
    ['persisted dismissal', { ...overload, dismissed: true }, new Set<string>(), 'e1'],
    ['local dismissal before it syncs', overload, new Set(['e1']), 'e1'],
    ['upstream 5xx', { message: '550 status code (no body)', dismissed: true }, new Set<string>(), 'e1'],
    ['network', { message: 'fetch failed: ECONNRESET', dismissed: true }, new Set<string>(), 'e1'],
    ['certificate code', { message: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', dismissed: true }, new Set<string>(), 'e1'],
    ['still shown in the tail notice', overload, new Set<string>(), null],
    ['unknown failure', { message: 'process exited unexpectedly', dismissed: true }, new Set<string>(), null],
    ['app-exit marker', { message: 'interrupted', reason: APP_EXIT_INTERRUPTED_REASON, dismissed: true }, new Set<string>(), null],
  ])('%s', (_case, content, locallyDismissed, expected) => {
    const rows = [errorRow('e1', '2026-01-01T00:00:02.000Z', content)];
    expect(findRetryableDismissedErrorTailClientId(rows, locallyDismissed)).toBe(expected);
  });

  it.each([
    ['overload', overload, 'session.tail.overloadBusyRetry'],
    ['network', { message: 'fetch failed: ECONNRESET' }, 'session.tail.networkUnreachableRetry'],
    ['certificate', { message: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }, 'session.tail.certificateError'],
  ])('points the %s tail notice to its Retry button', (_case, content, key) => {
    const state = resolveSessionTailBanner(baseInput({ messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', content)] }));
    expect(state).toMatchObject({ kind: 'error-tail', text: i18n.t(key), retryable: true });
  });

  it('drops the retry once a later message supersedes the failure', () => {
    const rows = [
      errorRow('e1', '2026-01-01T00:00:02.000Z', { ...overload, dismissed: true }),
      message({ id: 'u2', role: 'user', content: { text: '换个方法' }, createdAt: '2026-01-01T00:00:03.000Z' }),
    ];
    expect(findRetryableDismissedErrorTailClientId(rows, new Set())).toBeNull();
  });

  it('marks provider safety refusal tail errors non-retryable on the same model', () => {
    const state = resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', {
        reason: 'provider-safety-refusal',
        message: 'This content was flagged for possible cybersecurity risk.',
      })],
    }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      text: i18n.t('session.tail.providerSafetyRefusal'),
      retryable: false,
    });
  });

  it('marks acp-policy-refusal tail errors non-retryable and keeps the sanitized explanation', () => {
    const rows = [errorRow('e1', '2026-01-01T00:00:02.000Z', {
      reason: 'acp-policy-refusal',
      message: 'Policy declined guest turn: unauthorized quota rule.',
    })];
    const state = resolveSessionTailBanner(baseInput({ messages: rows }));
    expect(state).toMatchObject({
      kind: 'error-tail',
      text: 'Policy declined guest turn: unauthorized quota rule.',
      retryable: false,
    });
    expect(findRetryableDismissedErrorTailClientId(rows, new Set(['e1']))).toBeNull();
  });
});

describe('resolveSessionTailBanner — interrupted', () => {
  const interrupted = {
    status: 'active' as const,
    activeTurnStartedAt: 2000,
    interruptedTurnStartedAt: 2000,
    lastTurnEndedAt: 1000,
    clearedAt: null,
  };

  it('does not offer to resume a stale open turn without matching host evidence', () => {
    for (const marker of [null, undefined, 1500]) {
      const session = { ...interrupted, interruptedTurnStartedAt: marker };
      expect(resolveSessionTailBanner(baseInput({ session }))).toBeNull();
    }
  });

  it('stays quiet until metadata is synced for the current connection', () => {
    expect(resolveSessionTailBanner(baseInput({
      session: interrupted,
      sessionMetadataSyncedForConnection: false,
    }))).toBeNull();
  });

  it('offers to resume an unacknowledged interruption confirmed for this turn', () => {
    const state = resolveSessionTailBanner(baseInput({
      session: interrupted,
    }));
    expect(state).toEqual({ kind: 'interrupted' });
  });

  it('keeps the unanswered card instead of offering generic continuation, without hiding errors', () => {
    const session = { ...interrupted, interruptedAwaitingAnswerAt: 2000 };
    expect(resolveSessionTailBanner(baseInput({ session }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({
      session: { ...session, interruptedAwaitingAnswerAt: 1000 },
    }))).toEqual({ kind: 'interrupted' });
    expect(resolveSessionTailBanner(baseInput({
      session, messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' })],
    }))).toMatchObject({ kind: 'error-tail', clientId: 'e1' });
  });

  it('stays quiet when acked, ended, cleared past, or an error tail exists', () => {
    expect(resolveSessionTailBanner(baseInput({
      session: interrupted,
      interruptAcked: true,
    }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({
      session: { ...interrupted, lastTurnEndedAt: 3000 },
    }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({
      session: {
        ...interrupted,
        clearedAt: new Date(3000).toISOString(),
      },
    }))).toBeNull();
    expect(resolveSessionTailBanner(baseInput({
      messages: [errorRow('e1', '2026-01-01T00:00:02.000Z', { message: 'boom' })],
      session: interrupted,
      hiddenErrorClientIds: new Set(['e1']),
    }))).toBeNull();
  });
});

describe('resolveSessionTailBanner — runtime notices', () => {
  const failed = errorRow('e1', '2026-01-01T00:00:01.000Z', { message: 'stream disconnected before completion' });
  const notice = (id: string, createdAt: string) => message({
    id, role: 'assistant', content: 'helper unavailable', createdAt,
    agentMeta: { runtimeNotice: 'codex-helper-unavailable' },
  });
  const notices = [notice('n1', '2026-01-01T00:00:02.000Z'), notice('n2', '2026-01-01T00:00:03.000Z')];

  it('keeps the failure actionable when a reopened task only has notices after it', () => {
    expect(resolveSessionTailBanner(baseInput({ messages: [failed, ...notices] })))
      .toMatchObject({ kind: 'error-tail', clientId: 'e1' });
  });

  it('still ends the failure at a real reply', () => {
    const reply = message({ id: 'a1', role: 'assistant', content: 'done', createdAt: '2026-01-01T00:00:04.000Z' });
    expect(resolveSessionTailBanner(baseInput({ messages: [failed, ...notices, reply] }))).toBeNull();
  });
});
