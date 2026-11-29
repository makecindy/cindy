import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { Select, type SelectOption, type SelectProps } from '@/components/ui/select';
import type { BotProfile } from '@/features/bots/botStore';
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
import { keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { workLouderCodexCommandName } from './workLouderCodexCommandCopy';

export const workLouderLayoutSearchTarget = keyboardShortcutsSettings.workLouderBotBinding.targetId;

export function CreatorKeyRoleChoice({
  role,
  disabled,
  taskLabel,
  actionLabel,
  botLabel,
  ariaLabel,
  onChange,
}: {
  role: WorkLouderKeyRole;
  disabled: boolean;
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
        { value: 'task', label: taskLabel },
        { value: 'action', label: actionLabel },
        { value: 'bot', label: botLabel },
      ]}
      disabled={disabled}
    />
  );
}

export function WorkLouderCodexBotSelect({
  botId,
  availableBots,
  disabled,
  onChange,
  className,
}: {
  botId: string | null;
  availableBots: readonly BotProfile[];
  disabled: boolean;
  onChange(botId: string | null): void;
  className?: string;
}) {
  const { t } = useTranslation();
  const options: SelectOption[] = [
    { value: 'none', label: t('settings.shortcuts.workLouderCodex.actions.botNone') },
  ];
  if (botId && !availableBots.some((bot) => bot.id === botId)) {
    options.push({
      value: `bot:${botId}`,
      label: t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
      disabled: true,
    });
  }
  for (const bot of availableBots) {
    options.push({ value: `bot:${bot.id}`, label: bot.name });
  }
  return (
    <Select
      data-setting-id={keyboardShortcutsSettings.workLouderBotBinding.id}
      label={t('settings.shortcuts.workLouderCodex.actions.chooseBot')}
      value={botId ? `bot:${botId}` : 'none'}
      disabled={disabled}
      onValueChange={(value) => {
        if (value === 'none') {
          onChange(null);
          return;
        }
        if (value.startsWith('bot:')) {
          const nextId = value.slice(4);
          if (availableBots.some((bot) => bot.id === nextId)) onChange(nextId);
        }
      }}
      width="sm"
      className={className}
      options={options}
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
  availableBots,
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
  availableBots?: readonly BotProfile[];
  onChange(action: WorkLouderCodexAction | null): void;
  className?: string;
}) {
  const { t } = useTranslation();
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
  if (action?.type === 'bot') {
    const bound = availableBots?.find((bot) => bot.id === action.botId);
    groups.push({
      label: t('settings.shortcuts.workLouderCodex.actions.openBot'),
      options: [
        {
          value: actionValue(action),
          label: bound?.name ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
          disabled: !bound,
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
      value={actionValue(action)}
      disabled={disabled}
      onValueChange={(value) => onChange(parseActionValue(value, state, skills, availableBots))}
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
      return 'bot:' + action.botId;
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
  availableBots?: readonly BotProfile[],
): WorkLouderCodexAction | null {
  if (value === 'none') return null;
  if (value === 'voice') return { type: 'voice' };
  if (value.startsWith('command:')) {
    return { type: 'command', commandId: value.slice(8) as WorkLouderCodexCommandId };
  }
  if (value.startsWith('bot:')) {
    const botId = value.slice(4);
    return availableBots?.some((bot) => bot.id === botId) ? { type: 'bot', botId } : null;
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
