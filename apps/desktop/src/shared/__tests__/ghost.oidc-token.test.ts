import { describe, expect, it } from 'vitest';

import {
  diffGhostPermissionItems,
  ghostPermissionBaselineKey,
  ghostPermissionItems,
  unreviewedGhostPermissionItems,
  validateGhostManifest,
  type GhostManifest,
} from '../ghost.js';

function manifest(secret: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return {
    schemaVersion: 2,
    id: 'plugin-a',
    name: 'Plugin A',
    version: '1.0.0',
    entry: 'main.js',
    slots: ['tool', 'network'],
    tools: [{ name: 'whoami_a', description: 'Show the current enterprise identity' }],
    network: {
      hosts: ['service-a.x.test', 'other.x.test'],
      secrets: [
        {
          key: 'cindy_identity',
          label: 'Cindy Enterprise Identity',
          source: 'oidc-token',
          inject: {
            header: 'Authorization',
            format: 'Bearer {value}',
            hosts: ['service-a.x.test'],
          },
          ...secret,
        },
      ],
    },
    ...extra,
  };
}

describe('ghost manifest oidc-token source', () => {
  it('accepts the fixed Host-managed form without settingsHtml', () => {
    const result = validateGhostManifest(manifest({}));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.manifest.network?.secrets?.[0]).toMatchObject({
      source: 'oidc-token',
      inject: {
        header: 'Authorization',
        format: 'Bearer {value}',
        hosts: ['service-a.x.test'],
      },
    });
    expect(ghostPermissionItems(result.manifest)).toContainEqual(
      expect.objectContaining({
        key: 'network:secret:cindy_identity:oidc-token',
        labelKey: 'networkSecretOrganizationIdentity',
      }),
    );
  });

  it.each([
    [{ inject: { header: 'Authorization', format: 'Bearer {value}' } }, 'inject.hosts'],
    [{ inject: { header: 'Authorization', format: 'Bearer {value}', hosts: [] } }, 'inject.hosts'],
    [{ inject: { header: 'X-Identity', format: 'Bearer {value}', hosts: ['service-a.x.test'] } }, 'Authorization'],
    [{ inject: { header: 'Authorization', format: '{value}', hosts: ['service-a.x.test'] } }, 'Bearer'],
    [{ url: 'https://service-a.x.test/settings' }, 'url'],
    [{ input: 'ghost' }, 'input'],
    [
      {
        exchange: {
          url: 'https://service-a.x.test/token',
          bodyFormat: '{"token":"{value}"}',
          tokenPath: 'token',
        },
      },
      'exchange',
    ],
    [
      {
        oauth: {
          authorizeUrl: 'https://service-a.x.test/authorize',
          tokenUrl: 'https://service-a.x.test/token',
        },
      },
      'oauth',
    ],
  ])('rejects an unsafe or ambiguous declaration', (secret, reason) => {
    const result = validateGhostManifest(manifest(secret));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain(reason);
  });

  it('rejects setup references because there is no user configuration action', () => {
    const result = validateGhostManifest(
      manifest({}, { setup: { requires: [{ anyOf: ['secret:cindy_identity'] }] } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('oidc-token');
  });

  it('rejects wildcard injection hosts for Connection JWTs', () => {
    const raw = manifest({}) as ReturnType<typeof manifest> & {
      network: {
        hosts: string[];
        secrets: Array<{ inject: { hosts: string[] } }>;
      };
    };
    raw.network.hosts = ['*.x.test'];
    raw.network.secrets[0]!.inject.hosts = ['*.x.test'];

    const result = validateGhostManifest(raw);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('不允许通配');
  });

  describe('permission item', () => {
    function parsed(hosts: string[], label = 'Cindy Identity', networkHosts = ['a.x.test', 'b.x.test', 'c.x.test']): GhostManifest {
      const result = validateGhostManifest(
        manifest({ label, inject: { header: 'Authorization', format: 'Bearer {value}', hosts } }, {
          network: {
            hosts: networkHosts,
            secrets: [
              { key: 'cindy_identity', label, source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}', hosts } },
            ],
          },
        }),
      );
      if (!result.ok) throw new Error(result.reason);
      return result.manifest;
    }
    const identity = (m: GhostManifest) =>
      ghostPermissionItems(m).find((item) => item.key === 'network:secret:cindy_identity:oidc-token')!;

    it('keeps the same shape as main without listing receiving hosts', () => {
      expect(identity(parsed(['B.x.test', 'a.x.test']))).toStrictEqual({
        key: 'network:secret:cindy_identity:oidc-token',
        kind: 'network',
        labelKey: 'networkSecretOrganizationIdentity',
        labelArgs: { name: 'Cindy Identity' },
        detailKey: 'networkSecretOrganizationIdentityDetail',
      });
    });

    it('does not ask again when receiving hosts change within the declared network hosts', () => {
      const before = parsed(['a.x.test']);
      const after = parsed(['a.x.test', 'c.x.test']);
      const diff = diffGhostPermissionItems(before, after);
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(unreviewedGhostPermissionItems(before, undefined, after)).toEqual([]);
      expect(diffGhostPermissionItems(before, parsed(['b.x.test', 'A.x.test'])).added).toEqual([]);
    });

    it('asks again through the network host row when a new network host is added', () => {
      const before = parsed(['a.x.test'], 'Cindy Identity', ['a.x.test']);
      const after = parsed(['a.x.test', 'd.x.test'], 'Cindy Identity', ['a.x.test', 'd.x.test']);
      const added = diffGhostPermissionItems(before, after).added.map((item) => item.key);
      expect(added).toEqual(['network:host:d.x.test']);
      expect(unreviewedGhostPermissionItems(before, undefined, after).map((item) => item.key))
        .toEqual(['network:host:d.x.test']);
    });

    it('counts a changed credential label as a change', () => {
      const diff = diffGhostPermissionItems(parsed(['a.x.test'], 'One'), parsed(['a.x.test'], 'Two'));
      expect([...diff.added, ...diff.removed].map((item) => item.key)).toContain('network:secret:cindy_identity:oidc-token');
    });

    it('produces an empty diff and equal baseline for the same manifest on both sides', () => {
      const same = parsed(['b.x.test', 'a.x.test']);
      const again = parsed(['b.x.test', 'a.x.test']);
      const diff = diffGhostPermissionItems(same, again);
      expect(diff.added).toEqual([]);
      expect(diff.removed).toEqual([]);
      expect(ghostPermissionBaselineKey(same)).toBe(ghostPermissionBaselineKey(again));
      expect(unreviewedGhostPermissionItems(same, same, again)).toEqual([]);
    });
  });
});
