import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, type SelectProps } from '@/components/ui/select';
import {
  WORKLOUDER_CODEX_COMMAND_IDS,
  WORKLOUDER_CODEX_KEYCAP_ACTIONS,
  WORKLOUDER_CODEX_KEYCAP_IDS,
  type WorkLouderCodexAction,
  type WorkLouderCodexCommandId,
  type WorkLouderCodexKeycapId,
  type WorkLouderCodexState,
  type WorkLouderKeyRole,
} from '../../../shared/workLouderCodex';
import {
  InputDeviceBotSelect,
  buildInputDeviceBotCatalog,
  captureInputDeviceBotOrderSnapshot,
  decodeInputDeviceBotTarget,
  encodeInputDeviceBotTarget,
  resolveInputDeviceBotBinding,
  type InputDeviceBotCatalog,
  type InputDeviceBotCatalogEntry,
  type InputDeviceBotOrderSnapshot,
  type InputDeviceBotTarget,
  type ResolvedInputDeviceBotBinding,
} from './InputDeviceBotSelect';
import { keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { workLouderCodexCommandName } from './workLouderCodexCommandCopy';

export const workLouderLayoutSearchTarget = keyboardShortcutsSettings.workLouderBotBinding.targetId;

export type WorkLouderBotTarget = InputDeviceBotTarget;
export type WorkLouderBotOrderSnapshot = InputDeviceBotOrderSnapshot;
export type WorkLouderBotCatalogEntry = InputDeviceBotCatalogEntry;
export type WorkLouderBotCatalog = InputDeviceBotCatalog;
export type ResolvedWorkLouderBotBinding = ResolvedInputDeviceBotBinding;

export const encodeWorkLouderBotTarget = encodeInputDeviceBotTarget;
export const decodeWorkLouderBotTarget = decodeInputDeviceBotTarget;
export const captureWorkLouderBotOrderSnapshot = captureInputDeviceBotOrderSnapshot;
export const buildWorkLouderBotCatalog = buildInputDeviceBotCatalog;
export const resolveWorkLouderBotBinding = resolveInputDeviceBotBinding;

export function CreatorKeyRoleChoice({
  role,
  disabled,
  disableTask = false,
  disableTaskTitle,
  taskLabel,
  actionLabel,
  botLabel,
  ariaLabel,
  onChange,
}: {
  role: WorkLouderKeyRole;
  disabled: boolean;
  disableTask?: boolean;
  disableTaskTitle?: string;
  taskLabel: string;
  actionLabel: string;
  botLabel: string;
  ariaLabel: string;
  onChange: (role: WorkLouderKeyRole) => void;
}) {
  return (
    <SegmentedControl
      data-setting-id={keyboardShortcutsSettings.workLouderBotBinding.id}
      aria-label={ariaLabel}
      value={role}
      onValueChange={(next) => {
        if (next !== role) onChange(next);
      }}
      options={[
        {
          value: 'task',
          label: taskLabel,
          disabled: disableTask,
          title: disableTask ? disableTaskTitle : undefined,
        },
        { value: 'action', label: actionLabel },
        { value: 'bot', label: botLabel },
      ]}
      disabled={disabled}
    />
  );
}

export function WorkLouderCodexBotSelect({
  botTarget,
  catalog,
  disabled,
  onChange,
  onRetryLoad,
  className,
}: {
  botTarget: WorkLouderBotTarget | null;
  catalog: WorkLouderBotCatalog;
  disabled: boolean;
  onChange(target: WorkLouderBotTarget): void;
  onRetryLoad?(): void;
  className?: string;
}) {
  return (
    <InputDeviceBotSelect
      botTarget={botTarget}
      catalog={catalog}
      disabled={disabled}
      onChange={onChange}
      onRetryLoad={onRetryLoad}
      className={className}
      settingId={keyboardShortcutsSettings.workLouderBotBinding.id}
    />
  );
}

export function WorkLouderCodexActionSelect({
  action,
  state,
  skills,
  disabled,
  emptyLabel,
  allowTasks = false,
  allowKeycaps = false,
  allowVoice = false,
  allowBot = false,
  botCatalog,
  onChange,
  className,
}: {
  action: WorkLouderCodexAction | null;
  state: WorkLouderCodexState | null;
  skills: SkillhubSkill[];
  disabled: boolean;
  emptyLabel: string;
  allowTasks?: boolean;
  allowKeycaps?: boolean;
  /** Only physical keys can hold-to-talk; stick, encoder, and task editors omit it. */
  allowVoice?: boolean;
  /** Analog stick directions and encoder gestures explicitly forbid bot bindings. */
  allowBot?: boolean;
  botCatalog?: WorkLouderBotCatalog;
  onChange(action: WorkLouderCodexAction | null): void;
  className?: string;
}) {
  const { t } = useTranslation();
  const effectiveAction = !allowBot && action?.type === 'bot' ? null : action;
  const groups: NonNullable<SelectProps['groups']>[number][] = [
    {
      options: [
        { value: 'none', label: emptyLabel },
        // Hold-to-talk voice on a physical key — how blank-cap boards bind it.
        ...(allowVoice
          ? [{ value: 'voice', label: t('settings.shortcuts.workLouderCodex.actions.voice') }]
          : []),
      ],
    },
  ];
  // Preserve display/unbinding if a legacy saved custom task slot already holds a bot action.
  if (allowBot && effectiveAction?.type === 'bot') {
    const resolved = botCatalog
      ? resolveWorkLouderBotBinding(
          {
            botId: effectiveAction.botId,
            ...(effectiveAction.deviceId ? { deviceId: effectiveAction.deviceId } : {}),
          },
          botCatalog,
          t,
        )
      : null;
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.openBot'),
      options: [
        {
          value: actionValue(effectiveAction),
          label:
            resolved?.label ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
          disabled: !resolved?.selectable,
        },
      ],
    });
  }
  if (allowTasks && state && state.taskOptions.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.tasks'),
      options: state.taskOptions.map((task) => ({
        value: `task:${task.id}`,
        label: task.title || t('ccAgent.common.unnamedSession'),
      })),
    });
  }
  groups.push({
    label: t('settings.shortcuts.workLouderCodex.actions.commands'),
    options: WORKLOUDER_CODEX_COMMAND_IDS.map((commandId) => ({
      value: `command:${commandId}`,
      label: workLouderCodexCommandName(t, commandId),
    })),
  });
  if (allowKeycaps) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.keycaps'),
      options: WORKLOUDER_CODEX_KEYCAP_IDS.filter(
        (keycapId) => WORKLOUDER_CODEX_KEYCAP_ACTIONS[keycapId],
      ).map((keycapId) => ({
        value: `keycap:${keycapId}`,
        label: keycapId,
      })),
    });
  }
  if (skills.length > 0) {
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.skills'),
      options: skills.map((skill) => ({
        value: `skill:${skill.id}`,
        label: skill.name,
      })),
    });
  }
  return (
    <Select
      data-settings-search-action="Choose the action bound to this device input"
      label={t('settings.shortcuts.workLouderCodex.actions.choose')}
      value={actionValue(effectiveAction)}
      disabled={disabled}
      onValueChange={(value) =>
        onChange(parseActionValue(value, state, skills, botCatalog, allowBot))
      }
      width="sm"
      className={className}
      groups={groups}
    />
  );
}

