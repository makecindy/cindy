import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => 'test', getPath: () => '' },
}));

import { flushMainLogSync, getCurrentMainLogPath, initLogger, setLogLevel } from '../../logger.js';
import {
  hashLogSessionId,
  recordImStartupFailure,
  recordImStartupSuccess,
} from '../imStartupDiagnostics.js';

let logDir = '';

beforeAll(async () => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-im-startup-diag-'));
  initLogger({ isDev: false, level: 'info', logDir });
  await vi.waitFor(() => {
    expect(mainLog()).toContain('=== App started ===');
  });
});

afterAll(() => {
  setLogLevel('info');
  flushMainLogSync();
  fs.rmSync(logDir, { recursive: true, force: true });
});

function mainLog(): string {
  const file = getCurrentMainLogPath();
  return file && fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

describe('IM startup diagnostics logging level', () => {
  it('writes IM startup diagnostics only when debug logging is enabled', async () => {
    const rawSessionId = 'feishu_bot-secret_user-ou-private_account-alice';
    setLogLevel('info');
    recordImStartupSuccess(rawSessionId, 'im.wire.before-create-session');
    recordImStartupFailure(rawSessionId, 'im.wire.create-session', new Error('PRIVATE_EXCEPTION'));
    flushMainLogSync();
    await vi.waitFor(() => {
      expect(mainLog()).toContain('=== App started ===');
    });
    expect(mainLog()).not.toContain('im-session-startup');
    expect(mainLog()).not.toContain('PRIVATE_EXCEPTION');

    setLogLevel('debug');
    try {
      recordImStartupSuccess(rawSessionId, 'im.wire.before-create-session');
      recordImStartupFailure(rawSessionId, 'im.wire.create-session', new Error('PRIVATE_EXCEPTION'), {
        reason: 'SESSION_CLOSING',
      });
      flushMainLogSync();
      const log = mainLog();
      const lines = log.split('\n').filter(line => line.includes('im-session-startup '));
      const events = lines.map((line) => {
        const message = line.slice(line.indexOf('im-session-startup ') + 'im-session-startup '.length);
        return JSON.parse(message) as {
          kind: string;
          sessionId: string;
          stage: string;
          outcome: string;
          errorCode?: string;
          at: number;
        };
      });
      expect(events).toEqual([
        expect.objectContaining({
          kind: 'im-session-startup',
          sessionId: hashLogSessionId(rawSessionId),
          stage: 'im.wire.before-create-session',
          outcome: 'success',
          at: expect.any(Number),
        }),
        expect.objectContaining({
          kind: 'im-session-startup',
          sessionId: hashLogSessionId(rawSessionId),
          stage: 'im.wire.create-session',
          outcome: 'failure',
          errorCode: 'SESSION_CLOSING',
          at: expect.any(Number),
        }),
      ]);
      expect(log).not.toContain(rawSessionId);
      expect(log).not.toContain('PRIVATE_EXCEPTION');
      expect(log).not.toContain('account-alice');
    } finally {
      setLogLevel('info');
    }
  });
});
