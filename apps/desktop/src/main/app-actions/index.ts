import { APP_ACTIONS } from '../../shared/appActions/index.js';
import { performAppAction, previewAppAction } from '../app-settings/preferences.js';
import { withConfirmedAppAction } from './confirmed.js';
import { createAppActionsService } from './service.js';

export const manageAppActions = createAppActionsService(APP_ACTIONS, (id, args, { timeoutMs, confirmed, signal }) => confirmed
  ? withConfirmedAppAction(id, args as Record<string, unknown>, () => performAppAction(id, args, timeoutMs, signal)) : performAppAction(id, args, timeoutMs, signal), previewAppAction);
