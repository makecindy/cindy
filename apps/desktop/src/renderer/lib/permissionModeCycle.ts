import type { TFunction } from 'i18next';
import { matchSupportedPermissionMode } from '@cindy/maker-shared/permission-mode';
import type { PermissionModeDescriptor } from '../hooks/useAgentCapabilities';
import type { PermissionMode } from './userPreferences.types';

export function getNextPermissionMode(
  current: PermissionMode,
  options: readonly PermissionModeDescriptor[],
): PermissionMode | null {
  if (options.length < 2) return null;
  const matched = matchSupportedPermissionMode(current, options.map((option) => option.id));
  const index = matched ? options.findIndex((option) => option.id === matched) : -1;
  if (index === -1) return options[0]!.id;
  return options[(index + 1) % options.length]!.id;
}

export function getPermissionModeLabel(
  t: TFunction,
  mode: PermissionMode,
  options: readonly PermissionModeDescriptor[],
  labelNamespace: string,
): string {
  const matchedId = matchSupportedPermissionMode(mode, options.map((option) => option.id));
  const option = options.find((item) => item.id === (matchedId ?? mode));
  const id = option?.id ?? mode;
  return t(`newChat.permissionSelector.modes.${labelNamespace}.${id}.label`, {
    defaultValue: option?.displayName ?? mode,
  });
}
