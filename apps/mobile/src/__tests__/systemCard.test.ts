import { describe, expect, it } from 'vitest';
import {
  MOBILE_LOCAL_SYSTEM_COMMANDS,
  buildMobileSystemCardData,
  commandNeedsRemoteSession,
  formatMobilePluginModelRouteCard,
  formatMobileSystemCard,
  mergeMobileLocalSlashCommands,
  parseMobileLocalSystemCommand,
} from '@/session/systemCard';
import type { InputProjection, RemoteSession } from '@/session/types';
import { i18n } from '@/i18n';

function session(patch: Partial<RemoteSession> = {}): RemoteSession {
  return {
    id: 's1',
    userId: 'u1',
    title: 'Session',
    workingDir: '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    effort: 'medium',
    permissionMode: 'ask',
    fastMode: true,
    status: 'active',
    agentKind: 'cc',
    userSendAt: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...patch,
  };
}

const projection: InputProjection = {
  sessionId: 's1',
  pendingQueue: [],
  steeringQueueClientIds: [],
  queuePaused: false,
  queueExpanded: false,
  queueInteractionLocks: [],
  queueEditLocks: [],
  queueAbortPending: false,
  error: null,
  errorRetryText: null,
    credentialSwitchWait: null,
};

describe('systemCard', () => {
  it('displays the saved credits switch reason as the body of the routing card', () => {
    const reason = '你在智能路由里关掉了 OpenAI-Codex，已自动换来源，这次用的是 credits';
    expect(formatMobileSystemCard('plugin-model-route', {
      pluginName: 'OpenAI Auto',
      outcome: 'routed',
      modelName: 'GPT',
      reason,
    }).body).toBe(reason);
  });

  it('builds a compact single-line summary for mobile route notices without repeating the route name', () => {
    expect(formatMobilePluginModelRouteCard({
      pluginName: 'Google Gemini',
      outcome: 'routed',
      source: 'model-group',
      modelName: 'Gemini 4 Neon · Google Gemini · Workstation',
      reason: 'Primary sources unavailable, using backup',
    })).toEqual({
      kind: 'model-group',
      summaryPrefix: '',
      summaryHighlight: 'Gemini 4 Neon · Google Gemini · Workstation',
      fullTitle: expect.stringContaining('Gemini 4 Neon · Google Gemini · Workstation'),
      reason: 'Primary sources unavailable, using backup',
    });

    expect(formatMobilePluginModelRouteCard({
      pluginName: 'Coding',
      outcome: 'routed',
      source: 'model-group',
      modelName: 'Claude Opus · Anthropic · Workstation',
    })).toMatchObject({
      kind: 'model-group',
      summaryPrefix: 'Coding · ',
      summaryHighlight: 'Claude Opus · Anthropic · Workstation',
    });

    expect(formatMobilePluginModelRouteCard({
      pluginName: 'Coding',
      outcome: 'kept',
      why: 'failed',
      modelName: 'Claude Opus',
    })).toMatchObject({
      kind: 'kept',
      summaryPrefix: '',
    });
  });

  it('detects only mobile-local system slash commands', () => {
    expect(parseMobileLocalSystemCommand('/help')).toBe('help');
    expect(parseMobileLocalSystemCommand('/context ')).toBe('context');
    expect(parseMobileLocalSystemCommand('/compact')).toBeNull();
    expect(parseMobileLocalSystemCommand('/help now')).toBeNull();
  });

  it('keeps mobile-local commands before remote slash commands', () => {
    expect(mergeMobileLocalSlashCommands([
      { kind: 'agent-builtin', name: 'help', description: 'remote help' },
      { kind: 'agent-builtin', name: 'doctor', description: 'remote doctor' },
    ]).map((command) => [command.name, command.description])).toEqual([
      ['help', '显示手机端和远程 agent 命令'],
      ['context', '查看当前任务上下文用量'],
      ['cost', '查看当前任务消耗'],
      ['pwd', '显示当前远程工作目录'],
      ['status', '显示当前任务状态'],
      ['doctor', 'remote doctor'],
    ]);
  });

  it('formats status and context cards from current mobile state', () => {
    const status = formatMobileSystemCard('status', buildMobileSystemCardData('status', {
      projection: { ...projection, pendingQueue: [{ clientId: 'q1' } as never], queuePaused: true },
      session: session(),
    }));

    expect(status).toMatchObject({
      title: 'Session Status',
      rows: expect.arrayContaining([
        { label: 'agent', value: 'Claude Code' },
        { label: 'fast mode', value: 'on' },
        { label: 'queue', value: '1 条 · 已暂停' },
      ]),
    });

    const context = formatMobileSystemCard('context', buildMobileSystemCardData('context', {
      contextUsage: {
        totalTokens: 12000,
        rawMaxTokens: 200000,
        percentage: 6,
        model: 'claude-sonnet-4-6',
        categories: [{ name: 'Messages', tokens: 6000 }],
      },
      session: session(),
    }));
    expect(context.body).toBe('12,000 / 200,000 tokens · 6%');
    expect(context.rows).toEqual([
      { label: 'model', value: 'claude-sonnet-4-6' },
      { label: 'Messages', value: '6,000 tokens · 3.0%' },
    ]);
  });

  it('formats goal-resumed cards separately for usage, capacity, and network recovery', () => {
    expect(formatMobileSystemCard('goal-resumed', { kind: 'usage-resumed' })).toEqual({
      title: i18n.t('message.systemCard.goalResumed'),
      rows: [],
    });
    expect(formatMobileSystemCard('goal-resumed', { kind: 'capacity-resumed' })).toEqual({
      title: i18n.t('message.systemCard.goalCapacityRetry'),
      rows: [],
    });
    expect(formatMobileSystemCard('goal-resumed', { kind: 'network-resumed' })).toEqual({
      title: i18n.t('message.systemCard.goalNetworkResumed'),
      rows: [],
    });
  });

  it('formats desktop compact and command result cards without adding local commands', () => {
    expect(parseMobileLocalSystemCommand('/cmd')).toBeNull();
    expect(parseMobileLocalSystemCommand('/compact')).toBeNull();

    expect(formatMobileSystemCard('compact', {
      detail: 'Compacted 20 messages',
    })).toEqual({
      title: i18n.t('message.systemCard.compact.auto'),
      rows: [],
    });

    expect(formatMobileSystemCard('cmd', {
      command: '/context',
      output: 'Context ok',
    })).toEqual({
      title: 'Command Result',
      rows: [{ label: 'command', value: '/context' }],
      body: 'Context ok',
    });
  });
});

