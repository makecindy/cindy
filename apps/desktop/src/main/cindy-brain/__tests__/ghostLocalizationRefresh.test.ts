import { describe, expect, it, vi } from 'vitest';
import { PLUGIN_COLLECTION, REMOTE_RESOURCE_CHANGED_CHANNEL } from '@cindy/device-link';

import { refreshGhostLocalizationIfChanged } from '../ghostLocalizationRefresh';
import { withoutReconnectSuggestions } from '../ghostOauthReconnectHints.js';
import { PluginRetirement } from '../pluginRetirement.js';
import { GhostTaskEventIndex } from '../taskEventIndex.js';
import { hasPluginHostToolGroupApproval } from '../taskCapability.js';
import {
  ghostAppContextLanguages,
  ghostAppContextOrganization,
  ghostAppContextSessionUser,
  ghostInstallApprovalToken,
  type GhostAppContextOrganization,
  type InstalledGhost,
} from '../../../shared/ghost.js';
import { findInstalledGhostByInstanceId } from '../../../shared/pluginIdentity.js';
import { GHOST_UI_PROMPTS_CHANGED } from '../pluginUiPreferences.js';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture.js';

const GHOSTS = ['plugin-a', 'plugin-b'];

const refreshCallbacks = createGhostProductionCallbacks<{
  refreshGhostLocalization(locale: string): void;
  broadcastGhostsChanged(ghosts: InstalledGhost[]): void;
  republishGhostRoster(options: { projectionOnly: true }): void;
  ghostListReply(event: unknown, result: { ghosts: InstalledGhost[] }): { ghosts: InstalledGhost[] };
  setGhostWorkdirDisabledAndNotify(dir: string, id: string, disabled: boolean): string[];
}>({ functions: ['refreshGhostLocalization', 'broadcastGhostsChanged', 'withGhostRestartState', 'republishGhostRoster', 'ghostListReply', 'setGhostWorkdirDisabledAndNotify'] });

function routing(activeComputer = true, extra: Record<string, unknown> = {}) {
  const ghosts: InstalledGhost[] = [{ dir: '/fixture/plugin-a',
    manifest: { schemaVersion: 3, id: 'plugin-a', name: 'Plugin A', version: '1.0.0', kind: 'chip', entry: 'main.js',
      agent: { hostTools: ['computer'] } }, enabled: true, approval: { state: 'approved', revision: 'fixture' } }];
  const taskEventIndex = new GhostTaskEventIndex();
  const installation = {
    apps: vi.fn(), manifest: vi.fn(), unread: vi.fn(), browser: vi.fn(), computer: vi.fn(), skills: vi.fn(), index: vi.fn(),
    taskEvents: vi.spyOn(taskEventIndex, 'replace'),
  };
  const push = vi.fn(), remote = vi.fn(), setupChanged = vi.fn(), contextChanged = vi.fn(), harnesses = vi.fn();
  const list = vi.fn(() => ghosts);
  const manager = { list, invalidateNotificationCandidates: installation.index };
  let disabled = false;
  const callbacks = refreshCallbacks({
    managerSingleton: manager, getGhostManager: () => manager,
    taskEventIndex, getGhostOwnerPushStamp: () => ({ dataOwnerId: 'owner', ownerGeneration: 1 }),
    currentGhostAppContext: () => ({ context: { region: 'global' } }), getResolvedMainLocale: () => 'en',
    refreshGhostLocalizationIfChanged, sendToGhostLogic: contextChanged,
    refreshPluginApps: installation.apps, getGhostSetupManifestTracker: () => ({ note: installation.manifest }),
    sweepRevokedGhostUnread: installation.unread, getGhostBrowserExtensionSlot: () => ({ reconcile: installation.browser }),
    hasPluginHostTools: () => activeComputer,
    reconcilePluginHostTools: installation.computer, hasPluginHostToolGroupApproval, ghostInstallApprovalToken,
    scheduleGhostSkillReconcile: installation.skills,
    isGhostAvailableForActiveSession: () => true, projectGhostForRenderer: (ghost: InstalledGhost) => ghost,
    findGhostForInstanceId: () => ghosts[0], isGhostBoundaryPending: () => false,
    broadcastGhostWindowPush: push, notifyMobilePluginsChanged: remote, ghostsChangedObserver: null,
    isGhostDisabledForWorkdir: () => disabled,
    setGhostDisabledForWorkdir: (_dir: string, id: string, value: boolean) => { disabled = value; return value ? [id] : []; },
    normalizeWorkdirKey: () => '/project', getGhostSetupChangeBus: () => ({ emit: setupChanged }),
    reconcilePluginHarnesses: harnesses, withoutReconnectSuggestions,
    ...extra,
  });
  return { callbacks, ghosts, installation, push, remote, setupChanged, contextChanged, list, harnesses };
}

