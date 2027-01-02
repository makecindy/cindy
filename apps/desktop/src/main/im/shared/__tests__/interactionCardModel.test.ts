import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setMainLocale } from '../../../i18n.desktop';
import { buildWecomTemplateCard, layoutTelegramCard, stripTelegramHtmlTags } from '@cindy/im';

import { SESSION_PERMISSION_DESTINATION, type InteractionRequest } from '@cindy/maker-core';
import { PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE } from '@cindy/maker-shared/interaction';
import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
} from '../../../../shared/providerShareCredentialConsent';

import { composeInteractionCard } from '../../../hook-control/interactions';
import { ui } from '../../feishu/uiText';
import { permissionOperationPreview } from '../autoReviewUnavailablePrompt';
import { createCardBuilders } from '../cardBuilders';
import {
  buildAskAnswerDecision,
  buildAskAnswersDecision,
  resolveQuestionTextAnswer,
  encodeAskOptionAnswers,
  formatAskAnswersForDisplay,
  isAlwaysAllowPermissionDecision,
  buildPermissionAllowAlwaysDecision,
  buildPermissionAllowOnceDecision,
  buildPermissionDenyDecision,
  buildPlanApproveDecision,
  buildPlanDenyDecision,
  composeInteractionModel,
  needsAskMultiCard,
  BTN_LABEL_MAX,
  MAX_OPTIONS,
  MAX_PLAN_LEN,
  PERMISSION_USER_DENIED_REASON,
  PLAN_USER_REJECTED_REASON,
} from '../interactionCardModel';
import { cancelPending, registerPending } from '../pendingInteractions';

const uiV1 = {
  ...ui,
  cards: {
    ...ui.cards,
    ask: {
      title: ui.cards.ask.title,
      noOptionsHint: ui.cards.ask.noOptionsHint,
      resolved: ui.cards.ask.resolved,
    },
  },
} as typeof ui;

const cards = createCardBuilders(uiV1, () => 'high');
const feishuCards = createCardBuilders(ui, () => 'high');

function imDecisionFromButton(
  buttonId: string,
  payload: Record<string, unknown>,
  toolName?: string,
) {
  switch (buttonId) {
    case 'permission:allow:once':
      return buildPermissionAllowOnceDecision();
    case 'permission:allow:always':
      return toolName
        ? buildPermissionAllowAlwaysDecision({ toolName })
        : buildPermissionAllowOnceDecision();
    case 'permission:deny':
      return buildPermissionDenyDecision(PERMISSION_USER_DENIED_REASON);
    case 'plan:approve':
      return buildPlanApproveDecision();
    case 'plan:reject':
      return buildPlanDenyDecision(PLAN_USER_REJECTED_REASON);
    case 'ask:pick':
    case 'ask:noop':
      return buildAskAnswerDecision(
        String(payload.questionText ?? payload.questionHeader ?? 'q'),
        String(payload.optionLabel ?? ''),
      );
    default:
      return null;
  }
}

type AskRequest = Extract<InteractionRequest, { kind: 'ask_user_question' }>;
type PlanRequest = Extract<InteractionRequest, { kind: 'plan_review' }>;
type PermissionRequest = Extract<InteractionRequest, { kind: 'permission' }>;

const LONG_LABEL = '一个非常长的选项标签'.repeat(6);

const ASK_MULTI: AskRequest = {
  kind: 'ask_user_question',
  requestId: 'req-ask-multi',
  questions: [
    {
      question: '这次用哪个方案实现?',
      header: '方案选择',
      multiSelect: true,
      options: [
        ...Array.from({ length: 8 }, (_, i) => ({ label: `方案 ${i}` })),
        { label: LONG_LABEL },
      ],
    },
    { question: '第二问在 v1 不渲染', options: [{ label: '不该出现' }] },
  ],
};

const ASK_NO_OPTIONS: AskRequest = {
  kind: 'ask_user_question',
  requestId: 'req-ask-free',
  questions: [{ question: '接下来做什么?' }],
};

const ASK_LONG_LABEL: AskRequest = {
  kind: 'ask_user_question',
  requestId: 'req-ask-long',
  questions: [{ question: '选一个', header: '选一个', options: [{ label: LONG_LABEL }] }],
};

const PLAN_LONG: PlanRequest = {
  kind: 'plan_review',
  requestId: 'req-plan',
  plan: '第一步做这个, 第二步做那个。'.repeat(300),
};

const PERMISSION_RICH: PermissionRequest = {
  kind: 'permission',
  requestId: 'req-perm',
  toolName: 'Bash',
  input: { command: `echo ${'x'.repeat(3000)}` },
  displayName: '运行命令',
  description: '在工作目录执行 shell 命令',
};


beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

describe('composeInteractionModel — v1 规则', () => {
  it('ask: 只取第一问, 至多 MAX_OPTIONS 个选项, multiSelect 降级单选', () => {
    const model = composeInteractionModel(ASK_MULTI)!;
    expect(model.kind).toBe('ask_user_question');
    if (model.kind !== 'ask_user_question') throw new Error('unreachable');
    expect(model.question.question).toBe('这次用哪个方案实现?');
    expect(model.choices).toHaveLength(MAX_OPTIONS);
    expect(model.degraded).toBe(false);
    expect(model.choices.map((c) => c.label)).toEqual([
      '方案 0',
      '方案 1',
      '方案 2',
      '方案 3',
      '方案 4',
      '方案 5',
    ]);
    expect(model.headerText).toBe('方案选择');
    expect(model.questionBody).toBe('这次用哪个方案实现?');
  });

  it('ask: header 与 question 相同则正文为空; 无选项降级为单个「继续」(空答案)', () => {
    const same = composeInteractionModel(ASK_LONG_LABEL)!;
    if (same.kind !== 'ask_user_question') throw new Error('unreachable');
    expect(same.questionBody).toBe('');

    const free = composeInteractionModel(ASK_NO_OPTIONS)!;
    if (free.kind !== 'ask_user_question') throw new Error('unreachable');
    expect(free.degraded).toBe(true);
    expect(free.choices).toHaveLength(1);
    expect(free.choices[0].answerText).toBe('');
    expect(free.choices[0].decision).toEqual({
      kind: 'ask_user_question',
      answers: { '接下来做什么?': '' },
    });
  });

  it('无问题项 / 未知 kind 不出卡', () => {
    expect(
      composeInteractionModel({ kind: 'ask_user_question', requestId: 'x', questions: [] }),
    ).toBeNull();
    expect(
      composeInteractionModel({ kind: 'unknown' } as unknown as InteractionRequest),
    ).toBeNull();
  });

  it('questions 保留全部问题: 每问独立 multiSelect / 选项上限 / 降级, 顶层字段仍是第一问投影', () => {
    const model = composeInteractionModel(ASK_MULTI)!;
    if (model.kind !== 'ask_user_question') throw new Error('unreachable');
    expect(model.question.question).toBe('这次用哪个方案实现?');
    expect(model.choices).toHaveLength(MAX_OPTIONS);
    expect(model.questions).toHaveLength(2);
    const [q0, q1] = model.questions;
    expect(q0.multiSelect).toBe(true);
    expect(q0.choices).toHaveLength(MAX_OPTIONS);
    expect(q1.multiSelect).toBe(false);
    expect(q1.choices).toHaveLength(1);
    expect(q1.choices[0].decision).toEqual({
      kind: 'ask_user_question',
      answers: { '第二问在 v1 不渲染': '不该出现' },
    });
  });

  it('needsAskMultiCard: 多题或含多选才走打勾卡; 混合问卷只要有选项题仍走打勾卡', () => {
    expect(needsAskMultiCard(ASK_MULTI)).toBe(true);
    expect(needsAskMultiCard(ASK_NO_OPTIONS)).toBe(false);
    expect(
      needsAskMultiCard({
        kind: 'ask_user_question',
        requestId: 'r',
        questions: [{ question: '挑几个', multiSelect: true, options: [{ label: 'A' }] }],
      }),
    ).toBe(true);
    expect(
      needsAskMultiCard({ kind: 'ask_user_question', requestId: 'r', questions: [] }),
    ).toBe(false);
    expect(
      needsAskMultiCard({
        kind: 'ask_user_question',
        requestId: 'r',
        questions: [
          { question: '选一个', options: [{ label: 'A' }] },
          { question: '备注?' },
        ],
      }),
    ).toBe(true);
    expect(
      needsAskMultiCard({
        kind: 'ask_user_question',
        requestId: 'r',
        questions: [{ question: '备注?' }, { question: '还有呢?' }],
      }),
    ).toBe(false);
  });

  it('buildAskAnswersDecision: 未答的题不写 key, 多选答案由调用方编码', () => {
    expect(buildAskAnswersDecision({ '用哪个?': JSON.stringify(['A', 'B']) })).toEqual({
      kind: 'ask_user_question',
      answers: { '用哪个?': JSON.stringify(['A', 'B']) },
    });
    expect(buildAskAnswersDecision({})).toEqual({ kind: 'ask_user_question', answers: {} });
  });

  it('encodeAskOptionAnswers: 多选 JSON 数组, 单选裸 label', () => {
    expect(encodeAskOptionAnswers(true, ['A', 'B'])).toBe(JSON.stringify(['A', 'B']));
    expect(encodeAskOptionAnswers(true, ['A'])).toBe(JSON.stringify(['A']));
    expect(encodeAskOptionAnswers(false, ['A'])).toBe('A');
    expect(encodeAskOptionAnswers(true, [])).toBe('');
  });

  it('formatAskAnswersForDisplay: JSON 数组解成逗号, 多问分号', () => {
    expect(
      formatAskAnswersForDisplay({
        '开启哪些组件?': JSON.stringify(['网关', '日志']),
        '部署到哪?': '生产环境',
      }),
    ).toBe('网关, 日志；生产环境');
  });

  it('permission 的会话级 addRules destination 与 maker-core 常量同值(防漂移)', () => {
    const decision = buildPermissionAllowAlwaysDecision({ toolName: 'Bash' });
    expect(decision).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [
        {
          type: 'addRules',
          rules: [{ toolName: 'Bash' }],
          behavior: 'allow',
          destination: SESSION_PERMISSION_DESTINATION,
        },
      ],
    });
  });
});

