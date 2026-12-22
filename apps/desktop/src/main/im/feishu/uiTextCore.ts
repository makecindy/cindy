import type { IMUnsupportedEntry } from '@cindy/im';

import type { ImTextVars } from '../shared/imTextCore';
import type { ImUiTextPack } from '../shared/types';

export type FeishuText = (key: string, vars?: ImTextVars) => string;

const bulletList = (entries: IMUnsupportedEntry[]) => entries.map((e) => `• ${e.label}`).join('\n');

export function createFeishuUiText(feishuText: FeishuText, t: (key: string) => string) {
  const f = feishuText;
  const ui = {
  slash: {
    get new() { return f('slash.new'); },
    get help() { return f('slash.help'); },
    unknownCommand: (cmd: string) => f('slash.unknownCommand', { cmd }),
    get detachedBySlash() { return f('slash.detachedBySlash'); },
    get detachedByRevoke() { return f('slash.detachedByRevoke'); },
    get notAttached() { return f('slash.notAttached'); },
    get companionDmNew() { return f('slash.companionDmNew'); },
    get companionLaneNew() { return f('slash.companionLaneNew'); },
    get companionManagedCommand() { return f('slash.companionManagedCommand'); },
  },

  agent: {
    get completedNoText() { return f('agent.completedNoText'); },
    runtimeError: (errMsg: string) => f('agent.runtimeError', { error: errMsg.slice(0, 200) }),
    sendInternalError: (errMsg: string) => f('agent.sendInternalError', { error: errMsg }),
    get apiKeyMissing() { return f('agent.apiKeyMissing'); },
    authMissing: ({ providerLabel, providerId, missing, agentKind, model, attached }) => {
      const provider = providerLabel ?? providerId ?? f('agent.authMissing.defaultProvider');
      const reason =
        missing === 'gateway-key'
          ? f('agent.authMissing.reasonGatewayKey')
          : missing === 'provider-key'
            ? f('agent.authMissing.reasonProviderKey')
            : missing === 'provider-disconnected'
              ? f('agent.authMissing.reasonProviderDisconnected')
              : f('agent.authMissing.reasonAgentLogin', { agentKind });
      const message = f('agent.authMissing.message', { provider, model, reason });
      return `${message}\n${f(attached ? 'agent.authMissing.attachedHint' : 'agent.authMissing.detachedHint')}`;
    },
    get controlInProgress() { return f('agent.controlInProgress'); },
    get credentialBusy() { return f('agent.credentialBusy'); },
    queuedNotice: (position: number) =>
      position <= 1 ? f('agent.queuedNoticeFirst') : f('agent.queuedNotice', { position }),
    stopDone: (droppedQueued: number) =>
      droppedQueued > 0
        ? f('agent.stopDoneWithQueued', { count: droppedQueued })
        : f('agent.stopDone'),
    get stopIdle() { return f('agent.stopIdle'); },
    scheduledTaskHeader: (name: string | null) =>
      name ? f('agent.scheduledTaskHeaderNamed', { name }) : f('agent.scheduledTaskHeader'),
    unsupportedOnly: (entries: IMUnsupportedEntry[]) =>
      f('agent.unsupportedOnly', { items: bulletList(entries) }),
    unsupportedNotice: (entries: IMUnsupportedEntry[]) =>
      f('agent.unsupportedNotice', { items: bulletList(entries) }),
    companionUnavailable: (reason: string) =>
      f('agent.companionUnavailable', { reason: reason.slice(0, 200) }),
  },

  error: {
    get agentUnsupported() { return f('error.agentUnsupported'); },
    permissionModeUnsupported: () =>
      t('settings.imBot.defaults.permissionModeUnsupportedOnChannelHint'),
  },

  cards: {
    permission: {
      title: (toolName: string) => f('cards.permission.title', { tool: toolName }),
      get paramsLabel() { return f('cards.permission.paramsLabel'); },
      get btnAllowOnce() { return f('cards.permission.btnAllowOnce'); },
      get btnAllowAlways() { return f('cards.permission.btnAllowAlways'); },
      get btnDeny() { return f('cards.permission.btnDeny'); },
      dmRoutedNotice: (toolName: string) => f('cards.permission.dmRoutedNotice', { tool: toolName }),
      get resolvedAllowOnce() { return f('cards.permission.resolvedAllowOnce'); },
      get resolvedAllowAlways() { return f('cards.permission.resolvedAllowAlways'); },
      get resolvedDeny() { return f('cards.permission.resolvedDeny'); },
    },
    ask: {
      title: (header: string) => `❓ ${header}`,
      get noOptionsHint() { return f('cards.ask.noOptionsHint'); },
      resolved: (optionLabel: string) => f('cards.ask.resolved', { option: optionLabel }),
      multi: {
        get title() { return f('cards.ask.multi.title'); },
        get multiSelectHint() { return f('cards.ask.multi.multiSelectHint'); },
        get submitLabel() { return f('cards.ask.multi.submitLabel'); },
        selectedMark: '✓ ',
      },
    },
    plan: {
      get title() { return f('cards.plan.title'); },
      get btnApprove() { return f('cards.plan.btnApprove'); },
      get btnReject() { return f('cards.plan.btnReject'); },
      get resolvedApproved() { return f('cards.plan.resolvedApproved'); },
      get resolvedRejected() { return f('cards.plan.resolvedRejected'); },
    },
    model: {
      get title() { return f('cards.model.title'); },
      currentLine: (label: string, effort: string | null, description: string) =>
        effort
          ? f('cards.model.currentLineWithEffort', { label, effort, description })
          : f('cards.model.currentLine', { label, description }),
      get hint() { return f('cards.model.hint'); },
      optionLabel: (providerName: string, label: string, effort: string | null) =>
        effort ? `${providerName} / ${label} · ${effort}` : `${providerName} / ${label}`,
      resolved: (label: string, effort: string | null) =>
        effort ? f('cards.model.resolvedWithEffort', { label, effort }) : f('cards.model.resolved', { label }),
      failed: (reason: string) => f('cards.model.failed', { reason }),
    },
    permissionMode: {
      get title() { return f('cards.permissionMode.title'); },
      currentLine: (label: string, description: string) =>
        f('cards.permissionMode.currentLine', { label, description }),
      get hint() { return f('cards.permissionMode.hint'); },
      optionLabel: (label: string) => label,
      resolved: (label: string) => f('cards.permissionMode.resolved', { label }),
      failed: (reason: string) => f('cards.permissionMode.failed', { reason }),
      get fullAccessConfirmTitle() { return f('cards.permissionMode.fullAccessConfirmTitle'); },
      get fullAccessConfirmBody() { return f('cards.permissionMode.fullAccessConfirmBody'); },
      get btnConfirmFullAccess() { return f('cards.permissionMode.btnConfirmFullAccess'); },
      get btnCancelFullAccess() { return f('cards.permissionMode.btnCancelFullAccess'); },
      get fullAccessCancelled() { return f('cards.permissionMode.fullAccessCancelled'); },
    },
    permissionModeFix: {
      get title() { return f('cards.permissionModeFix.title'); },
      body: (sessionTitle: string) => f('cards.permissionModeFix.body', { title: sessionTitle }),
      get btnFix() { return f('cards.permissionModeFix.btnFix'); },
      get resolved() { return f('cards.permissionModeFix.resolved'); },
      failed: (reason: string) => f('cards.permissionModeFix.failed', { reason }),
    },
    project: {
      get title() { return f('cards.project.title'); },
      hint: (currentName: string) => f('cards.project.hint', { name: currentName }),
      get emptyBody() { return f('cards.project.emptyBody'); },
      get btnDialogue() { return f('cards.project.btnDialogue'); },
      get btnCancel() { return f('cards.project.btnCancel'); },
      resolvedPick: (displayName: string) => f('cards.project.resolvedPick', { name: displayName }),
      get resolvedDialogue() { return f('cards.project.resolvedDialogue'); },
      get resolvedCancel() { return f('cards.project.resolvedCancel'); },
      switchFailed: (reason: string) => f('cards.project.switchFailed', { reason }),
      get attachedUnsupported() { return f('cards.project.attachedUnsupported'); },
      get dialogueName() { return f('cards.project.dialogueName'); },
    },
    control: {
      get title() { return f('cards.control.title'); },
      get emptyBody() { return f('cards.control.emptyBody'); },
      get hint() { return f('cards.control.hint'); },
      attachedSwitchHint: (sessionTitle: string) =>
        f('cards.control.attachedSwitchHint', { title: sessionTitle }),
      get btnExit() { return f('cards.control.btnExit'); },
      get resolvedExit() { return f('cards.control.resolvedExit'); },
      sessionPickerTitle: (displayName: string) =>
        f('cards.control.sessionPickerTitle', { workspace: displayName }),
      get sessionPickerHint() { return f('cards.control.sessionPickerHint'); },
      sessionPickerEmptyBody: (displayName: string) =>
        f('cards.control.sessionPickerEmptyBody', { workspace: displayName }),
      get btnNew() { return f('cards.control.btnNew'); },
      get btnBack() { return f('cards.control.btnBack'); },
      resolvedSessionPick: (sessionTitle: string, workspaceName: string) =>
        f('cards.control.resolvedSessionPick', { title: sessionTitle, workspace: workspaceName }),
      resolvedNewSession: (workspaceName: string) =>
        f('cards.control.resolvedNewSession', { workspace: workspaceName }),
      attachFailed: (reason: string) => f('cards.control.attachFailed', { reason }),
      get staleGroupCard() { return f('cards.control.staleGroupCard'); },
      get sessionBusyOldCardPlaceholder() { return f('cards.control.sessionBusyOldCardPlaceholder'); },
      sessionBusyPrompts: [1, 2, 3, 4].map(
        (n) => (sessionTitle: string) => f(`cards.control.sessionBusyPrompts.prompt${n}`, { title: sessionTitle }),
      ),
      takeoverLoadingPrompts: [1, 2, 3, 4].map(
        (n) => (sessionTitle: string) =>
          f(`cards.control.takeoverLoadingPrompts.prompt${n}`, { title: sessionTitle }),
      ),
      sessionAttachedOneshotPrompts: [
        '我刚通过 IM 远程上号了——简单同步下战况：上回合咋样、当前在哪一步，然后问我下一步咋走。',
        '我接力了——一句话过下进度，告诉我现在到哪、刚做了啥，再问我要不要继续推进或者换方向。',
        'Hi 我从 IM 接手了——快速 brief 一下当前形势、最新结果是啥，最后问我下一步指令。',
        '切到我了——简单复盘下，告诉我现在是什么阶段，然后问我要不要继续干。',
      ],
      newSessionWelcomePrompts: [1, 2, 3, 4].map(
        (n) => (workspaceName: string) =>
          f(`cards.control.newSessionWelcomePrompts.prompt${n}`, { workspace: workspaceName }),
      ),
    },
  },

} satisfies ImUiTextPack;
return ui;
}

export const REACTION_PROCESSING = 'Typing';
