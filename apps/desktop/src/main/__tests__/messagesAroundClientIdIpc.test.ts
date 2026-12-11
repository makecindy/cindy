import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const readTextLf = (...args: Parameters<typeof readFileSync>): string =>
  String(readFileSync(...args)).replace(/\r\n/g, '\n');

const messagesIpcSource = readTextLf(
  resolve(__dirname, '..', 'localDb', 'ipc', 'messages.ts'),
  'utf8',
);
const preloadSource = readTextLf(
  resolve(__dirname, '..', '..', 'preload', 'preload.ts'),
  'utf8',
);
const viteEnvSource = readTextLf(
  resolve(__dirname, '..', '..', 'renderer', 'vite-env.d.ts'),
  'utf8',
);

describe('messages around-client-id IPC boundary', () => {
  it('exposes the clientId-based around lookup across main, preload, and renderer types', () => {
    expect(messagesIpcSource).toContain("ipcMain.handle(\n    'local-db:messages:around-client-id'");
    expect(preloadSource).toContain('aroundClientId: (');
    expect(preloadSource).toContain("'local-db:messages:around-client-id'");
    expect(viteEnvSource).toContain('aroundClientId: (');
  });
});
