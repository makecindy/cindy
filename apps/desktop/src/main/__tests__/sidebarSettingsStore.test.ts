import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildManualPinnedReorder } from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';

import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import type { RemotePluginPreferenceSnapshot } from '../../shared/pluginPreferences.js';
import { bindRosterCallback } from '../cindy-brain/__tests__/rosterCallbackFixture.js';
import { RemotePluginManagement } from '../cindy-brain/remotePluginManagement.js';
import { RemotePluginPreferences } from '../cindy-brain/remotePluginPreferences.js';

type TestMode = 'signed-out' | 'local' | 'cloud';

const harness = vi.hoisted(() => ({
  root: '',
  session: {
    mode: 'cloud' as TestMode,
    dataOwnerId: 'owner-a' as string | null,
    generation: 1,
  },
  boundaryPending: false,
  navigated: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  listeners: new Map<string, (...args: unknown[]) => unknown>(),
  send: vi.fn(),
  sendSecond: vi.fn(),
  untrustedSend: vi.fn(),
  destroyedSend: vi.fn(),
  assertTrusted: vi.fn(),
  guardTrustedIpcOn: vi.fn((..._args: unknown[]) => true),
  sharedLegacyExclusive: true,
  sharedLegacyExclusiveChecks: 0,
  legacyClaimOwner: 'current' as 'current' | 'other' | 'missing',
  loggerInfo: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => harness.root },
  BrowserWindow: {
    getAllWindows: () => [
      { appContent: true, isDestroyed: () => false, webContents: { send: harness.send } },
      { appContent: true, isDestroyed: () => false, webContents: { send: harness.sendSecond } },
      {
        appContent: false,
        isDestroyed: () => false,
        webContents: { send: harness.untrustedSend },
      },
      {
        appContent: true,
        isDestroyed: () => true,
        webContents: { send: harness.destroyedSend },
      },
    ],
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => unknown) => {
      harness.handlers.set(channel, handler);
    },
    on: (channel: string, listener: (...args: unknown[]) => unknown) => {
      harness.listeners.set(channel, listener);
    },
  },
}));

vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () =>
    `${harness.session.mode}:${harness.session.dataOwnerId ?? 'none'}:${harness.session.generation}`,
  dataOwnerStorageKey: (ownerId: string) => `key-${ownerId}`,
  getActiveAppSession: () => ({ ...harness.session }),
  getActiveDataOwnerPushStamp: () => ({
    dataOwnerId: harness.session.dataOwnerId,
    ownerGeneration: harness.session.generation,
  }),
  isAppSessionBoundaryPending: () => harness.boundaryPending,
  ownerScopedUserDataPath: (...parts: string[]) =>
    path.join(harness.root, 'owners', `key-${harness.session.dataOwnerId ?? 'none'}`, ...parts),
}));

vi.mock('../ownerNamespaceMigration.js', () => ({
  hasExclusiveSharedLegacyUserDataAccess: () => {
    harness.sharedLegacyExclusiveChecks += 1;
    return process.env.XDT_PASSIVE_SHARED_USER_DATA !== '1' && harness.sharedLegacyExclusive;
  },
  isLegacyOwnerNamespaceClaimOwnedBy: () => harness.legacyClaimOwner === 'current',
  isLegacyOwnerNamespaceClaimedByOtherOwner: () => harness.legacyClaimOwner === 'other',
}));

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    info: harness.loggerInfo,
    warn: harness.loggerWarn,
    error: harness.loggerError,
  }),
}));

vi.mock('../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (...args: unknown[]) => harness.assertTrusted(...args),
  guardTrustedAppRendererIpcOnEvent: (...args: unknown[]) => harness.guardTrustedIpcOn(...args),
  isTrustedAppRendererWindow: (w: { appContent?: boolean; isDestroyed: () => boolean }) =>
    w.appContent === true && !w.isDestroyed() && !harness.navigated,
}));

vi.mock('../windowFocusClassifier.js', () => ({
  isAppContentWindow: (window: { appContent?: boolean; isDestroyed: () => boolean }) =>
    window.appContent === true && !window.isDestroyed(),
}));

const originalPlatform = process.platform;
let sidebarTesting: (typeof import('../sidebarSettingsStore'))['__testing'];

function setPlatform(value: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value, configurable: true });
}

function setSession(mode: TestMode, dataOwnerId: string | null): void {
  harness.session = {
    mode,
    dataOwnerId,
    generation: harness.session.generation + 1,
  };
}

function ownerFile(ownerId = harness.session.dataOwnerId): string {
  return path.join(harness.root, 'owners', `key-${ownerId}`, 'sidebar-settings.json');
}

function request<T extends object>(value: T) {
  return {
    dataOwnerId: harness.session.dataOwnerId,
    ownerGeneration: harness.session.generation,
    ...value,
  };
}

async function pinnedHandler(payload: unknown): Promise<string[]> {
  const handler = harness.handlers.get('sidebar-settings:save-pinned-order');
  expect(handler).toBeDefined();
  return (await handler?.({}, payload)) as string[];
}

async function hiddenHandler(payload: unknown): Promise<boolean> {
  const handler = harness.handlers.get('sidebar-settings:set-project-hidden');
  expect(handler).toBeDefined();
  return (await handler?.({}, payload)) as boolean;
}

async function mainViewHiddenHandler(payload: unknown): Promise<string[]> {
  const handler = harness.handlers.get('sidebar-settings:set-main-view-hidden');
  expect(handler).toBeDefined();
  return (await handler?.({}, payload)) as string[];
}

function loadSnapshot(): {
  dataOwnerId: string | null;
  ownerGeneration: number;
  pinnedOrderIsAuthoritative: boolean;
  pinnedOrder: string[];
  hiddenProjectKeys: string[];
  hiddenMainViewGhostIds: string[];
} {
  const listener = harness.listeners.get('sidebar-settings:load-snapshot-sync');
  const event: { returnValue?: ReturnType<typeof loadSnapshot> } = {};
  listener?.(event);
  return event.returnValue as ReturnType<typeof loadSnapshot>;
}

function claimLegacyRendererOwner(): {
  dataOwnerId: string | null;
  ownerGeneration: number;
  claimed: boolean;
  canInitialize: boolean;
  pinnedLegacyConsumed: boolean;
} {
  const listener = harness.listeners.get('sidebar-settings:claim-renderer-legacy-owner-sync');
  const event: { returnValue?: ReturnType<typeof claimLegacyRendererOwner> } = {};
  listener?.(event);
  return event.returnValue as ReturnType<typeof claimLegacyRendererOwner>;
}

