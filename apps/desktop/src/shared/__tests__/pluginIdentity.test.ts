import { describe, expect, it } from 'vitest';
import {
  createPluginLogicalIdentity,
  deliveryNamespaceFields,
  downloadIdentityMatchesPlugin,
  findConflictingGhostCommand,
  findInstalledGhostByIdentity,
  findInstalledGhostByInstanceId,
  findInstalledRootGhostForFileImport,
  findInstalledLocalGhostForFileImport,
  findInstalledGhostForLocalUpdate,
  findInstalledGhostForDeliveryTarget,
  ghostPanelSlotScopeFromUrl,
  isGhostInstanceId,
  formatInstalledGhostAmbiguity,
  resolveInstalledGhost,
  resolvePluginInstanceQuery,
  knownDeliveryNamespacesDiffer,
  parsePluginInstallRelId,
  parsePluginInstanceId,
  parsePluginStoragePart,
  pluginInstallRelId,
  pluginInstanceInstallRelId,
  pluginNewInstallRelId,
  pluginInstallStoragePart,
  pluginLedgerRecordKey,
  pluginStoragePart,
  isValidPluginStoragePart,
  installedGhostLogicalIdentity,
  installedGhostPhysicalKeys,
  installedGhostPhysicalRelId,
  installedGhostMutationTargetToken,
  installedGhostStoragePart,
  resolvePluginLibraryStorageKey,
  resolvePluginNamespaceState,
  sameDeliveryNamespaceState,
  organizationMarketPlacementError,
  blockedInstanceRegistryMarketError,
} from '../pluginIdentity.js';

describe('ghostPanelSlotScopeFromUrl', () => {
  it('isolates companion tabs from the mounted task view without requiring companion identity', () => {
    const task = 'ghost://helper/task.html?session=a';
    const tab = `${task}&companionTab=activity`;
    const scope = ghostPanelSlotScopeFromUrl(tab);
    expect(ghostPanelSlotScopeFromUrl(task)).toBe('task:a');
    expect(scope).toBeTruthy();
    expect(scope).not.toBe(ghostPanelSlotScopeFromUrl(task));
    expect(scope).toBe(ghostPanelSlotScopeFromUrl(`${tab}&companion=bot`));
    expect(scope).not.toBe(ghostPanelSlotScopeFromUrl(`${task}&companionTab=network`));
    expect(scope).not.toBe(ghostPanelSlotScopeFromUrl('ghost://helper/task.html?session=b&companionTab=activity'));
  });
});

