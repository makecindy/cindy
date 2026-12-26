import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { claimProxiedChannels } from '../../host-delegation.js';
import {
  WORKSPACE_MAINTENANCE_PICKER_CHANNELS,
  WORKSPACE_MAINTENANCE_WRITE_CHANNELS,
  registerAttachedMaintenancePickerGuard,
  registerAttachedMaintenanceWriteGuard,
} from '../maintenanceAttachedGuard.js';
import {
  createMaintenanceWindowPickerRegistry,
  type MaintenancePickerOwnerStamp,
} from '../maintenanceDirectoryPickerCore.js';

const RETIRED_DB_MAINTENANCE_CHANNELS = [
  'local-db:maintenance:schedule',
  'local-db:maintenance:cancel-startup',
  'local-db:maintenance:choose-backup-directory',
];

const WORKSPACE_CHANNELS = [
  ...WORKSPACE_MAINTENANCE_WRITE_CHANNELS,
  ...WORKSPACE_MAINTENANCE_PICKER_CHANNELS,
];

function createFakeIpcMain() {
  const handlers = new Map<string, (event: unknown, ...args: unknown[]) => unknown>();
  const registrations = new Map<string, number>();
  return {
    handlers,
    registrations,
    ipcMain: {
      handle(channel: string, listener: (event: unknown, ...args: unknown[]) => unknown) {
        handlers.set(channel, listener);
        registrations.set(channel, (registrations.get(channel) ?? 0) + 1);
      },
    },
  };
}

describe('attached Desktop maintenance write and picker guards', () => {
  it('keeps exactly one handler when Host claims channels in attached mode and never runs Desktop handlers', async () => {
    const fake = createFakeIpcMain();
    const hostCalls: string[] = [];
    const desktopCalls: string[] = [];
    for (const channel of WORKSPACE_CHANNELS) {
      fake.ipcMain.handle(channel, () => {
        hostCalls.push(channel);
        return { via: 'host', channel };
      });
    }
    const dropped: string[] = [];
    claimProxiedChannels(fake.ipcMain, (channel) => dropped.push(channel), WORKSPACE_CHANNELS);

    registerAttachedMaintenancePickerGuard(fake.ipcMain, {
      hostAttached: true,
      assertTrustedSender: () => {},
      handlers: {
        chooseWorkspaceMigrationTarget: () => desktopCalls.push('choose-target'),
      },
    });
    registerAttachedMaintenanceWriteGuard(fake.ipcMain, {
      hostAttached: true,
      assertTrustedSender: () => {},
      handlers: {
        scheduleWorkspaceMigration: () => desktopCalls.push('ws-schedule'),
        restartWorkspaceMigration: () => desktopCalls.push('ws-restart'),
      },
    });

    expect(dropped.sort()).toEqual([...WORKSPACE_CHANNELS].sort());
    expect([...fake.registrations.keys()].sort()).toEqual([...WORKSPACE_CHANNELS].sort());
    for (const channel of WORKSPACE_CHANNELS) {
      expect(fake.registrations.get(channel)).toBe(1);
      const reply = await fake.handlers.get(channel)!({ sender: 'trusted' }, { sample: 1 });
      expect(reply).toEqual({ via: 'host', channel });
    }
    expect(hostCalls).toEqual(WORKSPACE_CHANNELS);
    expect(desktopCalls).toEqual([]);
  });

  it('fails closed in attached mode even before Host proxy claims channels and never runs Desktop handlers', () => {
    const fake = createFakeIpcMain();
    const desktopCalls: string[] = [];
    const assertTrustedSender = (event: unknown) => {
      if ((event as { trusted?: boolean })?.trusted !== true) {
        throw new Error('UNTRUSTED_SENDER');
      }
    };
    registerAttachedMaintenancePickerGuard(fake.ipcMain, {
      hostAttached: true,
      assertTrustedSender,
      handlers: {
        chooseWorkspaceMigrationTarget: () => desktopCalls.push('choose-target'),
      },
    });
    registerAttachedMaintenanceWriteGuard(fake.ipcMain, {
      hostAttached: true,
      assertTrustedSender,
      handlers: {
        scheduleWorkspaceMigration: () => desktopCalls.push('ws-schedule'),
        restartWorkspaceMigration: () => desktopCalls.push('ws-restart'),
      },
    });

    expect([...fake.registrations.keys()].sort()).toEqual([...WORKSPACE_CHANNELS].sort());
    for (const channel of RETIRED_DB_MAINTENANCE_CHANNELS) {
      expect(fake.handlers.has(channel)).toBe(false);
    }
    for (const channel of WORKSPACE_CHANNELS) {
      expect(fake.registrations.get(channel)).toBe(1);
      expect(() => fake.handlers.get(channel)!({ trusted: false })).toThrow('UNTRUSTED_SENDER');
      expect(() => fake.handlers.get(channel)!({ trusted: true })).toThrow(
        'Host is the sole maintenance writer',
      );
    }
    expect(desktopCalls).toEqual([]);
  });

  it('preserves original Desktop behavior when not attached to Host', () => {
    const fake = createFakeIpcMain();
    const calls: string[] = [];
    registerAttachedMaintenancePickerGuard(fake.ipcMain, {
      hostAttached: false,
      assertTrustedSender: () => {},
      handlers: {
        chooseWorkspaceMigrationTarget: (botId, useDefault) => {
          calls.push(`choose-target:${String(botId)}:${String(useDefault)}`);
          return { selected: false };
        },
      },
    });
    registerAttachedMaintenanceWriteGuard(fake.ipcMain, {
      hostAttached: false,
      assertTrustedSender: () => {},
      handlers: {
        scheduleWorkspaceMigration: () => {
          calls.push('ws-schedule');
          return { relaunching: false };
        },
        restartWorkspaceMigration: (botId) => {
          calls.push(`ws-restart:${String(botId)}`);
          return { relaunching: true };
        },
      },
    });

    expect([...fake.registrations.keys()].sort()).toEqual([...WORKSPACE_CHANNELS].sort());
    for (const channel of RETIRED_DB_MAINTENANCE_CHANNELS) {
      expect(fake.handlers.has(channel)).toBe(false);
    }
    expect(
      fake.handlers.get('local-db:bots:workspace-migration:choose-target')!({}, 'bot-1', true),
    ).toEqual({ selected: false });
    expect(fake.handlers.get('local-db:bots:workspace-migration:schedule')!({}, {})).toEqual({
      relaunching: false,
    });
    expect(fake.handlers.get('local-db:bots:workspace-migration:restart')!({}, 'bot-1')).toEqual({
      relaunching: true,
    });
    expect(calls).toEqual([
      'choose-target:bot-1:true',
      'ws-schedule',
      'ws-restart:bot-1',
    ]);
  });
});