it('projects a locale change without installation effects, while real roster changes still reconcile', () => {
  const r = routing();
  r.callbacks.refreshGhostLocalization('zh-CN');
  expect(r.push).toHaveBeenCalledWith('ghosts:changed', { ghosts: r.ghosts, rosterChanged: false });
  expect(r.contextChanged).toHaveBeenCalledOnce();
  expect(r.remote).toHaveBeenCalledOnce();
  const { apps, ...installation } = r.installation;
  expect(apps).toHaveBeenCalledOnce();
  for (const effect of Object.values(installation)) expect(effect).not.toHaveBeenCalled();
  expect(r.harnesses).toHaveBeenCalledOnce();
  r.callbacks.broadcastGhostsChanged(r.ghosts);
  expect(r.push).toHaveBeenLastCalledWith('ghosts:changed', { ghosts: r.ghosts, rosterChanged: true });
  expect(apps).toHaveBeenCalledTimes(2);
  for (const effect of Object.values(installation)) expect(effect).toHaveBeenCalledOnce();
  expect(r.harnesses).toHaveBeenCalledTimes(2);
  expect(installation.computer).toHaveBeenCalledWith(new Map([['plugin-a', 'approved:fixture']]));
});

it('publishes restart status only to trusted windows for the current owner and affected instance', async () => {
  const trusted = { isDestroyed: () => false };
  const guest = { isDestroyed: () => false };
  const send = vi.fn();
  let owner = 'owner';
  const gate = new PluginRetirement({
    log: { warn() {} },
    scopeOwner: () => owner,
    identity: () => ({ owner, revision: 'fixture' }),
    invalidate() {},
    revoke: async () => { throw new Error('exit unknown'); },
  });
  const r = routing(true, {
    pluginRetirement: gate,
    BrowserWindow: { getAllWindows: () => [trusted, guest] },
    isTrustedAppRendererWindow: (window: unknown) => window === trusted,
    sendGhostWindowPush: send,
  });
  const first = r.ghosts[0]!;
  const other = { ...first, manifest: { ...first.manifest, id: 'plugin-b' } };
  r.ghosts.push(other);
  gate.begin(first.manifest.id).release();
  await expect(gate.retire(first.manifest.id)).rejects.toThrow('exit unknown');

  r.callbacks.republishGhostRoster({ projectionOnly: true });
  expect(send).toHaveBeenCalledWith(trusted, 'ghosts:changed', {
    ghosts: [{ ...first, restartRequired: true }, other], rosterChanged: false,
  });
  expect(send).toHaveBeenCalledWith(guest, 'ghosts:changed', { ghosts: [first, other], rosterChanged: false });
  expect(first).not.toHaveProperty('restartRequired');
  expect(r.installation.apps).not.toHaveBeenCalled();

  owner = 'other-owner';
  r.callbacks.republishGhostRoster({ projectionOnly: true });
  expect(r.push).toHaveBeenCalledWith('ghosts:changed', { ghosts: [first, other], rosterChanged: false });
  expect(gate.admit(first.manifest.id)).not.toBeNull();
});

it.each([false, true])('keeps reconnect suggestions out of untrusted windows with a pending restart = %s', restartRequired => {
  const trusted = { isDestroyed: () => false };
  const guest = { isDestroyed: () => false };
  const send = vi.fn();
  const r = routing(true, {
    pluginRetirement: { hasFailed: () => restartRequired },
    BrowserWindow: { getAllWindows: () => [trusted, guest] },
    isTrustedAppRendererWindow: (window: unknown) => window === trusted,
    isTrustedAppRendererEvent: (event: unknown) => event === trusted,
    sendGhostWindowPush: send,
  });
  const plain = r.ghosts[0]!;
  const suggested = { ...plain, oauthReauthorizationSuggested: { sourcePluginName: 'Source' } };
  r.ghosts[0] = suggested;
  const forTrusted = restartRequired ? { ...suggested, restartRequired: true } : suggested;

  r.callbacks.republishGhostRoster({ projectionOnly: true });
  expect(r.push).not.toHaveBeenCalled();
  expect(send.mock.calls).toEqual([
    [trusted, 'ghosts:changed', { ghosts: [forTrusted], rosterChanged: false }],
    [guest, 'ghosts:changed', { ghosts: [plain], rosterChanged: false }],
  ]);
  expect(r.callbacks.ghostListReply(trusted, { ghosts: r.ghosts })).toEqual({ ghosts: [forTrusted] });
  expect(r.callbacks.ghostListReply(guest, { ghosts: r.ghosts })).toEqual({ ghosts: [plain] });
  expect(r.ghosts[0]).toBe(suggested);
});