describe('formatMobileSystemCard — goal 续跑卡按原因分说法', () => {
  it('过载续跑说「正在重试目标」, 不说「用量已恢复」', () => {
    const capacity = formatMobileSystemCard('goal-resumed', { kind: 'capacity-resumed' });
    expect(capacity.title).toBe(i18n.t('message.systemCard.goalCapacityRetry'));
    expect(capacity.title).not.toBe(i18n.t('message.systemCard.goalResumed'));
  });

  it('账号限流续跑仍说「用量已恢复」(重置时刻有账号额度依据)', () => {
    expect(formatMobileSystemCard('goal-resumed', { kind: 'usage-resumed' }).title).toBe(
      i18n.t('message.systemCard.goalResumed'),
    );
    expect(formatMobileSystemCard('goal-resumed', undefined).title).toBe(
      i18n.t('message.systemCard.goalResumed'),
    );
  });
});

describe('compact and context-rebuild notices', () => {
  it('shows the context before and after only when both token counts are known', () => {
    for (const postTokens of [undefined, NaN, Infinity, -1, 0, '1000']) {
      expect(formatMobileSystemCard('compact', { preTokens: 25000, postTokens }).title)
        .toBe(i18n.t('message.systemCard.compact.auto'));
    }
    expect(formatMobileSystemCard('compact', {
      trigger: 'manual', preTokens: 25000, postTokens: 1000, durationMs: 2400,
    }).title).toBe([
      i18n.t('message.systemCard.compact.manual'),
      i18n.t('message.systemCard.compact.tokensBeforeAfter', { before: '25.0k', after: '1.0k' }),
      '2.4s',
    ].join(' · '));
    expect(formatMobileSystemCard('compact', { trigger: 'auto', preTokens: 486_723, postTokens: 45_177 }).title)
      .toBe([
        i18n.t('message.systemCard.compact.auto'),
        i18n.t('message.systemCard.compact.tokensBeforeAfter', { before: '486.7k', after: '45.2k' }),
      ].join(' · '));
  });

  it.each([
    ['context-overflow', 'labelOverflow'],
    ['pi-prompt-timeout', 'labelTimeout'],
    ['codex-history-strip', 'labelStrip'],
    ['future-reason', 'labelOverflow'],
  ])('preserves the reason for %s without exposing a handoff as message body', (reason, key) => {
    expect(formatMobileSystemCard('context-rebuild', { reason, handoff: '  ' })).toEqual({
      title: i18n.t(`message.systemCard.contextRebuild.${key}`), rows: [],
    });
  });

  it('preserves the handoff and only labels English when its terminal marker matches', () => {
    const marker = "; the user's new message follows ==";
    for (const [handoff, key] of [
      ['旧交接正文', 'handoffTitle'],
      [`Quoted ${marker}\n旧交接结尾`, 'handoffTitle'],
      [`Summary ${marker}\n`, 'handoffTitleEnglishSource'],
    ]) {
      expect(formatMobileSystemCard('context-rebuild', { handoff })).toMatchObject({
        body: handoff,
        subtitle: i18n.t(`message.systemCard.contextRebuild.${key}`),
      });
    }
  });
});

