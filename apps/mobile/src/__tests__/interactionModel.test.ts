import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { askQuestionOptions } from '@cindy/maker-shared/interaction';
import { i18n } from '@/i18n';
import ts from 'typescript';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import * as mobileInteractionModel from '@/session/interactionModel';
import {
  buildAskQuestionProgressSummary,
  buildAskQuestionReviewPresentation,
  buildAskUserQuestionDecision,
  buildCollapsedPendingInteractionPresentation,
  buildInteractionResolveActionPresentation,
  buildMobilePermissionCardState,
  buildPendingInteractionQueuePresentation,
  buildPermissionDecision,
  buildPermissionDecisionSummary,
  buildPermissionReviewPresentation,
  buildPlanReviewDecision,
  buildPlanReviewDecisionSummary,
  buildPlanReviewEvidencePresentation,
  canCollapsePendingInteraction,
  canStartInteractionResolve,
  encodeMultiSelectAnswer,
  extractPlanOutline,
  formatPermissionInput,
  isPendingInteractionCollapsed,
  isPlanReviewResolveBusy,
  interactionBlocksRemoteComposer,
  interactionKind,
  mergeAskFollowUpIntoDraft,
  normalizeAskQuestions,
  pendingInteractionSummaryText,
  pendingInteractionsBlockRemoteComposer,
  prunePendingInteractionCollapsed,
  remoteInteractionHandling,
  REMOTE_PLUGIN_SETUP_ACTION_KINDS,
  REMOTE_PLUGIN_SETUP_ERROR_CODES,
  REMOTE_PLUGIN_SETUP_PHASES,
  permissionRiskSummary,
  permissionTitle,
  selectActivePendingInteraction,
  selectPendingInteractionByRequestId,
  selectionFromAnswer,
  sessionScopedPermissionSuggestions,
  shouldUseFullHeightPendingInteractionSurface,
  sortPendingInteractions,
  togglePendingInteractionCollapsed,
} from '@/session/interactionModel';
import { askQuestionsIdentity, clearAskUserDraft, saveAskUserDraft, type AskUserDraft } from '@/session/interactionDraftStore';
import type { PendingInteraction } from '@/session/types';

const AUTHORITATIVE = { authoritative: true } as const;
const NOT_AUTHORITATIVE = { authoritative: false } as const;

beforeAll(async () => {
  await i18n.changeLanguage('zh-CN');
});

