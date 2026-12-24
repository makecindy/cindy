import { describe, expect, it, vi } from 'vitest';
import type { LiziMcpProvider, LiziMcpSessionContext } from '@cindy/mcps';
import { buildGhostHostCapabilities, ghostManifestWithApprovedHostTools, type InstalledGhost } from '../../../shared/ghost.js';
import { HostServiceCatalog, createHostServiceToolExecutor } from '../hostServiceCatalog.js';

const context: LiziMcpSessionContext = { agentKind: 'claude-code', workingDir: '' };
function provider(name: string, tools: Array<{ name: string; category: string }>, enabled = () => true) {
  const execute = vi.fn(async () => ({ content: [] }));
  const close = vi.fn(async () => {});
  const value: LiziMcpProvider = { name, isEnabled: enabled, toClaudeSdkConfig: () => null,
    toHostTools: () => ({ list: () => tools, describe: tool => tools.find(item => item.name === tool),
      call: execute, close }) };
  return { value, execute, close };
}

describe('Host service discovery', () => {
  it('does not construct or probe unused providers and caches metadata until replacement', () => {
    const enabled = vi.fn(() => true);
    const browser = provider('cindy_browser', [{ name: 'browser', category: 'browser' }], enabled);
    const create = vi.spyOn(browser.value, 'toHostTools');
    const catalog = new HostServiceCatalog();
    expect(catalog.replace([browser.value])).toBe(false);
    expect(catalog.replace([browser.value])).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(enabled).not.toHaveBeenCalled();
    expect(browser.close).not.toHaveBeenCalled();
    expect(catalog.available('browser', context)).toBe(true);
    expect(catalog.list(context).find(service => service.group === 'browser')?.tools).toEqual(['browser']);
    expect(create).toHaveBeenCalledOnce();
    expect(browser.close).toHaveBeenCalledOnce();
    catalog.replace([]);
    expect(catalog.available('browser', context)).toBe(false);
  });
  it('invalidates setup only when supplied services or live default enablement change', () => {
    let enabled = true;
    const browser = provider('cindy_browser', [{ name: 'browser', category: 'browser' }], () => enabled);
    const catalog = new HostServiceCatalog();
    expect(catalog.replace([browser.value])).toBe(false);
    catalog.list(context);
    expect(catalog.replace([{ ...browser.value }])).toBe(false);
    enabled = false;
    expect(catalog.replace([browser.value])).toBe(true);
    expect(catalog.replace([browser.value])).toBe(false);
  });

  it('reflects supplied handlers and live enablement without executing tools or retaining a runtime', () => {
    let enabled = true;
    const browser = provider('cindy_browser', [{ name: 'browser', category: 'browser' }], () => enabled);
    const helper = provider('cindy_helper', [
      { name: 'terminal_list', category: 'terminal' },
      { name: 'stop_session', category: 'control' },
      { name: 'find_pr_sessions', category: 'github' },
      { name: 'list_groups', category: 'groups' },
      { name: 'send_group_message', category: 'groups' },
      { name: 'unclassified_group_tool', category: 'groups' },
    ]);
    const catalog = new HostServiceCatalog();
    catalog.replace([browser.value, helper.value]);
    expect(catalog.list(context)).toEqual(expect.arrayContaining([
      expect.objectContaining({ group: 'browser', available: true }),
      expect.objectContaining({ group: 'terminal', available: true }),
      expect.objectContaining({ group: 'control', available: true, tools: ['stop_session'] }),
      expect.objectContaining({ group: 'history', available: false }),
      expect.objectContaining({ group: 'github', server: 'cindy_helper', available: true, tools: ['find_pr_sessions'] }),
      expect.objectContaining({ group: 'groups-read', server: 'cindy_helper', available: true, tools: ['list_groups'] }),
      expect.objectContaining({ group: 'groups-write', server: 'cindy_helper', available: true, tools: ['send_group_message'] }),
      expect.objectContaining({ group: 'scheduler', available: false }),
    ]));
    enabled = false;
    expect(catalog.available('browser', context)).toBe(false);
    expect(catalog.available('future-service', context)).toBe(false);
    expect(browser.execute).not.toHaveBeenCalled();
    expect(helper.execute).not.toHaveBeenCalled();
    expect(browser.close).toHaveBeenCalledOnce();
    catalog.replace([]);
    expect(catalog.list(context).every(service => !service.available)).toBe(true);
  });

  it('projects the attested plugin’s declarations under its installation approval', async () => {
    const catalog = new HostServiceCatalog();
    catalog.replace([provider('cindy_browser', [{ name: 'browser', category: 'browser' }]).value]);
    const caller = { kind: 'plugin' as const, pluginId: 'discovery', dataOwnerId: 'owner', ownerGeneration: 1 };
    const ghost: InstalledGhost = { enabled: true, dir: '/fixture/discovery', approval: { state: 'approved', revision: 'r1' },
      manifest: { schemaVersion: 3, id: 'discovery', name: 'Discovery', version: '1.0.0', kind: 'chip', entry: 'main.js',
        agent: { hostTools: ['discovery', 'browser', 'ssh'] } } };
    let active = true;
    const execute = createHostServiceToolExecutor(catalog, { getGhost: () => ghost,
      pluginCall: () => active ? { caller, server: 'cindy_helper', tool: 'host_services', argsJson: '{}', assertCurrent() {} } : undefined });
    const result = await execute.list({ ...context, hostCaller: caller });
    expect(result).toMatchObject({ scope: 'local', services: expect.arrayContaining([
      expect.objectContaining({ group: 'browser', available: true, declared: true }),
      expect.objectContaining({ group: 'ssh', available: false, declared: true }),
      expect.objectContaining({ group: 'computer', declared: false }),
    ]) });
    expect(JSON.stringify(result)).not.toContain('approved');
    Object.assign(ghost, { approvedHostToolGroups: [] });
    expect(await execute.list({ ...context, hostCaller: caller })).toEqual(result);
    ghost.manifest.agent!.hostTools = ['discovery'];
    expect(await execute.list({ ...context, hostCaller: caller })).toMatchObject({ services: expect.arrayContaining([
      expect.objectContaining({ group: 'browser', declared: false }),
    ]) });
    active = false;
    expect(() => execute.list({ ...context, hostCaller: caller })).toThrow('PERMISSION_DENIED');
    expect(execute.list(context)).toMatchObject({ scope: 'local', services: expect.arrayContaining([
      expect.objectContaining({ group: 'browser', available: true }),
    ]) });
    expect(JSON.stringify(execute.list(context))).not.toContain('approved');
  });

  it('projects catalog entries for Tier 0 capabilities with server support gating', () => {
    const catalog = new HostServiceCatalog();
    catalog.replace([
      provider('cindy_browser', [{ name: 'browser', category: 'browser' }]).value,
      provider('cindy_computer', [{ name: 'click', category: 'computer' }]).value,
    ]);
    const projected = catalog.projectForCapabilities((server) => server !== 'cindy_computer');
    expect(projected.find((entry) => entry.group === 'browser')).toEqual({
      group: 'browser',
      server: 'cindy_browser',
      available: true,
      tools: ['browser'],
    });
    expect(projected.find((entry) => entry.group === 'computer')).toEqual({
      group: 'computer',
      server: 'cindy_computer',
      available: false,
      reason: 'unsupported',
      tools: [],
    });
  });

  it('hides unapproved legacy groups-read and groups-write declarations from discovery and capabilities', async () => {
    const catalog = new HostServiceCatalog();
    catalog.replace([
      provider('cindy_helper', [
        { name: 'list_groups', category: 'groups' },
        { name: 'send_group_message', category: 'groups' },
      ]).value,
    ]);
    const caller = { kind: 'plugin' as const, pluginId: 'tavern', dataOwnerId: 'owner', ownerGeneration: 1 };
    const ghost: InstalledGhost = {
      enabled: true,
      dir: '/fixture/tavern',
      approval: { state: 'approved', revision: 'r1' },
      manifest: {
        schemaVersion: 3,
        id: 'tavern',
        name: 'Tavern',
        version: '1.0.0',
        kind: 'chip',
        entry: 'main.js',
        agent: { hostTools: ['discovery', 'groups-read', 'groups-write'] },
      },
    };
    const execute = createHostServiceToolExecutor(catalog, {
      getGhost: () => ghost,
      pluginCall: () => ({ caller, server: 'cindy_helper', tool: 'host_services', argsJson: '{}', assertCurrent() {} }),
    });
    const unapprovedServices = await execute.list({ ...context, hostCaller: caller });
    expect(unapprovedServices.services).toEqual(expect.arrayContaining([
      expect.objectContaining({ group: 'groups-read', declared: false }),
      expect.objectContaining({ group: 'groups-write', declared: false }),
    ]));
    const unapprovedCaps = buildGhostHostCapabilities({
      hostVersion: '1.0.0',
      hostKind: 'desktop',
      surfaces: { card: true, mcpApps: true, nativeUi: true, pick: true, form: true, mobileRelay: true },
      features: {
        'task.autoRenameGuard': true,
        'task.contextSnapshot': true,
        'scheduler.dedicatedSession': true,
        'scheduler.modelGroup': true,
        'scheduler.prTrigger': true,
        'models.remoteRoutes': true,
        'models.publicPrices': true,
        'tasks.hiddenTasks': true,
        'tasks.pluginDefaultModel': true,
        'card.liveSlots': true,
        'card.taskArchive': true,
        'card.copyLink': true,
      },
      manifest: ghostManifestWithApprovedHostTools(ghost),
      catalogServices: catalog.projectForCapabilities(),
    });
    expect(unapprovedCaps.hostTools.map((entry) => entry.group)).toEqual(['discovery']);

    ghost.approvedGroupHostTools = ['groups-read'];
    const readApprovedServices = await execute.list({ ...context, hostCaller: caller });
    expect(readApprovedServices.services).toEqual(expect.arrayContaining([
      expect.objectContaining({ group: 'groups-read', declared: true }),
      expect.objectContaining({ group: 'groups-write', declared: false }),
    ]));
    const readApprovedCaps = buildGhostHostCapabilities({
      hostVersion: '1.0.0',
      hostKind: 'desktop',
      surfaces: { card: true, mcpApps: true, nativeUi: true, pick: true, form: true, mobileRelay: true },
      features: {
        'task.autoRenameGuard': true,
        'task.contextSnapshot': true,
        'scheduler.dedicatedSession': true,
        'scheduler.modelGroup': true,
        'scheduler.prTrigger': true,
        'models.remoteRoutes': true,
        'models.publicPrices': true,
        'tasks.hiddenTasks': true,
        'tasks.pluginDefaultModel': true,
        'card.liveSlots': true,
        'card.taskArchive': true,
        'card.copyLink': true,
      },
      manifest: ghostManifestWithApprovedHostTools(ghost),
      catalogServices: catalog.projectForCapabilities(),
    });
    expect(readApprovedCaps.hostTools.map((entry) => entry.group)).toEqual(['discovery', 'groups-read']);
  });

  it('verifies plugin discovery approval before and after awaiting host_devices', async () => {
    const catalog = new HostServiceCatalog();
    const caller = { kind: 'plugin' as const, pluginId: 'board', dataOwnerId: 'owner', ownerGeneration: 1 };
    let active = true;
    const ghost: InstalledGhost = {
      id: 'board', name: 'Board', description: '', version: '1.0.0', icon: null, dir: '/ghost/board',
      enabled: true, installedAt: 1,
      approval: { state: 'approved', digest: 'sha256:board', manifestDigest: 'sha256:board', approvedAt: 1 },
      manifest: { manifestVersion: 3, id: 'board', name: 'Board', version: '1.0.0', description: '',
        agent: { hostTools: ['discovery'] } },
    } as unknown as InstalledGhost;
    let revokeDuringRead = false;
    const listDevices = vi.fn(async () => {
      if (revokeDuringRead) active = false;
      return {
        devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
        crossDeviceAvailable: true,
      };
    });
    const execute = createHostServiceToolExecutor(catalog, {
      pluginCall: () => ({
        caller,
        server: 'cindy_helper',
        tool: 'host_devices',
        argsJson: '{}',
        assertCurrent: () => { if (!active) throw new Error('PERMISSION_DENIED'); },
      }),
      getGhost: id => (id === 'board' ? ghost : null),
      listDevices,
    });

    expect(await execute.listDevices!({ ...context, hostCaller: caller })).toEqual({
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
      crossDeviceAvailable: true,
    });
    ghost.manifest.agent!.hostTools = ['usage'];
    await expect(execute.listDevices!({ ...context, hostCaller: caller })).rejects.toThrow('PERMISSION_DENIED');
    expect(listDevices).toHaveBeenCalledTimes(1);

    ghost.manifest.agent!.hostTools = ['discovery'];
    revokeDuringRead = true;
    await expect(execute.listDevices!({ ...context, hostCaller: caller })).rejects.toThrow('PERMISSION_DENIED');
    expect(listDevices).toHaveBeenCalledTimes(2);

    revokeDuringRead = false;
    active = true;
    expect(await execute.listDevices!({ ...context, sessionId: 's-local' })).toEqual({
      devices: [{ deviceId: 'local', deviceName: 'Local', local: true, online: true, available: true }],
      crossDeviceAvailable: true,
    });
  });
});
