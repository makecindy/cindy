import { describe, expect, it } from 'vitest';

import type { GhostPermissionItem } from '../ghost.js';
import {
  consentPluginIdentitySource,
  installedPluginIdentitySource,
  permissionItemDisplayedDetail,
  permissionItemTitle,
} from '../ghostPermissionDetail.js';

const t = (key: string, args?: Record<string, unknown>) =>
  `${key}${args ? `|${args.name ?? ''}|${args.hosts ?? ''}` : ''}`;

const identity: GhostPermissionItem = {
  key: 'network:secret:id:oidc-token',
  kind: 'network',
  labelKey: 'networkSecretOrganizationIdentity',
  labelArgs: { name: 'Cindy Identity', hosts: 'a.x.test, b.x.test' },
  detailKey: 'networkSecretOrganizationIdentityDetail',
  detail: 'a.x.test\nb.x.test',
};

describe('identity permission title by install source', () => {
  it('uses the public wording for public plugins', () => {
    expect(permissionItemTitle(identity, t, 'public'))
      .toBe('settings.ghosts.perm.networkSecretPublicIdentity|Cindy Identity|a.x.test, b.x.test');
  });

  it('keeps the organization identity wording and adds hosts for organization plugins', () => {
    expect(permissionItemTitle(identity, t, 'organization'))
      .toBe('settings.ghosts.perm.networkSecretOrganizationIdentityHosts|Cindy Identity|a.x.test, b.x.test');
  });

  it('uses the neutral wording when the source is unknown', () => {
    expect(permissionItemTitle(identity, t))
      .toBe('settings.ghosts.perm.networkSecretIdentityHosts|Cindy Identity|a.x.test, b.x.test');
  });

  it('keeps the legacy label when hosts are absent and leaves other items alone', () => {
    const legacy = { ...identity, labelArgs: { name: 'Cindy Identity' } };
    expect(permissionItemTitle(legacy, t, 'public'))
      .toBe('settings.ghosts.perm.networkSecretOrganizationIdentity|Cindy Identity|');
    const other: GhostPermissionItem = { key: 'fs', kind: 'fs', labelKey: 'fsWrite' };
    expect(permissionItemTitle(other, t, 'public')).toBe('settings.ghosts.perm.fsWrite');
  });

});

describe('receiving hosts of the identity permission', () => {
  it('shows the hosts only in the title once the title lists them, and keeps them in the item data', () => {
    expect(permissionItemDisplayedDetail(identity)).toBeUndefined();
    expect(identity.detail).toBe('a.x.test\nb.x.test');
    expect(permissionItemDisplayedDetail({ ...identity, labelArgs: { name: 'Cindy Identity' } })).toBe('a.x.test\nb.x.test');
    const oauth: GhostPermissionItem = { key: 'network:secret:gh', kind: 'network', labelKey: 'networkSecretOauth', detail: 'repo' };
    expect(permissionItemDisplayedDetail(oauth)).toBe('repo');
  });
});

describe('identity source of an install or update confirmation', () => {
  it('follows the market scope the Host attaches to a market install', () => {
    expect(consentPluginIdentitySource({ origin: 'market', pluginScope: 'public', installationSource: { kind: 'official' } }))
      .toBe('public');
    expect(consentPluginIdentitySource({ origin: 'market', pluginScope: 'organization', installationSource: { kind: 'market' } }))
      .toBe('organization');
  });

  it('keeps the enterprise wording for market and Forge confirmations that carry no scope', () => {
    for (const kind of ['market', 'official', 'organization', undefined]) {
      expect(consentPluginIdentitySource({ origin: 'market', installationSource: { kind } })).toBe('organization');
    }
    expect(consentPluginIdentitySource({ origin: 'forge', installationSource: { kind: 'local' } })).toBe('organization');
  });

  it('follows the scope the desktop attaches to a Forge install', () => {
    expect(consentPluginIdentitySource({ origin: 'forge', pluginScope: 'public', installationSource: { kind: 'local' } }))
      .toBe('public');
    expect(consentPluginIdentitySource({ origin: 'forge', pluginScope: 'organization', installationSource: { kind: 'local' } }))
      .toBe('organization');
  });

  it('keeps the enterprise wording for local files and third-party sources, which are never public market plugins', () => {
    for (const kind of ['local', 'third-party', 'organization']) {
      expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind } })).toBe('organization');
      expect(consentPluginIdentitySource({ origin: 'custom-market', installationSource: { kind } })).toBe('organization');
    }
  });

  it('uses the installed source for capability confirmations and stays neutral only when it may be public', () => {
    expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind: 'market' } })).toBe('public');
    for (const kind of ['official', 'unknown', undefined]) {
      expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind } })).toBeUndefined();
    }
  });
});

describe('identity source of an installed plugin', () => {
  it('uses the public wording only for public market installs and personal Forge debug copies', () => {
    expect(installedPluginIdentitySource({ installationSource: { kind: 'market' } })).toBe('public');
    expect(installedPluginIdentitySource({ publishingSource: { kind: 'public-market' } })).toBe('public');
    const forgeLocal = { installationSource: { kind: 'local' }, namespace: 'local',
      publishingSource: { kind: 'local', source: 'agent-forge' } };
    expect(installedPluginIdentitySource(forgeLocal, 'personal')).toBe('public');
    expect(installedPluginIdentitySource(forgeLocal, 'org')).toBe('organization');
    expect(installedPluginIdentitySource(forgeLocal)).toBe('organization');
  });

  it('keeps the enterprise wording for every other installed plugin', () => {
    expect(installedPluginIdentitySource({ installationSource: { kind: 'organization' } }, 'personal')).toBe('organization');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'local' }, namespace: 'acme',
      publishingSource: { kind: 'local', source: 'agent-forge' } }, 'personal')).toBe('organization');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'local' }, namespace: 'local',
      publishingSource: { kind: 'local', source: 'manual' } }, 'personal')).toBe('organization');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'unknown' }, namespace: null }, 'personal')).toBe('organization');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'official' } }, 'personal')).toBe('organization');
    expect(installedPluginIdentitySource({}, 'personal')).toBe('organization');
  });

  it('renders the enterprise row exactly like main plus the receiving hosts', () => {
    const zh = (key: string, args?: Record<string, unknown>) => key === 'settings.ghosts.perm.networkSecretOrganizationIdentityHosts'
      ? `将使用你的 Cindy 企业身份作为凭证「${String(args?.name)}」，仅发送给 ${String(args?.hosts)}` : key;
    expect(permissionItemTitle(identity, zh, installedPluginIdentitySource({ installationSource: { kind: 'local' }, namespace: 'acme' }, 'org')))
      .toBe('将使用你的 Cindy 企业身份作为凭证「Cindy Identity」，仅发送给 a.x.test, b.x.test');
  });
});
