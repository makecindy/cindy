import type { TFunction } from 'i18next';

const COMMAND_COPY_PREFIX = 'settings.shortcuts.workLouderCodex.commands';

function humanizeCommandId(commandId: string): string {
  return commandId
    .split('.')
    .at(-1)!
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/^./, (character) => character.toUpperCase());
}

export function workLouderCodexCommandName(t: TFunction, commandId: string): string {
  const key = `${COMMAND_COPY_PREFIX}.${commandId}.name`;
  const translated = t(key);
  return translated === key ? humanizeCommandId(commandId) : translated;
}

export function workLouderCodexCommandDescription(t: TFunction, commandId: string): string | null {
  const key = `${COMMAND_COPY_PREFIX}.${commandId}.description`;
  const translated = t(key);
  return translated === key ? null : translated;
}
