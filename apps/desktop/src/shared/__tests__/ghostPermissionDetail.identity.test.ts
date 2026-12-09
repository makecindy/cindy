import { describe, expect, it } from 'vitest';

import type { GhostPermissionItem } from '../ghost.js';
import {
  consentPluginIdentitySource,
  installedPluginIdentitySource,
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

describe('identity source of an install or update confirmation', () => {
  it('follows the market scope the Host attaches to a market install', () => {
    expect(consentPluginIdentitySource({ origin: 'market', pluginScope: 'public', installationSource: { kind: 'official' } }))
      .toBe('public');
    expect(consentPluginIdentitySource({ origin: 'market', pluginScope: 'organization', installationSource: { kind: 'market' } }))
      .toBe('organization');
  });

  it('never words an organization market plugin as a public one when the scope is missing', () => {
    expect(consentPluginIdentitySource({ origin: 'market', installationSource: { kind: 'market' } })).toBeUndefined();
    expect(consentPluginIdentitySource({ origin: 'market', installationSource: { kind: 'official' } })).toBeUndefined();
    expect(consentPluginIdentitySource({ origin: 'market', installationSource: { kind: 'organization', namespace: 'acme' } }))
      .toBe('organization');
  });

  it('uses the installed source for capability confirmations of installed plugins', () => {
    expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind: 'market' } })).toBe('public');
    expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind: 'organization' } })).toBe('organization');
    for (const kind of ['official', 'third-party', 'local', 'unknown', undefined]) {
      expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind } })).toBeUndefined();
    }
  });

  it('treats only a Forge copy into the local namespace as a debug copy', () => {
    expect(consentPluginIdentitySource({ origin: 'forge', installationSource: { kind: 'local' }, target: { namespace: 'local' } }))
      .toBe('public');
    expect(consentPluginIdentitySource({ origin: 'forge', installationSource: { kind: 'local' }, target: { namespace: 'acme' } }))
      .toBeUndefined();
    expect(consentPluginIdentitySource({ origin: 'local-file', installationSource: { kind: 'local' }, target: { namespace: 'local' } }))
      .toBeUndefined();
    expect(consentPluginIdentitySource({ origin: 'forge', installationSource: { kind: 'local' } })).toBeUndefined();
  });
});

describe('identity source of an installed plugin', () => {
  it('maps installation sources and recognises Forge debug copies', () => {
    expect(installedPluginIdentitySource({ installationSource: { kind: 'market' } })).toBe('public');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'organization' } })).toBe('organization');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'local' }, namespace: 'local',
      publishingSource: { kind: 'local', source: 'agent-forge' } })).toBe('public');
    expect(installedPluginIdentitySource({ installationSource: { kind: 'local' }, namespace: 'local',
      publishingSource: { kind: 'local', source: 'manual' } })).toBeUndefined();
    expect(installedPluginIdentitySource({ installationSource: { kind: 'official' } })).toBeUndefined();
    expect(installedPluginIdentitySource({ installationSource: { kind: 'unknown' } })).toBeUndefined();
    expect(installedPluginIdentitySource({})).toBeUndefined();
  });
});
