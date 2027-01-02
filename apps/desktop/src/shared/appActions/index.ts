import { appActionRisk, type AppActionDefinition, type AppActionRisk } from './define.js';
import { desktopActions } from './desktop.js';
import { mediaActions } from './media.js';
import { storageActions } from './storage.js';
import { modelsActions } from './models.js';
import { devicesActions } from './devices.js';
import { accountActions } from './account.js';
import { groupsActions } from './groups.js';
import { extensionsActions } from './extensions.js';
import { tasksActions } from './tasks.js';
import { setupActions } from './setup.js';

export const APP_ACTIONS: Readonly<Record<string, AppActionDefinition>> = {
  ...desktopActions,
  ...mediaActions,
  ...storageActions,
  ...modelsActions,
  ...devicesActions,
  ...accountActions,
  ...groupsActions,
  ...extensionsActions,
  ...tasksActions,
  ...setupActions,
};

export function appActionPolicy(input: unknown): AppActionRisk {
  const request = input && typeof input === 'object' ? input as { action?: unknown; args?: unknown } : {};
  if (typeof request.action !== 'string') return 'change';
  const args = request.args ?? {};
  if (typeof args !== 'object' || Array.isArray(args)) return 'change';
  const definition = Object.hasOwn(APP_ACTIONS, request.action) ? APP_ACTIONS[request.action] : undefined;
  const parsed = definition?.input.safeParse(args);
  return definition && parsed?.success ? appActionRisk(definition, parsed.data) : 'change';
}