describe('plugin logical identity', () => {
  it('gives new roots distinct physical directories and keys without changing legacy keys', () => {
    const identity = createPluginLogicalIdentity(null, 'helper');
    const legacy = { manifest: { id: 'helper' }, namespace: null, dir: '/ghosts/helper' };
    const fresh = { ...legacy, dir: '/ghosts/_ns/_root/helper' };
    expect(pluginNewInstallRelId(identity)).toBe('_ns/_root/helper');
    expect(parsePluginInstallRelId('_ns/_root/helper')).toEqual(identity);
    expect(parsePluginStoragePart('_root__helper')).toEqual(identity);
    expect(pluginInstallStoragePart('_ns/_root/helper')).toBe('_root__helper');
    expect(pluginInstanceInstallRelId('_root__helper')).toBe('_ns/_root/helper');
    expect(installedGhostPhysicalKeys(legacy)).toEqual({ relId: 'helper', storagePart: 'helper' });
    expect(installedGhostPhysicalKeys(fresh)).toEqual({ relId: '_ns/_root/helper', storagePart: '_root__helper' });
    expect(installedGhostPhysicalKeys({ ...fresh, dir: 'C:\\ghosts\\_ns\\_root\\helper' }))
      .toEqual({ relId: '_ns/_root/helper', storagePart: '_root__helper' });
    expect(resolvePluginLibraryStorageKey('_ns/_root/helper')).toBe('_root__helper');
    expect(findInstalledGhostByInstanceId([fresh], '_ns/_root/helper')).toBe(fresh);
    expect(findInstalledGhostByInstanceId([fresh], '_root__helper')).toBe(fresh);
    expect(findInstalledGhostByInstanceId([legacy], '_root__helper')).toBeUndefined();
    expect(findInstalledGhostByInstanceId([legacy], '_ns/_root/helper')).toBeUndefined();
    expect(parsePluginInstallRelId('_ns/_root/../helper')).toBeNull();
    expect(parsePluginStoragePart('_root__helper__extra')).toBeNull();
    expect(() => createPluginLogicalIdentity('_root', 'helper')).toThrow();
  });
  it.each(['_root/helper', '_ns/_root', '_ns/_root/helper/extra'])('rejects unsupported root directory %s', (relId) => {
    expect(parsePluginInstallRelId(relId)).toBeNull();
    expect(parsePluginInstanceId(relId)).toBeNull();
    expect(pluginInstanceInstallRelId(relId)).toBeNull();
  });
  it('keeps missing namespace as legacy instead of silently mapping it to root', () => {
    expect(resolvePluginNamespaceState({})).toEqual({ kind: 'legacy' });
    expect(resolvePluginNamespaceState({ namespace: null })).toEqual({
      kind: 'known',
      namespace: null,
    });
  });

  it('rejects malformed identity components', () => {
    expect(() => createPluginLogicalIdentity('Bad Namespace', 'helper')).toThrow();
    expect(() => createPluginLogicalIdentity(null, 'Bad Ghost Id')).toThrow();
  });

  it('keeps missing namespace off persisted records and detects known conflicts', () => {
    expect(deliveryNamespaceFields({})).toEqual({});
    expect(deliveryNamespaceFields({ namespace: null })).toEqual({ namespace: null });
    expect(knownDeliveryNamespacesDiffer({ namespace: null }, { namespace: 'acme' })).toBe(true);
    expect(knownDeliveryNamespacesDiffer({ ghostId: 'helper' }, { namespace: 'acme' })).toBe(false);
    expect(sameDeliveryNamespaceState({}, { namespace: null })).toBe(false);
  });

  it('binds additive download identity to the selected plugin', () => {
    const plugin = {
      id: "c" + "p".repeat(24),
      ghostId: 'helper',
      namespace: 'acme' as string | null,
      currentRelease: { id: 'release-1' },
    };
    const cases: [Parameters<typeof downloadIdentityMatchesPlugin>[0], boolean][] = [
      [{}, false],
      [{ pluginId: plugin.id, releaseId: 'release-1', ghostId: 'helper' }, false],
      [{ pluginId: plugin.id, releaseId: 'release-1', ghostId: 'helper', namespace: 'acme' }, true],
      [{ pluginId: plugin.id, releaseId: 'release-1', ghostId: 'helper', namespace: null }, false],
    ];
    const legacyPlugin = { id: plugin.id, ghostId: 'helper', currentRelease: plugin.currentRelease };
    expect(downloadIdentityMatchesPlugin({}, legacyPlugin)).toBe(true);
    for (const [download, expected] of cases) {
      expect(downloadIdentityMatchesPlugin(download, plugin)).toBe(expected);
    }
  });

  it('encodes filesystem-safe install directories without moving root installs', () => {
    const root = createPluginLogicalIdentity(null, 'helper');
    const enterprise = createPluginLogicalIdentity('acme', 'helper');
    expect(pluginInstallRelId(root)).toBe('helper');
    expect(pluginInstallRelId(enterprise)).toBe('_ns/acme/helper');
    expect(parsePluginInstallRelId('helper')).toEqual(root);
    expect(parsePluginInstallRelId('_ns/acme/helper')).toEqual(enterprise);
    expect(parsePluginInstallRelId('_ns/../helper')).toBeNull();
    expect(
      findInstalledGhostByIdentity(
        [
          { manifest: { id: 'helper' } },
          { manifest: { id: 'helper' }, namespace: 'acme' },
        ],
        enterprise,
      ),
    ).toEqual({ manifest: { id: 'helper' }, namespace: 'acme' });
  });

  it('resolves omitted namespace only when the ghostId is unique', () => {
    const root = { manifest: { id: 'helper' }, namespace: null };
    const enterprise = { manifest: { id: 'helper' }, namespace: 'acme' };
    expect(resolveInstalledGhost([root], 'helper')).toEqual({ status: 'unique', ghost: root });
    expect(resolveInstalledGhost([root, enterprise], 'helper').status).toBe('ambiguous');
    expect(resolveInstalledGhost([root, enterprise], 'helper', null)).toEqual({
      status: 'unique',
      ghost: root,
    });
    expect(resolveInstalledGhost([root, enterprise], 'helper', 'acme')).toEqual({
      status: 'unique',
      ghost: enterprise,
    });
    expect(formatInstalledGhostAmbiguity('helper', [root, enterprise])).toContain('root/helper');
  });

  it('reports an illegal namespace as missing instead of throwing', () => {
    expect(resolveInstalledGhost([], 'helper', 'Bad_Slug')).toEqual({ status: 'missing' });
    expect(resolveInstalledGhost([], 'helper', '../acme')).toEqual({ status: 'missing' });
  });

  it('addresses a pending legacy install with namespace null without treating it as a delivery root', () => {
    const pending = { manifest: { id: 'helper' }, namespaceState: 'pending' as const };
    const enterprise = { manifest: { id: 'helper' }, namespace: 'acme' };
    const root = { manifest: { id: 'helper' }, namespace: null };
    expect(resolveInstalledGhost([pending], 'helper')).toEqual({ status: 'unique', ghost: pending });
    expect(resolveInstalledGhost([pending], 'helper', null)).toEqual({ status: 'missing' });
    expect(resolveInstalledGhost([pending, enterprise], 'helper', null)).toEqual({
      status: 'unique', ghost: pending,
    });
    expect(resolveInstalledGhost([pending, root], 'helper', null)).toEqual({ status: 'unique', ghost: root });
    expect(findInstalledGhostForDeliveryTarget([pending], { ghostId: 'helper', namespace: null }))
      .toBeUndefined();
  });

  it('binds local updates to the selected instance even when approval states are identical', () => {
    const root = { manifest: { id: 'helper' }, dir: '/ghosts/helper', approval: { state: 'invalid' as const } };
    const enterprise = {
      manifest: { id: 'helper' }, dir: '/ghosts/_ns/acme/helper', namespace: 'acme',
      approval: { state: 'invalid' as const },
    };
    expect(findInstalledGhostForLocalUpdate([root, enterprise], 'helper', '_ns__acme__helper', 'invalid'))
      .toBe(enterprise);
    expect(findInstalledGhostForLocalUpdate([root, enterprise], 'helper', 'helper', 'invalid')).toBe(root);
    expect(findInstalledGhostForLocalUpdate([root, enterprise], 'helper', '_ns__acme__helper', 'legacy-unapproved'))
      .toBeUndefined();
    expect(findInstalledGhostForLocalUpdate([root, enterprise], 'other', 'helper', 'invalid'))
      .toBeUndefined();
  });

  it('does not let a delivery target inherit a same-name instance from another namespace', () => {
    const root = { manifest: { id: 'helper' }, namespace: null };
    const enterprise = { manifest: { id: 'helper' }, namespace: 'acme' };
    const cases = [
      [[root], { ghostId: 'helper' }, root],
      [[root, enterprise], { ghostId: 'helper' }, undefined],
      [[root, enterprise], { ghostId: 'helper', namespace: 'acme' }, enterprise],
      [[root, enterprise], { ghostId: 'helper', namespace: null }, root],
    ] as const;
    for (const [ghosts, target, expected] of cases) {
      expect(findInstalledGhostForDeliveryTarget(ghosts, target)).toEqual(expected);
    }
  });

  it('encodes vault-safe storage parts without moving root files', () => {
    const root = createPluginLogicalIdentity(null, 'helper');
    const enterprise = createPluginLogicalIdentity('acme', 'helper');
    expect(pluginStoragePart(root)).toBe('helper');
    expect(pluginStoragePart(enterprise)).toBe('_ns__acme__helper');
    expect(parsePluginStoragePart('helper')).toEqual(root);
    expect(parsePluginStoragePart('_ns__acme__helper')).toEqual(enterprise);
    expect(parsePluginStoragePart('_ns__/helper')).toBeNull();
    expect(parsePluginStoragePart('_ns__acme__helper__extra')).toBeNull();
    expect(isValidPluginStoragePart('_ns__acme__helper')).toBe(true);
    expect(isValidPluginStoragePart('../helper')).toBe(false);
    expect(pluginStoragePart(root)).not.toBe(pluginStoragePart(enterprise));
    const cases = [
      [{}, '_ns/acme/helper', '_ns__acme__helper'],
      [{ dir: '/userData/cindy-brain/helper' }, 'helper', 'helper'],
      [{ dir: '/userData/cindy-brain/_ns/acme/helper' }, '_ns/acme/helper', '_ns__acme__helper'],
    ] as const;
    for (const [physical, relId, storagePart] of cases) {
      const ghost = { manifest: { id: 'helper' }, namespace: 'acme', ...physical };
      expect(installedGhostPhysicalRelId(ghost)).toBe(relId);
      expect(installedGhostStoragePart(ghost)).toBe(storagePart);
    }
  });

  it('binds mutation tickets to the owner, physical installation and approval', () => {
    const ghost = {
      manifest: { id: 'helper' },
      dir: '/userData/cindy-brain/helper',
      namespace: 'acme',
      approval: { state: 'approved' as const, revision: 'receipt-1' },
    };
    const token = installedGhostMutationTargetToken(ghost, 'owner-1');
    expect(token).toBe(JSON.stringify([
      'owner-1', ghost.dir, 'helper', 'approved:receipt-1', { namespace: 'acme' },
    ]));
    expect(installedGhostMutationTargetToken({ ...ghost }, 'owner-1')).toBe(token);
    expect(installedGhostMutationTargetToken(ghost, 'owner-2')).not.toBe(token);
    for (const changed of [
      { ...ghost, dir: '/other/cindy-brain/helper' },
      { ...ghost, dir: '/userData/cindy-brain/_ns/acme/helper' },
      { ...ghost, approval: { state: 'approved' as const, revision: 'receipt-2' } },
      { ...ghost, namespace: null },
    ]) {
      expect(installedGhostMutationTargetToken(changed, 'owner-1')).not.toBe(token);
    }
  });

  it('keeps legacy, root and organization distinct in mutation tickets', () => {
    const ghost = {
      manifest: { id: 'helper' }, dir: '/userData/cindy-brain/helper',
      approval: { state: 'approved' as const, revision: 'receipt-1' },
    };
    const namespaces = [{}, { namespace: null }, { namespace: 'acme' }];
    const tokens = namespaces.map((namespace) =>
      installedGhostMutationTargetToken({ ...ghost, ...namespace }, 'owner-1'));
    expect(new Set(tokens).size).toBe(3);
    for (const state of ['legacy-unapproved', 'invalid'] as const) {
      expect(installedGhostMutationTargetToken({ ...ghost, approval: { state } }, 'owner-1')).toBeNull();
    }
  });

  it('addresses an in-place install by its instance key, not a logical alias', () => {
    const stamped = {
      manifest: { id: 'helper' }, namespace: 'acme',
      dir: '/userData/cindy-brain/helper',
      instanceKey: 'helper',
    };
    expect(findInstalledGhostByInstanceId([stamped], 'helper')).toBe(stamped);
    expect(findInstalledGhostByInstanceId([stamped], '_ns/acme/helper')).toBeUndefined();
    expect(findInstalledGhostByInstanceId([stamped], '_ns__acme__helper')).toBeUndefined();
  });

  it('resolves UI instance ids by physical storage part first', () => {
    const root = {
      manifest: { id: 'helper' },
      namespace: null,
      dir: '/userData/cindy-brain/helper',
    };
    const enterprise = {
      manifest: { id: 'helper' },
      namespace: 'acme',
      dir: '/userData/cindy-brain/_ns/acme/helper',
    };
    const inPlace = {
      manifest: { id: 'xd-feishu' },
      namespace: 'xd',
      dir: '/userData/cindy-brain/xd-feishu',
    };
    const ghosts = [root, enterprise, inPlace];

    expect(isGhostInstanceId('helper')).toBe(true);
    expect(isGhostInstanceId('_ns__acme__helper')).toBe(true);
    expect(isGhostInstanceId('_ns/acme/helper')).toBe(true);
    expect(isGhostInstanceId('../helper')).toBe(false);
    expect(parsePluginInstanceId('helper')).toEqual({ namespace: null, ghostId: 'helper' });
    expect(parsePluginInstanceId('_ns/acme/helper')).toEqual({ namespace: 'acme', ghostId: 'helper' });
    expect(parsePluginInstanceId('_ns__acme__helper')).toEqual({
      namespace: 'acme',
      ghostId: 'helper',
    });
    expect(findInstalledGhostByInstanceId(ghosts, 'helper')).toBe(root);
    expect(findInstalledGhostByInstanceId(ghosts, '_ns__acme__helper')).toBe(enterprise);
    expect(findInstalledGhostByInstanceId(ghosts, 'xd-feishu')).toBe(inPlace);
  });

  it('does not derive physical mutation keys from an in-place logical identity', () => {
    const inPlace = {
      manifest: { id: 'xd-feishu' },
      namespace: 'xd',
      dir: '/userData/cindy-brain/xd-feishu',
    };
    expect(pluginInstallRelId(installedGhostLogicalIdentity(inPlace))).toBe('_ns/xd/xd-feishu');
    expect(pluginStoragePart(installedGhostLogicalIdentity(inPlace))).toBe('_ns__xd__xd-feishu');
    expect(installedGhostPhysicalKeys(inPlace)).toEqual({
      relId: 'xd-feishu',
      storagePart: 'xd-feishu',
    });
    expect(
      installedGhostPhysicalKeys({
        manifest: { id: 'helper' },
        namespace: 'acme',
        dir: '/userData/cindy-brain/_ns/acme/helper',
      }),
    ).toEqual({
      relId: '_ns/acme/helper',
      storagePart: '_ns__acme__helper',
    });
  });


  it('uses JSON-safe ledger keys that distinguish same-name identities', () => {
    expect(pluginLedgerRecordKey({ ghostId: 'helper' })).toBe('helper');
    expect(pluginLedgerRecordKey({ ghostId: 'helper', namespace: null })).toBe('helper');
    expect(pluginLedgerRecordKey({ ghostId: 'helper', namespace: 'acme' })).toBe(
      '_ns__acme__helper',
    );
  });

  it('only treats the same command as a conflict inside one namespace', () => {
    const root = { manifest: { id: 'helper', command: 'Draw' }, namespace: null as string | null };
    const org = {
      manifest: { id: 'helper', command: 'draw' },
      namespace: 'acme',
      dir: '/brain/_ns/acme/helper',
    };
    expect(
      findConflictingGhostCommand([root], 'Draw', { incomingNamespace: 'acme' }),
    ).toBeUndefined();
    expect(findConflictingGhostCommand([root], 'Draw', { incomingNamespace: null })).toBe(root);
    expect(
      findConflictingGhostCommand([root, org], 'Draw', {
        incomingNamespace: 'acme',
        exemptPhysicalRelId: '_ns/acme/helper',
      }),
    ).toBeUndefined();
    const legacy = { manifest: { id: 'old', command: 'Draw' } };
    expect(findConflictingGhostCommand([legacy], 'draw', { incomingNamespace: null })).toBe(
      legacy,
    );
  });

  it('canonicalizes library keys to the physical storage part', () => {
    expect(resolvePluginLibraryStorageKey('helper')).toBe('helper');
    expect(resolvePluginLibraryStorageKey('_ns/acme/helper')).toBe('_ns__acme__helper');
    expect(resolvePluginLibraryStorageKey('_ns__acme__helper')).toBe('_ns__acme__helper');
    expect(
      resolvePluginLibraryStorageKey('_ns/xd/xd-feishu', {
        manifest: { id: 'xd-feishu' },
        dir: '/brain/xd-feishu',
        namespace: 'xd',
      }),
    ).toBe('xd-feishu');
    expect(resolvePluginLibraryStorageKey('not a plugin')).toBeNull();
  });

});

