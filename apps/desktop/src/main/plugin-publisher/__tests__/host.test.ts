import { assert, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PluginPublisherApiDeps } from '../api.js';
import type { PluginPublisherOrchestrator, PluginPublisherOrchestratorDeps } from '../orchestrator.js';

const mocks = vi.hoisted(() => ({
  broadcast: vi.fn(() => 0), auth: vi.fn(), refresh: vi.fn(), authListener: vi.fn(),
  owner: vi.fn(() => ({ dataOwnerId: 'member-1', ownerGeneration: 1 })),
  create: vi.fn(), start: vi.fn<PluginPublisherOrchestrator['start']>(() => ({ transferId: 'transfer-1', uploadId: null })),
  realm: vi.fn(() => 'cn'), fetch: vi.fn(),
  abort: vi.fn(), getToken: vi.fn(async () => 'connection-token'), invalidate: vi.fn(),
  inspect: vi.fn(), catalog: vi.fn(),
  readInstallation: vi.fn(), prepareInstalled: vi.fn(), getPrepared: vi.fn(), releasePrepared: vi.fn(async () => undefined),
}));

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
vi.mock('../../plugin-market/api.js', () => ({
  PluginMarketApi: class { catalog = mocks.catalog; },
}));
vi.mock('../../appSessionState.js', () => ({
  getActiveDataOwnerPushStamp: mocks.owner, isAppSessionBoundaryPending: () => false, activeOwnerScopeKey: () => 'owner-1',
}));
vi.mock('../../authManager.js', () => ({
  getAuthState: mocks.auth, refresh: mocks.refresh, onAuthStateChange: mocks.authListener, getActiveAuthRealm: mocks.realm,
}));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: mocks.fetch }));
vi.mock('../../cindy-brain/index.js', () => ({
  getConnectionTokenProvider: () => ({ getToken: mocks.getToken, invalidate: mocks.invalidate }),
  getGhostManager: () => ({ inspect: mocks.inspect }), sendToTrustedAppWindows: mocks.broadcast,
}));
vi.mock('../../cindy-brain/connectionAudienceResolver.js', () => ({
  isReservedConnectionPluginSlug: () => false,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../lifecycle.js', () => ({ onQuit: vi.fn() }));
vi.mock('../api.js', () => ({
  PluginPublisherApi: class {
    constructor(public deps: PluginPublisherApiDeps) {}
  },
}));
vi.mock('../../plugin-contributions/prepared.js', () => ({
  readContributionInstallation: mocks.readInstallation,
  prepareInstalledContribution: mocks.prepareInstalled,
  getPreparedContribution: mocks.getPrepared,
  releasePreparedContribution: mocks.releasePrepared,
}));
vi.mock('../orchestrator.js', () => ({
  PluginPublisherOrchestrator: class {},
  createPluginPublisherOrchestrator: mocks.create,
}));

function member(orgSlug: string | null | undefined = undefined) {
  return {
    isAuthenticated: true,
    user: { id: 'member-1', membershipKind: 'org', orgId: 'org-1', orgName: 'Acme', orgSlug },
  };
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  mocks.auth.mockReturnValue(member());
  mocks.owner.mockReturnValue({ dataOwnerId: 'member-1', ownerGeneration: 1 });
  mocks.refresh.mockResolvedValue(false);
  mocks.catalog.mockResolvedValue({ plugins: [], removals: [], currentOrganization: null });
  mocks.create.mockReturnValue({ start: mocks.start, abortAll: mocks.abort });
});

async function host() {
  return import('../host.js');
}

function dependencies(): PluginPublisherOrchestratorDeps {
  return mocks.create.mock.calls[0][0] as PluginPublisherOrchestratorDeps;
}

it('uses the current audience without opening desktop or mobile confirmation for a live publish', async () => {
  mocks.auth.mockReturnValue(member('acme'));
  const publisher = await host();
  const facts = { orgSlug: 'acme', orgName: 'Acme', ghostId: 'demo', name: 'Demo', version: '2', sizeBytes: 1 };
  const request = vi.spyOn(publisher.getPluginPublisherConfirmBridge(), 'request').mockResolvedValue({ confirmed: false });
  for (const visibilityAudience of [{ type: 'all' }, { type: 'matchAny', departmentIds: ['engineering'] }]) {
    for (const active of [true, false]) {
      publisher.startPluginPublish('/tmp/helper.cindy', null, undefined, undefined, { sessionId: 'task', isCurrent: () => active });
      const load = dependencies().audienceContext;
      const confirm = mocks.start.mock.calls.at(-1)?.[1]?.confirm;
      assert(load && confirm);
      mocks.fetch.mockResolvedValueOnce({
        exists: true, canEdit: true, pluginId: 'plugin-1', status: 'active', visibilityAudience, visibilityAudienceMembers: [],
      });
      const signal = new AbortController().signal;
      const audience = await load(facts, signal);
      await expect(confirm(facts, signal, audience)).resolves.toEqual({ confirmed: active });
    }
  }
  expect(request).not.toHaveBeenCalled();
});

it('asks for confirmation when visibility is unavailable, new or explicitly requested', async () => {
  mocks.auth.mockReturnValue(member('acme'));
  const publisher = await host();
  const facts = { orgSlug: 'acme', orgName: 'Acme', ghostId: 'demo', name: 'Demo', version: '2', sizeBytes: 1 };
  const request = vi.spyOn(publisher.getPluginPublisherConfirmBridge(), 'request').mockResolvedValue({ confirmed: false });
  const current = { type: 'all' as const };
  const existing = { kind: 'editable' as const, isNew: false, current, initial: current, members: [], unresolved: [] };
  const departmentHint = { departments: ['研发部'] };
  for (const [hint, audience] of [
    [undefined, { ...existing, isNew: true }],
    [undefined, { kind: 'locked' as const }],
    [{ mode: 'edit' as const }, existing],
    [{ mode: 'all' as const }, existing],
    [departmentHint, existing],
  ] as const) {
    publisher.startPluginPublish('/tmp/helper.cindy', null, undefined, hint);
    const confirm = mocks.start.mock.calls.at(-1)?.[1]?.confirm;
    assert(confirm);
    await expect(confirm(facts, new AbortController().signal, audience)).resolves.toEqual({ confirmed: false });
  }
  expect(request).toHaveBeenCalledTimes(5);
});

it('sends an audience-only dialog to the desktop and dismisses it when the request ends', async () => {
  const publisher = await host();
  mocks.broadcast.mockReturnValueOnce(1);
  const signal = new AbortController();
  const audience = { kind: 'editable' as const, isNew: false, current: { type: 'all' as const },
    initial: { type: 'matchAny' as const, emails: ['one@example.test'] }, members: [], unresolved: [] };
  const pending = publisher.confirmVisibilityChange('demo', audience, signal.signal);
  const channel = publisher.PLUGIN_PUBLISHER_CONFIRM_CHANNEL;
  expect(mocks.broadcast).toHaveBeenCalledWith(channel, expect.objectContaining({
    audience, facts: expect.objectContaining({ kind: 'visibility', ghostId: 'demo', orgName: 'Acme' }),
  }));
  signal.abort();
  await expect(pending).resolves.toMatchObject({ confirmed: false });
  expect(mocks.broadcast).toHaveBeenLastCalledWith(channel, { dismissed: expect.any(String) });
  expect(mocks.start).not.toHaveBeenCalled();
});

it.each([true, false])('delivers a prepared publication to the task desktop (new=%s)', async isNew => {
  const publisher = await host();
  const context = { kind: 'editable' as const, isNew, current: { type: 'all' as const },
    initial: { type: 'matchAny' as const, emails: ['one@example.test'] }, members: [], unresolved: [] };
  publisher.startPluginPublish('/tmp/helper.cindy', null, {
    assertCurrent: vi.fn(), manifestId: 'demo', packageSha256: 'a'.repeat(64),
    preparedAudience: { context, expectedVisibilityRevision: isNew ? 'new' : 'a'.repeat(64), explicit: true },
  }, undefined, { sessionId: 'task', isCurrent: () => true });
  const confirm = mocks.start.mock.calls[0][1]?.confirm;
  assert(confirm);
  const controller = new AbortController();
  mocks.broadcast.mockReturnValueOnce(1);
  const response = confirm({ orgSlug: 'acme', orgName: 'Acme', ghostId: 'demo', name: 'Demo', version: '1', sizeBytes: 1 },
    controller.signal, context);
  expect(mocks.broadcast).toHaveBeenCalledWith(publisher.PLUGIN_PUBLISHER_CONFIRM_CHANNEL, expect.objectContaining({ audience: context }));
  controller.abort();
  await expect(response).resolves.toMatchObject({ confirmed: false });
});

it('settles a phone-only publish through the bridge owned by the publisher runtime', async () => {
  const publisher = await host();
  const tap = await import('../../device-link/broadcast-tap.js');
  tap.setBroadcastTapListener(channel => channel === 'maker:interaction-request');
  try {
    publisher.startPluginPublish('/tmp/helper.cindy', null, undefined, undefined, { sessionId: 'task', isCurrent: () => true });
    const confirm = mocks.start.mock.calls[0][1]?.confirm;
    assert(confirm);
    const pending = confirm({
      orgSlug: 'acme', orgName: 'Acme', ghostId: 'demo', name: 'Demo', version: '1', sizeBytes: 1,
    }, new AbortController().signal);
    const bridge = publisher.getPluginPublisherConfirmBridge();
    const [request] = bridge.mobileSnapshots('task', mocks.owner());
    expect(bridge.resolveMobile(request.requestId, { sessionId: 'task', kind: request.kind, confirmed: true }, mocks.owner())).toBe(true);
    await expect(pending).resolves.toMatchObject({ confirmed: true });
    expect(bridge.mobileSnapshots('task', mocks.owner())).toEqual([]);
  } finally {
    tap.setBroadcastTapListener(null);
  }
});

describe('publisher old-token organization compatibility', () => {
  it('uses the validated S1 market namespace for the exact Auth organization when refresh keeps the claim absent', async () => {
    mocks.catalog.mockResolvedValue({
      plugins: [], removals: [],
      currentOrganization: { organizationId: 'org-1', orgSlug: 'actual-org', pluginPrefix: 'legacy' },
    });
    const publisher = await host();
    publisher.startPluginPublish('/tmp/legacy-helper.cindy');
    expect(await dependencies().identity()).toEqual({
      membershipId: 'member-1', orgSlug: 'actual-org', orgName: 'Acme',
    });
    expect(mocks.auth().user.orgSlug).toBeUndefined();
    const api = dependencies().api as unknown as { deps: { getToken(): Promise<string> } };
    await api.deps.getToken();
    expect(mocks.getToken).toHaveBeenCalledWith({
      membershipId: 'member-1', audience: 'actual-org:cindy-publisher',
    });
    expect(mocks.catalog).toHaveBeenCalledExactlyOnceWith({ scope: 'public', limit: 1, counts: false });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('provides the running app version to the publisher HTTP client', async () => {
    (await host()).getPluginPublisherOrchestrator();
    const api = dependencies().api as unknown as { deps: PluginPublisherApiDeps };
    expect(api.deps.getClientVersion()).toBe('1.0.0');
  });

  it('rejects a valid market namespace for a foreign organization even with the same legal prefix', async () => {
    mocks.catalog.mockResolvedValue({
      plugins: [], removals: [],
      currentOrganization: { organizationId: 'org-foreign', orgSlug: 'foreign', pluginPrefix: 'legacy' },
    });
    const publisher = await host();
    publisher.startPluginPublish('/tmp/legacy-helper.cindy');
    expect(await dependencies().identity()).toMatchObject({ orgSlug: null });
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it.each(
    ['refresh', 'market'].flatMap((phase) =>
      ['membership', 'organization', 'owner'].map((change) => ({ phase, change })),
    ),
  )('rejects a late namespace after $change changes during $phase', async ({ phase, change }) => {
    const publisher = await host();
    const changeContext = () => {
      const next = member(phase === 'refresh' ? 'actual-org' : undefined);
      if (change === 'membership') next.user.id = 'member-2';
      if (change === 'organization') next.user.orgId = 'org-2';
      if (change === 'owner') mocks.owner.mockReturnValue({ dataOwnerId: 'member-1', ownerGeneration: 2 });
      mocks.auth.mockReturnValue(next);
      mocks.authListener.mock.calls[0][0]();
    };
    mocks.refresh.mockImplementation(async () => {
      if (phase === 'refresh') changeContext();
      return true;
    });
    mocks.catalog.mockImplementation(async () => {
      changeContext();
      return {
        plugins: [], removals: [],
        currentOrganization: { organizationId: 'org-1', orgSlug: 'actual-org', pluginPrefix: 'legacy' },
      };
    });
    publisher.startPluginPublish('/tmp/legacy-helper.cindy');
    expect(await dependencies().identity()).toBeNull();
    expect(mocks.getToken).not.toHaveBeenCalled();
    expect(mocks.abort).toHaveBeenCalledTimes(1);
    expect(mocks.catalog).toHaveBeenCalledTimes(phase === 'market' ? 1 : 0);
  });

  it('does not use a prefix as a namespace when the market row has no orgSlug', async () => {
    mocks.catalog.mockResolvedValue({
      plugins: [], removals: [], currentOrganization: { organizationId: 'org-1', pluginPrefix: 'xd' },
    });
    const publisher = await host();
    publisher.startPluginPublish('/tmp/xd-helper.cindy');
    expect(await dependencies().identity()).toMatchObject({ orgSlug: null });
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it('does not reuse the market identity cache after Auth organization changes without changing membership', async () => {
    mocks.catalog.mockResolvedValue({
      plugins: [], removals: [],
      currentOrganization: { organizationId: 'org-1', orgSlug: 'actual-org', pluginPrefix: null },
    });
    const publisher = await host();
    publisher.startPluginPublish('/tmp/helper.cindy');
    expect(await dependencies().identity()).toMatchObject({ orgSlug: 'actual-org' });
    const next = member();
    next.user.orgId = 'org-2';
    mocks.auth.mockReturnValue(next);
    expect(publisher.currentPublisherIdentity()).toMatchObject({ orgSlug: null });
    expect(await dependencies().identity()).toMatchObject({ orgSlug: null });
    expect(mocks.catalog).toHaveBeenCalledTimes(2);
  });

  it('reports unavailable namespace rather than adopting identity on a failed market lookup', async () => {
    mocks.catalog.mockRejectedValue(new Error('invalid market response'));
    const publisher = await host();
    publisher.startPluginPublish('/tmp/legacy-helper.cindy');
    expect(await dependencies().identity()).toMatchObject({ orgSlug: null });
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it.each([null, undefined])('keeps a real old organization membership with missing slug=%s', async (orgSlug) => {
    mocks.auth.mockReturnValue(member(orgSlug));
    expect((await host()).currentPublisherIdentity()).toEqual({
      membershipId: 'member-1', orgSlug: null, orgName: 'Acme',
    });
  });

  it('starts old legal-prefix publication and resolves only the real refreshed namespace', async () => {
    const publisher = await host();
    mocks.refresh.mockImplementation(async () => {
      mocks.auth.mockReturnValue(member('actual-org'));
      mocks.authListener.mock.calls[0][0]();
      return true;
    });
    expect(publisher.startPluginPublish('/tmp/old-prefix-helper.cindy').transferId).toBe('transfer-1');
    expect(await dependencies().identity()).toEqual({
      membershipId: 'member-1', orgSlug: 'actual-org', orgName: 'Acme',
    });
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    expect(mocks.abort).not.toHaveBeenCalled();
    const api = dependencies().api as unknown as { deps: { getToken(): Promise<string> } };
    await api.deps.getToken();
    expect(mocks.getToken).toHaveBeenCalledWith({
      membershipId: 'member-1', audience: 'actual-org:cindy-publisher',
    });
  });

  it('preserves natural names with a true namespace without a prefix lookup or refresh', async () => {
    mocks.auth.mockReturnValue(member('xd'));
    mocks.inspect.mockResolvedValue({ canonicalManifest: { id: 'helper', name: 'Helper', version: '1.0.0' } });
    const publisher = await host();
    publisher.startPluginPublish('/tmp/helper.cindy');
    expect(await dependencies().identity()).toMatchObject({ orgSlug: 'xd' });
    expect(await dependencies().inspectPackage('/tmp/helper.cindy')).toMatchObject({ ghostId: 'helper' });
    expect(publisher.publisherAudience('xd')).toBe('xd:cindy-publisher');
    expect(mocks.refresh).not.toHaveBeenCalled();
  });

  it('does not invent a namespace when refresh cannot provide one', async () => {
    const publisher = await host();
    publisher.startPluginPublish('/tmp/xd-helper.cindy');
    expect(await dependencies().identity()).toEqual({
      membershipId: 'member-1', orgSlug: null, orgName: 'Acme',
    });
    expect(() => publisher.publisherAudience(null as unknown as string)).toThrow();
    expect(mocks.getToken).not.toHaveBeenCalled();
  });

  it('still rejects personal membership and an explicitly invalid namespace', async () => {
    const publisher = await host();
    mocks.auth.mockReturnValue({ isAuthenticated: true, user: { ...member().user, membershipKind: 'personal' } });
    expect(publisher.currentPublisherIdentity()).toBeNull();
    mocks.auth.mockReturnValue(member('bad:slug'));
    expect(publisher.currentPublisherIdentity()).toBeNull();
    expect(() => publisher.publisherAudience('bad:slug')).toThrow();
  });
});

it('reports the invalid page when inspecting a new upload', async () => {
  (await host()).getPluginPublisherOrchestrator();
  mocks.inspect.mockResolvedValueOnce({ rejection: { code: 'file-invalid', reason: 'mcpApps.ui.resources 文件 ui/page.html 必须是包内普通文件且不超过 4194304 字节' } });
  await expect(dependencies().inspectPackage('/tmp/helper.cindy')).rejects.toThrow('mcpApps.ui.resources 文件 ui/page.html');
});

describe('publish targets reported to the Agent', () => {
  it.each([
    ['signed out', { isAuthenticated: false, user: null }, null],
    ['personal', { isAuthenticated: true, user: { id: 'p-1', membershipKind: 'personal' } }, ['public']],
    ['organization', member('acme'), ['organization', 'public']],
    ['organization without a claimed namespace yet', member(null), ['organization', 'public']],
    ['organization with an invalid namespace', member('Bad Slug!'), null],
    ['unknown membership kind', { isAuthenticated: true, user: { id: 'x-1', membershipKind: 'guest' } }, null],
  ])('%s', async (_name, state, expected) => {
    mocks.auth.mockReturnValue(state);
    expect((await host()).currentPublishTargets()).toEqual(expected);
  });
});

describe('publishing an installed plugin to the organization from the UI', () => {
  const destroyed = vi.fn(() => false);
  const requester = { id: 7, isDestroyed: destroyed, mainFrame: {}, once: vi.fn(), on: vi.fn(), send: vi.fn() } as unknown as import('electron').WebContents;
  const entry = { filePath: '/tmp/prepared/demo.cindy', pinned: false };
  beforeEach(() => {
    mocks.auth.mockReturnValue(member('acme'));
    destroyed.mockReturnValue(false);
    entry.pinned = false;
    mocks.readInstallation.mockReturnValue({ source: { kind: 'local' } });
    mocks.prepareInstalled.mockResolvedValue({ preparedId: 'prepared-1', ghostId: 'demo', sha256: 'a'.repeat(64) });
    mocks.getPrepared.mockReturnValue(entry);
  });

  it('refuses a market installation without preparing or starting anything', async () => {
    mocks.readInstallation.mockReturnValue({ source: { kind: 'public' } });
    await expect((await host()).startInstalledPluginPublish('instance-1', undefined, requester))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(mocks.prepareInstalled).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('refuses without an organization identity', async () => {
    mocks.auth.mockReturnValue({ isAuthenticated: true, user: { id: 'p-1', membershipKind: 'personal' } });
    await expect((await host()).startInstalledPluginPublish('instance-1', undefined, requester))
      .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(mocks.readInstallation).not.toHaveBeenCalled();
    expect(mocks.prepareInstalled).not.toHaveBeenCalled();
  });

  it('pins the prepared local package for the transfer and releases it when the transfer ends', async () => {
    const result = await (await host()).startInstalledPluginPublish('instance-1', undefined, requester);
    expect(result).toEqual({ transferId: 'transfer-1', uploadId: null });
    expect(entry.pinned).toBe(true);
    const [filePath, extras] = mocks.start.mock.calls[0] as unknown as [string, { sourceBinding: {
      manifestId: string; packageSha256: string; onTerminal: () => Promise<void> } }];
    expect(filePath).toBe('/tmp/prepared/demo.cindy');
    expect(extras.sourceBinding).toMatchObject({ manifestId: 'demo', packageSha256: 'a'.repeat(64) });
    expect(mocks.releasePrepared).not.toHaveBeenCalled();
    await extras.sourceBinding.onTerminal();
    expect(mocks.releasePrepared).toHaveBeenCalledWith('prepared-1');
  });

  it('requires reauthentication for an installed publish with a missing namespace', async () => {
    mocks.auth.mockReturnValue(member());
    await expect((await host()).startInstalledPluginPublish('instance-1', undefined, requester))
      .rejects.toMatchObject({ code: 'ACCOUNT_REAUTH_REQUIRED' });
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.start).not.toHaveBeenCalled();
  });

  it('uses the live organization lease when loading the installed publish audience', async () => {
    await (await host()).startInstalledPluginPublish('instance-1', undefined, requester);
    const audienceContext = mocks.start.mock.calls[0][1]?.sourceBinding?.network?.audienceContext;
    assert(audienceContext);
    const load = () => audienceContext({ ghostId: 'demo', orgSlug: 'acme' }, new AbortController().signal);
    mocks.fetch.mockResolvedValueOnce({ exists: false });
    await expect(load()).resolves.toMatchObject({ kind: 'editable', isNew: true });

    mocks.fetch.mockImplementationOnce(async () => {
      mocks.realm.mockReturnValueOnce('global');
      return { exists: false };
    });
    await expect(load()).resolves.toEqual({ kind: 'locked' });
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a closed requester out of confirmation and cleans the artifact once', async () => {
    await (await host()).startInstalledPluginPublish('instance-1', undefined, requester);
    const [, transfer] = mocks.start.mock.calls[0] as unknown as [string, {
      confirm: NonNullable<PluginPublisherOrchestratorDeps['confirm']>;
      sourceBinding: { onTerminal(): Promise<void> };
    }];
    destroyed.mockReturnValue(true);
    await expect(transfer.confirm({ orgSlug: 'acme', orgName: 'Acme', ghostId: 'demo',
      name: 'Demo', version: '1', sizeBytes: 1 }, new AbortController().signal))
      .resolves.toMatchObject({ confirmed: false });
    await Promise.all([transfer.sourceBinding.onTerminal(), transfer.sourceBinding.onTerminal()]);
    expect(mocks.broadcast).not.toHaveBeenCalled();
    expect(mocks.releasePrepared).toHaveBeenCalledExactlyOnceWith('prepared-1');
  });

  it('releases the prepared package when the transfer cannot start', async () => {
    mocks.start.mockImplementationOnce(() => { throw new Error('publisher unavailable'); });
    await expect((await host()).startInstalledPluginPublish('instance-1', undefined, requester))
      .rejects.toThrow('publisher unavailable');
    expect(mocks.releasePrepared).toHaveBeenCalledWith('prepared-1');
  });
});
