import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const bootstrapSource = readFileSync(
  resolve(__dirname, '..', 'bootstrap-electron.ts'),
  'utf8',
).replace(/\r\n?/g, '\n');
const attachmentIpcStart = bootstrapSource.indexOf(
  'const stageChatAttachment = createChatAttachmentStageHandler',
);
const attachmentIpcEnd = bootstrapSource.indexOf(
  "ipcMain.handle('app:open-logs-dir'",
  attachmentIpcStart,
);
if (attachmentIpcStart < 0 || attachmentIpcEnd <= attachmentIpcStart) {
  throw new Error('chat attachment IPC source block not found');
}
const attachmentIpcSource = bootstrapSource.slice(attachmentIpcStart, attachmentIpcEnd);

describe('chat attachment IPC owner boundary', () => {
  it('stages against the active app data owner, including local mode', () => {
    expect(attachmentIpcSource).toContain('const ownerId = getActiveAppSession().dataOwnerId;');
    expect(attachmentIpcSource).not.toContain('authManager.getAuthState().user?.id');
  });

  it('does not query message history and rechecks owner scope before renderer cleanup', () => {
    expect(attachmentIpcSource).not.toContain('listPersistedChatAttachmentPaths');
    expect(attachmentIpcSource).not.toContain('getDbClient');
    expect(attachmentIpcSource).toContain('activeOwnerScopeKey() === ownerScopeKey');
    expect(attachmentIpcSource).toContain('cleanupOwnedUnpersistedStagedChatAttachments({');
  });
});
