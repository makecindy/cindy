import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { HomeDeviceRosterPublisher } from '@/session/homeDeviceRosterPublisher';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';

function makeSession(id: string): RemoteSession {
  return {
    id,
    userId: 'user-1',
    title: '个人版',
    workingDir: '/Users/dash/cindy',
    workspaceKind: 'project',
    model: 'claude-sonnet',
    effort: 'medium',
    permissionMode: 'default',
    fastMode: false,
    status: 'active',
    agentKind: 'cc',
    source: 'desktop',
    userSendAt: null,
    createdAt: '2026-12-05T00:00:00.000Z',
    updatedAt: '2026-12-05T00:00:00.000Z',
  };
}

describe('HomeDeviceRosterPublisher', () => {
  let publisher: HomeDeviceRosterPublisher;

  beforeEach(() => {
    publisher = new HomeDeviceRosterPublisher();
    remoteSessionStore.clear();
  });

  afterEach(() => {
    remoteSessionStore.clear();
  });

  // Real-device regression (Dash iPhone Duo logs 07:42:57-07:43:00): opening the
  // first task after launch prepared a hidden drawer MobileHome with `devices = []`,
  // which then received a single offline presence snapshot for a same-named dev host
  // and overwrote `remoteSessionStore.setDeviceIdentity`, hijacking `canonicalDeviceId`
  // mid-scroll and remounting the open task behind CindyMakeSessionGate. Unit tier.
  it('blocks a pre-warmed or pre-roster Home instance from overwriting global device identity', () => {
    const primaryOwner = 'device-list:primary';
    const drawerOwner = 'device-list:drawer';
    const onlineMac = { deviceId: '11f47586-prod', name: 'Dash的Mac Studio' };
    const offlineDevMac = { deviceId: 'dev-dev-11f47586', name: 'Dash的Mac Studio' };

    remoteSessionStore.setDeviceSessions(onlineMac.deviceId, onlineMac.name, [makeSession('768ae329')]);

    // Primary Home finishes a complete readDeviceList().
    publisher.claim(1, primaryOwner);
    const primaryPolicy = publisher.canPublish(1, primaryOwner, 'complete', 2);
    expect(primaryPolicy).toEqual({ publishIdentity: true, publishDirectory: true, publishSearchModels: true });
    remoteSessionStore.setDeviceIdentity([onlineMac, offlineDevMac]);
    expect(remoteSessionStore.getSessions()[0]?.canonicalDeviceId).toBe(onlineMac.deviceId);

    // Hidden drawer Home mounts with devices=[] and then receives a single presence snapshot
    // for the offline same-named dev device before readDeviceList() has ever run.
    expect(publisher.canPublish(1, drawerOwner, 'none', 0)).toEqual({
      publishIdentity: false,
      publishDirectory: false,
      publishSearchModels: false,
    });
    expect(publisher.canPublish(1, drawerOwner, 'none', 1)).toEqual({
      publishIdentity: false,
      publishDirectory: false,
      publishSearchModels: false,
    });

    // Global device identity and canonicalDeviceId remain untouched.
    expect(remoteSessionStore.getDeviceIdentity()).toEqual([onlineMac, offlineDevMac]);
    expect(remoteSessionStore.getSessions()[0]?.canonicalDeviceId).toBe(onlineMac.deviceId);

    // Once the drawer Home actually completes readDeviceList(), it takes ownership.
    publisher.claim(1, drawerOwner);
    expect(publisher.canPublish(1, drawerOwner, 'complete', 2)).toEqual({
      publishIdentity: true,
      publishDirectory: true,
      publishSearchModels: true,
    });
    // The blurred primary Home can no longer overwrite with an older snapshot.
    expect(publisher.canPublish(1, primaryOwner, 'complete', 2)).toEqual({
      publishIdentity: false,
      publishDirectory: false,
      publishSearchModels: false,
    });
  });

  it('never publishes partial directories or presence-patched cleared lists to setDeviceIdentity', () => {
    const owner = 'device-list:primary';
    publisher.claim(1, owner);

    // Partial/stale directory updates directory/search models without replacing identity.
    expect(publisher.canPublish(1, owner, 'partial', 1)).toEqual({
      publishIdentity: false,
      publishDirectory: true,
      publishSearchModels: true,
    });

    // Explicit clear publishes empty [] when cleared.
    expect(publisher.canPublish(1, owner, 'cleared', 0)).toEqual({
      publishIdentity: true,
      publishDirectory: true,
      publishSearchModels: true,
    });

    // A presence snapshot arriving on top of a cleared [] is an incomplete subset.
    expect(publisher.canPublish(1, owner, 'cleared', 1)).toEqual({
      publishIdentity: false,
      publishDirectory: false,
      publishSearchModels: false,
    });
  });

  it('prevents an unfocused pre-warmed Home from clearing an active roster on denial and resets across accounts', () => {
    const primaryOwner = 'device-list:primary';
    const drawerOwner = 'device-list:drawer';
    publisher.claim(1, primaryOwner);

    expect(publisher.shouldClearRoster(1, drawerOwner, 'none', false)).toBe(false);
    expect(publisher.shouldClearRoster(1, primaryOwner, 'complete', false)).toBe(true);
    expect(publisher.shouldClearRoster(1, drawerOwner, 'none', true)).toBe(true);

    publisher.resetForAccount(2);
    expect(publisher.canPublish(2, primaryOwner, 'complete', 1)).toEqual({
      publishIdentity: true,
      publishDirectory: true,
      publishSearchModels: true,
    });
  });

  it('gates all global roster store writes in HomeSurface through homeDeviceRosterPublisher', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8').replace(/\r\n/g, '\n');
    expect(source).toContain('homeDeviceRosterPublisher.canPublish(');
    expect(source).toContain('if (policy.publishIdentity)');
    expect(source).toContain('if (policy.publishDirectory)');
    expect(source).toContain('if (!policy.publishSearchModels) return;');
  });
});
