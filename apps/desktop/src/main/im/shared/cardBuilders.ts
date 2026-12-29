import type {
  AskUserQuestionItem,
  InteractionRequest,
  AgentKind,
  Effort,
  EngineKind,
  PermissionModeDescriptor,
} from '@cindy/maker-core';
import type { ProviderSection } from '@cindy/model-providers';
import type { Schedule, ScheduleRun } from '@cindy/maker-scheduler';
import type { InteractiveCardSpec, InteractiveCardVerbatim } from '@cindy/im';

import { describePermissionAction, permissionPreviewText, type PermissionPreviewSource } from '@cindy/maker-shared/interaction';
import { autoReviewUnavailablePromptLine, permissionPromptDescription } from './autoReviewUnavailablePrompt';
import type { PermissionCardContent } from './pendingInteractions';
import { permissionPreviewLocalizer } from './permissionPreviewLocalizer';
import type { ImUiTextPack } from './types';
import {
  composeInteractionModel,
  formatAskOptionPreviewLines,
  isOneTimePermission,
  needsAskMultiCard,
  truncateBlock,
  truncateInline,
  BTN_LABEL_MAX,
  IM_ASK_TOTAL_PREVIEW_MAX_BYTES,
  IM_PERMISSION_INPUT_PREVIEW_MAX,
  MAX_OPTIONS,
  MAX_PLAN_LEN,
} from './interactionCardModel';
import type { ControlProject, ControlSession, RecentControlSession } from './controlProjects';
import { projectToken } from './projectToken';

const truncate = truncateBlock;

function previewPermission(source: PermissionPreviewSource): InteractiveCardVerbatim {
  const render = (maxLength: number) => permissionPreviewText(source, {
    maxLength,
    localizer: permissionPreviewLocalizer,
  });
  return { text: render(IM_PERMISSION_INPUT_PREVIEW_MAX), full: render(Number.POSITIVE_INFINITY) };
}

function previewInput(input: Record<string, unknown>): InteractiveCardVerbatim {
  try {
    return previewPermission({ preview: JSON.stringify(input, null, 2) });
  } catch {
    return { text: '<unserializable>', full: '<unserializable>' };
  }
}

function formatAskOptionPreviews(
  options: ReadonlyArray<{ label: string; preview?: string }>,
  budget: { remainingBytes: number },
  prefixFor?: (optionIndex: number) => string,
): string[] {
  return options.flatMap((opt, oi) => {
    const lines = formatAskOptionPreviewLines(opt.preview, budget);
    if (lines.length === 0) return [];
    const heading = prefixFor ? `**${prefixFor(oi)}${opt.label}**` : `**${opt.label}**`;
    return [`${heading}\n${lines.join('\n')}`];
  });
}

export interface ImCardBuilders {
  buildPermissionCard(
    req: Extract<InteractionRequest, { kind: 'permission' }>,
  ): InteractiveCardSpec;
  buildAskUserCard(
    req: Extract<InteractionRequest, { kind: 'ask_user_question' }>,
  ): InteractiveCardSpec | null;
  buildAskMultiCard(args: {
    requestId: string;
    questions: AskUserQuestionItem[];
    selections: ReadonlyMap<number, ReadonlySet<number>>;
  }): InteractiveCardSpec;
  buildPlanReviewCard(
    req: Extract<InteractionRequest, { kind: 'plan_review' }>,
  ): InteractiveCardSpec;
  buildModelPickerCard(args: {
    sessionId: string;
    agentKind: EngineKind;
    sections: ProviderSection[];
    currentModelId: string;
    currentProviderId: string | null;
    currentEffort: string | null;
    defaultEffortByModel?: Record<string, string>;
  }): InteractiveCardSpec;
  buildPermissionModePickerCard(args: {
    sessionId: string;
    agentKind: EngineKind;
    modes: PermissionModeDescriptor[];
    currentMode: string;
  }): InteractiveCardSpec;
  buildControlPickerCard(args: {
    botAppId: string;
    projects: ControlProject[];
    currentAttachedTitle?: string | null;
    anchorMessageId?: string;
  }): InteractiveCardSpec;
  buildControlSessionPickerCard(args: {
    botAppId: string;
    workingDir: string;
    displayName: string;
    sessions: ControlSession[];
    anchorMessageId?: string;
  }): InteractiveCardSpec;
  buildProjectPickerCard(args: {
    botAppId: string;
    projects: ControlProject[];
    currentName: string;
  }): InteractiveCardSpec;
  buildRecentSessionPickerCard(args: {
    botAppId: string;
    sessions: RecentControlSession[];
  }): InteractiveCardSpec;
  buildResolvedCard(label: string): InteractiveCardSpec;
  buildPermissionModeFixCard(args: {
    sessionId: string;
    agentKind: EngineKind;
    sessionTitle: string;
  }): InteractiveCardSpec;
  buildResolvedPermissionCard(
    original: PermissionCardContent,
    label: string,
  ): InteractiveCardSpec;
}