describe('interactionModel', () => {
  it('projects resolve button state for mobile pending interaction actions', () => {
    expect(buildInteractionResolveActionPresentation({
      label: '确认提交',
      requestId: 'issue-1',
      invalidReason: '补齐标题和正文后才能提交。',
    })).toEqual({
      disabled: true,
      disabledReason: '补齐标题和正文后才能提交。',
      label: '确认提交',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '允许一次',
      confirmLabel: '确认允许一次',
      armed: true,
      requestId: 'permission-1',
    })).toEqual({
      disabled: false,
      disabledReason: null,
      label: '确认允许一次',
    });

    expect(buildInteractionResolveActionPresentation({
      label: '提交',
      requestId: 'ask-1',
      busy: true,
    })).toMatchObject({
      disabled: true,
      disabledReason: '正在把决定回传到电脑端，请不要重复提交。',
      label: '提交中',
    });
  });

  it('reuses shared requestId duplicate-submit guard', () => {
    expect(canStartInteractionResolve({
      requestId: 'ask-1',
      submittingRequestId: null,
    })).toBe(true);
    expect(canStartInteractionResolve({
      requestId: 'ask-1',
      submittingRequestId: 'ask-1',
    })).toBe(false);
  });

  it('builds mobile decision summaries for pending interaction cards', () => {
    expect(buildPermissionDecisionSummary({
      toolName: 'Bash',
      riskSummary: null,
      canAlwaysAllow: true,
    })).toEqual({
      title: '可以只允许一次，也可以本任务总是允许',
      detail: '工具: Bash',
    });
    expect(buildPermissionDecisionSummary({
      toolName: 'Bash',
      riskSummary: 'danger',
      canAlwaysAllow: false,
    }).title).toBe('高风险授权需要二次确认');

    expect(buildAskQuestionProgressSummary({
      currentIndex: 1,
      total: 3,
      multiSelect: true,
    })).toEqual({
      title: '第 2/3 个问题',
      detail: '可多选，也可以输入其他回答。',
    });

    expect(buildPlanReviewDecisionSummary({
      outlineCount: 2,
      hasFilePath: true,
      edited: false,
    })).toEqual({
      title: '批准后电脑端会按计划继续执行',
      detail: '2 个章节 · 有计划文件',
    });
    expect(buildPlanReviewDecisionSummary({
      outlineCount: 0,
      hasFilePath: false,
      edited: true,
    })).toMatchObject({
      title: '已编辑计划，批准后按当前版本执行',
      detail: '无章节目录 · 无计划文件路径',
    });

  });

  it('formats permission requests like the desktop prompt', () => {
    expect(formatPermissionInput('Bash', { command: 'pnpm test' })).toBe('pnpm test');
    expect(formatPermissionInput('Write', { file_path: '/repo/a.ts', content: 'x' })).toBe('/repo/a.ts');
    expect(permissionTitle({ kind: 'permission', requestId: 'p1', toolName: 'Bash' })).toBe(
      '允许使用 Bash?',
    );
  });

  it('projects compact permission review evidence through the shared mobile model', () => {
    const presentation = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p1',
      displayName: 'Shell',
      toolName: 'Bash',
      description: 'Run the requested test command.',
      input: { command: 'pnpm --filter mobile test' },
    });

    expect(presentation).toEqual({
      autoReviewUnavailable: false,
      autoReviewReason: null,
      canAlwaysAllow: false,
      code: 'pnpm --filter mobile test',
      description: 'Run the requested test command.',
      riskSummary: null,
      summary: {
        title: '允许后电脑端会继续执行',
        detail: '工具: Bash',
      },
      title: '允许运行这条命令？',
      toolName: 'Bash',
    });
  });

  it('localizes auto-review unavailable confirmation copy instead of the English fallback', () => {
    const presentation = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-unavailable',
      toolName: 'Bash',
      description: 'Automatic review could not finish, so this action needs your confirmation.',
      metadata: { autoReviewUnavailable: true },
      input: { command: 'npx tsc --noEmit' },
    });
    expect(presentation.autoReviewUnavailable).toBe(true);

    expect(i18n.t('interaction.permission.autoReviewUnavailable')).not.toBe(
      'interaction.permission.autoReviewUnavailable',
    );
  });

  it('projects ask question review presentation through the shared mobile model', () => {
    const presentation = buildAskQuestionReviewPresentation({
      currentIndex: 1,
      questions: [
        { question: 'First?' },
        {
          header: 'Mock',
          question: 'Continue the mobile fixture?',
          options: [
            { label: 'Continue', description: 'Keep the fixture moving.' },
            { label: 'Pause', description: 'Stop after this step.' },
          ],
        },
      ],
    });

    expect(presentation).toMatchObject({
      allowsCustomAnswer: true,
      currentIndex: 1,
      currentNumber: 2,
      header: 'Mock',
      multiSelect: false,
      optionCount: 2,
      pageLabel: '2/2',
      summary: {
        title: '第 2/2 个问题',
        detail: '选择一个回答，或输入其他回答。',
      },
      title: 'Continue the mobile fixture?',
      totalCount: 2,
    });
  });

  it('keeps Host-owned decision builders out of the mobile adapter', () => {
    expect('buildIssueConfirmReviewPresentation' in mobileInteractionModel).toBe(false);
    expect('buildIssueConfirmDecision' in mobileInteractionModel).toBe(false);
    expect('normalizeIssueConfirm' in mobileInteractionModel).toBe(false);
  });

  it('keeps plugin setup nonblocking and terminal setup read-only', () => {
    expect(remoteInteractionHandling({ request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 2, terminal: true } })).toBe('desktop-only');
    expect(interactionBlocksRemoteComposer({ request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } })).toBe(false);
    expect(interactionBlocksRemoteComposer({ request: { kind: 'permission', requestId: 'perm-1' } })).toBe(true);
  });

  it('keeps every plugin setup phase, error code and action kind translated in all locales', async () => {
    const previous = i18n.language;
    try {
      for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"]) {
        await i18n.changeLanguage(locale);
        for (const phase of REMOTE_PLUGIN_SETUP_PHASES) {
          const key = `interaction.pluginSetup.phase.${phase}`;
          expect(i18n.t(key), `${locale} ${key}`).not.toBe(key);
        }
        for (const code of REMOTE_PLUGIN_SETUP_ERROR_CODES) {
          const key = `interaction.pluginSetup.error.${code}`;
          expect(i18n.t(key), `${locale} ${key}`).not.toBe(key);
        }
        for (const kind of REMOTE_PLUGIN_SETUP_ACTION_KINDS) {
          if (kind === 'inline_form') continue;
          const key = `interaction.pluginSetup.action.${kind}`;
          expect(i18n.t(key), `${locale} ${key}`).not.toBe(key);
        }
        for (const key of [
          'interaction.pluginSetup.completeOnDesktop',
          'interaction.pluginSetup.chooseOne',
          'interaction.pluginSetup.progress',
          'interaction.pluginSetup.desktopActionHint',
          'interaction.pluginSetup.inlineFormAction',
          'interaction.pluginSetup.inlineFormActionGeneric',
          'interaction.pluginSetup.a11ySeparator',
        ]) {
          expect(i18n.t(key), `${locale} ${key}`).not.toBe(key);
        }
      }
    } finally {
      await i18n.changeLanguage(previous);
    }
  });

  it('localizes queue titles and kind labels instead of rendering the shared Chinese defaults', () => {
    for (const lang of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"]) {
      const bundle = JSON.parse(readFileSync(resolve(process.cwd(), `src/i18n/locales/${lang}/interaction.json`), 'utf8'));
      for (const kind of ['permission', 'ask_user_question', 'plan_review', 'issue_confirm', 'plugin_setup', 'fallback']) {
        expect(bundle.kinds?.[kind]?.title, `${lang}/${kind}.title`).toBeTruthy();
        expect(bundle.kinds?.[kind]?.label, `${lang}/${kind}.label`).toBeTruthy();
      }
      for (const key of ['queuePositionCurrent', 'queuePositionNext', 'queuePositionNth']) {
        expect(bundle.panel?.[key], `${lang}/panel.${key}`).toBeTruthy();
      }
      expect(bundle.panel?.queuePositionNth, `${lang}/panel.queuePositionNth`).toContain('{{index}}');
    }
  });

  it('keys mobile composer blocking off the whole pending set', () => {
    const page = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
    const tree = ts.createSourceFile('session.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let initializer: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isVariableDeclaration(node) && node.name.getText(tree) === 'pendingInteractionBlocksComposer') initializer = node.initializer;
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (!initializer) throw new Error('Missing production pending composer gate');
    const blocks = new Function('pendingInteractionsBlockRemoteComposer', 'pending', 'collapsedPendingRequestIds = []', 'return (' + initializer.getText(tree) + ')');
    const pending = [{ request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } }, { request: { kind: 'permission', requestId: 'perm-1' } }];
    expect(blocks(pendingInteractionsBlockRemoteComposer, pending)).toBe(true);
    expect(blocks(pendingInteractionsBlockRemoteComposer, pending.slice(0, 1))).toBe(false);
    const ask = { request: { kind: 'ask_user_question', requestId: 'ask-1' } };
    expect(blocks(pendingInteractionsBlockRemoteComposer, [ask])).toBe(true);
    expect(blocks(pendingInteractionsBlockRemoteComposer, [ask], ['ask-1'])).toBe(false);
    expect(blocks(pendingInteractionsBlockRemoteComposer, [...pending, ask], ['ask-1'])).toBe(true);
    expect(pendingInteractionsBlockRemoteComposer([
      { request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } },
      { request: { kind: 'permission', requestId: 'perm-1' } },
    ])).toBe(true);
    expect(pendingInteractionsBlockRemoteComposer([
      { request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } },
    ])).toBe(false);
  });

  it('flags high-risk shell permission requests for mobile confirmation', () => {
    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p1',
      toolName: 'Bash',
      input: { command: 'pnpm test' },
    })).toBeNull();

    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p2',
      toolName: 'Bash',
      input: { command: 'git reset --hard HEAD && rm -rf node_modules' },
    })).toContain('可能修改系统');

    expect(permissionRiskSummary({
      kind: 'permission',
      requestId: 'p3',
      toolName: 'Read',
      input: { file_path: '/repo/app.ts' },
    })).toBeNull();
  });

  it('keeps high-risk mobile permissions to allow-once confirmation only', () => {
    const presentation = buildPermissionReviewPresentation({
      kind: 'permission',
      requestId: 'p-high',
      toolName: 'Bash',
      input: { command: 'git reset --hard HEAD && rm -rf node_modules' },
      suggestions: [{ destination: 'session', rules: [{ toolName: 'Bash' }] }],
    });

    expect(presentation.canAlwaysAllow).toBe(true);
    expect(buildMobilePermissionCardState({
      armedDecision: null,
      presentation,
    })).toMatchObject({
      canShowAlwaysAllow: false,
      isHighRisk: true,
      riskWarningText: expect.stringContaining('可能修改系统'),
      title: '允许运行这条命令？',
    });
    expect(buildMobilePermissionCardState({
      armedDecision: 'allow-once',
      presentation,
    })).toMatchObject({
      canShowAlwaysAllow: false,
      isHighRisk: true,
      riskWarningText: '确认允许后才会把决定回传到电脑端。',
      title: '确认高风险操作',
    });
  });

  it('keeps plan review retryable after a failed remote response', () => {
    expect(isPlanReviewResolveBusy({ busy: true })).toBe(true);
    expect(isPlanReviewResolveBusy({ busy: false })).toBe(false);
    expect(buildInteractionResolveActionPresentation({
      label: '批准执行',
      requestId: 'plan-1',
      busy: isPlanReviewResolveBusy({ busy: false }),
    })).toMatchObject({
      disabled: false,
      label: '批准执行',
    });
  });

  it('keys mobile full-height plan layout off the selected pending request', () => {
    const interactions: PendingInteraction[] = [
      { persistId: 'plan', request: { kind: 'plan_review', requestId: 'plan-1' } },
      { persistId: 'ask', request: { kind: 'ask_user_question', requestId: 'ask-1' } },
    ];

    expect(selectPendingInteractionByRequestId(interactions, 'ask-1')).toBe(interactions[0]);
    const selectedAsk = selectPendingInteractionByRequestId(interactions.slice(1), 'ask-1');
    const selectedPlan = selectPendingInteractionByRequestId(interactions, 'plan-1');

    expect(selectedAsk?.request.requestId).toBe('ask-1');
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: selectedAsk ? interactionKind(selectedAsk) : null,
      planViewerState: 'expanded',
    })).toBe(false);
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: selectedPlan ? interactionKind(selectedPlan) : null,
      planViewerState: 'expanded',
    })).toBe(true);
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: selectedPlan ? interactionKind(selectedPlan) : null,
      planViewerState: 'half',
    })).toBe(false);
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: selectedPlan ? interactionKind(selectedPlan) : null,
      collapsed: true,
      planViewerState: 'expanded',
    })).toBe(false);
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: 'issue_confirm', planViewerState: 'half',
    })).toBe(true);
    expect(shouldUseFullHeightPendingInteractionSurface({
      activeKind: 'issue_confirm', planViewerState: 'half', collapsed: true,
    })).toBe(false);
  });

  it('keeps the pending collapse intent per request and survives list churn', () => {
    const pending = [
      { request: { kind: 'ask_user_question', requestId: 'ask-1', questions: [{ question: '按哪种方式做?' }] } },
      { request: { kind: 'permission', requestId: 'perm-1', toolName: 'Bash' } },
    ] as unknown as PendingInteraction[];

    expect(isPendingInteractionCollapsed([], 'ask-1')).toBe(false);
    expect(isPendingInteractionCollapsed(['ask-1'], null)).toBe(false);

    const collapsed = togglePendingInteractionCollapsed([], 'ask-1');
    expect(collapsed).toEqual(['ask-1']);
    expect(isPendingInteractionCollapsed(collapsed, 'ask-1')).toBe(true);
    expect(isPendingInteractionCollapsed(collapsed, 'perm-1')).toBe(false);
    expect(togglePendingInteractionCollapsed(collapsed, 'ask-1')).toEqual([]);

    expect(prunePendingInteractionCollapsed(collapsed, pending, AUTHORITATIVE)).toBe(collapsed);
    expect(prunePendingInteractionCollapsed(collapsed, [pending[1]!], AUTHORITATIVE)).toEqual([]);
    const empty: readonly string[] = [];
    expect(prunePendingInteractionCollapsed(empty, [], AUTHORITATIVE)).toBe(empty);
  });

  it('prunes the collapse intent only under an authoritative pending snapshot', () => {
    const collapsed = ['ask-1', 'perm-1'];

    expect(prunePendingInteractionCollapsed(collapsed, [], NOT_AUTHORITATIVE)).toBe(collapsed);
    expect(prunePendingInteractionCollapsed(collapsed, [], AUTHORITATIVE)).toEqual([]);

    const restored = [
      { request: { kind: 'ask_user_question', requestId: 'ask-1', questions: [{ question: '还在等回答' }] } },
    ] as unknown as PendingInteraction[];
    expect(prunePendingInteractionCollapsed(collapsed, restored, AUTHORITATIVE)).toEqual(['ask-1']);
    expect(prunePendingInteractionCollapsed(collapsed, restored, NOT_AUTHORITATIVE)).toBe(collapsed);

    const many = Array.from({ length: 12 }, (_, i) => `req-${i}`);
    const bounded = prunePendingInteractionCollapsed(many, [], NOT_AUTHORITATIVE);
    expect(bounded).toHaveLength(8);
    expect(bounded[0]).toBe('req-4');
    expect(bounded[7]).toBe('req-11');
  });

  it('keeps the collapsed bar screen-reader label on the question the user is actually on', () => {
    const item = {
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-label-1',
        questions: [{ question: '第一问是什么' }, { question: '第二问是什么' }],
      },
    } as unknown as PendingInteraction;

    const first = buildCollapsedPendingInteractionPresentation({
      item,
      queueTitle: '等待回答',
      requestId: 'ask-label-1',
    });
    expect(first.summaryText).toBe('第一问是什么');
    expect(first.accessibilityLabel).toContain('第一问是什么');

    const identity = askQuestionsIdentity(normalizeAskQuestions(item.request.questions));
    saveAskUserDraft('ask-label-1', {
      answers: {},
      currentIndex: 1,
      customInput: '',
      questionsIdentity: identity,
      selectedLabels: [],
      showCustomInput: false,
    });
    const second = buildCollapsedPendingInteractionPresentation({
      item,
      queueTitle: '等待回答',
      requestId: 'ask-label-1',
    });
    expect(second.summaryText).toBe('第二问是什么');
    expect(second.accessibilityLabel).toContain('第二问是什么');
    expect(second.accessibilityLabel).not.toContain('第一问是什么');

    const replaced = buildCollapsedPendingInteractionPresentation({
      item: { request: {
        kind: 'ask_user_question',
        requestId: 'ask-label-1',
        questions: [{ question: '新的第一问' }, { question: '新的第二问' }],
      } } as unknown as PendingInteraction,
      queueTitle: '等待回答',
      requestId: 'ask-label-1',
    });
    expect(replaced.summaryText).toBe('新的第一问');
    clearAskUserDraft('ask-label-1');

    const fallback = buildCollapsedPendingInteractionPresentation({
      item: { request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 } } as unknown as PendingInteraction,
      queueTitle: '电脑端处理',
      requestId: 'setup-1',
    });
    expect(fallback.summaryText).toBeNull();
    expect(fallback.accessibilityLabel).toContain('电脑端处理');
  });

  it('offers the collapse affordance only for requests the phone can actually resolve', () => {
    expect(canCollapsePendingInteraction({
      request: { kind: 'ask_user_question', requestId: 'ask-1', questions: [{ question: 'q' }] },
    } as unknown as PendingInteraction)).toBe(true);
    expect(canCollapsePendingInteraction({
      request: { kind: 'permission', requestId: 'perm-1', toolName: 'Bash' },
    } as unknown as PendingInteraction)).toBe(true);
    expect(canCollapsePendingInteraction({
      request: { kind: 'plan_review', requestId: 'plan-1', plan: 'x' },
    } as unknown as PendingInteraction)).toBe(true);
    expect(canCollapsePendingInteraction({
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 },
    } as unknown as PendingInteraction)).toBe(false);
    expect(canCollapsePendingInteraction({
      request: { kind: 'issue_confirm', requestId: 'issue-1' },
    } as unknown as PendingInteraction)).toBe(false);
    expect(canCollapsePendingInteraction(null)).toBe(false);
  });

  it('summarizes what each pending kind is waiting on, without shared Chinese defaults', () => {
    expect(pendingInteractionSummaryText({
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-1',
        questions: [{ question: '手机来源提示这一条，按哪种方式做?' }, { question: '第二问' }],
      },
    } as unknown as PendingInteraction)).toBe('手机来源提示这一条，按哪种方式做?');
    expect(pendingInteractionSummaryText({
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-1b',
        questions: [{ question: '第一问' }, { question: '第二问' }, { question: '第三问' }],
      },
    } as unknown as PendingInteraction, 2)).toBe('第三问');
    expect(pendingInteractionSummaryText({
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-1c',
        questions: [{ question: '第一问' }, { question: '第二问' }],
      },
    } as unknown as PendingInteraction, 9)).toBe('第二问');
    expect(pendingInteractionSummaryText({
      request: {
        kind: 'ask_user_question',
        requestId: 'ask-1d',
        questions: [{ question: '第一问' }, { question: '第二问' }],
      },
    } as unknown as PendingInteraction, Number.NaN)).toBe('第一问');
    expect(pendingInteractionSummaryText({
      request: { kind: 'permission', requestId: 'perm-1', toolName: 'Bash', title: '允许使用 Bash?' },
    } as unknown as PendingInteraction)).toBe('Bash');
    expect(pendingInteractionSummaryText({
      request: { kind: 'plan_review', requestId: 'plan-1', plan: '\n## 重构 InteractionPanel\n- 第一步' },
    } as unknown as PendingInteraction)).toBe('重构 InteractionPanel');
    expect(pendingInteractionSummaryText({
      request: { kind: 'plan_review', requestId: 'plan-2', plan: '   ', planFilePath: 'docs/plan.md' },
    } as unknown as PendingInteraction)).toBe('docs/plan.md');
    const long = pendingInteractionSummaryText({
      request: { kind: 'ask_user_question', requestId: 'ask-2', questions: [{ question: 'x'.repeat(200) }] },
    } as unknown as PendingInteraction);
    expect(long).toHaveLength(80);
    expect(long?.endsWith('…')).toBe(true);
    expect(pendingInteractionSummaryText({
      request: { kind: 'plugin_setup', requestId: 'setup-1', revision: 1 },
    } as unknown as PendingInteraction)).toBeNull();
  });

  it.each(['markDeviceOffline', 'markDevicesOffline', 'removeDevice', 'clear'] as const)('revokes pending authority through %s and publishes a fresh empty snapshot', (action) => {
    remoteSessionStore.clear();
    remoteSessionStore.setDeviceSessions('d1', 'Desktop', [{ id: 's1', name: 'Fixture', status: 'active' } as never]);
    remoteSessionStore.setPendingInteractions('s1', []);
    expect(remoteSessionStore.hasAuthoritativePendingInteractions('s1')).toBe(true);
    if (action === 'clear') remoteSessionStore.clear();
    else if (action === 'markDevicesOffline') remoteSessionStore.markDevicesOffline(['d1']);
    else remoteSessionStore[action]('d1');
    expect(remoteSessionStore.hasAuthoritativePendingInteractions('s1')).toBe(false);
    let notifications = 0;
    const unsubscribe = remoteSessionStore.subscribe(() => { notifications++; });
    try {
      remoteSessionStore.setPendingInteractions('s1', []);
      expect(remoteSessionStore.hasAuthoritativePendingInteractions('s1')).toBe(true);
      expect(notifications).toBe(1);
      remoteSessionStore.setPendingInteractions('s1', []);
      expect(notifications).toBe(1);
    } finally { unsubscribe(); remoteSessionStore.clear(); }
  });

  it('translates the collapse affordances in every locale', async () => {
    const previous = i18n.language;
    try {
      for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"]) {
        await i18n.changeLanguage(locale);
        for (const key of [
          'interaction.panel.collapse',
          'interaction.panel.collapsePendingCard',
          'interaction.panel.collapsedHint',
        ]) {
          expect(i18n.t(key), `${locale} ${key}`).not.toBe(key);
        }
        const expanded = i18n.t('interaction.panel.expandPendingCard', { title: 'Fixture question' });
        expect(expanded, `${locale} expandPendingCard`).toContain('Fixture question');
      }
    } finally {
      await i18n.changeLanguage(previous);
    }

    for (const lang of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', "es", "fr", "de", "pt-PT", "pt-BR"]) {
      const bundle = JSON.parse(readFileSync(resolve(process.cwd(), `src/i18n/locales/${lang}/interaction.json`), 'utf8'));
      expect(bundle.panel?.expandPendingCard, `${lang}/panel.expandPendingCard`).toContain('{{title}}');
      expect(bundle.panel?.collapseQuestionCard, `${lang}/panel.collapseQuestionCard`).toBeUndefined();
      expect(bundle.panel?.expandQuestionCard, `${lang}/panel.expandQuestionCard`).toBeUndefined();
    }
  });

  it('serializes permission allow-once, deny, and session scoped suggestions', () => {
    const sessionRule = { destination: 'session', rules: [{ toolName: 'Bash' }] };
    const projectRule = { destination: 'project', rules: [{ toolName: 'Bash' }] };
    const suggestions = sessionScopedPermissionSuggestions([sessionRule, projectRule, null]);

    expect(suggestions).toEqual([sessionRule]);
    expect(buildPermissionDecision('allow')).toMatchObject({
      kind: 'permission',
      behavior: 'allow',
    });
    expect(buildPermissionDecision('deny', { reason: 'User denied' })).toMatchObject({
      kind: 'permission',
      behavior: 'deny',
      reason: 'User denied',
    });
    expect(buildPermissionDecision('allow', { permissionUpdates: suggestions })).toMatchObject({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [sessionRule],
    });
  });

  it('normalizes AskUserQuestion payload and keeps desktop multi-select encoding', () => {
    const questions = normalizeAskQuestions([
      {
        question: '用哪个库?',
        header: '选择',
        multiSelect: true,
        options: [
          { label: 'React Native', description: '原生端' },
          { label: 'Expo' },
        ],
      },
      { question: 123 },
    ]);

    expect(questions).toHaveLength(1);
    const answer = encodeMultiSelectAnswer(
      questions[0].options ?? [],
      new Set(['Expo']),
      '自定义',
    );
    expect(answer).toBe(JSON.stringify(['Expo', '自定义']));
    expect(selectionFromAnswer(questions[0], answer)).toMatchObject({
      customInput: '自定义',
      showCustomInput: true,
    });
    expect(buildAskUserQuestionDecision({ '用哪个库?': answer })).toEqual({
      kind: 'ask_user_question',
      answers: { '用哪个库?': answer },
    });
  });

  it('serializes plan review approve and feedback decisions', () => {
    expect(buildPlanReviewDecision(true, '# Plan')).toEqual({
      kind: 'plan_review',
      behavior: 'allow',
      editedPlan: '# Plan',
      reason: undefined,
    });
    expect(buildPlanReviewDecision(false, '# Plan', '补测试')).toEqual({
      kind: 'plan_review',
      behavior: 'deny',
      editedPlan: undefined,
      reason: '补测试',
    });
  });

  it('projects compact plan review evidence through the shared mobile model', () => {
    const presentation = buildPlanReviewEvidencePresentation({
      edited: false,
      filePath: 'C:\\repo\\xdt-maker\\plans\\mobile-remote-control.md',
      maxOutlineItems: 1,
      plan: [
        '# 主窗口',
        '先处理 pending 请求。',
        '## 测试',
        '覆盖视觉基线。',
      ].join('\n'),
    });

    expect(presentation).toMatchObject({
      compactPath: '.../mobile-remote-control.md',
      fileName: 'mobile-remote-control.md',
      outlineOverflowCount: 1,
      outlineTotalCount: 2,
      summary: {
        title: '批准后电脑端会按计划继续执行',
        detail: '2 个章节 · 有计划文件',
      },
    });
    expect(presentation.outlineItems).toHaveLength(1);
    expect(presentation.outlineItems[0]).toMatchObject({
      title: '主窗口',
      preview: '先处理 pending 请求。',
    });
  });

  it('matches the desktop pending-interaction priority order', () => {
    const interactions: PendingInteraction[] = [
      { request: { kind: 'issue_confirm', requestId: 'issue-1' } },
      { request: { kind: 'ask_user_question', requestId: 'ask-1' } },
      { request: { kind: 'permission', requestId: 'permission-1' } },
      { request: { kind: 'plan_review', requestId: 'plan-1' } },
      { request: { kind: 'custom', requestId: 'custom-1' } },
    ];

    expect(sortPendingInteractions(interactions).map((item) => item.request.requestId)).toEqual([
      'plan-1',
      'permission-1',
      'ask-1',
      'issue-1',
      'custom-1',
    ]);
    expect(selectActivePendingInteraction(interactions)?.request.requestId).toBe('plan-1');
    expect(selectActivePendingInteraction([])).toBeNull();
  });

  it('projects the pending interaction queue for the mobile header', () => {
    const presentation = buildPendingInteractionQueuePresentation([
      { request: { kind: 'ask_user_question', requestId: 'ask-1' } },
      { request: { kind: 'permission', requestId: 'permission-1' } },
      { request: { kind: 'plan_review', requestId: 'plan-1' } },
    ]);

    expect(presentation).toMatchObject({
      countLabel: '3 个',
      hint: '先看计划，必要时反馈修改，确认后电脑端才继续执行。',
      title: '需要确认执行计划',
      items: [
        { label: '计划', positionLabel: '当前', requestId: 'plan-1' },
        { label: '授权', positionLabel: '接着', requestId: 'permission-1' },
        { label: '问题', positionLabel: '第 3', requestId: 'ask-1' },
      ],
    });
  });

  it('extracts plan outline from desktop-supported markdown headings', () => {
    const outline = extractPlanOutline([
      '# 总览',
      '先处理登录和连接。',
      '```ts',
      '## 代码里的假标题',
      '```',
      '## 交互细节 ##',
      '保留桌面端语义。',
      '#### 太深的标题',
      '### 测试',
    ].join('\n'));

    expect(outline).toEqual([
      {
        id: 'plan-heading-1',
        title: '总览',
        level: 1,
        line: 1,
        preview: '先处理登录和连接。',
      },
      {
        id: 'plan-heading-6',
        title: '交互细节',
        level: 2,
        line: 6,
        preview: '保留桌面端语义。',
      },
      {
        id: 'plan-heading-9',
        title: '测试',
        level: 3,
        line: 9,
        preview: '',
      },
    ]);
  });

  it('ignores headings inside tilde fences when extracting plan outline', () => {
    expect(extractPlanOutline([
      '~~~',
      '# fenced',
      '~~~',
      '## Real',
    ].join('\n'))).toEqual([
      {
        id: 'plan-heading-4',
        title: 'Real',
        level: 2,
        line: 4,
        preview: '',
      },
    ]);
  });

});

