import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const scheduleSource = readFileSync(resolve(__dirname, '..', 'schedule.ts'), 'utf8').replace(
  /\r\n?/g,
  '\n',
);

describe('schedule provider discovery IPC trust boundary', () => {
  it('gates provider claim and discovery side effects on the trusted caller', () => {
    const start = scheduleSource.indexOf(
      'const preRun = createSchedulePreRunCommands',
    );
    const end = scheduleSource.indexOf(
      '  ipcMain.handle(MAKER_INVOKE.SCHEDULE_TEST_PRE_RUN_HOOK',
      start,
    );
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const handler = scheduleSource.slice(start, end);

    expect(handler).toContain('async listProviders(event)');
    expect(handler).toContain('ipcMain.handle(MAKER_INVOKE.SCHEDULE_GENERATE_PRE_RUN_HOOK, preRun.generate)');
    expect(handler).toContain('isDeviceLinkInvoke() || isTrustedAppRendererEvent(event)');
    expect(handler).toContain('allowSideEffects: trustedCaller');
    expect(handler).toContain('waitForDiscovery: trustedCaller');
  });
});