describe('formatMobileSystemCard — task moved between computers', () => {
  it('names both computers, falling back to a neutral name, and notes a model change', () => {
    expect(formatMobileSystemCard('task-move', { direction: 'in', from: 'Laptop', to: 'Studio' })).toEqual({
      title: i18n.t('message.systemCard.taskMove.moved', { from: 'Laptop', to: 'Studio' }),
      rows: [],
    });
    const other = i18n.t('message.systemCard.taskMove.anotherComputer');
    expect(formatMobileSystemCard('task-move', {
      from: ' ', to: 'Studio', model: { from: 'opus', to: 'sonnet' },
    })).toEqual({
      title: i18n.t('message.systemCard.taskMove.moved', { from: other, to: 'Studio' }),
      rows: [],
      handoffNotice: i18n.t('message.systemCard.taskMove.modelChanged', { from: 'opus', to: 'sonnet' }),
    });
    expect(formatMobileSystemCard('task-move', { model: { from: 'opus' } }).handoffNotice).toBeUndefined();
    expect(formatMobileSystemCard('task-move', { modelHost: 'Laptop' }).handoffNotice)
      .toBe(i18n.t('message.systemCard.taskMove.modelHost', { host: 'Laptop' }));
    expect(formatMobileSystemCard('task-move', { modelHost: ' ' }).handoffNotice)
      .toBe(i18n.t('message.systemCard.taskMove.modelHost', { host: other }));
    expect(formatMobileSystemCard('task-move', { needsModel: true }).handoffNotice)
      .toBe(i18n.t('message.systemCard.taskMove.needsModel'));
  });
  it('says what did not come along, next to a model change, and ignores damaged values', () => {
    const note = (left: unknown, extra = {}) => formatMobileSystemCard('task-move', { left, ...extra }).handoffNotice;
    const list = (value: string) => i18n.t('message.systemCard.taskMove.left', { list: value });
    expect(note({ files: 'rebuildable', history: true, entries: 1, images: 3, queued: 2 }))
      .toBe(list('dependencies and build output, Git history, 1 file or folder, 3 images, 2 queued messages'));
    expect(note({ files: 'all', history: true }, { modelHost: 'Laptop' })).toBe([
      i18n.t('message.systemCard.taskMove.modelHost', { host: 'Laptop' }), list('project files'),
    ].join('\n'));
    for (const left of [null, 'all', {}, { files: 'x', entries: -1, images: '3', queued: 0.5 }])
      expect(note(left)).toBeUndefined();
  });
});

describe('formatMobileSystemCard — 中断自动重连状态', () => {
  const info = { error: 'socket hang up', attempt: 2, maxAttempts: 5, sessionTotal: 3 };
  it('shows live progress, reason, current attempt, and session total', () => {
    expect(formatMobileSystemCard('auto-resume', { ...info, live: true })).toMatchObject({
      title: 'Reconnecting 2/5…',
      subtitle: 'Attempt 2/5 · 3 reconnects in this session',
      body: 'socket hang up',
    });
  });
  it('uses persisted outcome while keeping silent-stop records on their original copy', () => {
    expect(['succeeded', 'failed', undefined].map((outcome) =>
      formatMobileSystemCard('auto-resume', outcome ? { ...info, outcome } : {}).title,
    )).toEqual(['Reconnected', 'Reconnect failed', 'Empty response — resumed automatically']);
  });
});