describe('跨实现一致性 — IM cardBuilders vs hook composeInteractionCard', () => {
  it('本机凭证卡回传专用授权标记，普通卡不采信孤立的标记或 metadata', () => {
    const req: PermissionRequest = {
      ...PERMISSION_RICH,
      metadata: { hostOwnedConfirmation: 'shared_provider_credential', sharedProviderOwnerName: 'Li Yi' },
      suggestions: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE],
    };
    const expected = {
      kind: 'permission', behavior: 'allow',
      permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
    };
    const model = composeInteractionModel(req);
    expect(model.choices).toHaveLength(3);
    expect(model.choices[1].decision).toEqual(expected);
    const hook = composeInteractionCard(req)!;
    expect(hook.decisions.get(hook.card.buttons[1].id)).toEqual(expected);
    const ordinary = buildPermissionAllowAlwaysDecision({ toolName: req.toolName });
    expect(buildPermissionAllowAlwaysDecision({ ...req, metadata: undefined })).toEqual(ordinary);
    expect(buildPermissionAllowAlwaysDecision({ ...req, suggestions: undefined })).toEqual(ordinary);
    expect(buildPermissionAllowAlwaysDecision({ ...req, suggestions: [PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE] })).toEqual(ordinary);
  });

  it('ask(多问 / 多选 / 超长 label): 两侧选项集与决策逐项对齐', () => {
    const model = composeInteractionModel(ASK_MULTI)!;
    if (model.kind !== 'ask_user_question') throw new Error('unreachable');
    const hook = composeInteractionCard(ASK_MULTI)!;
    const im = cards.buildAskUserCard(ASK_MULTI)!;

    expect(hook.card.buttons).toHaveLength(MAX_OPTIONS);
    expect(im.buttons).toHaveLength(MAX_OPTIONS);
    expect(JSON.stringify(hook.card)).not.toContain('不该出现');
    expect(JSON.stringify(im)).not.toContain('不该出现');

    const hookDecisions = hook.card.buttons.map((b) => hook.decisions.get(b.id));
    const imDecisions = im.buttons.map((b) =>
      imDecisionFromButton(b.id, b.payload as Record<string, unknown>),
    );
    expect(hookDecisions).toEqual(model.choices.map((c) => c.decision));
    expect(imDecisions).toEqual(hookDecisions);

    const longOnly = composeInteractionCard(ASK_LONG_LABEL)!;
    const imLongOnly = cards.buildAskUserCard(ASK_LONG_LABEL)!;
    expect(longOnly.card.buttons[0].label.slice(0, BTN_LABEL_MAX)).toBe(
      LONG_LABEL.slice(0, BTN_LABEL_MAX),
    );
    expect(imLongOnly.buttons[0].label.slice(0, BTN_LABEL_MAX)).toBe(
      LONG_LABEL.slice(0, BTN_LABEL_MAX),
    );
    expect(longOnly.decisions.get('ask:0')).toEqual({
      kind: 'ask_user_question',
      answers: { 选一个: LONG_LABEL },
    });
    expect(
      imDecisionFromButton(
        imLongOnly.buttons[0].id,
        imLongOnly.buttons[0].payload as Record<string, unknown>,
      ),
    ).toEqual(longOnly.decisions.get('ask:0'));
  });

  it('ask(无选项): 两侧都降级为单个「继续」且答案为空串', () => {
    const hook = composeInteractionCard(ASK_NO_OPTIONS)!;
    const im = cards.buildAskUserCard(ASK_NO_OPTIONS)!;
    expect(hook.card.buttons.map((b) => b.label)).toEqual(['继续']);
    expect(im.buttons.map((b) => b.label)).toEqual(['继续']);
    const expected = { kind: 'ask_user_question', answers: { '接下来做什么?': '' } };
    expect(hook.decisions.get('ask:continue')).toEqual(expected);
    expect(
      imDecisionFromButton(im.buttons[0].id, im.buttons[0].payload as Record<string, unknown>),
    ).toEqual(expected);
  });

  it('plan(超长正文): 两侧同截断上限、同决策(approve / reject 都带 dismissed)', () => {
    const hook = composeInteractionCard(PLAN_LONG)!;
    const im = cards.buildPlanReviewCard(PLAN_LONG);
    expect(hook.card.body.slice(0, MAX_PLAN_LEN)).toBe(im.body!.slice(0, MAX_PLAN_LEN));
    expect(hook.card.body.slice(0, MAX_PLAN_LEN)).toBe(PLAN_LONG.plan.slice(0, MAX_PLAN_LEN));

    const imDecisions = im.buttons.map((b) =>
      imDecisionFromButton(b.id, b.payload as Record<string, unknown>),
    );
    const hookDecisions = hook.card.buttons.map((b) => hook.decisions.get(b.id));
    expect(hookDecisions).toEqual([
      { kind: 'plan_review', behavior: 'allow' },
      { kind: 'plan_review', behavior: 'deny', reason: 'user_rejected', dismissed: true },
    ]);
    expect(imDecisions).toEqual(hookDecisions);
  });

  it('permission(带 description 与大 input): 两侧三选项同序同决策', () => {
    const hook = composeInteractionCard(PERMISSION_RICH)!;
    const im = cards.buildPermissionCard(PERMISSION_RICH);
    expect(hook.card.buttons.map((b) => b.style)).toEqual(['primary', 'default', 'danger']);
    expect(im.buttons.map((b) => b.type)).toEqual(['primary', 'default', 'danger']);

    const imDecisions = im.buttons.map((b) =>
      imDecisionFromButton(b.id, b.payload as Record<string, unknown>, 'Bash'),
    );
    const hookDecisions = hook.card.buttons.map((b) => hook.decisions.get(b.id));
    expect(hookDecisions).toEqual([
      { kind: 'permission', behavior: 'allow' },
      {
        kind: 'permission',
        behavior: 'allow',
        permissionUpdates: [
          {
            type: 'addRules',
            rules: [{ toolName: 'Bash' }],
            behavior: 'allow',
            destination: SESSION_PERMISSION_DESTINATION,
          },
        ],
      },
      { kind: 'permission', behavior: 'deny', reason: 'user_denied' },
    ]);
    expect(imDecisions).toEqual(hookDecisions);

    expect(hook.card.body).toContain('Bash');
    expect(hook.card.body).toContain(`\n\`\`\`\n${PERMISSION_RICH.input.command}\n\`\`\``);
    expect(im.body).toContain('echo ');
    expect(im.body).not.toContain('"command"');
    expect(im.body!.length).toBeLessThan(1000);
    expect(im.body).not.toContain('自动审批没完成');
  });

  it('自动审批故障时富卡片权限确认写明原因', () => {
    const im = cards.buildPermissionCard({
      ...PERMISSION_RICH,
      requestId: 'req-perm-unavailable',
      metadata: { autoReviewUnavailable: true },
    });
    expect(im.body).toContain('自动审批没完成，请确认要不要允许这次操作。');
    expect(im.body).toContain('echo ');
    expect(im.buttons.map((b) => b.id)).toEqual([
      'permission:allow:once',
      'permission:deny',
    ]);
  });

  it('插件安装确认卡的参数预览不显示来源标识', () => {
    const request: PermissionRequest = {
      kind: 'permission',
      requestId: 'req-plugin-install',
      toolName: 'cindy.plugin.install',
      input: { ghost_id: 'weather', version: '1.0.0', operation: 'update', origin: 'custom-market',
        source: { kind: 'git', repository: 'github.com/acme/plugins', sourceId: 'AbCdEfGhIjKlMnOpQrStUv' },
        originSourceChanged: true },
      description: 'v1.0.0 · From custom market Acme · Repository github.com/acme/plugins',
      metadata: { hostOwnedConfirmation: 'plugin_install' },
    };
    const im = cards.buildPermissionCard(request);
    const hook = composeInteractionCard(request);
    for (const body of [im.body, hook?.card.body]) {
      expect(body).toContain('github.com/acme/plugins');
      expect(body).not.toContain('AbCdEfGhIjKlMnOpQrStUv');
      expect(body).toContain('originSourceChanged');
    }
    expect(request.input.source).toHaveProperty('sourceId');
  });

  it('AI ask 的富卡片写明审阅原因，且只能允许这一次', () => {
    const request = {
      ...PERMISSION_RICH,
      requestId: 'req-perm-ask',
      metadata: { autoReviewReason: '这会删除所有 iOS 模拟器，你只让我排查键盘问题。' },
    };
    const im = cards.buildPermissionCard(request);
    expect(im.body).toContain('自动审批需要你决定：这会删除所有 iOS 模拟器，你只让我排查键盘问题。');
    expect(im.buttons.map((b) => b.id)).toEqual(['permission:allow:once', 'permission:deny']);
    const hook = composeInteractionCard(request);
    expect(hook?.card.body).toContain('自动审批需要你决定：');
    expect(hook?.card.buttons.map((b) => b.id)).toEqual(['perm:allow', 'perm:deny']);
    expect(hook?.decisions.has('perm:always')).toBe(false);
  });

  it('offers only one approval for a local executor fallback in IM and Hook', () => {
    const request: PermissionRequest = { ...PERMISSION_RICH, metadata: { permissionScope: 'once' } };
    expect(cards.buildPermissionCard(request).buttons.map((button) => button.id))
      .toEqual(['permission:allow:once', 'permission:deny']);
    const hook = composeInteractionCard(request);
    expect(hook?.card.buttons.map((button) => button.id)).toEqual(['perm:allow', 'perm:deny']);
    expect(hook?.decisions.has('perm:always')).toBe(false);
    expect(buildPermissionAllowAlwaysDecision(request)).toEqual({ kind: 'permission', behavior: 'allow' });
  });

  it('hides always-allow on IM and Hook cards for one-time ACP permission requests', () => {
    const request: PermissionRequest = {
      ...PERMISSION_RICH,
      requestId: 'acp-permission-once',
      metadata: {
        permissionScope: 'once',
        acpToolKind: 'execute',
        acpOptions: [
          { name: 'Allow once', kind: 'allow_once' },
          { name: 'Always allow', kind: 'allow_always' },
          { name: 'Reject', kind: 'reject_once' },
        ],
      },
    };
    expect(cards.buildPermissionCard(request).buttons.map((button) => button.id))
      .toEqual(['permission:allow:once', 'permission:deny']);
    const hook = composeInteractionCard(request);
    expect(hook?.card.buttons.map((button) => button.id)).toEqual(['perm:allow', 'perm:deny']);
    expect(hook?.decisions.has('perm:always')).toBe(false);
    expect(buildPermissionAllowAlwaysDecision(request)).toEqual({ kind: 'permission', behavior: 'allow' });
  });

  it('forwards opaque acpSessionApproval suggestion in IM and Hook when ACP declares session scope', () => {
    const request: PermissionRequest = {
      ...PERMISSION_RICH,
      requestId: 'acp-permission-session',
      suggestions: [{ type: 'acpSessionApproval', destination: SESSION_PERMISSION_DESTINATION }],
      metadata: {
        permissionScope: 'session',
        acpToolKind: 'execute',
        acpOptions: [
          { name: 'Allow once', kind: 'allow_once' },
          { name: 'Always allow in session', kind: 'allow_always', scope: 'session' },
          { name: 'Reject', kind: 'reject_once' },
        ],
      },
    };
    expect(cards.buildPermissionCard(request).buttons.map((button) => button.id))
      .toEqual(['permission:allow:once', 'permission:allow:always', 'permission:deny']);
    const decision = buildPermissionAllowAlwaysDecision(request);
    expect(decision).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [{ type: 'acpSessionApproval', destination: SESSION_PERMISSION_DESTINATION }],
    });
    expect(isAlwaysAllowPermissionDecision(decision)).toBe(true);
    const hook = composeInteractionCard(request);
    expect(hook?.card.buttons.map((button) => button.id)).toEqual(['perm:allow', 'perm:always', 'perm:deny']);
    expect(hook?.decisions.get('perm:always')).toEqual(decision);
  });

  it('offers always-allow only for Forge plugin install requests carrying the Forge suggestion', () => {
    const forgeRequest: PermissionRequest = {
      kind: 'permission',
      requestId: 'req-plugin-forge',
      toolName: 'cindy.plugin.install',
      input: { ghost_id: 'dev-tool', version: '1.1.0', operation: 'update', origin: 'forge' },
      description: 'v1.1.0 · Locally developed plugin',
      metadata: { hostOwnedConfirmation: 'plugin_install' },
      suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    };
    expect(cards.buildPermissionCard(forgeRequest).buttons.map((button) => button.id))
      .toEqual(['permission:allow:once', 'permission:allow:always', 'permission:deny']);
    const forgeAlwaysDecision = buildPermissionAllowAlwaysDecision(forgeRequest);
    expect(forgeAlwaysDecision).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    });
    expect(isAlwaysAllowPermissionDecision(forgeAlwaysDecision)).toBe(true);
    expect(isAlwaysAllowPermissionDecision(buildPermissionAllowOnceDecision())).toBe(false);
    const forgeHook = composeInteractionCard(forgeRequest);
    expect(forgeHook?.card.buttons.map((button) => button.id)).toEqual(['perm:allow', 'perm:always', 'perm:deny']);
    expect(forgeHook?.decisions.get('perm:always')).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    });

    const marketRequest: PermissionRequest = {
      ...forgeRequest,
      requestId: 'req-plugin-market',
      input: { ghost_id: 'weather', version: '1.0.0', operation: 'install', origin: 'market' },
      suggestions: undefined,
    };
    expect(cards.buildPermissionCard(marketRequest).buttons.map((button) => button.id))
      .toEqual(['permission:allow:once', 'permission:deny']);
    expect(buildPermissionAllowAlwaysDecision(marketRequest)).toEqual({ kind: 'permission', behavior: 'allow' });
    const marketHook = composeInteractionCard(marketRequest);
    expect(marketHook?.card.buttons.map((button) => button.id)).toEqual(['perm:allow', 'perm:deny']);
    expect(marketHook?.decisions.has('perm:always')).toBe(false);
  });

  it('Forge 始终允许在 Hook 卡片使用持久授权措辞并说明作用范围', () => {
    const forgeRequest: PermissionRequest = {
      kind: 'permission',
      requestId: 'req-plugin-forge-copy',
      toolName: 'cindy.plugin.install',
      input: { ghost_id: 'dev-tool', version: '1.1.0', operation: 'update', origin: 'forge' },
      description: 'v1.1.0 · Locally developed plugin',
      metadata: { hostOwnedConfirmation: 'plugin_install' },
      suggestions: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    };
    const hook = composeInteractionCard(forgeRequest)!;
    expect(hook.card.buttons.map((button) => button.label)).toEqual(['允许一次', '始终允许', '拒绝']);
    expect(hook.card.body).toContain('后续从同一目录更新此本地开发的插件时不再弹窗确认。');
    expect(hook.decisions.get('perm:always')).toEqual({
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE],
    });

    const sessionRequest: PermissionRequest = {
      ...PERMISSION_RICH,
      requestId: 'req-perm-session-copy',
      metadata: { permissionScope: 'session' },
    };
    expect(composeInteractionCard(sessionRequest)?.card.buttons.map((button) => button.label))
      .toContain('本任务总是允许');
    expect(composeInteractionCard(sessionRequest)?.card.body)
      .not.toContain('后续从同一目录更新此本地开发的插件时不再弹窗确认。');

    setMainLocale('en');
    const englishHook = composeInteractionCard(forgeRequest)!;
    expect(englishHook.card.buttons.map((button) => button.label))
      .toEqual(['Allow once', 'Always allow', 'Deny']);
    expect(englishHook.card.body)
      .toContain('Skip future confirmation prompts when updating this locally developed plugin from the same folder.');
  });

  it('安全默认: IM cancelPending 与 hook defaultDecision 同形(只有 reason 由渠道给)', async () => {
    const reason = 'turn_closed';
    for (const req of [ASK_NO_OPTIONS, PLAN_LONG, PERMISSION_RICH]) {
      const model = composeInteractionModel(req)!;
      const p = registerPending(req.requestId, model.kind, 'msg-1');
      expect(cancelPending(req.requestId, reason)).toEqual({ messageId: 'msg-1' });
      await expect(p).resolves.toEqual(model.buildDefaultDecision(reason));
    }
    const hookPerm = composeInteractionCard(PERMISSION_RICH)!;
    expect(hookPerm.defaultDecision).toEqual(
      composeInteractionModel(PERMISSION_RICH).buildDefaultDecision('hook_interaction_timeout'),
    );
    const hookPlan = composeInteractionCard(PLAN_LONG)!;
    expect(hookPlan.defaultDecision).toEqual(
      composeInteractionModel(PLAN_LONG).buildDefaultDecision('hook_interaction_timeout'),
    );
    const hookAsk = composeInteractionCard(ASK_NO_OPTIONS)!;
    expect(hookAsk.defaultDecision).toEqual({ kind: 'ask_user_question', answers: {}, dismissed: true });
  });

  it('授权卡收口(buildResolvedPermissionCard): 保留原始正文, 去按钮, 追加决策结果', () => {
    const im = cards.buildPermissionCard(PERMISSION_RICH);
    const resolved = cards.buildResolvedPermissionCard(
      { title: im.title ?? '', body: im.body ?? '' },
      '✅ 已允许（仅本次）',
    );
    expect(resolved.body).toContain(im.body!);
    expect(resolved.title).toBe(im.title);
    expect(resolved.body!.endsWith('✅ 已允许（仅本次）')).toBe(true);
    expect(resolved.buttons).toEqual([]);
  });
});