it('skips computer approval reconciliation when no plugin has a live computer runtime', () => {
  const r = routing(false);
  r.callbacks.broadcastGhostsChanged(r.ghosts);
  expect(r.installation.computer).not.toHaveBeenCalled();
  expect(r.installation.apps).toHaveBeenCalledOnce();
  expect(r.push).toHaveBeenCalledWith('ghosts:changed', { ghosts: r.ghosts, rosterChanged: true });
});

it('publishes only the changed directory policy and retains setup and remote invalidation', () => {
  const r = routing();
  expect(r.callbacks.setGhostWorkdirDisabledAndNotify('/project/', 'plugin-a', true)).toEqual(['plugin-a']);
  expect(r.push).toHaveBeenCalledExactlyOnceWith('ghosts:workdir-prefs-changed', { workdirKey: '/project', disabled: ['plugin-a'] });
  expect(r.setupChanged).toHaveBeenCalledExactlyOnceWith('plugin-a', { source: 'workdir_policy' });
  expect(r.remote).toHaveBeenCalledOnce();
  expect(r.list).not.toHaveBeenCalled();
  for (const effect of Object.values(r.installation)) expect(effect).not.toHaveBeenCalled();
  r.callbacks.setGhostWorkdirDisabledAndNotify('/project', 'plugin-a', true);
  expect(r.push).toHaveBeenCalledOnce();
  expect(r.remote).toHaveBeenCalledOnce();
});

const promptCallbacks = createGhostProductionCallbacks<{
  defer(event: unknown, id: string, version: string): void;
}>({
  callbacks: { defer: ['ipcMain.handle', 'ghosts:defer-ui-prompt'] },
  functions: ['notifyMobilePluginsChanged'],
});

it.each([false, true])('routes deferral invalidation for hostClientMode=%s', hostClientMode => {
  const ghost: InstalledGhost = {
    dir: '/fixture/plugin-a', enabled: true, approval: { state: 'approved', revision: 'fixture' },
    manifest: { schemaVersion: 3, id: 'plugin-a', name: 'Plugin A', version: '1.0.0', kind: 'chip', entry: 'main.js' },
  };
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1 };
  const deferPluginUiPrompt = vi.fn();
  const sendGhostTrustedWindowPush = vi.fn();
  const tapWindowBroadcast = vi.fn();
  const listReadOnly = () => [ghost];
  const callbacks = promptCallbacks({
    hostClientMode, getGhostManager: () => ({ listReadOnly }), findInstalledGhostByInstanceId,
    availableGhostsIn: (_manager: unknown, options: { readOnly: boolean }) => {
      expect(options.readOnly).toBe(true);
      return listReadOnly();
    },
    assertTrustedAppRendererEvent() {}, GHOST_UI_PROMPTS_CHANGED,
    deferPluginUiPrompt, sendGhostTrustedWindowPush,
    mobilePluginPages: null, remotePluginManagement: null, tapWindowBroadcast,
    REMOTE_RESOURCE_CHANGED_CHANNEL, PLUGIN_COLLECTION, getSafeDataOwnerPushStamp: () => owner,
  });
  callbacks.defer({}, 'plugin-a', '1.0.0');
  expect(deferPluginUiPrompt).toHaveBeenCalledExactlyOnceWith('plugin-a', '1.0.0');
  expect(sendGhostTrustedWindowPush).toHaveBeenCalledExactlyOnceWith(GHOST_UI_PROMPTS_CHANGED, {});
  if (hostClientMode) expect(tapWindowBroadcast).not.toHaveBeenCalled();
  else expect(tapWindowBroadcast).toHaveBeenCalledExactlyOnceWith(
    REMOTE_RESOURCE_CHANGED_CHANNEL, { collectionId: PLUGIN_COLLECTION }, owner,
  );
});

const appContextCallbacks = createGhostProductionCallbacks<{
  currentGhostAppContext(): { ok: true; context: Record<string, unknown> };
}>({ functions: ['currentGhostAppContext', 'currentGhostAppContextUser'] });

const ORG_USER = { id: 'membership-org', membershipKind: 'org', orgId: 'org-1', orgSlug: 'acme', orgName: 'Acme' };