describe('resolveInteractionResilient', () => {
  const noSleep = async () => undefined;
  const pendingItem = (requestId: string) => ({ request: { requestId } });

  it.each(['ask_user_question', 'plan_review'])('does not treat a rejected %s receipt as success even when the request is absent', async (kind) => {
    let queries = 0;
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => ({ accepted: false }),
      getPendingInteractions: async () => { queries++; return []; },
    }, 's1', 'req-1', { kind }, { sleep: noSleep })).rejects.toThrow(i18n.t('interaction.panel.decisionNotAccepted'));
    expect(queries).toBe(0);
  });

  it.each([{ accepted: true }, undefined])('accepts a successful or legacy receipt %j', async (receipt) => {
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => receipt,
      getPendingInteractions: async () => { throw new Error('should not reconcile'); },
    }, 's1', 'req-1', {}, { sleep: noSleep })).resolves.toBeUndefined();
  });

  it('NOT_CONNECTED(请求未出本机)自动重试直到成功,不触发权威查询', async () => {
    let resolveCalls = 0;
    let pendingCalls = 0;
    await mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        resolveCalls++;
        if (resolveCalls < 3) throw Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' });
      },
      getPendingInteractions: async () => {
        pendingCalls++;
        return [];
      },
    }, 's1', 'req-1', { behavior: 'allow' }, { sleep: noSleep });
    expect(resolveCalls).toBe(3);
    expect(pendingCalls).toBe(0);
  });

  it('BACKPRESSURE 自动退避重试，被控端未执行时不误报失败', async () => {
    let resolveCalls = 0;
    await mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        resolveCalls++;
        if (resolveCalls === 1) {
          throw Object.assign(new Error('buffer full'), { code: 'BACKPRESSURE' });
        }
      },
      getPendingInteractions: async () => {
        throw new Error('权威查询不应触发');
      },
    }, 's1', 'req-1', { behavior: 'allow' }, { sleep: noSleep });
    expect(resolveCalls).toBe(2);
  });

  it('歧义失败(超时)后 requestId 已不在 pending → 视为已生效,按成功收敛', async () => {
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        throw Object.assign(new Error('no invoke-result within 30000ms'), { code: 'INVOKE_TIMEOUT' });
      },
      getPendingInteractions: async () => [pendingItem('req-other')],
    }, 's1', 'req-1', {}, { sleep: noSleep })).resolves.toBeUndefined();
  });

  it('歧义失败后 requestId 仍在 pending → 抛原错误,面板保持可重试', async () => {
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        throw Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' });
      },
      getPendingInteractions: async () => [pendingItem('req-1')],
    }, 's1', 'req-1', {}, { sleep: noSleep })).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  });

  it('权威查询也失败 → 抛原错误(不吞掉、不误判成功)', async () => {
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        throw Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' });
      },
      getPendingInteractions: async () => {
        throw new Error('also offline');
      },
    }, 's1', 'req-1', {}, { sleep: noSleep })).rejects.toMatchObject({ code: 'INVOKE_TIMEOUT' });
  });

  it('重复提交被拒(desktop 已解决)但 pending 已空 → 自愈为成功', async () => {
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        throw new Error('unknown interaction request');
      },
      getPendingInteractions: async () => [],
    }, 's1', 'req-1', {}, { sleep: noSleep })).resolves.toBeUndefined();
  });

  it('NOT_CONNECTED 重试耗尽后同样走权威查询分辨', async () => {
    let resolveCalls = 0;
    await expect(mobileInteractionModel.resolveInteractionResilient({
      resolveInteraction: async () => {
        resolveCalls++;
        throw Object.assign(new Error('not connected'), { code: 'NOT_CONNECTED' });
      },
      getPendingInteractions: async () => [pendingItem('req-1')],
    }, 's1', 'req-1', {}, { sleep: noSleep })).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    expect(resolveCalls).toBe(4);
  });
});

