import type { IpcMainInvokeEvent } from 'electron';

import { createIpcError } from '../../shared/ipc-errors.js';

export const IM_COLD_SETTING_READS = [
  'maker:hook-control:shared-prefs-get',
  'maker:hook-control:workspace-provider-source-get',
  'maker:hook-control:telegram-behavior-get',
  'telegramBot:get-behavior',
  'telegramBot:get-persona',
  'botImConnection:list-lanes',
  'maker:group-bot-settings:get',
  'maker:group-bot-settings:list',
  'maker:im-chat-settings:list',
  'maker:im-existing-tasks:list',
] as const;

export const IM_COLD_SETTING_WRITES = [
  'maker:hook-control:set-lifecycle-announcement',
  'maker:hook-control:set-slack-communications',
  'maker:hook-control:set-x-companion',
  'maker:hook-control:shared-prefs-set',
  'maker:hook-control:workspace-provider-source-set',
  'maker:hook-control:telegram-behavior-set',
  'maker:hook-control:telegram-group-activation-set',
  'discordBot:set-lifecycle-announcement',
  'feishuBot:set-lifecycle-announcement',
  'telegramBot:set-behavior',
  'telegramBot:set-group-activation',
  'telegramBot:set-persona',
  'botImConnection:set-group-activation',
  'botImConnection:archive-lane',
  'botImConnection:reset-lane',
  'maker:group-bot-settings:set',
  'maker:group-bot-settings:resume-guests',
  'maker:im-chat-settings:set',
  'maker:im-chat-settings:resume-members',
  'maker:im-existing-tasks:follow-default',
] as const;

export const IM_SETTING_MIGRATING = 'IM_SETTING_MIGRATING';

export function imSettingMigratingError(): Error & { code: 'PRECONDITION_FAILED'; reason: typeof IM_SETTING_MIGRATING } {
  const reason: typeof IM_SETTING_MIGRATING = IM_SETTING_MIGRATING;
  const code = 'PRECONDITION_FAILED' as const;
  return Object.assign(
    createIpcError(code, `${reason}: This IM setting is being moved to the Host and is read-only for now`),
    { code, reason },
  );
}

type RawHandle = (channel: string, listener: (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown) => void;

export function registerImColdSettingsPause(input: {
  readonly ipcMain: { removeHandler(channel: string): void; handle: RawHandle };
  readonly enabled: boolean;
}): string[] {
  if (!input.enabled) return [];
  const target = input.ipcMain as typeof input.ipcMain & { __originalHandle?: RawHandle };
  const rawHandle = target.__originalHandle ? target.__originalHandle.bind(target) : target.handle.bind(target);
  for (const channel of IM_COLD_SETTING_WRITES) {
    input.ipcMain.removeHandler(channel);
    rawHandle(channel, () => { throw imSettingMigratingError(); });
  }
  return [...IM_COLD_SETTING_WRITES];
}