describe('plugin instance query', () => {
  it('treats a bare ghost id as ambiguous when two instances share it', () => {
    const root = { manifest: { id: 'helper' }, namespace: null, dir: '/ghosts/helper', instanceKey: 'helper' };
    const org = {
      manifest: { id: 'helper' }, namespace: 'acme', dir: '/ghosts/_ns/acme/helper', instanceKey: '_ns__acme__helper',
    };
    expect(resolvePluginInstanceQuery([root, org], 'helper')).toMatchObject({ status: 'unique', ghost: root });
    expect(resolvePluginInstanceQuery([root, org], 'helper', null)).toMatchObject({ status: 'unique', ghost: root });
    expect(resolvePluginInstanceQuery([root, org], 'helper', 'acme')).toMatchObject({ status: 'unique', ghost: org });
    expect(resolvePluginInstanceQuery([root, org], '_ns__acme__helper')).toMatchObject({ status: 'unique', ghost: org });
    const namedRoot = { ...root, instanceKey: '_root__helper', dir: '/ghosts/_ns/_root/helper' };
    const namedOrg = { ...org, instanceKey: '_ns__acme__helper' };
    expect(resolvePluginInstanceQuery([namedRoot, namedOrg], 'helper').status).toBe('ambiguous');
    expect(resolvePluginInstanceQuery([namedRoot, namedOrg], '_root__helper')).toMatchObject({ status: 'unique', ghost: namedRoot });
  });
});