describe('sidebarSettingsStore', () => {
  beforeEach(async () => {
    setPlatform('win32');
    harness.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sidebar-owner-state-'));
    harness.session = { mode: 'cloud', dataOwnerId: 'owner-a', generation: 1 };
    harness.boundaryPending = false;
    harness.navigated = false;
    harness.handlers.clear();
    harness.listeners.clear();
    harness.send.mockReset();
    harness.sendSecond.mockReset();
    harness.untrustedSend.mockReset();
    harness.destroyedSend.mockReset();
    harness.assertTrusted.mockReset();
    harness.guardTrustedIpcOn.mockReset();
    harness.guardTrustedIpcOn.mockReturnValue(true);
    harness.sharedLegacyExclusive = true;
    harness.sharedLegacyExclusiveChecks = 0;
    harness.legacyClaimOwner = 'current';
    harness.loggerInfo.mockReset();
    harness.loggerError.mockReset();
    harness.loggerWarn.mockReset();
    vi.resetModules();

    const { registerSidebarSettingsIpc, __testing } = await import('../sidebarSettingsStore');
    sidebarTesting = __testing;
    registerSidebarSettingsIpc();
  });

  afterAll(() => {
    setPlatform(originalPlatform);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(harness.root, { recursive: true, force: true });
  });

  it('restores a local project through the host entry with platform identity and owner fencing', async () => {
    const { restoreLocalProjectVisibility } = await import('../sidebarSettingsStore');
    await hiddenHandler(request({ projectKey: 'C:/workspace/Alpha', hidden: true }));
    const owner = request({});
    expect(await restoreLocalProjectVisibility('c:/WORKSPACE/alpha', owner)).toBe(true);
    expect(loadSnapshot().hiddenProjectKeys).toEqual([]);
    expect(harness.send).toHaveBeenLastCalledWith(
      'sidebar-settings:hidden-project-keys-changed',
      [],
      owner,
    );
    expect(await restoreLocalProjectVisibility('C:/workspace/Alpha', owner)).toBe(false);
    setSession('cloud', 'owner-b');
    await expect(restoreLocalProjectVisibility('C:/workspace/Alpha', owner)).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
    });
  });

  it('does not send project paths after an app window navigates away', async () => {
    const { restoreLocalProjectVisibility } = await import('../sidebarSettingsStore');
    await hiddenHandler(request({ projectKey: 'C:/workspace/Alpha', hidden: true }));
    expect(harness.send).toHaveBeenCalled();
    harness.send.mockClear();
    harness.sendSecond.mockClear();
    harness.navigated = true;
    await restoreLocalProjectVisibility('C:/workspace/Alpha', request({}));
    await hiddenHandler(request({ projectKey: 'C:/workspace/Alpha', hidden: true }));
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
    expect(harness.untrustedSend).not.toHaveBeenCalled();
    expect(harness.destroyedSend).not.toHaveBeenCalled();
  });

  it('isolates pinned and hidden state by owner', async () => {
    await pinnedHandler(
      request({
        mutation: {
          kind: 'migrate-legacy',
          order: ['project:local:/workspace/a', 'session-a'],
        },
      }),
    );
    await hiddenHandler(request({ projectKey: 'C:\\workspace\\alpha\\', hidden: true }));
    await mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: true }));
    expect(loadSnapshot()).toMatchObject({
      dataOwnerId: 'owner-a',
      pinnedOrder: ['project:local:/workspace/a', 'session-a'],
      hiddenProjectKeys: ['local:C:/workspace/alpha'],
      hiddenMainViewGhostIds: ['xd-sites'],
    });

    setSession('cloud', 'owner-b');
    harness.legacyClaimOwner = 'other';
    expect(loadSnapshot()).toMatchObject({
      dataOwnerId: 'owner-b',
      pinnedOrder: [],
      hiddenProjectKeys: [],
      hiddenMainViewGhostIds: [],
    });
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['session-b'] } }));

    setSession('cloud', 'owner-a');
    harness.legacyClaimOwner = 'current';
    expect(loadSnapshot()).toMatchObject({
      dataOwnerId: 'owner-a',
      pinnedOrder: ['project:local:/workspace/a', 'session-a'],
      hiddenProjectKeys: ['local:C:/workspace/alpha'],
      hiddenMainViewGhostIds: ['xd-sites'],
    });
    expect(JSON.parse(fs.readFileSync(ownerFile('owner-b'), 'utf-8'))).toMatchObject({
      pinnedOrder: ['session-b'],
    });
  });

  it('atomically gives the shared Renderer legacy namespace to one owner', () => {
    expect(claimLegacyRendererOwner()).toEqual({
      dataOwnerId: 'owner-a',
      ownerGeneration: 1,
      claimed: true,
      canInitialize: true,
      pinnedLegacyConsumed: false,
    });
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    expect(JSON.parse(fs.readFileSync(markerPath, 'utf-8'))).toEqual({
      version: 1,
      ownerKey: 'key-owner-a',
      pinnedLegacyConsumed: false,
    });

    setSession('cloud', 'owner-b');
    expect(claimLegacyRendererOwner()).toMatchObject({
      dataOwnerId: 'owner-b',
      claimed: false,
      pinnedLegacyConsumed: false,
    });

    setSession('cloud', 'owner-a');
    expect(claimLegacyRendererOwner()).toMatchObject({
      dataOwnerId: 'owner-a',
      claimed: true,
    });
  });

  it('allows a stable local owner to claim Renderer legacy state without a cloud claim', () => {
    setSession('local', 'local-v1');
    harness.legacyClaimOwner = 'missing';

    expect(claimLegacyRendererOwner()).toMatchObject({
      dataOwnerId: 'local-v1',
      claimed: true,
    });
  });

  describe('in a window connected to the background service', () => {
    const [collapsed, automations, pins] = ['collapsedProjects', 'collapsedAutomationGroups', 'pinnedSessionOrder'].map(key => `cc-agent.sidebar.${key}`);
    const before = { [collapsed]: '["before"]', [pins]: '["old-pin"]' };
    const takenOver = { version: 1, ownerId: 'owner-a', legacy: { schemaVersion: 1, values: {
      'cc-agent.sidebar.filter.projects': null, 'cc-agent.sidebar.filter.manualProjectOrder': null,
      'cc-agent.sidebar.selectedMachines': null, [automations]: null, ...before,
    } } };

    async function connectedWindow(stored: Record<string, string>) {
      const values = new Map(Object.entries(stored));
      vi.stubGlobal('localStorage', {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
      });
      vi.stubGlobal('window', { electronAPI: { sidebarSettings: { claimLegacyRendererOwner } } });
      harness.sharedLegacyExclusive = false;
      (await import('../host-client-mode.js')).setHostClientMode(true);
      return import('@/lib/sidebarOwnerStorage');
    }

    afterEach(() => vi.unstubAllGlobals());

    it.each([
      ['not yet tied to an account', before],
      ['already taken over by this account', { 'cc-agent.sidebar.identityOwnerClaim.v1': JSON.stringify(takenOver) }],
    ])('brings along the sidebar preferences of the old window (%s) and saves new ones', async (_state, stored) => {
      const preferences = await connectedWindow(stored);
      expect(preferences.readSidebarOwnerStorage(collapsed, 'owner-a')).toBe('["before"]');
      expect(preferences.writeSidebarOwnerStorage(automations, 'owner-a', '["new"]')).toBe(true);
      expect(preferences.readSidebarOwnerStorage(automations, 'owner-a')).toBe('["new"]');

      const order = JSON.parse(preferences.readClaimedLegacySidebarStorage(pins, 'owner-a')!);
      await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order } }));
      expect(loadSnapshot()).toMatchObject({ pinnedOrderIsAuthoritative: true, pinnedOrder: ['old-pin'] });
      expect(preferences.readClaimedLegacySidebarStorage(pins, 'owner-a')).toBeNull();
    });

    it('keeps the sidebar settings the account already has instead of the older ones in the window', async () => {
      fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
      const settings = JSON.stringify({ pinnedOrder: ['current-pin'], hiddenMainViewGhostIds: ['xd-sites'] });
      fs.writeFileSync(ownerFile(), settings);
      const preferences = await connectedWindow(before);
      expect(preferences.readClaimedLegacySidebarStorage(pins, 'owner-a')).toBeNull();
      expect(loadSnapshot()).toMatchObject({ pinnedOrder: ['current-pin'], hiddenMainViewGhostIds: ['xd-sites'] });
      expect(fs.readFileSync(ownerFile(), 'utf8')).toBe(settings);
    });

    it.each(['current', 'missing'] as const)('pins a task for an account without sidebar settings (%s profile claim)', async claim => {
      await connectedWindow({});
      harness.legacyClaimOwner = claim;
      await expect(pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } }))).resolves.toEqual(['session-a']);
      expect(loadSnapshot().pinnedOrder).toEqual(['session-a']);
    });
  });

  it('durably records that Main consumed legacy Renderer pins', async () => {
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      pinnedLegacyConsumed: false,
    });

    await pinnedHandler(
      request({ mutation: { kind: 'migrate-legacy', order: ['legacy-session'] } }),
    );

    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      pinnedLegacyConsumed: true,
    });
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    expect(JSON.parse(fs.readFileSync(markerPath, 'utf-8'))).toMatchObject({
      ownerKey: 'key-owner-a',
      pinnedLegacyConsumed: true,
    });

    fs.unlinkSync(ownerFile());
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      pinnedLegacyConsumed: true,
    });
  });

  it('treats copied explicit empty root pins as authoritative without removing the root', () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":[],"hiddenProjectKeys":[]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');

    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      pinnedLegacyConsumed: true,
    });
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(legacyContents);
  });

  it('restores the Renderer legacy owner marker from its atomic backup', () => {
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    fs.writeFileSync(
      `${markerPath}.bak`,
      JSON.stringify({
        version: 1,
        ownerKey: 'key-owner-a',
        pinnedLegacyConsumed: true,
      }),
      'utf-8',
    );

    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      pinnedLegacyConsumed: true,
    });
    expect(fs.existsSync(markerPath)).toBe(true);
    expect(fs.existsSync(`${markerPath}.bak`)).toBe(false);
  });

  it('reads but never mutates the Renderer legacy marker in passive shared-userData mode', () => {
    const previous = process.env.XDT_PASSIVE_SHARED_USER_DATA;
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    const backupPath = `${markerPath}.bak`;
    try {
      fs.writeFileSync(
        backupPath,
        JSON.stringify({
          version: 1,
          ownerKey: 'key-owner-a',
          pinnedLegacyConsumed: true,
        }),
        'utf-8',
      );
      process.env.XDT_PASSIVE_SHARED_USER_DATA = '1';
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: false,
        pinnedLegacyConsumed: true,
      });
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(fs.existsSync(backupPath)).toBe(true);

      delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: true,
      });

      process.env.XDT_PASSIVE_SHARED_USER_DATA = '1';
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: false,
      });
      expect(fs.existsSync(markerPath)).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.XDT_PASSIVE_SHARED_USER_DATA;
      else process.env.XDT_PASSIVE_SHARED_USER_DATA = previous;
    }
  });

  it('does not touch the Renderer legacy marker while another instance may be live', () => {
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);

    harness.sharedLegacyExclusive = false;
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: false,
      canInitialize: false,
    });
    expect(fs.existsSync(markerPath)).toBe(false);

    harness.sharedLegacyExclusive = true;
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      canInitialize: true,
    });
    const markerBeforePeer = fs.readFileSync(markerPath, 'utf-8');

    harness.sharedLegacyExclusive = false;
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), JSON.stringify({ pinnedOrder: [] }), 'utf-8');
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      canInitialize: false,
    });
    expect(fs.readFileSync(markerPath, 'utf-8')).toBe(markerBeforePeer);
  });

  it('reuses the stat-validated Renderer legacy marker and avoids double exclusivity scans in steady state', async () => {
    harness.sharedLegacyExclusiveChecks = 0;
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      canInitialize: true,
      pinnedLegacyConsumed: false,
    });
    expect(harness.sharedLegacyExclusiveChecks).toBeGreaterThanOrEqual(2);

    harness.sharedLegacyExclusiveChecks = 0;
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      canInitialize: true,
      pinnedLegacyConsumed: false,
    });
    expect(harness.sharedLegacyExclusiveChecks).toBeGreaterThanOrEqual(2);

    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: [] } }));
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: true,
      canInitialize: true,
      pinnedLegacyConsumed: true,
    });

    const markerStat = fs.lstatSync(markerPath, { bigint: true });
    const markerStampMs = Math.max(
      Number(markerStat.mtimeNs / 1_000_000n),
      Number(markerStat.ctimeNs / 1_000_000n),
    );

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const readFileSpy = vi.spyOn(fs, 'readFileSync');

      vi.setSystemTime(markerStampMs + 10);
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: true,
      });
      expect(readFileSpy.mock.calls.some(([file]) => String(file) === markerPath)).toBe(true);

      vi.setSystemTime(markerStampMs + 200);
      readFileSpy.mockClear();
      harness.sharedLegacyExclusiveChecks = 0;
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: true,
      });
      expect(harness.sharedLegacyExclusiveChecks).toBe(1);
      expect(readFileSpy.mock.calls.some(([file]) => String(file) === markerPath)).toBe(true);

      readFileSpy.mockClear();
      harness.sharedLegacyExclusiveChecks = 0;
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: true,
        canInitialize: true,
        pinnedLegacyConsumed: true,
      });
      expect(harness.sharedLegacyExclusiveChecks).toBe(1);
      expect(readFileSpy.mock.calls.some(([file]) => String(file) === markerPath)).toBe(false);

      const replacementPath = `${markerPath}.replacement`;
      fs.writeFileSync(
        replacementPath,
        JSON.stringify({ version: 1, ownerKey: 'key-owner-b', pinnedLegacyConsumed: true }),
        'utf-8',
      );
      fs.renameSync(replacementPath, markerPath);
      readFileSpy.mockClear();
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: false,
        canInitialize: false,
        pinnedLegacyConsumed: false,
      });
      expect(readFileSpy.mock.calls.some(([file]) => String(file) === markerPath)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not claim the Renderer legacy namespace during an owner boundary', () => {
    harness.boundaryPending = true;
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);

    expect(claimLegacyRendererOwner()).toMatchObject({ claimed: false });
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it('rejects an untrusted Renderer on sendSync channels with null returnValue and no marker write', () => {
    harness.guardTrustedIpcOn.mockReturnValueOnce(false).mockReturnValueOnce(false);
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);

    expect(claimLegacyRendererOwner()).toBeNull();
    expect(loadSnapshot()).toBeNull();
    expect(fs.existsSync(markerPath)).toBe(false);
  });

  it('fails closed when the Renderer legacy owner marker is malformed', () => {
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    fs.writeFileSync(markerPath, '{broken', 'utf-8');

    expect(claimLegacyRendererOwner()).toMatchObject({
      claimed: false,
      pinnedLegacyConsumed: false,
    });
    expect(fs.readFileSync(markerPath, 'utf-8')).toBe('{broken');
  });

  it('rejects an oversized Renderer legacy owner marker before reading it', () => {
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    fs.writeFileSync(
      markerPath,
      'x'.repeat(sidebarTesting.MAX_LEGACY_RENDERER_OWNER_MARKER_BYTES + 1),
      'utf-8',
    );
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    try {
      expect(claimLegacyRendererOwner()).toMatchObject({
        claimed: false,
        canInitialize: false,
      });
      expect(readFileSync.mock.calls.some(([file]) => file === markerPath)).toBe(false);
    } finally {
      readFileSync.mockRestore();
    }
  });

  it('does not publish a partial Renderer legacy owner marker', () => {
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), '{}', 'utf-8');
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    const originalLinkSync = fs.linkSync.bind(fs);
    const linkSync = vi.spyOn(fs, 'linkSync').mockImplementation((from, to) => {
      if (to === markerPath) throw Object.assign(new Error('link failed'), { code: 'EIO' });
      return originalLinkSync(from, to);
    });

    try {
      expect(claimLegacyRendererOwner()).toMatchObject({ claimed: false });
      expect(fs.existsSync(markerPath)).toBe(false);
      expect(
        fs
          .readdirSync(harness.root)
          .filter((entry) => entry.startsWith(`${path.basename(markerPath)}.init-`)),
      ).toEqual([]);
    } finally {
      linkSync.mockRestore();
    }
  });

  it('broadcasts only after a durable owner-stamped pinned write', async () => {
    const order = ['project:local:/workspace/a', 'session-b'];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order } }));

    const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    expect(harness.send).toHaveBeenCalledWith(
      'sidebar-settings:pinned-order-changed',
      order,
      stamp,
    );
    expect(harness.sendSecond).toHaveBeenCalledWith(
      'sidebar-settings:pinned-order-changed',
      order,
      stamp,
    );
    expect(harness.untrustedSend).not.toHaveBeenCalled();
    expect(harness.destroyedSend).not.toHaveBeenCalled();
  });

  it('persists delegated sidebar writes and broadcasts the window owner stamp', async () => {
    const { registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    const windowOwner = request({ ownerGeneration: harness.session.generation + 1 });
    const attachment = new AbortController().signal;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
    const projectKey = 'local:/workspace/alpha';
    const pinnedOrder = [`project:${projectKey}`];
    const hiddenProjectKeys = [projectKey];

    expect(loadSnapshot()).toMatchObject(windowOwner);
    expect(loadSnapshot()).not.toHaveProperty('attachment');
    await expect(hiddenHandler({ ...windowOwner, projectKey, hidden: true })).resolves.toBe(true);
    await expect(pinnedHandler({
      ...windowOwner,
      mutation: { kind: 'promote', entryId: pinnedOrder[0] },
    })).resolves.toEqual(pinnedOrder);

    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({ pinnedOrder, hiddenProjectKeys });
    expect(loadSnapshot()).toMatchObject({ ...windowOwner, pinnedOrder, hiddenProjectKeys });
    for (const send of [harness.send, harness.sendSecond]) {
      expect(send).toHaveBeenCalledWith('sidebar-settings:hidden-project-keys-changed', hiddenProjectKeys, windowOwner);
      expect(send).toHaveBeenCalledWith('sidebar-settings:pinned-order-changed', pinnedOrder, windowOwner);
    }
  });

  it('restores hidden and pinned settings in windows that read during a Host disconnect', async () => {
    const { broadcastSidebarSettingsFromFile, registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    const windowOwner = request({ ownerGeneration: harness.session.generation + 1 });
    const initialAttachment = new AbortController();
    let attachment = initialAttachment.signal;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
    const projectKey = 'local:/workspace/alpha';
    const pinnedOrder = ['project:local:/workspace/beta'];
    await hiddenHandler({ ...windowOwner, projectKey, hidden: true });
    await pinnedHandler({ ...windowOwner, mutation: { kind: 'promote', entryId: pinnedOrder[0] } });
    const persisted = fs.readFileSync(ownerFile(), 'utf-8');
    expect(JSON.parse(persisted)).toMatchObject({ pinnedOrder, hiddenProjectKeys: [projectKey] });
    harness.send.mockClear();
    harness.sendSecond.mockClear();

    initialAttachment.abort();
    expect(loadSnapshot()).toBeNull();
    broadcastSidebarSettingsFromFile('host-attached');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();

    attachment = new AbortController().signal;
    broadcastSidebarSettingsFromFile('host-attached');
    for (const send of [harness.send, harness.sendSecond]) {
      expect(send.mock.calls).toEqual([
        ['sidebar-settings:pinned-order-changed', pinnedOrder, windowOwner],
        ['sidebar-settings:hidden-project-keys-changed', [projectKey], windowOwner],
        ['sidebar-settings:hidden-main-view-ghost-ids-changed', [], windowOwner],
      ]);
    }
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(persisted);
  });

  it('leaves legacy pin migration available when a Host attachment has no saved pin order', async () => {
    const { broadcastSidebarSettingsFromFile, registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    const windowOwner = request({ ownerGeneration: harness.session.generation + 1 });
    const attachment = new AbortController().signal;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
    const projectKey = 'local:/workspace/alpha';
    await hiddenHandler({ ...windowOwner, projectKey, hidden: true });
    harness.send.mockClear();
    harness.sendSecond.mockClear();

    broadcastSidebarSettingsFromFile('host-attached');

    expect(loadSnapshot().pinnedOrderIsAuthoritative).toBe(false);
    for (const send of [harness.send, harness.sendSecond]) {
      expect(send.mock.calls).toEqual([
        ['sidebar-settings:hidden-project-keys-changed', [projectKey], windowOwner],
        ['sidebar-settings:hidden-main-view-ghost-ids-changed', [], windowOwner],
      ]);
    }
  });

  it('replays only the current attached owner’s readable main-view state', async () => {
    const { broadcastSidebarSettingsFromFile, registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    let windowOwner = request({ ownerGeneration: harness.session.generation + 1 });
    const attachment = new AbortController().signal;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
    const oldFile = ownerFile();
    const oldBytes = JSON.stringify({ hiddenMainViewGhostIds: ['old-owner-view'] });
    fs.mkdirSync(path.dirname(oldFile), { recursive: true });
    fs.writeFileSync(oldFile, oldBytes);

    harness.boundaryPending = true;
    broadcastSidebarSettingsFromFile('host-attached');
    harness.boundaryPending = false;
    setSession('cloud', 'owner-b');
    const currentFile = ownerFile();
    const newBytes = JSON.stringify({ hiddenMainViewGhostIds: ['current-owner-view'] });
    fs.mkdirSync(path.dirname(currentFile), { recursive: true });
    fs.writeFileSync(currentFile, newBytes);
    broadcastSidebarSettingsFromFile('host-attached');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();

    windowOwner = request({ ownerGeneration: windowOwner.ownerGeneration + 1 });
    fs.writeFileSync(currentFile, '{');
    broadcastSidebarSettingsFromFile('host-attached');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();

    fs.writeFileSync(currentFile, newBytes);
    broadcastSidebarSettingsFromFile('host-attached');
    for (const send of [harness.send, harness.sendSecond]) {
      expect(send.mock.calls).toEqual([
        ['sidebar-settings:hidden-project-keys-changed', [], windowOwner],
        ['sidebar-settings:hidden-main-view-ghost-ids-changed', ['current-owner-view'], windowOwner],
      ]);
    }
    expect(fs.readFileSync(oldFile, 'utf-8')).toBe(oldBytes);
    expect(fs.readFileSync(currentFile, 'utf-8')).toBe(newBytes);
    expect(harness.untrustedSend).not.toHaveBeenCalled();
    expect(harness.destroyedSend).not.toHaveBeenCalled();
  });

  it('keeps the current local preference claim during a Host disconnect and fences shared writes', async () => {
    const { registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    const localOwner = request({});
    const windowOwner = { ...localOwner, ownerGeneration: localOwner.ownerGeneration + 1 };
    let attachment: AbortSignal | undefined = new AbortController().signal;
    registerSidebarSettingsIpc(() => attachment ? { ...windowOwner, attachment } : null);
    expect(claimLegacyRendererOwner()).toMatchObject({ ...localOwner, claimed: true });
    const markerPath = path.join(harness.root, sidebarTesting.LEGACY_RENDERER_OWNER_MARKER_FILE);
    const persistedMarker = fs.readFileSync(markerPath, 'utf-8');
    const projectKey = 'local:/workspace/alpha';
    await hiddenHandler({ ...windowOwner, projectKey, hidden: true });
    const persistedSettings = fs.readFileSync(ownerFile(), 'utf-8');

    attachment = undefined;
    harness.sharedLegacyExclusive = false;
    expect(claimLegacyRendererOwner()).toMatchObject({ ...localOwner, claimed: true, canInitialize: false });
    expect(loadSnapshot()).toBeNull();
    await expect(hiddenHandler({ ...windowOwner, projectKey, hidden: false })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await expect(pinnedHandler({
      ...windowOwner,
      mutation: { kind: 'promote', entryId: `project:${projectKey}` },
    })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(persistedSettings);

    harness.boundaryPending = true;
    expect(claimLegacyRendererOwner()).toMatchObject({ claimed: false, canInitialize: false });
    harness.boundaryPending = false;
    setSession('cloud', 'owner-b');
    expect(claimLegacyRendererOwner()).toMatchObject({ dataOwnerId: 'owner-b', claimed: false, canInitialize: false });
    expect(fs.readFileSync(markerPath, 'utf-8')).toBe(persistedMarker);
  });

  it('rejects a stale delegated window stamp and a request from the previous account', async () => {
    const { registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    let windowOwner = request({ ownerGeneration: harness.session.generation + 1 });
    const attachment = new AbortController().signal;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
    const hidden = { projectKey: 'local:/workspace/alpha', hidden: true };
    const staleWindowRequest = { ...windowOwner, ...hidden };
    windowOwner = { ...windowOwner, ownerGeneration: windowOwner.ownerGeneration + 1 };

    await expect(hiddenHandler(staleWindowRequest)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    const previousAccountRequest = { ...windowOwner, ...hidden };
    setSession('cloud', 'owner-b');
    await expect(hiddenHandler(previousAccountRequest)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    windowOwner = request({ ownerGeneration: windowOwner.ownerGeneration + 1 });
    await expect(hiddenHandler(previousAccountRequest)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(fs.existsSync(ownerFile('owner-a'))).toBe(false);
    expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it.each([
    ['pin after a window generation change', pinnedHandler, { mutation: { kind: 'promote', entryId: 'project:local:/workspace/alpha' } }, 'generation'],
    ['hide after a window generation change', hiddenHandler, { projectKey: 'local:/workspace/alpha', hidden: true }, 'generation'],
    ['hide after reattaching with the same window stamp', hiddenHandler, { projectKey: 'local:/workspace/alpha', hidden: true }, 'attachment'],
  ] as const)('rejects a waiting delegated %s', async (_scenario, handler, mutation, changed) => {
    const { registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
    const localOwner = request({});
    const originalWindowOwner = request({ ownerGeneration: localOwner.ownerGeneration + 1 });
    let windowOwner = originalWindowOwner;
    const originalAttachment = new AbortController();
    let attachment = originalAttachment;
    registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment: attachment.signal }));
    const file = ownerFile();
    const lock = `${file}.lock`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{}', 'utf-8');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now() }), 'utf-8');
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
      try {
        return await open(...args);
      } catch (error) {
        if (args[0] === lock && args[1] === 'wx' && (error as NodeJS.ErrnoException).code === 'EEXIST') {
          if (changed === 'attachment') {
            attachment.abort();
            attachment = new AbortController();
          } else {
            windowOwner = { ...windowOwner, ownerGeneration: windowOwner.ownerGeneration + 1 };
          }
          fs.unlinkSync(lock);
        }
        throw error;
      }
    });

    await expect(handler({ ...windowOwner, ...mutation })).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(request({})).toEqual(localOwner);
    expect(windowOwner.ownerGeneration).toBe(originalWindowOwner.ownerGeneration + (changed === 'generation' ? 1 : 0));
    expect(originalAttachment.signal.aborted).toBe(changed === 'attachment');
    expect(fs.readFileSync(file, 'utf-8')).toBe('{}');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  describe.each([
    {
      setting: 'pin',
      write: pinnedHandler,
      payload: { mutation: { kind: 'promote', entryId: 'project:local:/workspace/alpha' } },
      field: 'pinnedOrder',
      initial: {},
      value: ['project:local:/workspace/alpha'],
    },
    {
      setting: 'main-view hide',
      write: mainViewHiddenHandler,
      payload: { ghostId: 'fixture-main-view', hidden: true },
      field: 'hiddenMainViewGhostIds',
      initial: {},
      value: ['fixture-main-view'],
    },
    {
      setting: 'main-view show',
      write: mainViewHiddenHandler,
      payload: { ghostId: 'fixture-main-view', hidden: false },
      field: 'hiddenMainViewGhostIds',
      initial: { hiddenMainViewGhostIds: ['fixture-main-view'] },
      value: [],
    },
  ])('acknowledging a committed $setting mutation', ({ write, payload, field, initial, value }) => {
    it.each(['disconnect', 'generation change', 'account switch'] as const)(
      'fences the result after a %s during lock release',
      async (transition) => {
        const { broadcastSidebarSettingsFromFile, registerSidebarSettingsIpc } = await import('../sidebarSettingsStore');
        const originalWindowOwner = request({ ownerGeneration: harness.session.generation + 1 });
        let windowOwner = originalWindowOwner;
        const connection = new AbortController();
        let attachment = connection.signal;
        registerSidebarSettingsIpc(() => ({ ...windowOwner, attachment }));
        const file = ownerFile();
        const lock = `${file}.lock`;
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(initial));
        let valueAtRelease: unknown = null;
        const rename = fs.promises.rename;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          if (from === lock && String(to).startsWith(`${lock}.release-`)) {
            valueAtRelease = JSON.parse(fs.readFileSync(file, 'utf-8'));
            connection.abort();
            if (transition === 'account switch') setSession('cloud', 'owner-b');
            if (transition !== 'disconnect') {
              windowOwner = request({ ownerGeneration: originalWindowOwner.ownerGeneration + 1 });
            }
          }
          return rename(from, to);
        });

        const result = await write({ ...originalWindowOwner, ...payload }).then(
          response => ({ response }),
          (error: unknown) => ({ error }),
        );

        expect(valueAtRelease).toMatchObject({ [field]: value });
        expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(valueAtRelease);
        expect(fs.existsSync(lock)).toBe(false);
        expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
        expect(harness.send).not.toHaveBeenCalled();
        expect(harness.sendSecond).not.toHaveBeenCalled();
        if (transition === 'disconnect') {
          expect(result).toEqual({ response: value });
          expect(loadSnapshot()).toBeNull();
          attachment = new AbortController().signal;
          broadcastSidebarSettingsFromFile('host-attached');
          const channel = field === 'pinnedOrder'
            ? 'sidebar-settings:pinned-order-changed'
            : 'sidebar-settings:hidden-main-view-ghost-ids-changed';
          for (const send of [harness.send, harness.sendSecond]) {
            expect(send).toHaveBeenCalledWith(channel, value, originalWindowOwner);
          }
          expect(harness.untrustedSend).not.toHaveBeenCalled();
          expect(harness.destroyedSend).not.toHaveBeenCalled();
          expect(loadSnapshot()).toMatchObject({ ...originalWindowOwner, [field]: value });
          expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual(valueAtRelease);
        } else {
          expect(result).toMatchObject({ error: { code: 'PRECONDITION_FAILED' } });
        }
      },
    );
  });

  describe('remote sidebar visibility through the Desktop ports', () => {
    const id = 'sample';
    const hiddenChannel = 'sidebar-settings:hidden-main-view-ghost-ids-changed';

    async function fixture() {
      const { loadSidebarSettingsSnapshot, setLocalMainViewHidden } = await import('../sidebarSettingsStoreCore.js');
      const desktopSidebar = bindRosterCallback(new URL('../bootstrap-electron.ts', import.meta.url), 'sidebar', {
        loadSidebarSettingsSnapshot, setLocalMainViewHidden,
      });
      const sidebar = bindRosterCallback(new URL('../cindy-brain/index.ts', import.meta.url), 'sidebar', {
        requireRemotePluginManagementServices: () => ({ sidebar: desktopSidebar }),
      });
      const ghost: InstalledGhost = {
        manifest: { schemaVersion: 3, minCindyVersion: '0.1.61', id, name: 'Sample', kind: 'chip',
          entry: 'main.js', version: '1.0.0', mainView: { html: 'main.html' } },
        dir: path.join(harness.root, id),
        namespace: null, namespaceState: 'confirmed', enabled: true,
        approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
      };
      const file = ownerFile();
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, '{}');
      let revoked = false;
      const capture = () => {
        const owner = request({});
        return () => !revoked && !harness.boundaryPending &&
          owner.dataOwnerId === harness.session.dataOwnerId && owner.ownerGeneration === harness.session.generation;
      };
      const service = new RemotePluginManagement({
        list: () => [ghost],
        capture, captureReceipt: capture,
        setEnabled: vi.fn(), uninstall: vi.fn(),
        preferences: new RemotePluginPreferences({
          auxiliaryModelLabel: () => null,
          tasks: { read: vi.fn(), update: vi.fn() },
          sidebar,
        }),
      });
      const expectedInstalledApproval = ghostInstallApprovalToken(ghost.approval);
      async function invoke(actionId: string, input: Record<string, unknown> = {}) {
        const response = await service.invoke('fixture-desktop', {
          collectionId: 'plugins',
          actionId,
          input: { ...input, expectedInstalledApproval },
          client: { protocolVersion: 1, primitives: ['action'] },
          resourceRef: { collectionId: 'plugins', kind: 'plugin', id },
        });
        return response.result as RemotePluginPreferenceSnapshot;
      }
      return {
        file, lock: `${file}.lock`,
        read: () => invoke('management:preferences'),
        write: (visible: boolean, expectedRevision: string) =>
          invoke('management:preferences-set', { kind: 'sidebar', visible, expectedRevision }),
        revoke: () => { revoked = true; },
      };
    }

    it.each([false, true])('returns a new revision and broadcasts after persisting visible=%s', async (visible) => {
      const f = await fixture();
      if (visible) fs.writeFileSync(f.file, JSON.stringify({ hiddenMainViewGhostIds: [id] }));
      const initial = await f.read();
      expect(initial.sidebarVisible).toBe(!visible);
      const hidden = visible ? [] : [id];
      let hiddenAtRelease: string[] | undefined;
      const rename = fs.promises.rename;
      vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
        if (from === f.lock && String(to).startsWith(`${f.lock}.release-`)) {
          hiddenAtRelease = JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds;
        }
        return rename(from, to);
      });

      const result = await f.write(visible, initial.revision).then(value => ({ value }), error => ({ error: error.code }));
      expect(hiddenAtRelease).toEqual(hidden);
      expect(JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds).toEqual(hidden);
      const expected = await f.read();
      expect(result).toEqual({ value: expected });
      expect(expected.sidebarVisible).toBe(visible);
      expect(expected.revision).not.toBe(initial.revision);
      expect(harness.send.mock.calls).toEqual([[hiddenChannel, hidden, request({})]]);
      expect(harness.sendSecond.mock.calls).toEqual(harness.send.mock.calls);
      await expect(f.write(!visible, initial.revision)).rejects.toThrow('PLUGIN_SETTINGS_CHANGED');
      expect(JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds).toEqual(hidden);
      expect(harness.send).toHaveBeenCalledOnce();
    });

    it('lets only the first concurrent write consume the same revision', async () => {
      const f = await fixture();
      const { revision } = await f.read();
      const [first, second] = await Promise.allSettled([f.write(false, revision), f.write(true, revision)]);
      expect(first).toMatchObject({ status: 'fulfilled', value: { sidebarVisible: false } });
      expect(second).toMatchObject({ status: 'rejected' });
      expect(harness.loggerError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        message: 'PLUGIN_SETTINGS_CHANGED',
      }));
      expect(JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds).toEqual([id]);
      expect(harness.send.mock.calls).toEqual([[hiddenChannel, [id], request({})]]);
    });

    it('rechecks the revision under the lock before publishing', async () => {
      const f = await fixture();
      const { revision } = await f.read();
      const committedByOtherWriter = JSON.stringify({ hiddenMainViewGhostIds: [id] });
      const open = fs.promises.open;
      let locked = false;
      vi.spyOn(fs.promises, 'open').mockImplementation(async (...args: Parameters<typeof open>) => {
        if (args[0] === f.lock && args[1] === 'wx' && !locked) {
          fs.writeFileSync(f.file, committedByOtherWriter);
          locked = true;
        }
        return open(...args);
      });

      await expect(f.write(true, revision)).rejects.toMatchObject({ code: 'INTERNAL' });
      expect(locked).toBe(true);
      expect(harness.loggerError).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        message: 'PLUGIN_SETTINGS_CHANGED',
      }));
      expect(fs.readFileSync(f.file, 'utf-8')).toBe(committedByOtherWriter);
      expect(harness.send).not.toHaveBeenCalled();
    });

    it.each(['owner change', 'generation change', 'revocation'] as const)(
      'fences response and broadcast after durable publication and %s',
      async (transition) => {
        const f = await fixture();
        const { revision } = await f.read();
        let hiddenAtRelease: string[] | undefined;
        const rename = fs.promises.rename;
        vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
          if (from === f.lock && String(to).startsWith(`${f.lock}.release-`)) {
            hiddenAtRelease = JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds;
            if (transition === 'owner change') setSession('cloud', 'owner-b');
            if (transition === 'generation change') setSession('cloud', 'owner-a');
            if (transition === 'revocation') f.revoke();
          }
          return rename(from, to);
        });

        await expect(f.write(false, revision)).rejects.toMatchObject({
          code: transition === 'revocation' ? 'NOT_FOUND' : 'PRECONDITION_FAILED',
        });
        expect(hiddenAtRelease).toEqual([id]);
        expect(JSON.parse(fs.readFileSync(f.file, 'utf-8')).hiddenMainViewGhostIds).toEqual([id]);
        expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
        expect(harness.send).not.toHaveBeenCalled();
        expect(harness.sendSecond).not.toHaveBeenCalled();
        if (transition === 'revocation') {
          await expect(f.write(true, revision)).rejects.toMatchObject({ code: 'NOT_FOUND' });
        }
      },
    );
  });

  it('releases settled per-owner write chains after success and failure', async () => {
    expect(sidebarTesting.pendingWriteChainCount()).toBe(0);
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } }));
    expect(sidebarTesting.pendingWriteChainCount()).toBe(0);

    setSession('cloud', 'owner-b');
    harness.legacyClaimOwner = 'other';
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), '{broken', 'utf-8');
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-b' } })),
    ).rejects.toThrow('[INTERNAL] failed to persist sidebar settings');
    expect(sidebarTesting.pendingWriteChainCount()).toBe(0);
  });

  it('rejects stale owner and generation stamps without touching either owner', async () => {
    const staleOwner = request({ mutation: { kind: 'promote', entryId: 'session-a' } });
    setSession('cloud', 'owner-b');

    await expect(pinnedHandler(staleOwner)).rejects.toThrow(
      '[PRECONDITION_FAILED] active account changed during sidebar mutation',
    );
    await expect(
      pinnedHandler({
        dataOwnerId: 'owner-b',
        ownerGeneration: harness.session.generation - 1,
        mutation: { kind: 'promote', entryId: 'session-b' },
      }),
    ).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fs.existsSync(ownerFile('owner-a'))).toBe(false);
    expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('drops a queued write when the owner changes while it waits for the file lock', async () => {
    const file = ownerFile('owner-a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      'utf-8',
    );

    const writing = pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    setSession('cloud', 'owner-b');
    fs.unlinkSync(`${file}.lock`);

    await expect(writing).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fs.readFileSync(file, 'utf-8')).toBe('{}');
    expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('keeps initialized scoped access after the instance becomes passive', async () => {
    const file = ownerFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      'utf-8',
    );

    const writing = pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    harness.sharedLegacyExclusive = false;
    fs.unlinkSync(`${file}.lock`);

    await expect(writing).resolves.toEqual(['session-a']);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({
      pinnedOrder: ['session-a'],
    });
    expect(harness.send).toHaveBeenCalled();
  });

  it('merges sequential hidden intents against the latest main snapshot', async () => {
    await hiddenHandler(request({ projectKey: 'local:/workspace/alpha', hidden: true }));
    await hiddenHandler(request({ projectKey: 'local:/workspace/beta', hidden: true }));

    expect(loadSnapshot().hiddenProjectKeys).toEqual([
      'local:/workspace/alpha',
      'local:/workspace/beta',
    ]);
    expect(harness.send).toHaveBeenLastCalledWith(
      'sidebar-settings:hidden-project-keys-changed',
      ['local:/workspace/alpha', 'local:/workspace/beta'],
      { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    );
  });

  it('merges main-view visibility writes and broadcasts the durable snapshot', async () => {
    await expect(
      mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: true })),
    ).resolves.toEqual(['xd-sites']);
    await expect(
      mainViewHiddenHandler(request({ ghostId: 'workspace-tools', hidden: true })),
    ).resolves.toEqual(['xd-sites', 'workspace-tools']);

    expect(loadSnapshot().hiddenMainViewGhostIds).toEqual(['xd-sites', 'workspace-tools']);
    const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
    expect(harness.send).toHaveBeenLastCalledWith(
      'sidebar-settings:hidden-main-view-ghost-ids-changed',
      ['xd-sites', 'workspace-tools'],
      stamp,
    );
    expect(harness.sendSecond).toHaveBeenLastCalledWith(
      'sidebar-settings:hidden-main-view-ghost-ids-changed',
      ['xd-sites', 'workspace-tools'],
      stamp,
    );
    expect(harness.untrustedSend).not.toHaveBeenCalled();
    expect(harness.destroyedSend).not.toHaveBeenCalled();
  });

  it('removes the hidden main-view override while preserving the scoped tombstone', async () => {
    await mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: true }));
    harness.send.mockClear();
    harness.sendSecond.mockClear();

    await expect(
      mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: false })),
    ).resolves.toEqual([]);
    expect(loadSnapshot().hiddenMainViewGhostIds).toEqual([]);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      hiddenMainViewGhostIds: [],
    });
    expect(harness.send).toHaveBeenCalledWith(
      'sidebar-settings:hidden-main-view-ghost-ids-changed',
      [],
      { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    );
  });

  it('rejects malformed and stale main-view visibility mutations', async () => {
    await expect(
      mainViewHiddenHandler(request({ ghostId: 'XD Sites', hidden: true })),
    ).rejects.toThrow('[INVALID_PARAMS] invalid main-view plugin id');
    await expect(
      mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: 'yes' })),
    ).rejects.toThrow('[INVALID_PARAMS] invalid main-view hidden state');

    const staleRequest = request({ ghostId: 'xd-sites', hidden: true });
    setSession('cloud', 'owner-b');
    await expect(mainViewHiddenHandler(staleRequest)).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fs.existsSync(ownerFile('owner-a'))).toBe(false);
    expect(fs.existsSync(ownerFile('owner-b'))).toBe(false);
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('drops a queued main-view write when the same owner advances generation', async () => {
    const file = ownerFile('owner-a');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      'utf-8',
    );

    const writing = mainViewHiddenHandler(request({ ghostId: 'xd-sites', hidden: true }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    setSession('cloud', 'owner-a');
    fs.unlinkSync(`${file}.lock`);

    await expect(writing).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(fs.readFileSync(file, 'utf-8')).toBe('{}');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it('merges concurrent promote intents against the latest pinned order', async () => {
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'project:a' } })),
    ).resolves.toEqual(['project:a']);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'project:b' } })),
    ).resolves.toEqual(['project:b', 'project:a']);

    expect(loadSnapshot().pinnedOrder).toEqual(['project:b', 'project:a']);
  });

  it('removes every legacy Windows project-pin casing variant in one mutation', async () => {
    await pinnedHandler(
      request({
        mutation: {
          kind: 'migrate-legacy',
          order: [
            'project:local:D:/École/Project-A',
            'session-a',
            'project:local:d:/école/project-a',
          ],
        },
      }),
    );

    await expect(
      pinnedHandler(
        request({
          mutation: { kind: 'remove', entryId: 'project:local:D:/ÉCOLE/PROJECT-A' },
        }),
      ),
    ).resolves.toEqual(['session-a']);
    expect(loadSnapshot().pinnedOrder).toEqual(['session-a']);
  });

  it('does not let a delayed legacy migration overwrite newer pinned state', async () => {
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } }));

    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['legacy-session'] } })),
    ).resolves.toEqual(['new-session']);
    expect(loadSnapshot().pinnedOrder).toEqual(['new-session']);
  });

  it('persists an empty legacy migration as an authoritative scoped snapshot', async () => {
    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
    });

    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: [] } })),
    ).resolves.toEqual([]);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toEqual({ pinnedOrder: [] });
    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: true,
      pinnedOrder: [],
    });

    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['stale-session'] } })),
    ).resolves.toEqual([]);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8')).pinnedOrder).toEqual([]);
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it('keeps a historical stored empty order authoritative over stale Renderer data', async () => {
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({ pinnedOrder: [], hiddenProjectKeys: [] }),
      'utf-8',
    );

    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: true,
      pinnedOrder: [],
    });
    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['stale-session'] } })),
    ).resolves.toEqual([]);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8')).pinnedOrder).toEqual([]);
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it('rechecks migration authority after waiting for another writer', async () => {
    const file = ownerFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      'utf-8',
    );

    const migrating = pinnedHandler(
      request({ mutation: { kind: 'migrate-legacy', order: ['stale-session'] } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.writeFileSync(file, JSON.stringify({ pinnedOrder: [], hiddenProjectKeys: [] }), 'utf-8');
    fs.unlinkSync(`${file}.lock`);

    await expect(migrating).resolves.toEqual([]);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8')).pinnedOrder).toEqual([]);
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it('rejects migration when scoped access becomes blocked inside the file lock', async () => {
    const file = ownerFile();
    const backup = `${file}.bak`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      `${file}.lock`,
      JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
      'utf-8',
    );

    const migrating = pinnedHandler(
      request({ mutation: { kind: 'migrate-legacy', order: ['legacy-session'] } }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    fs.unlinkSync(file);
    fs.writeFileSync(backup, '{"pinnedOrder":["backup-session"]}', 'utf-8');
    fs.unlinkSync(`${file}.lock`);

    await expect(migrating).rejects.toThrow(
      '[PRECONDITION_FAILED] sidebar settings migration is pending',
    );
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.readFileSync(backup, 'utf-8')).toBe('{"pinnedOrder":["backup-session"]}');
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
  });

  it('keeps pinned migration pending for a hidden-only scoped snapshot', async () => {
    await expect(
      hiddenHandler(request({ projectKey: 'local:/workspace/hidden', hidden: true })),
    ).resolves.toBe(true);
    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
      hiddenProjectKeys: ['local:/workspace/hidden'],
    });

    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['legacy-session'] } })),
    ).resolves.toEqual(['legacy-session']);
    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: true,
      pinnedOrder: ['legacy-session'],
      hiddenProjectKeys: ['local:/workspace/hidden'],
    });
  });

  it.each([
    {
      name: 'moves a ranked pin below the first unranked pin',
      ranked: ['ranked-a', 'ranked-b'],
      desired: ['ranked-a', 'unranked-a', 'ranked-b', 'unranked-b'],
    },
    {
      name: 'moves a later unranked pin above the first unranked pin',
      ranked: ['ranked-a', 'ranked-b'],
      desired: ['ranked-a', 'ranked-b', 'unranked-b', 'unranked-a'],
    },
    {
      name: 'persists a first drag with no previously ranked pins',
      ranked: [],
      desired: ['unranked-b', 'ranked-a', 'ranked-b', 'unranked-a'],
    },
  ])('$name', async ({ ranked, desired }) => {
    const active = ['ranked-a', 'ranked-b', 'unranked-a', 'unranked-b'];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ranked } }));
    const drag = buildManualPinnedReorder(ranked, active, desired);

    await expect(
      pinnedHandler(request({ mutation: { kind: 'reorder', ...drag } })),
    ).resolves.toEqual(desired);
    expect(loadSnapshot().pinnedOrder).toEqual(desired);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8')).pinnedOrder).toEqual(desired);
  });

  it('ranks observed pins while preserving hidden slots and concurrent pin changes', async () => {
    const ranked = ['ranked-pin', 'hidden-pin'];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ranked } }));
    const drag = buildManualPinnedReorder(
      ranked,
      ['ranked-pin', 'hidden-pin', 'observed-a', 'observed-b'],
      ['observed-b', 'observed-a', 'ranked-pin'],
    );
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'concurrent-pin' } }));
    await pinnedHandler(request({ mutation: { kind: 'remove', entryId: 'ranked-pin' } }));

    const expected = ['concurrent-pin', 'observed-b', 'hidden-pin', 'observed-a'];
    await expect(
      pinnedHandler(request({ mutation: { kind: 'reorder', ...drag } })),
    ).resolves.toEqual(expected);
    expect(loadSnapshot().pinnedOrder).toEqual(expected);
  });

  it('preserves ranked pins outside the currently loaded status catalogue', async () => {
    const ranked = ['ranked-a', 'not-loaded', 'ranked-b'];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ranked } }));
    const drag = buildManualPinnedReorder(
      ranked,
      ['ranked-a', 'ranked-b', 'observed-pin'],
      ['ranked-b', 'observed-pin', 'ranked-a'],
    );
    const expected = ['ranked-b', 'not-loaded', 'observed-pin', 'ranked-a'];

    await expect(
      pinnedHandler(request({ mutation: { kind: 'reorder', ...drag } })),
    ).resolves.toEqual(expected);
    expect(loadSnapshot().pinnedOrder).toEqual(expected);
  });

  it('rebases a stale drag without losing a pin from another window', async () => {
    await pinnedHandler(
      request({ mutation: { kind: 'migrate-legacy', order: ['session-a', 'session-b'] } }),
    );
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-c' } }));

    await expect(
      pinnedHandler(
        request({
          mutation: {
            kind: 'reorder',
            baseOrder: ['session-a', 'session-b'],
            order: ['session-b', 'session-a'],
          },
        }),
      ),
    ).resolves.toEqual(['session-c', 'session-b', 'session-a']);
  });

  it('rebases legacy Windows project variants by identity after a concurrent promote', async () => {
    const storedProject = 'project:local:D:/École/Project-A';
    const duplicateVariant = 'project:local:d:/école/project-a';
    const baseOrder = [storedProject, duplicateVariant, 'session-a'];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: baseOrder } }));
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-c' } }));

    await expect(
      pinnedHandler(
        request({
          mutation: {
            kind: 'reorder',
            baseOrder,
            order: ['session-a', duplicateVariant, storedProject],
          },
        }),
      ),
    ).resolves.toEqual(['session-c', 'session-a', storedProject]);
  });

  it('keeps a concurrent pin in its deduplicated durable slot during a legacy Windows rebase', async () => {
    const storedProject = 'project:local:D:/École/Project-A';
    const duplicateVariant = 'project:local:d:/école/project-a';
    await pinnedHandler(
      request({
        mutation: {
          kind: 'migrate-legacy',
          order: [storedProject, duplicateVariant, 'session-c', 'session-a'],
        },
      }),
    );

    await expect(
      pinnedHandler(
        request({
          mutation: {
            kind: 'reorder',
            baseOrder: [storedProject, duplicateVariant, 'session-a'],
            order: ['session-a', duplicateVariant, storedProject],
          },
        }),
      ),
    ).resolves.toEqual(['session-a', 'session-c', storedProject]);
  });

  it('does not let a stale reorder resurrect a concurrently removed Windows project identity', async () => {
    const storedProject = 'project:local:D:/École/Project-A';
    const duplicateVariant = 'project:local:d:/école/project-a';
    const baseOrder = [storedProject, 'session-a', duplicateVariant];
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: baseOrder } }));
    await pinnedHandler(
      request({ mutation: { kind: 'remove', entryId: 'project:local:D:/ÉCOLE/PROJECT-A' } }),
    );

    await expect(
      pinnedHandler(
        request({
          mutation: {
            kind: 'reorder',
            baseOrder,
            order: [duplicateVariant, 'session-a', storedProject],
          },
        }),
      ),
    ).resolves.toEqual(['session-a']);
  });

  it('treats repeated hidden intents as no-ops without broadcasting', async () => {
    const { onProjectCatalogChanged } = await import('../projectCatalogEvents');
    const catalogChanged = vi.fn();
    const unsubscribe = onProjectCatalogChanged(catalogChanged);
    await hiddenHandler(request({ projectKey: 'local:/workspace/alpha', hidden: true }));
    expect(catalogChanged).toHaveBeenCalledTimes(1);
    harness.send.mockClear();

    await expect(
      hiddenHandler(request({ projectKey: 'local:/workspace/alpha/', hidden: true })),
    ).resolves.toBe(false);
    expect(harness.send).not.toHaveBeenCalled();
    expect(catalogChanged).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('rejects malformed writes before persistence', async () => {
    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: ['valid', 42] } })),
    ).rejects.toThrow('[INVALID_PARAMS] invalid sidebar pinned order');
    await expect(
      hiddenHandler(request({ projectKey: 'device:missing-working-dir', hidden: true })),
    ).rejects.toThrow('[INVALID_PARAMS]');
    expect(fs.existsSync(ownerFile())).toBe(false);
  });

  it('logs pinned persistence failures, exposes a stable error, and does not broadcast', async () => {
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), '{broken', 'utf-8');
    const sensitivePath = ownerFile();

    let thrown: unknown;
    try {
      await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } }));
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toBe('[INTERNAL] failed to persist sidebar settings');
    expect((thrown as Error).message).not.toContain(sensitivePath);
    expect(harness.loggerError).toHaveBeenCalledWith(
      'failed to persist sidebar pinned order',
      expect.any(Error),
    );
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('copies legacy state only to the first cloud owner while later owners remain writable', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacySettings = { pinnedOrder: ['legacy-session'], hiddenProjectKeys: [] };
    fs.writeFileSync(legacy, JSON.stringify(legacySettings), 'utf-8');

    setSession('local', 'local-v1');
    expect(loadSnapshot().pinnedOrder).toEqual([]);
    expect(fs.existsSync(legacy)).toBe(true);

    setSession('cloud', 'owner-a');
    expect(loadSnapshot().pinnedOrder).toEqual(['legacy-session']);
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(legacySettings);

    setSession('cloud', 'owner-b');
    harness.legacyClaimOwner = 'other';
    expect(loadSnapshot().pinnedOrder).toEqual([]);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'owner-b-session' } })),
    ).resolves.toEqual(['owner-b-session']);
    expect(JSON.parse(fs.readFileSync(ownerFile('owner-b'), 'utf-8'))).toMatchObject({
      pinnedOrder: ['owner-b-session'],
    });
  });

  it('records an empty first migration before a parent release recreates the root file', () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');

    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
      hiddenProjectKeys: [],
    });
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe('{}');

    const parentState = {
      pinnedOrder: ['changed-by-parent-release'],
      hiddenProjectKeys: ['local:/workspace/from-parent'],
    };
    fs.writeFileSync(legacy, JSON.stringify(parentState), 'utf-8');

    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(parentState);
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe('{}');
  });

  it('does not publish a partial scoped initialization file', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":["legacy-session"]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    const linkSync = vi.spyOn(fs, 'linkSync').mockImplementation(() => {
      throw Object.assign(new Error('link failed'), { code: 'EIO' });
    });

    try {
      expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
      expect(fs.existsSync(ownerFile())).toBe(false);
      expect(
        fs
          .readdirSync(path.dirname(ownerFile()))
          .filter((entry) => entry.startsWith('sidebar-settings.json.init-')),
      ).toEqual([]);
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.existsSync(ownerFile())).toBe(false);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    } finally {
      linkSync.mockRestore();
    }
  });

  it.each(['{broken', '[]', 'null'])(
    'does not publish an invalid legacy root into scoped state: %s',
    async (legacyContents) => {
      const legacy = path.join(harness.root, 'sidebar-settings.json');
      fs.writeFileSync(legacy, legacyContents, 'utf-8');

      expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
      expect(fs.existsSync(ownerFile())).toBe(false);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
    },
  );

  it('does not read or publish an oversized legacy root', () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    fs.writeFileSync(legacy, '', 'utf-8');
    fs.truncateSync(legacy, sidebarTesting.MAX_SETTINGS_BYTES + 1);
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    try {
      expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
      expect(readFileSync.mock.calls.some(([file]) => file === legacy)).toBe(false);
      expect(fs.existsSync(ownerFile())).toBe(false);
      expect(fs.statSync(legacy).size).toBe(sidebarTesting.MAX_SETTINGS_BYTES + 1);
    } finally {
      readFileSync.mockRestore();
    }
  });

  it('does not import unowned writes recreated by a parent release after migration', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    fs.writeFileSync(
      legacy,
      JSON.stringify({ pinnedOrder: ['legacy-session'], hiddenProjectKeys: [] }),
      'utf-8',
    );

    expect(loadSnapshot().pinnedOrder).toEqual(['legacy-session']);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'owner-a-session' } })),
    ).resolves.toEqual(['owner-a-session', 'legacy-session']);

    const parentState = {
      pinnedOrder: ['changed-by-parent-release'],
      hiddenProjectKeys: ['local:/workspace/from-parent'],
    };
    fs.writeFileSync(legacy, JSON.stringify(parentState), 'utf-8');
    expect(loadSnapshot()).toMatchObject({
      pinnedOrder: ['owner-a-session', 'legacy-session'],
      hiddenProjectKeys: [],
    });

    setSession('cloud', 'owner-b');
    harness.legacyClaimOwner = 'other';
    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'owner-b-session' } })),
    ).resolves.toEqual(['owner-b-session']);
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(parentState);
  });

  it('defers scoped writes until the active owner can claim legacy sidebar state', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacySettings = {
      pinnedOrder: ['legacy-session'],
      hiddenProjectKeys: ['local:/workspace/legacy'],
    };
    fs.writeFileSync(legacy, JSON.stringify(legacySettings), 'utf-8');
    harness.legacyClaimOwner = 'missing';

    expect(loadSnapshot()).toMatchObject({
      pinnedOrderIsAuthoritative: false,
      pinnedOrder: [],
      hiddenProjectKeys: [],
    });
    expect(fs.existsSync(ownerFile())).toBe(false);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(legacySettings);
    expect(fs.existsSync(ownerFile())).toBe(false);

    harness.legacyClaimOwner = 'current';
    expect(loadSnapshot()).toMatchObject(legacySettings);
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual(legacySettings);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).resolves.toEqual(['new-session', 'legacy-session']);
  });

  it('copies a readable root for an exclusive partial claim owned by the current owner', () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":["legacy-session"]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    harness.legacyClaimOwner = 'current';

    expect(loadSnapshot().pinnedOrder).toEqual(['legacy-session']);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(legacyContents);
  });

  it('lets another owner use scoped state without consuming a foreign legacy file', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    fs.writeFileSync(legacy, JSON.stringify({ pinnedOrder: ['foreign-legacy'] }), 'utf-8');
    harness.legacyClaimOwner = 'other';

    expect(loadSnapshot().pinnedOrder).toEqual([]);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'owner-session' } })),
    ).resolves.toEqual(['owner-session']);
    expect(fs.existsSync(legacy)).toBe(true);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      pinnedOrder: ['owner-session'],
    });
  });

  it('lets a passive same-owner instance use fully migrated scoped state', async () => {
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({ pinnedOrder: ['scoped-session'], hiddenProjectKeys: [] }),
      'utf-8',
    );
    harness.legacyClaimOwner = 'current';
    harness.sharedLegacyExclusive = false;

    expect(loadSnapshot().pinnedOrder).toEqual(['scoped-session']);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).resolves.toEqual(['new-session', 'scoped-session']);
    await expect(
      hiddenHandler(request({ projectKey: 'local:/workspace/passive', hidden: true })),
    ).resolves.toBe(true);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      pinnedOrder: ['new-session', 'scoped-session'],
      hiddenProjectKeys: ['local:/workspace/passive'],
    });
  });

  it('uses scoped state after the current owner already initialized the sidebar file', async () => {
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({ pinnedOrder: ['scoped-session'], hiddenProjectKeys: [] }),
      'utf-8',
    );
    harness.legacyClaimOwner = 'current';

    expect(loadSnapshot().pinnedOrder).toEqual(['scoped-session']);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).resolves.toEqual(['new-session', 'scoped-session']);
    await expect(
      hiddenHandler(request({ projectKey: 'local:/workspace/partial', hidden: true })),
    ).resolves.toBe(true);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      pinnedOrder: ['new-session', 'scoped-session'],
      hiddenProjectKeys: ['local:/workspace/partial'],
    });
  });

  it('keeps a passive same-owner instance blocked while shared legacy state remains', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    fs.writeFileSync(legacy, JSON.stringify({ pinnedOrder: ['legacy-session'] }), 'utf-8');
    harness.legacyClaimOwner = 'current';
    harness.sharedLegacyExclusive = false;

    expect(loadSnapshot().pinnedOrder).toEqual([]);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
    expect(JSON.parse(fs.readFileSync(legacy, 'utf-8'))).toEqual({
      pinnedOrder: ['legacy-session'],
    });
    expect(fs.existsSync(ownerFile())).toBe(false);
  });

  it('keeps a passive same-owner instance blocked while the root is temporarily missing', async () => {
    harness.legacyClaimOwner = 'current';
    harness.sharedLegacyExclusive = false;

    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    expect(fs.existsSync(ownerFile())).toBe(false);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
    expect(fs.existsSync(ownerFile())).toBe(false);
  });

  it('treats a dangling shared legacy symlink as present in passive mode', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    harness.legacyClaimOwner = 'current';
    harness.sharedLegacyExclusive = false;
    const originalLstatSync = fs.lstatSync.bind(fs);
    const lstatSync = vi.spyOn(fs, 'lstatSync').mockImplementation((file) => {
      if (file === legacy) return { isFile: () => false } as fs.Stats;
      return originalLstatSync(file);
    });

    try {
      expect(loadSnapshot().pinnedOrder).toEqual([]);
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.existsSync(ownerFile())).toBe(false);
    } finally {
      lstatSync.mockRestore();
    }
  });

  it('does not replace an orphaned root backup while legacy migration is pending', async () => {
    const backup = path.join(harness.root, 'sidebar-settings.json.bak');
    const backupContents = '{"pinnedOrder":["recoverable-session"]}';
    fs.writeFileSync(backup, backupContents, 'utf-8');

    expect(loadSnapshot().pinnedOrder).toEqual([]);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
    expect(fs.readFileSync(backup, 'utf-8')).toBe(backupContents);
    expect(fs.existsSync(ownerFile())).toBe(false);
  });

  it('fails closed when the shared legacy path cannot be inspected', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    harness.legacyClaimOwner = 'current';
    const originalLstatSync = fs.lstatSync.bind(fs);
    const lstatSync = vi.spyOn(fs, 'lstatSync').mockImplementation((file) => {
      if (file === legacy) {
        throw Object.assign(new Error('private path detail'), { code: 'EACCES' });
      }
      return originalLstatSync(file);
    });

    try {
      expect(loadSnapshot().pinnedOrder).toEqual([]);
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.existsSync(ownerFile())).toBe(false);
    } finally {
      lstatSync.mockRestore();
    }
  });

  it('does not expose sidebar identity values through the uploadable settings logger', async () => {
    const sensitiveSession = 'private-session-sentinel';
    const sensitiveProject = 'local:/workspace/private-project-sentinel';
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({
        pinnedOrder: [sensitiveSession],
        hiddenProjectKeys: [sensitiveProject],
      }),
      'utf-8',
    );

    expect(loadSnapshot()).toMatchObject({
      pinnedOrder: [sensitiveSession],
      hiddenProjectKeys: [sensitiveProject],
    });
    await pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'safe-session' } }));

    expect(harness.loggerInfo).toHaveBeenCalledWith('sidebar settings loaded', {
      path: ownerFile(),
      isCustomized: true,
    });
    const logged = JSON.stringify(harness.loggerInfo.mock.calls);
    expect(logged).not.toContain(sensitiveSession);
    expect(logged).not.toContain(sensitiveProject);
  });

  it('does not expose malformed sidebar contents through the uploadable settings logger', () => {
    const sensitiveValue = 'local:/workspace/private-broken-sentinel';
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), `{"pinnedOrder":[${sensitiveValue}]}`, 'utf-8');

    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    expect(harness.loggerWarn).toHaveBeenCalledWith(
      'sidebar settings read failed; falling back to defaults',
      { path: ownerFile() },
    );
    expect(JSON.stringify(harness.loggerWarn.mock.calls)).not.toContain(sensitiveValue);
    expect(fs.existsSync(ownerFile())).toBe(true);
  });

  it('does not overwrite malformed scoped state when a mutation arrives', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":["legacy-session"]}';
    const malformed = '{"pinnedOrder":[private-sidebar-sentinel]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), malformed, 'utf-8');

    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).rejects.toThrow('[INTERNAL] failed to persist sidebar settings');
    await expect(
      hiddenHandler(request({ projectKey: 'local:/workspace/new', hidden: true })),
    ).rejects.toThrow('[INTERNAL] failed to persist sidebar settings');
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(malformed);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    expect(harness.send).not.toHaveBeenCalled();

    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({ pinnedOrder: ['repaired-session'], hiddenProjectKeys: [] }),
      'utf-8',
    );
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).resolves.toEqual(['new-session', 'repaired-session']);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
  });

  it('keeps scoped state authoritative and preserves conflicting legacy bytes', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = JSON.stringify({
      pinnedOrder: ['legacy-session'],
      hiddenProjectKeys: ['local:/workspace/legacy'],
    });
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({
        pinnedOrder: ['scoped-session'],
        hiddenProjectKeys: ['local:/workspace/scoped'],
      }),
      'utf-8',
    );
    harness.legacyClaimOwner = 'current';

    expect(loadSnapshot()).toMatchObject({
      pinnedOrder: ['scoped-session'],
      hiddenProjectKeys: ['local:/workspace/scoped'],
    });
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
    ).resolves.toEqual(['new-session', 'scoped-session']);
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      pinnedOrder: ['new-session', 'scoped-session'],
      hiddenProjectKeys: ['local:/workspace/scoped'],
    });
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
  });

  it('keeps explicit empty scoped snapshots authoritative for clears and no-ops', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = JSON.stringify({
      pinnedOrder: ['legacy-session'],
      hiddenProjectKeys: ['local:/workspace/legacy'],
    });
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(
      ownerFile(),
      JSON.stringify({
        pinnedOrder: ['scoped-session'],
        hiddenProjectKeys: ['local:/workspace/scoped'],
      }),
      'utf-8',
    );
    harness.legacyClaimOwner = 'current';

    await pinnedHandler(request({ mutation: { kind: 'remove', entryId: 'scoped-session' } }));
    await hiddenHandler(request({ projectKey: 'local:/workspace/scoped', hidden: false }));
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toEqual({
      pinnedOrder: [],
      hiddenProjectKeys: [],
    });

    fs.writeFileSync(ownerFile(), '{}', 'utf-8');
    harness.send.mockClear();
    harness.sendSecond.mockClear();
    await pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: [] } }));
    await hiddenHandler(request({ projectKey: 'local:/workspace/missing', hidden: false }));
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toEqual({
      pinnedOrder: [],
      hiddenProjectKeys: [],
    });
    expect(harness.send).not.toHaveBeenCalled();
    expect(harness.sendSecond).not.toHaveBeenCalled();
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);

    expect(loadSnapshot()).toMatchObject({ pinnedOrder: [], hiddenProjectKeys: [] });
    expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
  });

  it.each([['null'], ['[]'], ['42']] as const)(
    'ignores an invalid legacy root once scoped state exists: %s',
    async (invalidContents) => {
      const legacy = path.join(harness.root, 'sidebar-settings.json');
      const scopedContents = '{"pinnedOrder":["scoped-session"]}';
      fs.writeFileSync(legacy, invalidContents, 'utf-8');
      fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
      fs.writeFileSync(ownerFile(), scopedContents, 'utf-8');

      expect(loadSnapshot()).toMatchObject({
        pinnedOrder: ['scoped-session'],
        hiddenProjectKeys: [],
      });
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(invalidContents);
      expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe(scopedContents);
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).resolves.toEqual(['new-session', 'scoped-session']);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(invalidContents);
      expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
        pinnedOrder: ['new-session', 'scoped-session'],
      });
    },
  );

  it('does not fall back to legacy when scoped state is oversized', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":["legacy-session"]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    fs.mkdirSync(path.dirname(ownerFile()), { recursive: true });
    fs.writeFileSync(ownerFile(), '');
    fs.truncateSync(ownerFile(), sidebarTesting.MAX_SETTINGS_BYTES + 1);
    const readFileSync = vi.spyOn(fs, 'readFileSync');

    try {
      expect(loadSnapshot()).toMatchObject({
        pinnedOrderIsAuthoritative: false,
        pinnedOrder: [],
        hiddenProjectKeys: [],
      });
      expect(readFileSync).not.toHaveBeenCalled();
      expect(fs.statSync(ownerFile()).size).toBe(sidebarTesting.MAX_SETTINGS_BYTES + 1);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
      expect(harness.loggerWarn).toHaveBeenCalledWith(
        'sidebar settings read failed; falling back to defaults',
        { path: ownerFile() },
      );
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[INTERNAL] failed to persist sidebar settings');
    } finally {
      readFileSync.mockRestore();
    }
  });

  it.each(['cloud', 'local'] as const)(
    'blocks a non-regular scoped path for a %s owner',
    async (mode) => {
      if (mode === 'local') setSession('local', 'local-v1');
      const legacy = path.join(harness.root, 'sidebar-settings.json');
      const legacyContents = '{"pinnedOrder":["legacy-session"]}';
      fs.writeFileSync(legacy, legacyContents, 'utf-8');
      fs.mkdirSync(ownerFile(), { recursive: true });

      expect(loadSnapshot()).toMatchObject({
        pinnedOrderIsAuthoritative: false,
        pinnedOrder: [],
        hiddenProjectKeys: [],
      });
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.lstatSync(ownerFile()).isDirectory()).toBe(true);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    },
  );

  it('fails closed when the scoped path cannot be inspected', async () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const legacyContents = '{"pinnedOrder":["legacy-session"]}';
    fs.writeFileSync(legacy, legacyContents, 'utf-8');
    const scoped = ownerFile();
    const originalLstatSync = fs.lstatSync.bind(fs);
    const lstatSync = vi.spyOn(fs, 'lstatSync').mockImplementation((file) => {
      if (file === scoped) {
        throw Object.assign(new Error('private path detail'), { code: 'EACCES' });
      }
      return originalLstatSync(file);
    });

    try {
      expect(loadSnapshot()).toMatchObject({
        pinnedOrderIsAuthoritative: false,
        pinnedOrder: [],
        hiddenProjectKeys: [],
      });
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
      expect(fs.existsSync(scoped)).toBe(false);
    } finally {
      lstatSync.mockRestore();
    }
  });

  it.each(['cloud', 'local'] as const)(
    'keeps an orphaned scoped backup from being replaced for a %s owner',
    async (mode) => {
      if (mode === 'local') setSession('local', 'local-v1');
      const legacy = path.join(harness.root, 'sidebar-settings.json');
      const backup = `${ownerFile()}.bak`;
      const legacyContents = '{"pinnedOrder":["legacy-session"]}';
      const backupContents = '{"pinnedOrder":["backup-session"]}';
      fs.writeFileSync(legacy, legacyContents, 'utf-8');
      fs.mkdirSync(path.dirname(backup), { recursive: true });
      fs.writeFileSync(backup, backupContents, 'utf-8');
      harness.legacyClaimOwner = 'other';

      expect(loadSnapshot()).toMatchObject({
        pinnedOrderIsAuthoritative: false,
        pinnedOrder: [],
        hiddenProjectKeys: [],
      });
      await expect(
        pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'new-session' } })),
      ).rejects.toThrow('[PRECONDITION_FAILED] sidebar settings migration is pending');
      expect(fs.existsSync(ownerFile())).toBe(false);
      expect(fs.readFileSync(backup, 'utf-8')).toBe(backupContents);
      expect(fs.readFileSync(legacy, 'utf-8')).toBe(legacyContents);
    },
  );

  it('rejects a pinned mutation that exceeds the durable settings byte limit', async () => {
    const oversizedOrder = Array.from(
      { length: 1_100 },
      (_, index) => `${index}:${'x'.repeat(4_080)}`,
    );

    await expect(
      pinnedHandler(request({ mutation: { kind: 'migrate-legacy', order: oversizedOrder } })),
    ).rejects.toThrow('[INTERNAL] failed to persist sidebar settings');
    expect(fs.readFileSync(ownerFile(), 'utf-8')).toBe('{}');
    expect(harness.send).not.toHaveBeenCalled();
  });

  it('ignores an obsolete sidebar marker and follows the global owner claim', () => {
    const legacy = path.join(harness.root, 'sidebar-settings.json');
    const obsoleteMarker = path.join(harness.root, 'sidebar-settings-legacy-owner.v1.json');
    fs.writeFileSync(legacy, '{"pinnedOrder":["legacy"]}');
    fs.writeFileSync(obsoleteMarker, 'broken');

    expect(loadSnapshot().pinnedOrder).toEqual(['legacy']);
    expect(fs.readFileSync(legacy, 'utf-8')).toBe('{"pinnedOrder":["legacy"]}');
    expect(fs.readFileSync(obsoleteMarker, 'utf-8')).toBe('broken');
    expect(JSON.parse(fs.readFileSync(ownerFile(), 'utf-8'))).toMatchObject({
      pinnedOrder: ['legacy'],
    });
  });

  it('checks the trusted sender before accepting a mutation', async () => {
    harness.assertTrusted.mockImplementationOnce(() => {
      throw new Error('untrusted renderer');
    });

    await expect(
      pinnedHandler(request({ mutation: { kind: 'promote', entryId: 'session-a' } })),
    ).rejects.toThrow('untrusted renderer');
    expect(fs.existsSync(ownerFile())).toBe(false);
  });

  describe('when the Host reports that it changed the sidebar file', () => {
    function hostWrite(value: object, ownerId = harness.session.dataOwnerId): void {
      const file = ownerFile(ownerId);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.host`, JSON.stringify(value));
      fs.renameSync(`${file}.host`, file);
    }

    async function seedDesktopState(): Promise<string[]> {
      await hiddenHandler(request({ projectKey: 'C:/workspace/Alpha', hidden: true }));
      const hidden = loadSnapshot().hiddenProjectKeys;
      harness.send.mockClear();
      harness.sendSecond.mockClear();
      return hidden;
    }

    it('rereads the file and pushes all three lists with the Desktop owner stamp', async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      const hidden = await seedDesktopState();
      const host = { pinnedOrder: ['session-host'], hiddenMainViewGhostIds: ['xd-sites'] };
      hostWrite({ ...host, hiddenProjectKeys: hidden });

      broadcastSidebarSettingsFromFile();

      const stamp = { dataOwnerId: 'owner-a', ownerGeneration: harness.session.generation };
      expect(harness.send.mock.calls).toEqual([
        ['sidebar-settings:pinned-order-changed', ['session-host'], stamp],
        ['sidebar-settings:hidden-project-keys-changed', hidden, stamp],
        ['sidebar-settings:hidden-main-view-ghost-ids-changed', ['xd-sites'], stamp],
      ]);
    });

    it('keeps the displayed settings when the changed file is unreadable', async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      await seedDesktopState();
      fs.writeFileSync(ownerFile(), '{');

      broadcastSidebarSettingsFromFile();

      expect(harness.send).not.toHaveBeenCalled();
      expect(harness.sendSecond).not.toHaveBeenCalled();
    });

    it('pushes nothing while the account is switching or signed out', async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      const hidden = await seedDesktopState();
      hostWrite({ pinnedOrder: ['session-host'], hiddenProjectKeys: hidden });

      harness.boundaryPending = true;
      broadcastSidebarSettingsFromFile();
      harness.boundaryPending = false;
      setSession('signed-out', null);
      broadcastSidebarSettingsFromFile();

      expect(harness.send).not.toHaveBeenCalled();
      expect(harness.sendSecond).not.toHaveBeenCalled();
    });

    it("reads only the current account's file", async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      const hidden = await seedDesktopState();
      hostWrite(
        { pinnedOrder: ['owner-b-session'], hiddenMainViewGhostIds: ['owner-b-ghost'] },
        'owner-b',
      );

      broadcastSidebarSettingsFromFile();

      const stamp = { dataOwnerId: 'owner-a', ownerGeneration: harness.session.generation };
      expect(harness.send.mock.calls).toEqual([
        ['sidebar-settings:pinned-order-changed', [], stamp],
        ['sidebar-settings:hidden-project-keys-changed', hidden, stamp],
        ['sidebar-settings:hidden-main-view-ghost-ids-changed', [], stamp],
      ]);
    });

    it('refreshes the project catalog only when the hidden projects changed', async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      const { onProjectCatalogChanged } = await import('../projectCatalogEvents');
      const hidden = await seedDesktopState();
      const catalogChanged = vi.fn();
      const unsubscribe = onProjectCatalogChanged(catalogChanged);

      hostWrite({ pinnedOrder: ['session-host'], hiddenProjectKeys: hidden });
      broadcastSidebarSettingsFromFile();
      expect(catalogChanged).not.toHaveBeenCalled();

      hostWrite({ pinnedOrder: ['session-host'], hiddenProjectKeys: [] });
      broadcastSidebarSettingsFromFile();
      expect(catalogChanged).toHaveBeenCalledTimes(1);
      unsubscribe();
    });

    it('refreshes the project catalog when a Desktop read lands between the Host write and the push', async () => {
      const { broadcastSidebarSettingsFromFile } = await import('../sidebarSettingsStore');
      const { onProjectCatalogChanged } = await import('../projectCatalogEvents');
      await seedDesktopState();
      const catalogChanged = vi.fn();
      const unsubscribe = onProjectCatalogChanged(catalogChanged);

      hostWrite({ pinnedOrder: [], hiddenProjectKeys: [] });
      expect(loadSnapshot().hiddenProjectKeys).toEqual([]);
      broadcastSidebarSettingsFromFile();
      expect(catalogChanged).toHaveBeenCalledTimes(1);

      broadcastSidebarSettingsFromFile();
      expect(catalogChanged).toHaveBeenCalledTimes(1);
      unsubscribe();
    });
  });
});
