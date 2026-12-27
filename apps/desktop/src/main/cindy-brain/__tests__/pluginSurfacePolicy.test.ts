import type { WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { GHOST_SCHEME, ghostPartition, ghostWebviewEntryPaths, type InstalledGhost } from '../../../shared/ghost.js';
import { appendGhostPanelSlotToken } from '../../../shared/pluginIdentity.js';
import * as sessionState from '../../appSessionState.js';
import type { resolveGhostWebviewAttach } from '../index.js';
import { ownerScopedGhostPartitionForInstalledGhost, resolveGhostWebviewPartitionClaim } from '../ghostWebviewPartition.js';
import {
  authorizeGhostWebviewAttach,
  extractGhostPanelSlotAttachMeta,
  pluginSurfaceEntryPaths,
  resolvePluginSurfacePolicy,
} from '../pluginSurfacePolicy.js';
import type { resolveRemoteSettingsAttach } from '../remotePluginSettingsController.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const cloud = { mode: 'cloud', dataOwnerId: 'owner-a', generation: 1 } as const;
const instanceId = '_ns__acme__notes';
const partitionClaim = ghostPartition(instanceId);
const origin = 'cindy-ghost://notes';
const manifest = {
  id: 'notes', version: '1.0.0',
  mainView: { html: 'main.html' },
  panel: { html: 'panel.html' },
  taskView: { html: 'task.html' },
  settingsHtml: 'settings.html',
} as InstalledGhost['manifest'];

const createResolver = createGhostProductionCallbacks<{
  resolveGhostWebviewAttach: typeof resolveGhostWebviewAttach;
}>({ functions: ['resolveGhostWebviewAttach'] });

function fixture() {
  let ghost: InstalledGhost | undefined = {
    manifest, instanceKey: instanceId, namespace: 'acme', dir: '/plugins/_ns/acme/notes', enabled: true,
    approval: { state: 'approved', revision: 'receipt-a' },
  };
  const session = vi.spyOn(sessionState, 'getActiveAppSession').mockReturnValue(cloud);
  const ensureGhostProtocolRegistered = vi.fn();
  const findGhostForInstanceId = vi.fn((id: string) => id === instanceId ? ghost : undefined);
  const libraryRestartRequiredReason = vi.fn<() => string | null>(() => null);
  const local = vi.fn(createResolver({
    getActiveAppSession: session,
    findGhostForInstanceId,
    libraryRestartRequiredReason,
    resolveGhostWebviewPartitionClaim,
    ownerScopedGhostPartitionForInstalledGhost,
    ghostWebviewEntryPaths,
    pluginSurfaceEntryPaths,
    ensureGhostProtocolRegistered,
    GHOST_SCHEME,
  }).resolveGhostWebviewAttach);

  return {
    ghost, local, remote: vi.fn<typeof resolveRemoteSettingsAttach>(() => null),
    partition: ownerScopedGhostPartitionForInstalledGhost(ghost, cloud),
    findGhostForInstanceId, ensureGhostProtocolRegistered, libraryRestartRequiredReason, session,
    update: (patch: Partial<InstalledGhost>) => {
      if (!ghost) throw new Error('Missing fixture plugin');
      ghost = { ...ghost, ...patch };
    },
  };
}

afterEach(() => vi.restoreAllMocks());

it.each([
  ['mainView', 'main.html', 'panel.html'],
  ['panel', 'panel.html', 'task.html'],
  ['taskView', 'task.html', 'settings.html'],
  ['settingsLocal', 'settings.html', 'main.html'],
] as const)('admits the manifest entry for %s and rejects a different declared entry', (surfaceKind, page, wrongPage) => {
  const f = fixture();
  const request = { surfaceKind, instanceId, src: origin + '/' + page };
  expect(resolvePluginSurfacePolicy({ ...request, src: origin + '/' + wrongPage }, f)).toBeNull();
  expect(f.ensureGhostProtocolRegistered).not.toHaveBeenCalled();
  const admitted = resolvePluginSurfacePolicy(request, f);
  expect(admitted).toMatchObject({
    ...request, id: 'notes', partition: f.partition, owner: { mode: 'cloud', dataOwnerId: 'owner-a' },
    webPreferences: {
      partition: f.partition, preload: expect.stringMatching(/[/\\]ghostPagePreload\.js$/),
      sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false, webSecurity: true,
    },
  });
  expect(f.ensureGhostProtocolRegistered).toHaveBeenCalledExactlyOnceWith(f.ghost, cloud);
  expect(admitted?.surfaceKind === surfaceKind && admitted.isCurrent()).toBe(true);
  expect(f.remote).not.toHaveBeenCalled();
});

it('retains the legacy entry union and strips the slot token before resolving or rewriting the partition', () => {
  const f = fixture();
  const cleanUrl = origin + '/task.html?session=task-a';
  const params = { partition: partitionClaim, src: appendGhostPanelSlotToken(cleanUrl, 'lease-a') };
  const preferences = { preload: 'ghostPreload.js', partition: partitionClaim };
  const request = { surfaceKind: 'panel', instanceId, src: params.src } as const;

  expect(resolvePluginSurfacePolicy(request, f)).toBeNull();
  expect(f.local).toHaveBeenCalledExactlyOnceWith(partitionClaim, cleanUrl, { surfaceKind: 'panel' });
  expect(f.ensureGhostProtocolRegistered).not.toHaveBeenCalled();
  f.local.mockClear();

  expect(extractGhostPanelSlotAttachMeta(params)).toEqual({ scope: 'task:task-a', slotToken: 'lease-a' });
  const receipt = authorizeGhostWebviewAttach(preferences, params, f.local);
  expect(receipt?.instanceId).toBe(instanceId);
  expect(f.local).toHaveBeenCalledExactlyOnceWith(partitionClaim, cleanUrl);
  expect(params).toEqual({ partition: f.partition, src: cleanUrl });
  expect(preferences).toMatchObject({
    partition: f.partition, preload: expect.stringMatching(/[/\\]ghostPagePreload\.js$/),
  });

  const strict = resolvePluginSurfacePolicy({ ...request, surfaceKind: 'taskView' }, f);
  expect(strict).toMatchObject({ src: cleanUrl, scope: 'task:task-a', slotToken: 'lease-a', partition: f.partition });
});

it('rejects bad identity, blocked installation, wrong origin, and resolver errors without mutating hardening inputs', () => {
  const f = fixture();
  const src = origin + '/main.html';
  const params = { partition: 'foreign-partition', src, allowpopups: 'true' };
  const preferences = { preload: 'unchanged.js' };
  expect(authorizeGhostWebviewAttach(preferences, params, f.local)).toBeNull();
  expect(f.findGhostForInstanceId).not.toHaveBeenCalled();

  params.partition = partitionClaim;
  f.libraryRestartRequiredReason.mockReturnValueOnce('restart required');
  expect(authorizeGhostWebviewAttach(preferences, params, f.local)).toBeNull();
  expect(f.libraryRestartRequiredReason).toHaveBeenCalledWith(instanceId);

  const request = { surfaceKind: 'mainView', instanceId, src } as const;
  expect(resolvePluginSurfacePolicy({ ...request, src: 'cindy-ghost://another/main.html' }, f)).toBeNull();
  expect(resolvePluginSurfacePolicy({ ...request, src: 'https://notes/main.html' }, f)).toBeNull();
  f.local.mockImplementationOnce(() => { throw new Error('registration failed'); });
  expect(authorizeGhostWebviewAttach(preferences, params, f.local)).toBeNull();
  expect(f.ensureGhostProtocolRegistered).not.toHaveBeenCalled();
  expect(preferences).toEqual({ preload: 'unchanged.js' });
  expect(params).toEqual({ partition: partitionClaim, src, allowpopups: 'true' });
});

it.each([
  ['same-account generation', (f: ReturnType<typeof fixture>) => f.session.mockReturnValue({ ...cloud, generation: 2 })],
  ['directory', (f: ReturnType<typeof fixture>) => f.update({ dir: '/plugins/replaced' })],
  ['version', (f: ReturnType<typeof fixture>) => f.update({ manifest: { ...manifest, version: '2.0.0' } })],
  ['approval', (f: ReturnType<typeof fixture>) => f.update({ approval: { state: 'approved', revision: 'receipt-b' } })],
  ['entry', (f: ReturnType<typeof fixture>) => f.update({ manifest: { ...manifest, mainView: { html: 'new.html' } } })],
] as const)('invalidates the strict attachment before use when %s changes', (_label, change) => {
  const f = fixture();
  const policy = resolvePluginSurfacePolicy({ surfaceKind: 'mainView', instanceId, src: origin + '/main.html' }, f);
  if (policy?.surfaceKind !== 'mainView') throw new Error('Expected local policy');
  expect(policy.isCurrent()).toBe(true);
  change(f);
  f.local.mockClear();
  expect(policy.isCurrent()).toBe(false);
  if (_label === 'same-account generation') expect(f.local).not.toHaveBeenCalled();
});

it('admits the exact remote settings document without borrowing local authorization or preload', () => {
  const f = fixture();
  const host = { id: 1 } as WebContents;
  const partition = 'remote-plugin-settings:opened';
  const src = origin + '/remote.html';
  const current = vi.fn();
  const attach = vi.fn(() => true);
  const view = { partition, current, attach } as unknown as NonNullable<ReturnType<typeof resolveRemoteSettingsAttach>>;
  f.remote.mockImplementation((sender, claim, entry) => sender === host && claim === partition && entry === src ? view : null);
  const request = { surfaceKind: 'settingsRemote', src, partition, host } as const;
  expect(resolvePluginSurfacePolicy({ ...request, src: origin + '/settings.html' }, f)).toBeNull();
  expect(resolvePluginSurfacePolicy({ ...request, host: { id: 2 } as WebContents }, f)).toBeNull();
  const policy = resolvePluginSurfacePolicy(request, f);
  if (policy?.surfaceKind !== 'settingsRemote') throw new Error('Expected remote policy');
  expect(policy).toMatchObject({
    surfaceKind: 'settingsRemote', src, partition,
    webPreferences: { partition, sandbox: true, contextIsolation: true, experimentalFeatures: false, navigateOnDragDrop: false },
  });
  expect(policy.webPreferences).not.toHaveProperty('preload');
  expect(f.local).not.toHaveBeenCalled();
  const close = vi.fn();
  const guest = { close } as unknown as WebContents;
  expect(policy.attach(guest)).toBe(true);
  expect(current).toHaveBeenCalledBefore(attach);
  expect(attach).toHaveBeenCalledExactlyOnceWith(guest);

  attach.mockClear();
  current.mockImplementation(() => { throw new Error('Disconnected'); });
  expect(policy.attach(guest)).toBe(false);
  expect(close).toHaveBeenCalledOnce();
  expect(attach).not.toHaveBeenCalled();
});

it('revokes the strict main view when its multiple mode changes', () => {
  const f = fixture();
  f.update({ manifest: { ...manifest, mainView: { html: 'main.html', multiple: true } } });
  const policy = resolvePluginSurfacePolicy({
    surfaceKind: 'mainView', instanceId, src: origin + '/main.html',
  }, f);
  expect(policy?.isCurrent()).toBe(true);
  f.update({ manifest });
  expect(policy?.isCurrent()).toBe(false);
});