describe('organization market placement', () => {
  it('allows a namespaced organization install', () => {
    expect(organizationMarketPlacementError({
      scope: 'organization',
      requestedNamespace: 'acme',
      installedRelId: '_ns/acme/helper',
    })).toBeNull();
  });

  it('refuses to retarget an organization directory at root', () => {
    expect(organizationMarketPlacementError({
      scope: 'public',
      requestedNamespace: null,
      installedRelId: '_ns/acme/helper',
    })).toBe('不能把企业插件更新成 root');
  });

  it('refuses a new root install for an organization plugin', () => {
    expect(organizationMarketPlacementError({
      scope: 'organization',
      requestedNamespace: null,
      installedRelId: null,
    })).toBe('企业插件缺少 namespace，不能按 root 安装');
  });

  it('allows a public root install', () => {
    expect(organizationMarketPlacementError({
      scope: 'public',
      requestedNamespace: null,
      installedRelId: 'helper',
    })).toBeNull();
  });
});

describe('blocked instance registry', () => {
  it('refuses every market install and update while the registry is blocked', () => {
    expect(blockedInstanceRegistryMarketError(true)).toBe('插件注册表暂不可用，市场安装和更新已暂停，请稍后重试');
    expect(blockedInstanceRegistryMarketError(false)).toBeNull();
  });
});