describe('多题/多选打勾卡(仅提供 ui.cards.ask.multi 的渠道, 目前飞书)', () => {
  it('命中 needsAskMultiCard 时 buildAskUserCard 分发打勾卡: 全问题渲染 + 题号按钮 + 提交', () => {
    const spec = feishuCards.buildAskUserCard(ASK_MULTI)!;
    expect(spec.title).toBe(ui.cards.ask.multi!.title);
    expect(spec.body).toContain('**1. 方案选择**（可多选）');
    expect(spec.body).toContain('这次用哪个方案实现?');
    expect(spec.body).toContain('**2. 第二问在 v1 不渲染**');
    const optionButtons = spec.buttons.filter((b) => b.id === 'ask:multi');
    expect(optionButtons).toHaveLength(MAX_OPTIONS + 1);
    expect(optionButtons[0].label).toBe('1·方案 0');
    expect(optionButtons[0].payload).toMatchObject({ requestId: 'req-ask-multi', q: 0, o: 0 });
    expect(optionButtons[MAX_OPTIONS].label).toBe('2·不该出现');
    const submit = spec.buttons.find((b) => b.id === 'ask:multi-submit');
    expect(submit?.label).toBe(ui.cards.ask.multi!.submitLabel);
    expect(submit?.type).toBe('primary');
    expect(submit?.payload).toMatchObject({ requestId: 'req-ask-multi' });
  });

  it('未提供 multi 文案的渠道同请求保持 v1 单问卡(回归锁)', () => {
    const spec = cards.buildAskUserCard(ASK_MULTI)!;
    expect(spec.buttons.every((b) => b.id === 'ask:pick')).toBe(true);
    expect(spec.buttons).toHaveLength(MAX_OPTIONS);
    expect(JSON.stringify(spec)).not.toContain('不该出现');
    expect(spec.buttons).not.toContainEqual(expect.objectContaining({ id: 'ask:multi-submit' }));
  });

  it('单题多选沿用单问卡标题观感; 勾选态打勾前缀, 前缀占按钮文案预算', () => {
    const single: AskRequest = {
      kind: 'ask_user_question',
      requestId: 'req-single-multi',
      questions: [
        {
          question: '挑几个框架?',
          header: '框架',
          multiSelect: true,
          options: [{ label: LONG_LABEL }, { label: 'Vue' }],
        },
      ],
    };
    expect(feishuCards.buildAskUserCard(single)!.title).toBe(ui.cards.ask.title('框架'));

    const selections = new Map<number, Set<number>>([[0, new Set([0])]]);
    const spec = feishuCards.buildAskMultiCard({
      requestId: 'req-single-multi',
      questions: single.questions,
      selections,
    });
    const [on, off] = spec.buttons.filter((b) => b.id === 'ask:multi');
    expect(on.label.startsWith(`${ui.cards.ask.multi!.selectedMark}1·`)).toBe(true);
    expect(on.label.length).toBeLessThanOrEqual(BTN_LABEL_MAX);
    expect(off.label).toBe('1·Vue');
  });

  it('无选项的问题仍展示正文, 不出按钮也不写「直接发文字」', () => {
    const mixed: AskRequest = {
      kind: 'ask_user_question',
      requestId: 'r',
      questions: [
        { question: '选一个', options: [{ label: 'A' }] },
        { question: '备注?', multiSelect: true },
      ],
    };
    const spec = feishuCards.buildAskUserCard(mixed)!;
    expect(spec.buttons.some((b) => b.id === 'ask:multi-submit')).toBe(true);
    expect(spec.body).toContain('**1. 选一个**');
    expect(spec.body).toContain('**2. 备注?**');
    const optionButtons = spec.buttons.filter((b) => b.id === 'ask:multi');
    expect(optionButtons).toHaveLength(1);
    expect(optionButtons[0].label).toBe('1·A');
    expect(spec.body).not.toContain(ui.cards.ask.noOptionsHint);
  });
});