export function createCardBuilders(
  ui: ImUiTextPack,
  getDefaultEffortFor: (modelId: string, agentKind?: AgentKind) => Effort,
): ImCardBuilders {
  function askMultiCard(args: {
    requestId: string;
    questions: AskUserQuestionItem[];
    selections: ReadonlyMap<number, ReadonlySet<number>>;
  }): InteractiveCardSpec {
    const m = ui.cards.ask.multi!;
    const bodyLines: string[] = [];
    const buttons: InteractiveCardSpec['buttons'] = [];
    const previewBudget = { remainingBytes: IM_ASK_TOTAL_PREVIEW_MAX_BYTES };
    const title =
      args.questions.length === 1
        ? ui.cards.ask.title(args.questions[0].header || args.questions[0].question)
        : m.title;
    args.questions.forEach((question, qi) => {
      const headerText = question.header || question.question;
      const hint = question.multiSelect ? m.multiSelectHint : '';
      bodyLines.push(`**${qi + 1}. ${headerText}**${hint}`);
      if (question.header && question.header !== question.question) {
        bodyLines.push(question.question);
      }
      const options = (question.options ?? []).slice(0, MAX_OPTIONS);
      if (options.length === 0) {
        return;
      }
      const selected = args.selections.get(qi);
      bodyLines.push(...formatAskOptionPreviews(options, previewBudget, (oi) => `${qi + 1}·${oi + 1}. `));
      options.forEach((opt, oi) => {
        const prefix = `${selected?.has(oi) === true ? m.selectedMark : ''}${qi + 1}·`;
        buttons.push({
          id: 'ask:multi',
          label: prefix + truncateInline(opt.label, BTN_LABEL_MAX - prefix.length - 1),
          type: 'default',
          payload: { requestId: args.requestId, q: qi, o: oi },
        });
      });
    });
    buttons.push({
      id: 'ask:multi-submit',
      label: m.submitLabel,
      type: 'primary',
      payload: { requestId: args.requestId },
    });
    return { title, body: bodyLines.join('\n\n'), buttons, buttonLayout: 'list' };
  }

  return {

    buildPermissionCard(req) {
      const model = composeInteractionModel(req);
      const action = describePermissionAction(model.toolName, model.input);
      const verbatim = action.kind === 'tool' ? previewInput(model.input) : previewPermission(action);
      const params = `${ui.cards.permission.paramsLabel}\n\`\`\`${action.kind === 'tool' ? 'json' : ''}\n${verbatim.text}\n\`\`\``;
      const unavailable = autoReviewUnavailablePromptLine(req);
      return {
        title: ui.cards.permission.title(model.toolName),
        body: [permissionPromptDescription(req), unavailable, params].filter(Boolean).join('\n\n'),
        verbatim,
        buttons: [
          {
            id: 'permission:allow:once',
            label: ui.cards.permission.btnAllowOnce,
            type: 'primary',
            payload: { requestId: req.requestId },
          },
          ...(!unavailable && !isOneTimePermission(req) && (!req.metadata?.mcpApp || (req.metadata.mcpApp as { scope?: string }).scope === 'session') ? [{
            id: 'permission:allow:always',
            label: ui.cards.permission.btnAllowAlways,
            type: 'default' as const,
            payload: { requestId: req.requestId },
          }] : []),
          {
            id: 'permission:deny',
            label: ui.cards.permission.btnDeny,
            type: 'danger',
            payload: { requestId: req.requestId },
          },
        ],
      };
    },

    buildAskUserCard(req) {
      const model = composeInteractionModel(req);
      if (!model) return null;
      if (model.kind === 'ask_user_question' && ui.cards.ask.multi && needsAskMultiCard(req)) {
        return askMultiCard({
          requestId: req.requestId,
          questions: req.questions,
          selections: new Map(),
        });
      }

      const { headerText, question } = model;
      const bodyExtra = model.questionBody ? `\n${model.questionBody}` : '';

      if (model.degraded) {
        return {
          title: ui.cards.ask.title(headerText),
          body: bodyExtra
            ? `${bodyExtra}\n\n${ui.cards.ask.noOptionsHint}`
            : ui.cards.ask.noOptionsHint,
          buttons: [
            {
              id: 'ask:noop',
              label: model.choices[0].label ?? '',
              type: 'default',
              payload: {
                requestId: req.requestId,
                questionText: question.question,
                questionHeader: headerText,
                optionLabel: model.choices[0].answerText ?? '',
              },
            },
          ],
        };
      }

      const optionPreviews = formatAskOptionPreviews(
        (question.options ?? []).slice(0, MAX_OPTIONS),
        { remainingBytes: IM_ASK_TOTAL_PREVIEW_MAX_BYTES },
      );
      const bodyParts = [
        ...(model.questionBody ? [model.questionBody] : []),
        ...optionPreviews,
      ];
      return {
        title: ui.cards.ask.title(headerText),
        body: bodyParts.length > 0 ? (model.questionBody && optionPreviews.length === 0 ? bodyExtra : bodyParts.join('\n\n')) : ' ',
        buttonLayout: 'list',
        buttons: model.choices.map((choice) => ({
          id: 'ask:pick',
          label: truncate(choice.label ?? '', BTN_LABEL_MAX),
          type: 'default' as const,
          payload: {
            requestId: req.requestId,
            questionText: question.question,
            questionHeader: headerText,
            optionLabel: choice.answerText ?? '',
          },
        })),
      };
    },

    buildAskMultiCard: askMultiCard,

    buildPlanReviewCard(req) {
      const model = composeInteractionModel(req);
      return {
        title: ui.cards.plan.title,
        body: truncate(model.plan, MAX_PLAN_LEN),
        buttons: [
          {
            id: 'plan:approve',
            label: ui.cards.plan.btnApprove,
            type: 'primary',
            payload: { requestId: req.requestId },
          },
          {
            id: 'plan:reject',
            label: ui.cards.plan.btnReject,
            type: 'danger',
            payload: { requestId: req.requestId },
          },
        ],
      };
    },

    buildModelPickerCard(args) {
      const { sessionId, agentKind, sections, currentModelId, currentProviderId, currentEffort, defaultEffortByModel } =
        args;
      const currentSection = sections.find(
        (s) => s.provider.id === currentProviderId && s.models.some((m) => m.id === currentModelId),
      );
      const currentName =
        (currentSection?.models ?? sections.flatMap((s) => s.models)).find((m) => m.id === currentModelId)
          ?.displayName ?? currentModelId;
      const currentLabel = currentSection
        ? ui.cards.model.optionLabel(currentSection.provider.name, currentName, null)
        : currentName;

      return {
        title: ui.cards.model.title,
        buttonLayout: 'list',
        body:
          ui.cards.model.currentLine(currentLabel, currentEffort, '') +
          `\n\n${ui.cards.model.hint}`,
        buttons: sections.flatMap((sec) =>
          sec.models.map((m) => {
            const effort =
              defaultEffortByModel?.[m.id] ??
              (agentKind === 'acp' ? '' : getDefaultEffortFor(m.id, agentKind));
            const isCurrent = m.id === currentModelId && sec.provider.id === currentProviderId;
            return {
              id: 'model:pick',
              label: ui.cards.model.optionLabel(sec.provider.name, m.displayName, effort),
              type: isCurrent ? ('primary' as const) : ('default' as const),
              payload: {
                requestId: `model-pick:${sessionId}`,
                sessionId,
                modelId: m.id,
                modelLabel: ui.cards.model.optionLabel(sec.provider.name, m.displayName, null),
                providerId: sec.provider.id,
                effort,
              },
            };
          }),
        ),
      };
    },

    buildPermissionModePickerCard(args) {
      const { sessionId, agentKind, modes, currentMode } = args;
      const current = modes.find((m) => m.id === currentMode);
      const currentLabel = current?.displayName ?? currentMode;
      const currentDescription = current?.description ?? '';

      return {
        title: ui.cards.permissionMode.title,
        body:
          ui.cards.permissionMode.currentLine(currentLabel, currentDescription) +
          `\n\n${ui.cards.permissionMode.hint}`,
        buttons: modes.map((m) => ({
          id: 'permmode:pick',
          label: ui.cards.permissionMode.optionLabel(m.displayName),
          type: m.id === currentMode ? ('primary' as const) : ('default' as const),
          payload: {
            requestId: `permmode-pick:${sessionId}`,
            sessionId,
            agentKind,
            mode: m.id,
            modeLabel: m.displayName,
          },
        })),
      };
    },

    buildControlPickerCard(args) {
      const { botAppId, projects, currentAttachedTitle } = args;
      const anchorPayload = args.anchorMessageId
        ? { anchorMessageId: args.anchorMessageId }
        : {};
      const bodyPrefix = currentAttachedTitle
        ? `${ui.cards.control.attachedSwitchHint(currentAttachedTitle)}\n\n`
        : '';
      const exitBtn = {
        id: 'control:exit',
        label: ui.cards.control.btnExit,
        type: 'danger' as const,
        payload: { requestId: 'control-exit', botAppId, ...anchorPayload },
      };

      if (projects.length === 0) {
        return {
          title: ui.cards.control.title,
          body: bodyPrefix + ui.cards.control.emptyBody,
          buttons: [exitBtn],
        };
      }

      return {
        title: ui.cards.control.title,
        body: bodyPrefix + ui.cards.control.hint,
        buttonLayout: 'list',
        buttons: [
          ...projects.map((p) => ({
            id: 'control:pick',
            label: truncate(p.displayName, 30),
            type: 'default' as const,
            payload: {
              requestId: `control-pick:${p.workingDir}`,
              botAppId,
              workingDir: p.workingDir,
              displayName: p.displayName,
              ...anchorPayload,
            },
          })),
          exitBtn,
        ],
      };
    },

    buildControlSessionPickerCard(args) {
      const { botAppId, workingDir, displayName, sessions } = args;
      const anchorPayload = args.anchorMessageId
        ? { anchorMessageId: args.anchorMessageId }
        : {};
      const newBtn = {
        id: 'control:new',
        label: ui.cards.control.btnNew,
        type: 'primary' as const,
        payload: {
          requestId: `control-new:${workingDir}`,
          botAppId,
          workingDir,
          displayName,
          ...anchorPayload,
        },
      };
      const backBtn = {
        id: 'control:back',
        label: ui.cards.control.btnBack,
        type: 'default' as const,
        payload: { requestId: 'control-back', botAppId, ...anchorPayload },
      };
      const exitBtn = {
        id: 'control:exit',
        label: ui.cards.control.btnExit,
        type: 'danger' as const,
        payload: { requestId: 'control-exit', botAppId, ...anchorPayload },
      };

      if (sessions.length === 0) {
        return {
          title: ui.cards.control.sessionPickerTitle(displayName),
          body: ui.cards.control.sessionPickerEmptyBody(displayName),
          buttons: [newBtn, backBtn, exitBtn],
        };
      }

      return {
        title: ui.cards.control.sessionPickerTitle(displayName),
        body: ui.cards.control.sessionPickerHint,
        buttonLayout: 'list',
        buttons: [
          ...sessions.map((s) => ({
            id: 'control:session-pick',
            label: truncate(s.title || s.id.slice(-8), 30),
            type: 'default' as const,
            payload: {
              requestId: `control-session-pick:${s.id}`,
              botAppId,
              sessionId: s.id,
              sessionTitle: s.title,
              workingDir,
              displayName,
              ...anchorPayload,
            },
          })),
          newBtn,
          backBtn,
          exitBtn,
        ],
      };
    },

    buildRecentSessionPickerCard(args) {
      const recentUi = ui.cards.control.recentSessions;
      if (!recentUi) {
        throw new Error('buildRecentSessionPickerCard requires ui.cards.control.recentSessions');
      }
      const { botAppId, sessions } = args;
      const exitBtn = {
        id: 'control:exit',
        label: ui.cards.control.btnExit,
        type: 'danger' as const,
        payload: { requestId: 'control-exit', botAppId },
      };
      if (sessions.length === 0) {
        return { title: recentUi.title, body: recentUi.emptyBody, buttons: [exitBtn] };
      }
      return {
        title: recentUi.title,
        body: recentUi.hint,
        buttonLayout: 'list',
        buttons: [
          ...sessions.map((s) => ({
            id: 'control:session-pick',
            label: truncate(
              recentUi.optionLabel(s.title || s.id.slice(-8), s.workspaceDisplayName || null),
              30,
            ),
            type: 'default' as const,
            payload: {
              requestId: `control-session-pick:${s.id}`,
              botAppId,
              sessionId: s.id,
              sessionTitle: s.title,
              displayName: s.workspaceDisplayName,
            },
          })),
          exitBtn,
        ],
      };
    },

    buildProjectPickerCard(args) {
      const projectUi = ui.cards.project;
      if (!projectUi) {
        throw new Error('buildProjectPickerCard requires ui.cards.project (projectSwitching channel)');
      }
      const { botAppId, projects, currentName } = args;
      const dialogueBtn = {
        id: 'project:dialogue',
        label: projectUi.btnDialogue,
        type: 'default' as const,
        payload: { requestId: 'project-dialogue', botAppId },
      };
      const cancelBtn = {
        id: 'project:cancel',
        label: projectUi.btnCancel,
        type: 'danger' as const,
        payload: { requestId: 'project-cancel', botAppId },
      };
      if (projects.length === 0) {
        return {
          title: projectUi.title,
          body: projectUi.emptyBody,
          buttons: [dialogueBtn, cancelBtn],
        };
      }
      return {
        title: projectUi.title,
        body: projectUi.hint(currentName),
        buttonLayout: 'list',
        buttons: [
          ...projects.map((p) => ({
            id: 'project:pick',
            label: truncate(p.displayName, 30),
            type: 'default' as const,
            payload: {
              requestId: `project-pick:${projectToken(p.workingDir)}`,
              botAppId,
              projectToken: projectToken(p.workingDir),
              displayName: p.displayName,
            },
          })),
          dialogueBtn,
          cancelBtn,
        ],
      };
    },

    buildResolvedCard(label) {
      return {
        body: label,
        buttons: [],
      };
    },

    buildPermissionModeFixCard(args: {
      sessionId: string;
      agentKind: EngineKind;
      sessionTitle: string;
    }): InteractiveCardSpec {
      const fixUi = ui.cards.permissionModeFix;
      if (!fixUi) {
        throw new Error('buildPermissionModeFixCard requires ui.cards.permissionModeFix (feishu)');
      }
      return {
        title: fixUi.title,
        body: fixUi.body(args.sessionTitle),
        buttons: [
          {
            id: 'permissionMode:fix-auto',
            label: fixUi.btnFix,
            type: 'primary' as const,
            payload: {
              sessionId: args.sessionId,
              agentKind: args.agentKind,
            },
          },
        ],
      };
    },

    buildResolvedPermissionCard(
      original: PermissionCardContent,
      label: string,
    ): InteractiveCardSpec {
      return {
        title: original.title,
        verbatim: original.verbatim,
        body: `${original.body}\n\n${label}`,
        buttons: [],
      };
    },
  };
}

export function buildScheduleDoneCard(
  schedule: Schedule,
  run: ScheduleRun,
): InteractiveCardSpec {
  const ok = run.status === 'success';
  const titlePrefix = ok ? '✅' : '❌';
  return {
    title: `${titlePrefix} [Schedule] ${schedule.name}`,
    body: ok
      ? `已完成。\nsessionId: \`${run.sessionId ?? '-'}\`\nrun: \`${run.id.slice(0, 12)}\``
      : `失败：${run.errorMsg ?? 'unknown'}`,
    buttons:
      ok && run.sessionId
        ? [
            {
              id: 'schedule:open-session',
              label: '查看任务',
              type: 'primary',
              payload: {
                requestId: `schedule-open:${run.id}`,
                sessionId: run.sessionId,
              },
            },
          ]
        : [],
  };
}