describe('findInstalledRootGhostForFileImport', () => {
  const ghost = (overrides: Record<string, unknown>) => ({
    manifest: { id: 'helper' },
    ...overrides,
  });

  it('updates a confirmed or unconfirmed root and a pending legacy directory', () => {
    const fresh = ghost({ namespace: null, namespaceState: 'confirmed', instanceKey: '_root__helper' });
    const legacy = ghost({ namespaceState: 'pending', instanceKey: 'helper' });
    const unconfirmed = ghost({ namespace: null, namespaceState: 'unconfirmed', instanceKey: '_root__helper' });
    expect(findInstalledRootGhostForFileImport([fresh], 'helper')).toBe(fresh);
    expect(findInstalledRootGhostForFileImport([legacy], 'helper')).toBe(legacy);
    expect(findInstalledRootGhostForFileImport([unconfirmed], 'helper')).toBe(unconfirmed);
  });

  it('does not select a confirmed or namespaced organization install', () => {
    const named = ghost({
      manifest: { id: 'xd-feishu' },
      namespace: 'xd',
      namespaceState: 'confirmed',
      instanceKey: 'xd-feishu',
    });
    const relocated = ghost({ namespace: 'xd', namespaceState: 'confirmed', instanceKey: '_ns__xd__helper' });
    expect(findInstalledRootGhostForFileImport([named], 'xd-feishu')).toBeNull();
    expect(findInstalledRootGhostForFileImport([relocated], 'helper')).toBeNull();
  });

  it('returns null when two roots would match', () => {
    const fresh = ghost({ namespace: null, namespaceState: 'confirmed', instanceKey: '_root__helper' });
    const legacy = ghost({ namespaceState: 'pending', instanceKey: 'helper' });
    expect(findInstalledRootGhostForFileImport([fresh, legacy], 'helper')).toBeNull();
  });
});


describe('local file import identity', () => {
  it('updates only the confirmed local instance alongside root and enterprise installs', () => {
    const root = { manifest: { id: 'helper' }, namespace: null, namespaceState: 'confirmed' as const };
    const org = { ...root, namespace: 'xd' };
    const local = { ...root, namespace: 'local' };
    expect(findInstalledLocalGhostForFileImport([root, org], 'helper')).toBeNull();
    expect(findInstalledLocalGhostForFileImport([root, org, local], 'helper')).toBe(local);
    expect(findInstalledLocalGhostForFileImport([{ ...local, namespaceState: 'pending' }], 'helper')).toBeNull();
    expect(findInstalledLocalGhostForFileImport([local, { ...local }], 'helper')).toBeNull();
  });
});
