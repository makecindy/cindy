import type { OfficialTelegramStatus, TelegramHookView } from '../../shared/hookControlIpc.js';

export function pickOfficialTelegramStatus(view: OfficialTelegramStatus): OfficialTelegramStatus {
  const { enabled, status, bindingState, available } = view;
  return { enabled, status, bindingState, available };
}

export function projectOfficialTelegramStatus(view: TelegramHookView): OfficialTelegramStatus {
  return {
    enabled: view.enabled,
    status: view.status,
    bindingState: view.binding?.state ?? 'none',
    available: view.available,
  };
}