function actionValue(action: WorkLouderCodexAction | null): string {
  if (!action) return 'none';
  switch (action.type) {
    case 'command':
      return `command:${action.commandId}`;
    case 'voice':
      return 'voice';
    case 'bot':
      return `bot:${encodeWorkLouderBotTarget({ botId: action.botId, ...(action.deviceId ? { deviceId: action.deviceId } : {}) })}`;
    case 'task':
      return `task:${action.sessionId}`;
    case 'keycap':
      return `keycap:${action.keycapId}`;
    case 'skill':
      return `skill:${action.skillId}`;
    case 'composer-text':
      return `text:${action.text}`;
    case 'external-url':
      return `url:${action.url}`;
  }
}

function parseActionValue(
  value: string,
  state: WorkLouderCodexState | null,
  skills: SkillhubSkill[],
  botCatalog?: WorkLouderBotCatalog,
  allowBot = false,
): WorkLouderCodexAction | null {
  if (value === 'none') return null;
  if (value === 'voice') return { type: 'voice' };
  if (value.startsWith('command:')) {
    return { type: 'command', commandId: value.slice(8) as WorkLouderCodexCommandId };
  }
  if (value.startsWith('bot:')) {
    if (!allowBot) return null;
    const encoded = value.slice(4);
    const entry = botCatalog?.selectableByValue.get(encoded);
    if (!entry) return null;
    return {
      type: 'bot',
      botId: entry.target.botId,
      ...(entry.target.deviceId ? { deviceId: entry.target.deviceId } : {}),
    };
  }
  if (value.startsWith('task:')) {
    const sessionId = value.slice(5);
    return state?.taskOptions.some((task) => task.id === sessionId)
      ? { type: 'task', sessionId }
      : null;
  }
  if (value.startsWith('keycap:')) {
    return { type: 'keycap', keycapId: value.slice(7) as WorkLouderCodexKeycapId };
  }
  if (value.startsWith('skill:')) {
    const skillId = value.slice(6);
    const skill = skills.find((item) => item.id === skillId);
    return skill ? { type: 'skill', skillId, name: skill.name } : null;
  }
  if (value.startsWith('text:')) {
    return { type: 'composer-text', text: value.slice(5) };
  }
  if (value.startsWith('url:')) {
    const url = value.slice(4);
    try {
      const parsed = new URL(url);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    } catch {
      return null;
    }
    return { type: 'external-url', url };
  }
  return null;
}
