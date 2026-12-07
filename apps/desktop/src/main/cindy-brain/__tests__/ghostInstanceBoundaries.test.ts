import { describe, expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';
import { GhostCardActionDispatcher } from '../cardActionDispatch.js';
import { GhostPreviewGate } from '../previewGate.js';
import { prepareMailAttachmentUpload } from '../mailAttachmentUpload.js';
import { ghostInstallApprovalToken, ghostWebviewEntryPaths, type InstalledGhost } from '../../../shared/ghost.js';
import { findInstalledGhostByInstanceId, installedGhostLogicalIdentity, installedGhostPhysicalKeys, installedGhostStoragePart,
  parsePluginStoragePart, pluginStoragePart, resolveInstalledGhost } from '../../../shared/pluginIdentity.js';
import { ownerScopedGhostPartitionForInstalledGhost, resolveGhostWebviewPartitionClaim } from '../ghostWebviewPartition.js';

const load = createGhostProductionCallbacks<{
  resolveGhostWebviewAttach: (claim: string, src: string) => { ghost: InstalledGhost } | null;
  getGhostCardActionDispatcher: () => GhostCardActionDispatcher;
  resolveMobilePluginMedia: (id: string, url: string, current: () => boolean) => Promise<unknown>;
  setGhostEnabledForUser: (id: string, enabled: boolean, expectedInstalledApproval?: string) => Promise<{ ok: true }>;
}>({ functions: ['findGhostForInstanceId', 'findGhostForPhysicalStoragePart', 'resolveGhostWebviewAttach',
  'getGhostCardActionDispatcher', 'resolveMobilePluginMedia', 'setGhostEnabledForUser'],
  initialize: 'let cardActionDispatcherSingleton = null;' });

const loadUsageBinding = createGhostProductionCallbacks<{
  bindPluginUsage: (ghost: InstalledGhost, previousRevision?: string, force?: boolean) => Promise<void>;
}>({ functions: ['bindPluginUsage'] });

function harness() {
  const root: InstalledGhost = { manifest: { schemaVersion: 3, id: 'helper', name: 'Root', version: '1.0.0',
    kind: 'chip', entry: 'main.js', panel: { html: 'panel.html' }, settingsHtml: 'settings.html', card: {} },
    namespace: null, dir: '/ghosts/_ns/_root/helper', enabled: true,
    approval: { state: 'approved', revision: 'root' } };
  const organization: InstalledGhost = { ...root, namespace: 'acme', dir: '/ghosts/helper',
    manifest: { ...root.manifest, name: 'Organization' }, approval: { state: 'approved', revision: 'org' } };
  const ghosts = [organization, root];
  let storedId = 'helper';
  const send = vi.fn(() => true);
  const recordAcceptedPluginUsage = vi.fn();
  const reportOperation = vi.fn();
  let receiptEnabled = true;
  const setEnabled = vi.fn(async (_id: string, enabled: boolean, _approval: string, guard: () => void, committed: () => Promise<void>) => {
    guard();
    organization.enabled = enabled;
    receiptEnabled = enabled;
    if (!enabled) await committed();
    return { ok: true };
  });
  const stop = vi.fn();
  const cancelModelPicker = vi.fn();
  const ghostCanRead = vi.fn(async () => true);
  const preview = new GhostPreviewGate({ ghostCanRead,
    getBlobInfo: async () => ({ mimeType: 'image/png', ext: '.png' }),
    blobUrl: (hash, ext) => 'cindy-media://blobs/' + hash + ext });
  const api = load({ availableGhosts: () => ghosts, findInstalledGhostByInstanceId, resolveInstalledGhost,
    installedGhostPhysicalKeys,
    modelPickerSingleton: { cancel: cancelModelPicker },
    requireGhostAvailableForActiveSession: vi.fn(), getGhostManager: () => ({
      setEnabled, readApprovedInstallReceipt: () => ({ enabled: receiptEnabled }),
      findInstalledInstance: (key: string) => ghosts.find((ghost) => installedGhostStoragePart(ghost) === key) }),
    beginGhostMutation: () => vi.fn(), captureGhostMutationOwner: vi.fn(),
    pluginDeviceSync: { beginMutation: vi.fn(() => vi.fn()) },
    getGhostNodeRuntimeBroker: () => ({ stop }), getGhostSubscriptionGateway: () => ({ dropGhost: vi.fn() }),
    getGhostErrandSlot: () => ({ clearGhost: vi.fn() }),
    getGhostLibrarySlot: () => ({ disposeGhost: vi.fn() }),
    suspendGhostUnreadProjection: vi.fn(), refreshMivoLibraryExtraDirGrant: async () => {},
    broadcastGhostsChanged: vi.fn(),
    captureManagedPluginOperation: () => reportOperation,
    throwIpcError: (code: string) => { throw new Error(code); },
    installedGhostLogicalIdentity, installedGhostStoragePart, pluginStoragePart, parsePluginStoragePart,
    resolveGhostWebviewPartitionClaim, ownerScopedGhostPartitionForInstalledGhost, ghostWebviewEntryPaths,
    getActiveAppSession: () => ({ mode: 'cloud', dataOwnerId: 'owner', generation: 1 }),
    GHOST_SCHEME: 'cindy-ghost', ensureGhostProtocolRegistered: vi.fn(), GhostCardActionDispatcher,
    getGhostCardService: () => ({ callInfoOf: () => null, reopenForAction: vi.fn() }),
    getGhostCard: async () => ({ ghostId: storedId, sessionId: 'old-user-task' }),
    getGhostRuntime: () => ({ stateOf: () => 'running', spawn: vi.fn(async () => ({ ok: true })), stop }),
    sendToGhostLogic: send, getGhostAgentSlot: () => ({ issueUserActionToken: () => null, clearGhost: vi.fn() }),
    recordAcceptedPluginUsage,
    getGhostSessionActivityTracker: () => ({ begin: vi.fn() }), ghostOwnerScope: undefined,
    ghostInstallApprovalToken, log: { info: vi.fn(), warn: vi.fn() },
    getGhostPreviewGate: () => preview, prepareMailAttachmentUpload, isPluginModelRouteAvailableNow: async () => false,
  });
  return { ...api, root, organization, ghosts, send, setEnabled, stop, cancelModelPicker, ghostCanRead,
    reportOperation, recordAcceptedPluginUsage, setStoredId: (id: string) => { storedId = id; } };
}

describe('production plugin instance boundaries', () => {
  // The disable callback now cancels pending model picks. Inject that dependency
  // and verify it uses the same physical installation gate as stopping runtime
  // (plugin-security §3/§5). Existing tests previously omitted the picker fixture.
  it('rejects a confirmed close after source replacement before stopping any runtime', async () => {
    const fixture = harness();
    const confirmedApproval = ghostInstallApprovalToken(fixture.organization.approval);
    fixture.organization.approval = { state: 'approved', revision: 'replacement' };
    await expect(fixture.setGhostEnabledForUser('helper', false, confirmedApproval)).rejects.toThrow('NOT_FOUND');
    expect(fixture.setEnabled).not.toHaveBeenCalled();
    expect(fixture.stop).not.toHaveBeenCalled();
    expect(fixture.cancelModelPicker).not.toHaveBeenCalled();
    const currentApproval = ghostInstallApprovalToken(fixture.organization.approval);
    await fixture.setGhostEnabledForUser('helper', false, currentApproval);
    expect(fixture.setEnabled).toHaveBeenCalledExactlyOnceWith('helper', false, currentApproval, expect.any(Function), expect.any(Function));
    expect(fixture.cancelModelPicker).toHaveBeenCalledExactlyOnceWith(installedGhostStoragePart(fixture.organization));
  });
  it('does not disable a logical twin after the original physical target disappears', async () => {
    const fixture = harness();
    await fixture.setGhostEnabledForUser('helper', false);
    expect(fixture.setEnabled).toHaveBeenCalledWith('helper', false, ghostInstallApprovalToken(fixture.organization.approval), expect.any(Function), expect.any(Function));
    expect(fixture.cancelModelPicker).toHaveBeenCalledExactlyOnceWith(installedGhostStoragePart(fixture.organization));
    fixture.setEnabled.mockClear();
    fixture.stop.mockClear();
    fixture.cancelModelPicker.mockClear();
    fixture.ghosts.splice(0, 1);
    await expect(fixture.setGhostEnabledForUser('helper', false)).rejects.toThrow('NOT_FOUND');
    expect(fixture.setEnabled).not.toHaveBeenCalled();
    expect(fixture.stop).not.toHaveBeenCalled();
    expect(fixture.cancelModelPicker).not.toHaveBeenCalled();
  });
  it('records the durable true-to-false transition once across repeated disables', async () => {
    const fixture = harness();
    await fixture.setGhostEnabledForUser('helper', false);
    await fixture.setGhostEnabledForUser('helper', false);
    expect(fixture.reportOperation).toHaveBeenCalledExactlyOnceWith({ kind: 'disable' });
  });
  it.each(['root', 'in-place', 'organization'])('opens Mobile media with the protocol host and %s physical authority', async (layout) => {
    const fixture = harness();
    const ghost = layout === 'root' ? fixture.root : fixture.organization;
    if (layout === 'organization') ghost.dir = '/ghosts/_ns/acme/helper';
    const id = installedGhostStoragePart(ghost), hash = 'a'.repeat(64);
    await expect(fixture.resolveMobilePluginMedia(id, 'cindy-ghost://helper/preview/' + hash + '.jpg', () => true))
      .resolves.toEqual({ path: '/media/' + hash + '.png', mediaKind: 'image' });
    expect(fixture.ghostCanRead).toHaveBeenCalledWith(hash, id);
    await expect(fixture.resolveMobilePluginMedia(id, 'cindy-ghost://other/preview/' + hash + '.png', () => true))
      .resolves.toBeNull();
    fixture.ghosts.splice(fixture.ghosts.indexOf(ghost), 1);
    await expect(fixture.resolveMobilePluginMedia(id, 'cindy-ghost://helper/preview/' + hash + '.png', () => true))
      .resolves.toBeNull();
  });
  it.each(['panel.html', 'settings.html'])('attaches the logical root %s beside an in-place enterprise twin', (entry) => {
    const fixture = harness();
    expect(fixture.resolveGhostWebviewAttach('cindy-ghost-_root__helper', 'cindy-ghost://helper/' + entry)?.ghost).toBe(fixture.root);
    expect(fixture.resolveGhostWebviewAttach('cindy-ghost-helper', 'cindy-ghost://helper/' + entry)?.ghost)
      .toBe(fixture.organization);
    expect(fixture.resolveGhostWebviewAttach('cindy-ghost-helper', 'cindy-ghost://helper/undeclared.html')).toBeNull();
  });

  // D2: usage follows the original physical card owner on successful delivery only.
  it('never redirects a persisted physical card owner to a logical root after uninstall', async () => {
    const fixture = harness(), dispatcher = fixture.getGhostCardActionDispatcher();
    await expect(dispatcher.dispatch('old-card', 'continue', 'private input')).resolves.toEqual({ ok: true });
    expect(fixture.send).toHaveBeenLastCalledWith('helper', expect.objectContaining({ prompt: 'private input' }));
    expect(fixture.recordAcceptedPluginUsage).toHaveBeenCalledExactlyOnceWith('helper', 'card-action', 'user', 'old-user-task');
    fixture.send.mockClear();
    fixture.ghosts.splice(0, 1);
    await expect(dispatcher.dispatch('old-card', 'continue', 'private input')).resolves.toEqual({ ok: false, reason: 'ghost-unavailable' });
    expect(fixture.send).not.toHaveBeenCalled();
    expect(fixture.recordAcceptedPluginUsage).toHaveBeenCalledTimes(1);
    fixture.setStoredId('_root__helper');
    await expect(dispatcher.dispatch('root-card', 'continue')).resolves.toEqual({ ok: true });
    expect(fixture.send).toHaveBeenLastCalledWith('_root__helper', expect.any(Object));
    expect(fixture.recordAcceptedPluginUsage).toHaveBeenNthCalledWith(2, '_root__helper', 'card-action', 'user', 'old-user-task');
  });
});

describe('usage binding instance revalidation', () => {
  // Unit regression: a market refresh used to rescan every plugin once per
  // binding. Read the committed target inside the lock and retain fallback for
  // missing registry entries, without binding a same-name replacement instance.
  it('skips rebinding when the installed revision already has a usage handle', async () => {
    const { organization } = harness();
    const bind = vi.fn(async () => {});
    const captureBound = vi.fn(() => ({ subjectId: 'subject-1' }));
    const list = vi.fn();
    const findInstalledInstance = vi.fn();
    const withGhostInstallLock = vi.fn(async () => {});
    const api = loadUsageBinding({
      activeOwnerScopeKey: () => 'owner-a',
      currentPluginUsageService: () => ({ bind, captureBound }),
      isAppSessionBoundaryPending: () => false,
      getGhostManager: () => ({ list, findInstalledInstance }),
      findInstalledGhostByInstanceId,
      readPluginUsageIdentity: (ghost: InstalledGhost) => ghost.approval,
      withGhostInstallLock,
      log: { warn: vi.fn() },
    });
    await api.bindPluginUsage(organization);
    const approvedRevision = organization.approval.state === 'approved' ? organization.approval.revision : '';
    expect(captureBound).toHaveBeenCalledWith(installedGhostStoragePart(organization), approvedRevision);
    expect(withGhostInstallLock).not.toHaveBeenCalled();
    expect(bind).not.toHaveBeenCalled();
  });

  it('force-rebinds when source backfill changes the reporting identity', async () => {
    const { organization } = harness();
    const bind = vi.fn(async () => {});
    const captureBound = vi.fn(() => ({ subjectId: 'subject-1' }));
    const api = loadUsageBinding({
      activeOwnerScopeKey: () => 'owner-a',
      currentPluginUsageService: () => ({ bind, captureBound }),
      isAppSessionBoundaryPending: () => false,
      getGhostManager: () => ({ list: vi.fn(() => [organization]), findInstalledInstance: vi.fn(() => organization) }),
      findInstalledGhostByInstanceId,
      readPluginUsageIdentity: (ghost: InstalledGhost) => ghost.approval,
      withGhostInstallLock: async (_id: string, callback: () => Promise<void>) => { await callback(); },
      log: { warn: vi.fn() },
    });
    await api.bindPluginUsage(organization, undefined, true);
    expect(bind).toHaveBeenCalledOnce();
  });

  it('rebinds with previousRevision even when a usage handle already exists', async () => {
    const { organization } = harness();
    const bind = vi.fn(async () => {});
    const captureBound = vi.fn(() => ({ subjectId: 'subject-1' }));
    const api = loadUsageBinding({
      activeOwnerScopeKey: () => 'owner-a',
      currentPluginUsageService: () => ({ bind, captureBound }),
      isAppSessionBoundaryPending: () => false,
      getGhostManager: () => ({ list: vi.fn(() => [organization]), findInstalledInstance: vi.fn(() => organization) }),
      findInstalledGhostByInstanceId,
      readPluginUsageIdentity: (ghost: InstalledGhost) => ghost.approval,
      withGhostInstallLock: async (_id: string, callback: () => Promise<void>) => { await callback(); },
      log: { warn: vi.fn() },
    });
    await api.bindPluginUsage(organization, 'previous-revision');
    expect(bind).toHaveBeenCalledOnce();
  });

  it.each(['indexed', 'fallback', 'removed', 'owner-changed'] as const)(
    'revalidates the committed installation with %s state', async (state) => {
      const { organization, root } = harness();
      const committed: InstalledGhost = {
        ...organization, approval: { state: 'approved', revision: 'committed' },
      };
      let locked = false;
      let scope = 'owner-a';
      const list = vi.fn(() => state === 'removed' ? [root] : [committed, root]);
      const findInstalledInstance = vi.fn((key: string) => {
        expect(locked).toBe(true);
        expect(key).toBe(installedGhostStoragePart(organization));
        return state === 'indexed' ? committed : undefined;
      });
      const bind = vi.fn(async () => {});
      const api = loadUsageBinding({
        activeOwnerScopeKey: () => scope,
        currentPluginUsageService: () => ({ bind }),
        isAppSessionBoundaryPending: () => false,
        getGhostManager: () => ({ list, findInstalledInstance }),
        findInstalledGhostByInstanceId,
        readPluginUsageIdentity: (ghost: InstalledGhost) => ghost.approval,
        withGhostInstallLock: async (_id: string, callback: () => Promise<void>) => {
          locked = true;
          if (state === 'owner-changed') scope = 'owner-b';
          await callback();
        },
        log: { warn: vi.fn() },
      });
      await api.bindPluginUsage(organization);
      if (state === 'removed' || state === 'owner-changed') {
        expect(bind).not.toHaveBeenCalled();
      } else {
        expect(bind).toHaveBeenCalledExactlyOnceWith(committed.approval, undefined);
      }
      expect(list).toHaveBeenCalledTimes(state === 'indexed' || state === 'owner-changed' ? 0 : 1);
    },
  );
});
