import { describe, expect, it } from 'vitest';

import type { GhostPermissionItem } from '../ghost.js';
import { permissionItemTitle, pluginIdentitySourceFromInstallation } from '../ghostPermissionDetail.js';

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

  it('maps installation source kinds', () => {
    expect(pluginIdentitySourceFromInstallation('official')).toBe('public');
    expect(pluginIdentitySourceFromInstallation('market')).toBe('public');
    expect(pluginIdentitySourceFromInstallation('organization')).toBe('organization');
    for (const kind of ['third-party', 'local', 'unknown', undefined]) {
      expect(pluginIdentitySourceFromInstallation(kind)).toBeUndefined();
    }
  });
});