it.each(['once', 'session'])('IM page permission scope %s preserves the existing answer contract', scope => {
  const request: PermissionRequest = { ...PERMISSION_RICH, metadata: { mcpApp: { scope } },
    suggestions: scope === 'session' ? [{ destination: 'session' }] : undefined };
  const card = cards.buildPermissionCard(request);
  expect(card.buttons?.some(button => button.id === 'permission:allow:always')).toBe(scope === 'session');
});

describe('权限卡写明没有显示完的内容', () => {
  const request = (toolName: string, input: Record<string, unknown>): PermissionRequest =>
    ({ kind: 'permission', requestId: 'req-long', toolName, input });
  const changes = [
    { path: 'README.md', kind: { type: 'update' }, diff: '+x'.repeat(2000) },
    { path: '备份.sql', kind: { type: 'delete' }, diff: '-x' },
  ];
  const surfaces: Array<[string, (req: PermissionRequest) => string]> = [
    ['按钮卡片', (req) => feishuCards.buildPermissionCard(req).body ?? ''],
    ['纯文字', permissionOperationPreview],
  ];

  it.each(surfaces)('%s先列全文件再放改动', (_name, render) => {
    const body = render(request('file_change', { changes }));
    expect(body).toContain('共 2 个文件：\n修改 README.md\n删除 备份.sql\n\n修改 README.md\n+x');
    expect(body).toMatch(/还有 \d+ 个字没有显示/);
  });

  it.each(surfaces)('%s对外部工具和未知工具的长参数写明剩余字数', (_name, render) => {
    for (const toolName of ['mcp__db__run', 'custom_tool']) {
      expect(render(request(toolName, { sql: 'x'.repeat(3000) }))).toMatch(/还有 2\d{3} 个字没有显示/);
    }
  });
});

