import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { ghostExternalLinkUrls, ghostInstallApprovalToken } from '../../../shared/ghost.js';
import { hasPluginTaskApproval } from '../taskCapability.js';
import { findInstalledGhostByInstanceId, installedGhostStoragePart, resolveInstalledGhost } from '../../../shared/pluginIdentity.js';
import { PluginDownloadSlot } from '../downloadSlot.js';
import { GhostExternalLinkGate } from '../previewGate.js';
import {
  isAllowedGhostInAppDeepLinkRoute,
  isAllowedGhostInAppDeepLinkType,
  runGhostExternalLinkNavigation,
  runGhostInAppLinkNavigation,
} from '../ghostExternalLinkNavigation.js';

const productionAssembly = createGhostProductionCallbacks<{
  pluginDownloads: PluginDownloadSlot;
  isAllowedGhostInAppDeepLinkUrl: (url: string) => boolean;
  handleGhostExternalLinkNavigation: (...args: unknown[]) => void;
  handleGhostInAppLinkNavigation: (...args: unknown[]) => void;
}>({
  functions: [
    'findAvailableGhost',
    'findGhostForInstanceId',
    'isAllowedGhostInAppDeepLinkUrl',
    'getGhostExternalLinkGate',
    'handleGhostInAppLinkNavigation',
    'handleGhostExternalLinkNavigation',
  ],
  variables: ['pluginDownloads'],
  initialize: 'let externalLinkGateSingleton = null;',
});

function installed(namespace?: string | null, inPlace = false): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 2, id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js',
      node: { entry: 'node.js' }, network: {
        hosts: ['example.invalid'], secrets: [{ key: 'account', label: 'Account', url: 'https://example.invalid/control' }],
      },
    },
    dir: namespace && !inPlace ? '/plugins/_ns/' + namespace + '/helper' : '/plugins/helper',
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    ...(namespace === undefined ? { namespaceState: 'pending' } : { namespace }),
  } as InstalledGhost;
}

