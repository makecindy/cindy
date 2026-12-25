import path from 'node:path';
import { app, ipcMain } from 'electron';

import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { MAKER_INVOKE } from './channels.js';
import { createHelpFeedbackDrafts } from './helpOperationsCore.js';

export function registerHelpFeedbackIpc(): void {
  const drafts = createHelpFeedbackDrafts({
    file: () => path.join(app.getPath('userData'), 'help-feedback-drafts.json'),
  });
  ipcMain.handle(MAKER_INVOKE.HELP_FEEDBACK_CREATE, async (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return drafts.create(raw);
  });
}