describe('企业微信授权卡片原样显示命令', () => {
  const build = (command: string) => {
    const request: PermissionRequest = { kind: 'permission', requestId: 'req-wecom', toolName: 'Bash', input: { command } };
    return buildWecomTemplateCard(cards.buildPermissionCard(request), 'card');
  };

  it.each([
    'rm -rf **/dist/**',
    'echo `cat token.txt`',
    'python tools/__main__.py',
    'echo "[完成]($(date))"',
    'cat <<E\n```\n**a**\n```\nE',
  ])('卡片上的命令与实际执行的一致 %#', (command) => {
    expect(build(command).card.sub_title_text?.endsWith(`\n${command}`)).toBe(true);
  });

  it.each([
    ['文字消息', `echo ${'x'.repeat(3000)} **end**`],
    ['文件', `echo ${'x'.repeat(3000)} \`\`\` **end**`],
  ])('卡片放不下时用%s给出完整命令', (_name, command) => {
    const built = build(command);
    expect(built.verbatimFileText ?? built.longBodyMarkdown).toContain(command);
  });
});

describe('授权卡片完整、原样显示命令', () => {
  it('点击后更新的卡片带着原来的命令, 并原样显示', () => {
    const command = 'cat <<E\n```\n**a** `b`\n```\nE';
    const card = cards.buildPermissionCard({ kind: 'permission', requestId: 'req-tg', toolName: 'Bash', input: { command } });
    const resolved = cards.buildResolvedPermissionCard(card, 'Allowed');
    expect(resolved.verbatim).toEqual({ text: command, full: command });
    for (const spec of [card, resolved]) {
      expect(stripTelegramHtmlTags(layoutTelegramCard(spec).html)).toContain(`\n${command}`);
    }
  });
});

describe('resolveQuestionTextAnswer', () => {
  const question = {
    options: [{ label: '今天' }, { label: '明天' }, { label: '取消上线' }],
  };

  it('maps only exact in-range option numbers and preserves free text', () => {
    expect(resolveQuestionTextAnswer(question, '1')).toBe('今天');
    expect(resolveQuestionTextAnswer(question, ' 2 ')).toBe('明天');
    expect(resolveQuestionTextAnswer(question, '3')).toBe('取消上线');
    for (const verbatim of [
      '3 天后再上线',
      '1个都不要',
      '2点前必须完成',
      '1.5 小时后',
      '+1',
      '-1',
      '1e2',
      '2\n补充说明',
      '0',
      '99',
      '99999999999999999999999',
      '下周',
    ]) {
      expect(resolveQuestionTextAnswer(question, verbatim)).toBe(verbatim);
    }
    expect(resolveQuestionTextAnswer({}, '1')).toBe('1');
  });
});
