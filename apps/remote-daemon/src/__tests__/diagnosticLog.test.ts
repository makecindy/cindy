import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  installRemoteDaemonErrorHandlers,
  recordRemoteDaemonError,
  REMOTE_DAEMON_ERROR_LOG_FILENAME,
} from '../diagnosticLog.js';

describe('remote-daemon diagnosticLog', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('writes single-line sanitized diag-error records without leaking paths or secrets', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-diag-'));
    dirs.push(dir);
    const err = Object.assign(
      new Error('Failed with token=sk-ant-secret1234567890 at /Users/alice/private'),
      { code: 'ECONNREFUSED' },
    );
    const ok = recordRemoteDaemonError(dir, {
      code: 'EDGE_START_FAILED',
      severity: 'error',
      component: 'edge',
      error: err,
      context: { attempt: 2, secret: 'should-drop' },
    });
    expect(ok).toBe(true);
    const content = fs.readFileSync(path.join(dir, REMOTE_DAEMON_ERROR_LOG_FILENAME), 'utf8').trim();
    expect(content).toContain('diag-error ');
    expect(content).toContain('"domain":"remote-daemon"');
    expect(content).toContain('"code":"ECONNREFUSED"');
    expect(content).toContain('"attempt":2');
    expect(content).not.toContain('alice');
    expect(content).not.toContain('sk-ant-');
    expect(content).not.toContain('should-drop');
  });

  it('installs uncaughtExceptionMonitor without adding terminating-suppressing listeners', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rd-mon-'));
    dirs.push(dir);
    const beforeUncaught = process.listenerCount('uncaughtException');
    const beforeReject = process.listenerCount('unhandledRejection');
    const beforeMonitor = process.listenerCount('uncaughtExceptionMonitor');
    const dispose = installRemoteDaemonErrorHandlers(dir);
    try {
      expect(process.listenerCount('uncaughtException')).toBe(beforeUncaught);
      expect(process.listenerCount('unhandledRejection')).toBe(beforeReject);
      expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(beforeMonitor + 1);
    } finally {
      dispose();
    }
    expect(process.listenerCount('uncaughtExceptionMonitor')).toBe(beforeMonitor);
  });
});