describe('maintenanceWindowPickerCore original-window registry', () => {
  it('binds picker responses to original window, handles cancel, and rejects retired or switched windows', async () => {
    let owner: MaintenancePickerOwnerStamp | null = { ownerId: 'owner-a', ownerGeneration: 1 };
    let boundaryPending = false;
    const registry = createMaintenanceWindowPickerRegistry({
      readOwner: () => owner,
      isBoundaryPending: () => boundaryPending,
    });
    const docA = new AbortController();
    let windowACurrent = true;
    let nextChoice: string | null = '/tmp/cindy-workspace-a';
    registry.registerWindow('doc-a', docA.signal, {
      windowId: 'win-a',
      windowRole: 'main',
      isCurrent: () => windowACurrent,
      pickDirectory: async () => nextChoice,
    });

    const workspaceRequest = (nonce: string) => ({
      method: 'maintenance.chooseDirectory',
      nonce,
      purpose: 'workspace-migration',
      documentId: 'doc-a',
      ownerId: 'owner-a',
      ownerGeneration: 1,
      botId: 'bot-1',
    });

    const nonce1 = randomUUID();
    const picked = await registry.handlePlatformRequest(
      workspaceRequest(nonce1),
      owner,
      new AbortController().signal,
    );
    expect(picked).toEqual({
      nonce: nonce1,
      ownerId: 'owner-a',
      ownerGeneration: 1,
      documentId: 'doc-a',
      windowId: 'win-a',
      windowRole: 'main',
      cancelled: false,
      directory: '/tmp/cindy-workspace-a',
    });

    await expect(
      registry.handlePlatformRequest(
        {
          method: 'maintenance.chooseDirectory',
          nonce: randomUUID(),
          purpose: 'db-backup',
          documentId: 'doc-a',
          ownerId: 'owner-a',
          ownerGeneration: 1,
        },
        owner,
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });

    nextChoice = null;
    const nonce2 = randomUUID();
    const cancelled = await registry.handlePlatformRequest(
      workspaceRequest(nonce2),
      owner,
      new AbortController().signal,
    );
    expect(cancelled).toEqual({
      nonce: nonce2,
      ownerId: 'owner-a',
      ownerGeneration: 1,
      documentId: 'doc-a',
      windowId: 'win-a',
      windowRole: 'main',
      cancelled: true,
      directory: null,
    });

    nextChoice = '/tmp/cindy-workspace-b';
    windowACurrent = false;
    await expect(
      registry.handlePlatformRequest(workspaceRequest(randomUUID()), owner, new AbortController().signal),
    ).rejects.toThrow('Original maintenance window retired');

    windowACurrent = true;
    boundaryPending = true;
    await expect(
      registry.handlePlatformRequest(workspaceRequest(randomUUID()), owner, new AbortController().signal),
    ).rejects.toThrow('owner boundary pending');

    boundaryPending = false;
    docA.abort();
    await expect(
      registry.handlePlatformRequest(workspaceRequest(randomUUID()), owner, new AbortController().signal),
    ).rejects.toThrow('Original maintenance window unavailable');
  });
});
