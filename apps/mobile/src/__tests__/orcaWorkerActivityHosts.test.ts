import { readdirSync, readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1 } from '@cindy/device-link';
import { remoteSessionStore } from '@/session/remoteSessionStore';

beforeEach(() => remoteSessionStore.clear());

it('tracks Worker activity support per computer and wakes Home only when it changes', () => {
  const notifyHome = vi.fn();
  const stop = remoteSessionStore.subscribeHomeStatus(notifyHome);
  try {
    const version = remoteSessionStore.getHomeStatusVersion();
    remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
    expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(true);
    expect(remoteSessionStore.hasOrcaWorkerActivity('win')).toBe(false);
    expect(remoteSessionStore.hasOrcaWorkerActivity(null)).toBe(false);
    expect(remoteSessionStore.getHomeStatusVersion()).toBeGreaterThan(version);
    expect(notifyHome).toHaveBeenCalledTimes(1);

    remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
    expect(notifyHome).toHaveBeenCalledTimes(1);

    remoteSessionStore.setOrcaWorkerActivityHost('mac', false);
    expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(false);
    expect(notifyHome).toHaveBeenCalledTimes(2);
  } finally {
    stop();
  }
});

it('forgets Worker activity support when the account changes', () => {
  remoteSessionStore.setOrcaWorkerActivityHost('mac', true);
  remoteSessionStore.clear();
  expect(remoteSessionStore.hasOrcaWorkerActivity('mac')).toBe(false);
});

it('recognizes the same capability constant that hosts declare in link-accept', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
  const name = 'CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1';
  const bodyOf = (source: string, start: string) => {
    const from = source.indexOf(start);
    expect(from).toBeGreaterThanOrEqual(0);
    return source.slice(from, source.indexOf('\n}\n', from));
  };

  const dispatch = read('../../../desktop/src/main/device-link/dispatch.ts');
  expect(bodyOf(dispatch, 'function sameAccountCapabilities(): string[] {')).toContain(name);
  expect(dispatch).toContain('capabilities: sameAccountCapabilities(),');
  const host = read('../../../host/src/device-link.ts');
  expect(host.slice(host.indexOf('sameAccountCapabilities: () => ['), host.indexOf('],', host.indexOf('sameAccountCapabilities: () => ['))))
    .toContain(name);

  const context = read('../device-link/DeviceLinkContext.tsx');
  expect(bodyOf(context, 'const SAME_ACCOUNT_CONTROLLER_CAPABILITIES = [').split('];')[0]).toContain(name);
  expect(context).toContain(`accepted.capabilities?.includes(${name})`);
  const mobileSources = readdirSync(new URL('..', import.meta.url), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.(ts|tsx)$/.test(file) && !file.includes('__tests__'));
  expect(mobileSources).toContain('device-link/DeviceLinkContext.tsx');
  for (const file of mobileSources) {
    expect(read(`../${file}`), file).not.toContain(CONTROLLER_CAPABILITY_ORCA_WORKER_ACTIVITY_V1);
  }
});