describe('production plugin instance assembly', () => {
  it.each([false, true])('retries source archival when task storage becomes ready (failure: %s)', async (fails) => {
    const retry = vi.fn(async () => { if (fails) throw new Error('storage unavailable'); });
    const warn = vi.fn();
    const assembly = createGhostProductionCallbacks<{
      setPluginTaskRelocator: (handler: ((from: string, to: string) => Promise<void>) | null) => void;
    }>({
      functions: ['setPluginTaskRelocator'], initialize: 'let pluginTaskRelocator = null;',
    })({ managerSingleton: { retryInterruptedMutationsAfterDbReady: retry }, log: { warn } });
    assembly.setPluginTaskRelocator(null);
    expect(retry).not.toHaveBeenCalled();
    assembly.setPluginTaskRelocator(async () => {});
    await vi.waitFor(() => expect(retry).toHaveBeenCalledOnce());
    if (fails) await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
    else expect(warn).not.toHaveBeenCalled();
  });

  it('resolves task authorization and approval revisions by physical instance', () => {
    const root = { ...installed(null), dir: '/plugins/_ns/_root/helper', taskCapabilityApproved: true as const };
    const organization = installed('acme');
    for (const ghost of [root, organization]) ghost.manifest.agent = { tasks: true };
    const assembly = createGhostProductionCallbacks<{
      isPluginTaskAuthorized: (id: string) => boolean;
      pluginTaskAuthorizationRevision: (id: string) => string | null;
      getPluginTaskInstallRevision: (id: string) => string | null;
    }>({
      functions: ['findAvailableGhost', 'findGhostForInstanceId', 'isPluginTaskAuthorized', 'pluginTaskAuthorizationRevision', 'getPluginTaskInstallRevision'],
    })({
      availableGhosts: () => [root, organization], resolveInstalledGhost, findInstalledGhostByInstanceId,
      hasPluginTaskApproval, ghostInstallApprovalToken,
    });
    const rootId = installedGhostStoragePart(root);
    const orgId = installedGhostStoragePart(organization);
    expect(assembly.isPluginTaskAuthorized(rootId)).toBe(true);
    expect(assembly.isPluginTaskAuthorized(orgId)).toBe(false);
    expect(assembly.pluginTaskAuthorizationRevision(rootId)).toBe(root.approval.state === 'approved' ? root.approval.revision : null);
    expect(assembly.pluginTaskAuthorizationRevision(orgId)).toBe(organization.approval.state === 'approved' ? organization.approval.revision : null);
    expect(assembly.getPluginTaskInstallRevision(rootId)).toBe(ghostInstallApprovalToken(root.approval));
    expect(assembly.getPluginTaskInstallRevision(orgId)).toBeNull();
  });

  it.each(['S1', 'S2-off', 'S2-on', 'S2-coexist'])(
    'downloads and external navigation keep the selected instance in %s', async (stage) => {
      const selected = stage === 'S1' ? installed()
        : stage === 'S2-off' ? installed('acme', true) : installed('acme');
      const other = { ...installed(null), enabled: false };
      const ghosts = stage === 'S2-coexist' ? [other, selected] : [selected];
      const tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-instance-assembly-'));
      const send = vi.fn();
      const openExternal = vi.fn(async () => {});
      const showMessageBox = vi.fn(async () => ({ response: 0 }));
      const host = { isDestroyed: () => false };
      const guest = { isDestroyed: () => false, isFocused: () => true, hostWebContents: host };
      const download = vi.fn(async (options) => {
        await fs.promises.writeFile(options.targetPath, 'ok');
        return { path: options.targetPath, size: 2, sha256: options.sha256, fromCache: false, durationMs: 1, resumedFromBytes: 0 };
      });
      const parseDeepLink = vi.fn(() => null);
      const assembly = productionAssembly({
        availableGhosts: () => ghosts, resolveInstalledGhost, findInstalledGhostByInstanceId,
        PluginDownloadSlot, GhostExternalLinkGate, ghostExternalLinkUrls,
        isAllowedGhostInAppDeepLinkRoute, isAllowedGhostInAppDeepLinkType,
        runGhostExternalLinkNavigation, runGhostInAppLinkNavigation,
        parseDeepLink,
        handleIncomingDeepLink: vi.fn(),
        resolvePublicOrLocalPluginShareDeepLink: vi.fn(async () => null),
        captureDataOwnerBroadcastScope: () => ({ mode: 'local', dataOwnerId: 'owner', generation: 1 }),
        ownerScopedUserDataPath: (...parts: string[]) => path.join(tmp, ...parts),
        activeOwnerScopeKey: () => 'owner', getActiveAppSession: () => ({ dataOwnerId: 'owner' }),
        anonymousDownloadRoots: new Map(), sendToGhostLogic: send, createDownloader: () => download,
        guardedOutboundFetch: vi.fn(async () => { throw new Error('Unexpected direct download fetch'); }),
        BrowserWindow: { fromWebContents: () => ({ isDestroyed: () => false }) }, confirmInWindow: showMessageBox,
        shell: { openExternal }, t: (key: string) => key,
        log: { debug: vi.fn(), warn: vi.fn() },
      });
      const instanceId = installedGhostStoragePart(selected);
      try {
        expect(await assembly.pluginDownloads.handle(instanceId, {
          kind: 'start', id: 'artifact', url: 'https://example.invalid/file', bytes: 2,
          sha256: createHash('sha256').update('ok').digest('hex'),
        })).toMatchObject({ ok: true });
        expect(download).toHaveBeenCalledTimes(1);
        expect(send.mock.calls.every(([id]) => id === instanceId)).toBe(true);
        assembly.handleGhostExternalLinkNavigation('helper', 'https://example.invalid/control', host, guest, () => true, instanceId);
        await vi.waitFor(() => expect(openExternal).toHaveBeenCalledWith('https://example.invalid/control'));
        expect(showMessageBox).not.toHaveBeenCalled();
        expect(assembly.isAllowedGhostInAppDeepLinkUrl('cindy://provider/import?data=abc')).toBe(false);
        expect(parseDeepLink).not.toHaveBeenCalled();
        selected.enabled = false;
        expect(await assembly.pluginDownloads.handle(instanceId, {
          kind: 'start', id: 'denied', url: 'https://example.invalid/file', bytes: 2,
          sha256: 'a'.repeat(64),
        })).toMatchObject({ ok: false });
        expect(download).toHaveBeenCalledTimes(1);
      } finally {
        await assembly.pluginDownloads.stopAndWait();
        await fs.promises.rm(tmp, { recursive: true, force: true });
      }
    },
  );
});
