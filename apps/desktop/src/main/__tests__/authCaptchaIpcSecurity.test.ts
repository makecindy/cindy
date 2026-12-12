import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

describe('desktop captcha challenge URL IPC boundary', () => {
  const source = readFileSync(resolve(__dirname, '..', 'bootstrap-electron.ts'), 'utf8');

  it('在读取认证端点前拒绝非可信 sender', () => {
    const start = source.indexOf("ipcMain.handle('auth:get-captcha-challenge-url'");
    const end = source.indexOf("ipcMain.handle('auth:logout'", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);

    const handler = source.slice(start, end);
    const guard = handler.indexOf('assertTrustedAppRendererEvent(event);');
    const readUrl = handler.indexOf('authManager.getLoginCaptchaChallengeUrl()');
    expect(guard).toBeGreaterThanOrEqual(0);
    expect(readUrl).toBeGreaterThan(guard);
  });
});