describe('formatMobileSystemCard — Agent 切换', () => {
  it.each([
    ['complete', 'Full chat history carried over'],
    ['condensed', 'Earlier messages were condensed. The full chat history is still available.'],
    [undefined, 'Continued from summary'],
  ] as const)('prefers reported coverage to the legacy fallback (%s)', (handoffCoverage, value) => {
    const card = formatMobileSystemCard('agent-switch', { nativeHistory: 'fallback', handoffCoverage });
    expect(card.rows).toHaveLength(1);
    expect(card.rows[0].value).toBe(value);
  });
  it('keeps Pi distinct from Claude Code in persisted switch cards', () => {
    expect(formatMobileSystemCard('agent-switch', {
      fromAgentKind: 'pi',
      toAgentKind: 'codex',
      toModel: 'gpt-5.6',
    }).title).toContain('Pi');
  });

  it('describes the new location when the Agent changed computers', () => {
    const base = { fromAgentKind: 'cc', toAgentKind: 'cc', toModel: 'claude-sonnet-4-6' };
    expect(formatMobileSystemCard('agent-switch', base).title).toBe(
      i18n.t('message.systemCard.agentSwitch', { from: 'Claude Code', to: 'Claude Code' }),
    );
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      fromAgentDeviceId: 'device-office-pc',
      toAgentDeviceId: null,
      fromAgentDeviceName: 'Office PC',
      toAgentDeviceName: 'Studio Mac',
    })).toEqual({
      title: i18n.t('message.systemCard.agentSwitchLocation', { device: 'Studio Mac' }),
      rows: [{ label: i18n.t('message.systemCard.modelLabel'), value: 'claude-sonnet-4-6' }],
    });
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      toAgentDeviceId: null,
      toAgentDeviceName: null,
    }).title).toBe(i18n.t('message.systemCard.agentSwitchLocationThisComputer'));
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      toAgentDeviceId: 'device-office-pc',
      toAgentDeviceName: null,
    }).title).toBe(i18n.t('message.systemCard.agentSwitchLocationOtherComputer'));
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      toAgentKind: 'codex',
      toAgentDeviceId: null,
      toAgentDeviceName: 'Studio Mac',
    }).title).toBe(
      `${i18n.t('message.systemCard.agentSwitchLocation', { device: 'Studio Mac' })} · Codex`,
    );
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      toAgentDeviceId: 'device-office-pc',
      toAgentDeviceName: 'Office PC',
      switchReason: 'quota-rebalance',
    }).title).toBe(
      `${i18n.t('message.systemCard.agentSwitchLocation', { device: 'Office PC' })} · ${i18n.t('message.systemCard.agentSwitchLocationQuotaRebalance')}`,
    );
  });
});

describe('commandNeedsRemoteSession', () => {
  it('只有真正要打被控端的本地命令算(/context)', () => {
    expect(commandNeedsRemoteSession('context', null)).toBe(true);
    for (const name of ['help', 'cost', 'pwd', 'status'] as const) {
      expect(commandNeedsRemoteSession(name, null), name).toBe(false);
    }
  });

  it('desktop 命令一律算(手机端白名单只有 /learn,它就是打被控端的)', () => {
    expect(commandNeedsRemoteSession(null, { name: 'learn' })).toBe(true);
    expect(commandNeedsRemoteSession(null, null)).toBe(false);
  });

  it('本地命令清单新增项必须显式归类(防止漏挡)', () => {
    expect(MOBILE_LOCAL_SYSTEM_COMMANDS.map((command) => command.name).sort())
      .toEqual(['context', 'cost', 'help', 'pwd', 'status']);
  });
});

it.each([
  ['complete', 'Session resumed with intervening history'],
  ['condensed', 'Session resumed with condensed updates'],
])('distinguishes resumed history from a fresh handoff (%s)', (handoffCoverage, value) => {
  const card = formatMobileSystemCard('agent-switch', { resumed: true, handoffCoverage });
  expect(card.rows.map(row => row.value)).toContain(value);
});
