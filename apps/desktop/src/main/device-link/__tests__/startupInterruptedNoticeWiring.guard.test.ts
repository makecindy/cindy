import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('keeps startup notifications off the opt-in daemon path and keeps the original publisher status signal', () => {
  const service = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const bootstrap = readFileSync(new URL('../../bootstrap-electron.ts', import.meta.url), 'utf8');
  const daemon = readFileSync(new URL('../../remote-daemon-bridge/index.desktop.ts', import.meta.url), 'utf8');
  expect(daemon).toMatch(/process\.env\.CINDY_REMOTE_DAEMON_MODE === '1'\s*\|\|\s*Boolean\(process\.env\.CINDY_REMOTE_DAEMON_ROOT\?\.trim\(\)\)/);
  expect(bootstrap).toContain('readStartupInterruptedActivity: hostClientMode || isIndependentRemoteDaemonOptIn()');
  expect(service).not.toContain('taskActivityOnlineChanged');
  expect(service).toContain("taskActivityPublisher.setOnline(status === 'online');");
});

it('uploads startup question waits to the phone through the same projection as the foreground summary', () => {
  const service = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  expect(service).toContain('interrupted: startup?.tasks, awaitingAnswer: startup?.awaitingAnswer');
  expect(service).toContain('setStartupInterruptedTasks?.(enabled ? activity.tasks : [], enabled ? activity.awaitingAnswer : [])');
});

it('counts Leads with running Workers through the same overview in the foreground and the upload', () => {
  const service = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
  const island = readFileSync(new URL('../../agent-island/service.ts', import.meta.url), 'utf8');
  expect(service).toContain('projectHostTaskActivity(remoteControlEnabled ? island.getPhoneTaskOverview() : []');
  expect(island).toContain('projectHostTaskActivity(this.getPhoneTaskOverview(), {');
});