function appContextFor(options: {
  user?: Record<string, unknown> | null;
  isAuthenticated?: boolean;
  session?: { mode: string; dataOwnerId: string | null };
  boundaryPending?: boolean;
}) {
  const user = options.user === undefined ? ORG_USER : options.user;
  return appContextCallbacks({
    CURRENT_CINDY_REGION: 'global', getResolvedMainLocale: () => 'en',
    ghostAppContextLanguages, ghostAppContextOrganization, ghostAppContextSessionUser,
    isAppSessionBoundaryPending: () => options.boundaryPending ?? false,
    getAuthState: () => ({ isAuthenticated: options.isAuthenticated ?? true, user }),
    getActiveAppSession: () => options.session ?? { mode: 'cloud', dataOwnerId: 'membership-org' },
  }).currentGhostAppContext();
}

describe('currentGhostAppContext', () => {
  it('exposes only the organization id for the organization identity that owns the running plugins', () => {
    expect(appContextFor({})).toEqual({
      ok: true,
      context: { region: 'global', locale: 'en', uiLocale: 'en', organization: { id: 'org-1' } },
    });
  });

  it.each([
    ['personal identity', { user: { id: 'membership-org', membershipKind: 'personal', orgId: null } }],
    ['signed out', { user: null, isAuthenticated: false, session: { mode: 'signed-out', dataOwnerId: null } }],
    ['stale user after sign-out', { isAuthenticated: false }],
    ['local mode', { session: { mode: 'local', dataOwnerId: 'membership-org' } }],
    ['identity switch in flight', { boundaryPending: true }],
    ['plugins still owned by the previous identity', { session: { mode: 'cloud', dataOwnerId: 'membership-personal' } }],
  ] as const)('omits organization for %s', (_label, options) => {
    expect(appContextFor(options)).toEqual({
      ok: true,
      context: { region: 'global', locale: 'en', uiLocale: 'en' },
    });
  });
});

function setup(organization?: GhostAppContextOrganization) {
  const broadcastChanged = vi.fn();
  const sendContextChanged = vi.fn();
  const refresh = (previousLocale: 'zh-CN' | 'en' | 'zh-TW' | 'ja', currentLocale: 'zh-CN' | 'en' | 'zh-TW' | 'ja') =>
    refreshGhostLocalizationIfChanged({
      region: 'global',
      ...(organization ? { organization } : {}),
      previousLocale,
      currentLocale,
      list: () => GHOSTS,
      broadcastChanged,
      sendContextChanged,
    });
  return { refresh, broadcastChanged, sendContextChanged };
}

describe('refreshGhostLocalizationIfChanged', () => {
  it('stays silent when the plugin-visible app-context is unchanged (same locale, or startup locale re-sent)', () => {
    const { refresh, broadcastChanged, sendContextChanged } = setup();
    refresh('zh-CN', 'zh-CN');
    refresh('en', 'en');
    expect(broadcastChanged).not.toHaveBeenCalled();
    expect(sendContextChanged).not.toHaveBeenCalled();
  });

  it('notifies each plugin once with the new context, then stays silent on a repeat', () => {
    const { refresh, broadcastChanged, sendContextChanged } = setup();
    refresh('zh-CN', 'en');
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
    expect(sendContextChanged).toHaveBeenCalledTimes(2);
    expect(sendContextChanged).toHaveBeenCalledWith('plugin-a', {
      type: 'host-context-changed',
      ok: true,
      context: { region: 'global', locale: 'en', uiLocale: 'en' },
    });
    expect(sendContextChanged).toHaveBeenCalledWith('plugin-b', expect.objectContaining({ type: 'host-context-changed' }));

    refresh('en', 'en');
    expect(broadcastChanged).toHaveBeenCalledTimes(1);
    expect(sendContextChanged).toHaveBeenCalledTimes(2);
  });

  it('still notifies when the protocol locale stays en but uiLocale changes', () => {
    const { refresh, sendContextChanged } = setup();
    refresh('en', 'zh-TW');
    expect(sendContextChanged).toHaveBeenCalledTimes(2);
    expect(sendContextChanged).toHaveBeenCalledWith('plugin-a', expect.objectContaining({
      context: { region: 'global', locale: 'en', uiLocale: 'zh-TW' },
    }));
  });

  it('keeps the organization in the context pushed on a locale change', () => {
    const { refresh, sendContextChanged } = setup({ id: 'org-1' });
    refresh('zh-CN', 'en');
    expect(sendContextChanged).toHaveBeenCalledWith('plugin-a', {
      type: 'host-context-changed',
      ok: true,
      context: { region: 'global', locale: 'en', uiLocale: 'en', organization: { id: 'org-1' } },
    });
  });
});