describe('mergeAskFollowUpIntoDraft', () => {
  const questions = normalizeAskQuestions([
    { id: 'q1', question: 'First?', options: [{ label: 'Red' }, { label: 'Green' }] },
    { id: 'q2', question: 'Second?', options: [{ label: 'Blue' }, { label: 'Yellow' }] },
  ]);
  const identity = askQuestionsIdentity(questions);
  const existing = (draft: Partial<AskUserDraft>): AskUserDraft => ({
    answers: {}, currentIndex: 0, customInput: '', questionsIdentity: identity, selectedLabels: [], showCustomInput: false,
    ...draft,
  });

  it('moves the live card to the answered question with that answer selected', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, null, identity)).toEqual({
      answers: { q2: 'Blue' }, currentIndex: 1, customInput: '', questionsIdentity: identity,
      selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('keeps the answers and confirmations the live card already holds', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, existing({
      answers: { q1: 'Red' }, confirmedKeys: ['q1'], selectedLabels: ['Red'],
    }), identity)).toEqual({
      answers: { q1: 'Red', q2: 'Blue' }, confirmedKeys: ['q1'], currentIndex: 1, customInput: '',
      questionsIdentity: identity, selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('lets the follow-up answer replace an unconfirmed answer to the same question', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, existing({
      answers: { q2: 'Yellow' }, currentIndex: 1, selectedLabels: ['Yellow'],
    }), identity)).toMatchObject({ answers: { q2: 'Blue' }, currentIndex: 1, selectedLabels: ['Blue'] });
  });

  it('opens the custom input with a typed follow-up answer', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'use violet' }, null, identity)).toMatchObject({
      answers: { q2: 'use violet' }, currentIndex: 1, selectedLabels: [], customInput: 'use violet', showCustomInput: true,
    });
  });

  it('restores every label of a multi-select follow-up answer', () => {
    const multi = normalizeAskQuestions([
      { id: 'q1', question: 'First?', options: [{ label: 'Red' }, { label: 'Green' }] },
      { id: 'q2', question: 'Second?', multiSelect: true, options: [{ label: 'Blue' }, { label: 'Yellow' }] },
    ]);
    const answer = encodeMultiSelectAnswer(multi[1].options ?? [], new Set(['Blue']), 'violet');
    expect(mergeAskFollowUpIntoDraft(multi, { q2: answer }, null, askQuestionsIdentity(multi))).toMatchObject({
      answers: { q2: answer }, currentIndex: 1, selectedLabels: ['Blue'], customInput: 'violet', showCustomInput: true,
    });
  });

  it('opens on the first of several answered questions', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q1: 'Green', q2: 'Blue' }, null, identity)).toMatchObject({
      answers: { q1: 'Green', q2: 'Blue' }, currentIndex: 0, selectedLabels: ['Green'],
    });
  });

  it('no longer treats a skipped question as skipped once the follow-up answers it', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, existing({
      answers: { q2: '' }, skippedKeys: ['q2'],
    }), identity)).toEqual({
      answers: { q2: 'Blue' }, currentIndex: 1, customInput: '', questionsIdentity: identity,
      selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('leaves the live card where it was when no follow-up answer belongs to a live question', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { legacy: 'x' }, existing({
      answers: { q1: 'Red' }, selectedLabels: ['Red'],
    }), identity)).toEqual({
      answers: { legacy: 'x', q1: 'Red' }, currentIndex: 0, customInput: '', questionsIdentity: identity,
      selectedLabels: ['Red'], showCustomInput: false,
    });
  });

  it('keeps the ticks and text left unconfirmed on the question the live card was on', () => {
    const multi = normalizeAskQuestions([
      { id: 'q1', question: 'Colors?', multiSelect: true, options: [{ label: 'Red' }, { label: 'Green' }] },
      { id: 'q2', question: 'Second?', options: [{ label: 'Blue' }, { label: 'Yellow' }] },
    ]);
    const multiIdentity = askQuestionsIdentity(multi);
    expect(mergeAskFollowUpIntoDraft(multi, { q2: 'Blue' }, {
      answers: {}, currentIndex: 0, customInput: 'A darker shade', questionsIdentity: multiIdentity,
      selectedLabels: ['Red'], showCustomInput: true,
    }, multiIdentity)).toEqual({
      answers: { q1: '["Red","A darker shade"]', q2: 'Blue' }, currentIndex: 1, customInput: '',
      questionsIdentity: multiIdentity, selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('keeps an option with its typed supplement and no longer calls that question confirmed', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, existing({
      answers: {}, confirmedKeys: ['q1'], selectedLabels: ['Red'], customInput: 'a note', showCustomInput: true,
    }), identity)).toEqual({
      answers: { q1: '["Red","a note"]', q2: 'Blue' }, confirmedKeys: [], currentIndex: 1, customInput: '',
      questionsIdentity: identity, selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('keeps typed free text on the question the live card was on', () => {
    const free = normalizeAskQuestions([
      { id: 'q1', question: 'Notes?' },
      { id: 'q2', question: 'Second?', options: [{ label: 'Blue' }, { label: 'Yellow' }] },
    ]);
    const freeIdentity = askQuestionsIdentity(free);
    expect(mergeAskFollowUpIntoDraft(free, { q2: 'Blue' }, {
      answers: {}, currentIndex: 0, customInput: '  Still drafting  ', questionsIdentity: freeIdentity,
      selectedLabels: [], showCustomInput: false,
    }, freeIdentity)).toMatchObject({
      answers: { q1: 'Still drafting', q2: 'Blue' }, currentIndex: 1, selectedLabels: ['Blue'],
    });
  });

  it('keeps the skip mark of a skipped question the live card was on', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q2: 'Blue' }, existing({
      answers: { q1: '' }, confirmedKeys: [], skippedKeys: ['q1'],
    }), identity)).toEqual({
      answers: { q1: '', q2: 'Blue' }, confirmedKeys: [], skippedKeys: ['q1'], currentIndex: 1, customInput: '',
      questionsIdentity: identity, selectedLabels: ['Blue'], showCustomInput: false,
    });
  });

  it('lets the follow-up replace the unconfirmed edits of the very question it answers', () => {
    expect(mergeAskFollowUpIntoDraft(questions, { q1: 'Green' }, existing({
      selectedLabels: ['Red'], customInput: 'a note', showCustomInput: true,
    }), identity)).toEqual({
      answers: { q1: 'Green' }, currentIndex: 0, customInput: '', questionsIdentity: identity,
      selectedLabels: ['Green'], showCustomInput: false,
    });
  });

  it('keeps typed text that repeats a hidden free-text option as custom input of a multi-select answer', () => {
    const multi = normalizeAskQuestions([
      { id: 'q1', question: 'First?', options: [{ label: 'Red' }, { label: 'Green' }] },
      { id: 'q2', question: 'Colors?', multiSelect: true, options: [{ label: 'Blue' }, { label: 'Yellow' }, { label: 'Other' }] },
    ]);
    const visible = askQuestionOptions(multi[1]);
    const answer = encodeMultiSelectAnswer(visible, new Set(['Blue']), 'Other');
    const draft = mergeAskFollowUpIntoDraft(multi, { q2: answer }, null, askQuestionsIdentity(multi));
    expect(encodeMultiSelectAnswer(visible, new Set(draft.selectedLabels), draft.customInput)).toBe(answer);
    expect(draft).toMatchObject({ currentIndex: 1, selectedLabels: ['Blue'], customInput: 'Other', showCustomInput: true });
  });

  it('keeps typed text that repeats a hidden free-text option as custom input of a single-select answer', () => {
    const single = normalizeAskQuestions([
      { id: 'q1', question: 'First?', options: [{ label: 'Red' }, { label: 'Green' }] },
      { id: 'q2', question: 'Approach?', options: [{ label: 'Blue' }, { label: 'Other' }] },
    ]);
    expect(mergeAskFollowUpIntoDraft(single, { q2: 'Other' }, null, askQuestionsIdentity(single))).toMatchObject({
      answers: { q2: 'Other' }, currentIndex: 1, selectedLabels: [], customInput: 'Other', showCustomInput: true,
    });
  });

  it('keeps a free-text option selected when allowed values make it a real choice', () => {
    const constrained = normalizeAskQuestions([
      { id: 'q1', question: 'First?', options: [{ label: 'Red' }, { label: 'Green' }] },
      { id: 'q2', question: 'Approach?', options: [{ label: 'Blue' }, { label: 'Other' }],
        answerConstraints: { required: true, choices: ['Blue', 'Other'] } },
    ]);
    const constrainedIdentity = askQuestionsIdentity(constrained);
    expect(mergeAskFollowUpIntoDraft(constrained, { q2: 'Other' }, null, constrainedIdentity)).toEqual({
      answers: { q2: 'Other' }, currentIndex: 1, customInput: '', questionsIdentity: constrainedIdentity,
      selectedLabels: ['Other'], showCustomInput: false,
    });
  });
});

it('projects safe review quota metadata and ignores it on ordinary permissions', () => {
  const request = { kind: 'permission', requestId: 'quota', toolName: 'Bash',
    metadata: { autoReviewUnavailable: true, autoReviewUnavailableReason: 'quota_exhausted', autoReviewReason: 'stale model reason' } };
  expect(buildPermissionReviewPresentation(request)).toMatchObject({ autoReviewUnavailable: true, autoReviewQuotaExhausted: true, autoReviewReason: null });
  expect(buildPermissionReviewPresentation({ ...request, metadata: { autoReviewUnavailableReason: 'quota_exhausted' } })).not.toHaveProperty('autoReviewQuotaExhausted');
});
