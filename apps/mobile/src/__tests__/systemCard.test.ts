import { describe, expect, it } from 'vitest';
import {
  MOBILE_LOCAL_SYSTEM_COMMANDS,
  buildMobileSystemCardData,
  commandNeedsRemoteSession,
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
    // 上游过载那条只是干等了 60s、没有任何容量探测; 报「用量已恢复」是假信息, 而
    // 桌面端已经区分开了, 手机端不跟上就会两端说法矛盾(review #844 codex P1)。
    const capacity = formatMobileSystemCard('goal-resumed', { kind: 'capacity-resumed' });
    expect(capacity.title).toBe(i18n.t('message.systemCard.goalCapacityRetry'));
    expect(capacity.title).not.toBe(i18n.t('message.systemCard.goalResumed'));
  });

  it('账号限流续跑仍说「用量已恢复」(重置时刻有账号额度依据)', () => {
    expect(formatMobileSystemCard('goal-resumed', { kind: 'usage-resumed' }).title).toBe(
      i18n.t('message.systemCard.goalResumed'),
    );
    // data 缺失 / 旧记录没有 kind → 沿用原文案。
    expect(formatMobileSystemCard('goal-resumed', undefined).title).toBe(
      i18n.t('message.systemCard.goalResumed'),
    );
  });
});

describe('compact and context-rebuild notices', () => {
  // 2026-12-04: the divider shows the context before and after (plugin engines' own compaction
  // reports both); a size after that is missing or zero (Codex) is unknown, never "all saved".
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
  // Same divider as the desktop: where the task came from and went, and a model it could not keep.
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
  // Unit, 2026-11-18 decision. A newer host can report coverage alongside
  // nativeHistory=fallback. A location-only fixture cannot catch stale copy.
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
    // 只有 content 带 toAgentDeviceId 键才算换电脑;没带仍是「已从 X 切换到 Y」。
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
    // 换电脑的同时换了引擎:位置后带上目标引擎。
    expect(formatMobileSystemCard('agent-switch', {
      ...base,
      toAgentKind: 'codex',
      toAgentDeviceId: null,
      toAgentDeviceName: 'Studio Mac',
    }).title).toBe(
      `${i18n.t('message.systemCard.agentSwitchLocation', { device: 'Studio Mac' })} · Codex`,
    );
    // 用户确认为了先用那台的配额换过去(provider-groups.md §6.2)：与桌面一样写明原因。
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
  // 新建会话的几秒窗口里 composer 全程可用(本 PR 的目的),于是用户可以在会话还没
  // 在被控端建成时发出 slash 命令。要远端的必须挡住(执行只会消费草稿再糊错误卡,
  // 而排队不成立——outbox 的派发动作是 enqueue 一条消息,命令原样入队 agent 会当
  // 普通文本忽略);纯本地卡不该挡,挡了反而破坏「一切正常」的观感。review P1。
  it('只有真正要打被控端的本地命令算(/context)', () => {
    expect(commandNeedsRemoteSession('context', null)).toBe(true);
    for (const name of ['help', 'cost', 'pwd', 'status'] as const) {
      expect(commandNeedsRemoteSession(name, null), name).toBe(false);
    }
  });

  it('desktop 命令一律算(手机端白名单只有 /learn,它就是打被控端的)', () => {
    expect(commandNeedsRemoteSession(null, { name: 'learn' })).toBe(true);
    // 同名 agent-skill 让行时 parse 会返回 null,那条路是普通消息,走 outbox。
    expect(commandNeedsRemoteSession(null, null)).toBe(false);
  });

  it('本地命令清单新增项必须显式归类(防止漏挡)', () => {
    // 这条是清单守卫:以后往 DEFAULT_LOCAL_SYSTEM_COMMANDS 里加命令时,如果它要打
    // 被控端却忘了进 MOBILE_REMOTE_BACKED_LOCAL_COMMANDS,至少这里会提醒有新成员。
    expect(MOBILE_LOCAL_SYSTEM_COMMANDS.map((command) => command.name).sort())
      .toEqual(['context', 'cost', 'help', 'pwd', 'status']);
  });
});
