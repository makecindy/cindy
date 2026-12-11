import { describe, expect, it } from 'vitest';

import {
  FIRST_PARTY_ALIAS_GHOST_IDS,
  isTrustedMivoSecretAlias,
  authorizeGhostHostPrimitive,
  authorizeGhostTokenBroker,
  resolveGhostFirstPartyPrivilege,
  byokModelRelayOrganization,
  type GhostFirstPartyFacts,
  type GhostFirstPartyMarketRecord,
} from '../ghostFirstPartyPrivilege.js';

const CURRENT_ORG = { organizationId: 'org-acme', pluginPrefix: 'acme' as const, orgSlug: 'acme' as const };

const BUNDLED_NON_OFFICIAL_IDS = [
  '163-mail',
  'google-calendar',
  'google-drive',
  'google-gmail',
  'google-sheets',
  'icloud-mail',
  'ios-simulator',
  'qq-mail',
  'yahoo-mail',
  'world-bank-open-data',
  'taptap-maker',
  'x-manager',
] as const;

function facts(partial: Partial<GhostFirstPartyFacts> & Pick<GhostFirstPartyFacts, 'ghostId'>): GhostFirstPartyFacts {
  const namespace = partial.namespace !== undefined ? partial.namespace :
    !partial.builtin && partial.marketRecord?.scope === 'organization'
      ? partial.currentOrganization?.orgSlug ?? 'acme' : null;
  return {
    builtin: false,
    namespace,
    marketRecord: null,
    currentOrganization: null,
    installOrigin: 'manual',
    ...(partial.builtin && ['xd-feishu', 'xd-atlassian', 'xd-mivo', 'cindy-web-search', 'cindy-art'].includes(partial.ghostId)
      ? {
          trustedSource: {
            kind: 'builtin-official' as const,
            ghostId: partial.ghostId,
            namespace,
            packageSha256: 'a'.repeat(64),
          },
          approvedPackageSha256: 'a'.repeat(64),
        }
      : {}),
    ...partial,
  };
}

function market(
  partial: Partial<GhostFirstPartyMarketRecord> & Pick<GhostFirstPartyMarketRecord, 'scope'>,
): GhostFirstPartyMarketRecord {
  return {
    organizationId: partial.scope === 'organization' ? (partial.organizationId ?? 'org-acme') : null,
    source: 'market',
    installed: true,
    sha256: 'a'.repeat(64),
    approvedPackageSha256: 'a'.repeat(64),
    ...partial,
  };
}

describe('resolveGhostFirstPartyPrivilege', () => {
  it.each(['cindy-art', 'xd-feishu', 'helper'])('does not grant Broker to a local copy named %s', ghostId => {
    expect(authorizeGhostTokenBroker(ghostId, { kind: 'ready', facts: facts({
      ghostId, namespace: 'local', builtin: true, installOrigin: 'agent-forge', currentOrganization: CURRENT_ORG,
      marketRecord: market({ scope: 'public' }),
    }) })).toBe(false);
  });
  it('does not treat pluginPrefix as the organization namespace', () => {
    const currentOrganization = { organizationId: 'org-1', orgSlug: 'org-abcdefgh', pluginPrefix: 'acme' };
    const marketRecord = market({ scope: 'organization', organizationId: 'org-1' });
    expect(resolveGhostFirstPartyPrivilege(facts({
      ghostId: 'helper', namespace: 'org-abcdefgh', currentOrganization, marketRecord,
    })).brokerEligible).toBe(true);
    expect(resolveGhostFirstPartyPrivilege(facts({
      ghostId: 'helper', namespace: 'acme', currentOrganization, marketRecord,
    })).brokerEligible).toBe(false);
    expect(authorizeGhostTokenBroker('helper', { kind: 'ready', facts: facts({
      ghostId: 'helper', namespace: 'org-abcdefgh', currentOrganization, marketRecord,
    }) })).toBe(true);
  });

  it.each(['xd', null])('retains the trusted Mivo alias with an old token and namespace %s', (namespace) => {
    const trusted = facts({ ghostId: 'xd-mivo', namespace,
      currentOrganization: { organizationId: 'org-xd', orgSlug: null, pluginPrefix: 'xd' },
      marketRecord: market({ scope: 'organization', organizationId: 'org-xd' }),
    });
    expect(isTrustedMivoSecretAlias(trusted, namespace === null)).toBe(true);
    expect(isTrustedMivoSecretAlias({ ...trusted,
      currentOrganization: { organizationId: 'org-xd', orgSlug: 'other', pluginPrefix: 'xd' },
    }, namespace === null)).toBe(true);
    expect(isTrustedMivoSecretAlias({ ...trusted,
      marketRecord: market({ scope: 'organization', organizationId: 'org-other' }),
    }, namespace === null)).toBe(false);
  });

  it('binds the Mivo historical key to a real XD installation, not the plugin name', () => {
    const xdOrganization = { organizationId: 'org-xd', orgSlug: 'xd', pluginPrefix: 'xd' };
    const trusted = facts({
      ghostId: 'xd-mivo', namespace: 'xd', currentOrganization: xdOrganization,
      marketRecord: market({ scope: 'organization', organizationId: 'org-xd' }),
    });
    expect(isTrustedMivoSecretAlias(trusted, false)).toBe(true);
    expect(isTrustedMivoSecretAlias({ ...trusted, namespace: null }, true)).toBe(true);
    expect(isTrustedMivoSecretAlias({ ...trusted, namespace: null }, false)).toBe(false);
    expect(isTrustedMivoSecretAlias({ ...trusted, installOrigin: 'agent-forge', marketRecord: null }, true)).toBe(false);
    expect(isTrustedMivoSecretAlias({ ...trusted, currentOrganization: CURRENT_ORG }, false)).toBe(false);
    expect(isTrustedMivoSecretAlias({ ...trusted, marketRecord: market({ scope: 'organization', organizationId: 'org-xd', source: 'legacy-adopted' }) }, false)).toBe(false);
    expect(isTrustedMivoSecretAlias({ ...trusted, marketRecord: market({ scope: 'organization', organizationId: 'org-xd', approvedPackageSha256: null }) }, false)).toBe(false);
  });
  it.each(['xd-feishu', 'xd-atlassian', 'cindy-art'])('rejects bundled %s without enterprise binding', ghostId => {
    expect(resolveGhostFirstPartyPrivilege(facts({ ghostId, builtin: true }))).toMatchObject({
      brokerEligible: false, hostPrimitiveEligible: false, basis: 'denied-unknown-origin',
    });
  });

  it('denies bundled plugins that miss the static official table, including x-manager reclaimPort', () => {
    for (const ghostId of BUNDLED_NON_OFFICIAL_IDS) {
      expect(
        resolveGhostFirstPartyPrivilege(facts({ ghostId, builtin: true })),
        ghostId,
      ).toEqual({
        brokerEligible: false,
        hostPrimitiveEligible: false,
        basis: 'denied-unknown-origin',
      });
    }
    expect(
      resolveGhostFirstPartyPrivilege(facts({ ghostId: 'x-manager', builtin: true })).hostPrimitiveEligible,
    ).toBe(false);
  });

  it('denies alias ids that are not the real builtin seed', () => {
    for (const ghostId of FIRST_PARTY_ALIAS_GHOST_IDS) {
      expect(resolveGhostFirstPartyPrivilege(facts({ ghostId }))).toEqual({
        brokerEligible: false,
        hostPrimitiveEligible: false,
        basis: 'denied-unknown-origin',
      });
    }
    expect(
      resolveGhostFirstPartyPrivilege(facts({ ghostId: 'xd-mivo', builtin: true })),
    ).toMatchObject({ basis: 'denied-unknown-origin', brokerEligible: false });
  });

  it('rejects public market packages regardless of official resource evidence', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'cindy-art',
          marketRecord: market({ scope: 'public', organizationId: null, source: 'market' }),
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'google-gmail',
          marketRecord: market({ scope: 'public', organizationId: null, source: 'market' }),
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('does not treat custom-market public scope as a trust statement', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'google-gmail',
          marketRecord: market({
            scope: 'public',
            organizationId: null,
            source: 'local-market',
          }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('denies server-market personal scope', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({
            scope: 'personal',
            organizationId: null,
            source: 'market',
          }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('gives current-org market plugins broker but not host primitives', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'market-organization-current',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'helper',
          marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
          currentOrganization: { organizationId: 'org-acme', pluginPrefix: null, orgSlug: 'acme' },
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'market-organization-current',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'xd-feishu',
          namespace: 'xd',
          marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
          currentOrganization: { organizationId: 'org-acme', pluginPrefix: 'xd', orgSlug: 'xd' },
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'market-organization-current',
    });
  });

  it('denies organization broker when the namespace is not the current org slug', () => {
    expect(resolveGhostFirstPartyPrivilege(facts({
      ghostId: 'helper',
      namespace: 'other',
      marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
      currentOrganization: CURRENT_ORG,
    }))).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-foreign-org',
    });
  });

  it('denies same-manifest organization packages when Release and approved package bytes differ', () => {
    const sameManifestDifferentBytes = market({
      scope: 'organization',
      organizationId: 'org-acme',
      sha256: 'a'.repeat(64),
      approvedPackageSha256: 'b'.repeat(64),
    });

    expect(
      authorizeGhostTokenBroker('acme-feishu', {
        kind: 'ready',
        facts: facts({
          ghostId: 'acme-feishu',
          marketRecord: sameManifestDifferentBytes,
          currentOrganization: CURRENT_ORG,
        }),
      }),
    ).toBe(false);
  });

  it('denies organization Broker for a legacy receipt without package SHA', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({
            scope: 'organization',
            organizationId: 'org-acme',
            approvedPackageSha256: null,
          }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('does not let an official-looking name veto a trusted current-org market plugin', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'xd-evil',
          namespace: 'acme',
          marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'market-organization-current',
    });
  });

  it('denies another organization market package', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({ scope: 'organization', organizationId: 'org-other' }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-foreign-org',
    });
  });

  it('does not raise a custom-market package to broker', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({
            scope: 'personal',
            organizationId: null,
            source: 'local-market',
          }),
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('grants Broker-only self-test to an explicit Forge install under the current organization prefix', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          currentOrganization: CURRENT_ORG,
          namespace: 'acme',
          installOrigin: 'agent-forge',
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'forge-current-org',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          marketRecord: market({
            scope: 'personal',
            organizationId: null,
            source: 'local-market',
          }),
          currentOrganization: CURRENT_ORG,
          namespace: 'acme',
          installOrigin: 'agent-forge',
        }),
      ).brokerEligible,
    ).toBe(true);
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'other-feishu',
          currentOrganization: CURRENT_ORG,
          namespace: 'acme',
          installOrigin: 'agent-forge',
        }),
      ).brokerEligible,
    ).toBe(true);
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'helper',
          currentOrganization: { organizationId: 'org-acme', pluginPrefix: null, orgSlug: 'acme' },
          namespace: 'acme',
          installOrigin: 'agent-forge',
        }),
      ),
    ).toEqual({
      brokerEligible: true,
      hostPrimitiveEligible: false,
      basis: 'forge-current-org',
    });
  });

  it('lets explicit Forge self-test win over every stale or foreign market-row shape', () => {
    const rows = [
      market({ scope: 'organization', installed: false }),
      market({ scope: 'organization', organizationId: 'org-other' }),
      market({ scope: 'personal', organizationId: null, source: 'local-market' }),
    ];
    for (const marketRecord of rows) {
      expect(
        resolveGhostFirstPartyPrivilege(
          facts({
            ghostId: 'acme-feishu',
            marketRecord,
            currentOrganization: CURRENT_ORG,
            namespace: 'acme',
          installOrigin: 'agent-forge',
          }),
        ),
      ).toEqual({
        brokerEligible: true,
        hostPrimitiveEligible: false,
        basis: 'forge-current-org',
      });
    }
  });

  it('does not let a not-installed ledger row fall through to the local-package tail', () => {
    for (const scope of ['personal', 'public', 'organization'] as const) {
      expect(
        resolveGhostFirstPartyPrivilege(
          facts({
            ghostId: 'acme-feishu',
            marketRecord: market({ scope, installed: false }),
            currentOrganization: CURRENT_ORG,
          }),
        ),
        scope,
      ).toEqual({
        brokerEligible: false,
        hostPrimitiveEligible: false,
        basis: 'denied-unknown-origin',
      });
    }
  });

  it('fails closed when facts are unavailable, even for official-looking ids', () => {
    expect(
      authorizeGhostTokenBroker('xd-feishu', { kind: 'unavailable' }),
    ).toBe(false);
    expect(
      authorizeGhostHostPrimitive('xd-feishu', { kind: 'unavailable' }),
    ).toBe(false);
    expect(
      authorizeGhostTokenBroker('acme-feishu', { kind: 'unavailable' }),
    ).toBe(false);
    expect(
      authorizeGhostTokenBroker(
        'acme-feishu',
        {
          kind: 'ready',
          facts: facts({
            ghostId: 'acme-feishu',
            currentOrganization: CURRENT_ORG,
          }),
        },
      ),
    ).toBe(false);
  });

  it('grants organization-market broker from trusted facts, not from an official-looking name', () => {
    const pendingOrgMarket = facts({
      ghostId: 'acme-feishu',
      marketRecord: market({ scope: 'organization', organizationId: 'org-acme' }),
      currentOrganization: CURRENT_ORG,
    });
    expect(authorizeGhostTokenBroker('acme-feishu', { kind: 'ready', facts: pendingOrgMarket })).toBe(
      true,
    );
    expect(
      authorizeGhostTokenBroker('cindy-art', {
        kind: 'ready',
        facts: facts({
          ghostId: 'cindy-art',
          builtin: false,
          marketRecord: null,
          currentOrganization: null,
        }),
      }),
    ).toBe(false);
    expect(authorizeGhostTokenBroker('cindy-art', { kind: 'unavailable' })).toBe(false);
    expect(authorizeGhostHostPrimitive('cindy-art', { kind: 'unavailable' })).toBe(false);
  });

  it('denies legacy-adopted rows for static official and matching organization ids', () => {
    for (const scope of ['public', 'organization'] as const) {
      expect(
        resolveGhostFirstPartyPrivilege(
          facts({
            ghostId: 'cindy-art',
            marketRecord: market({ scope, source: 'legacy-adopted' }),
            currentOrganization: CURRENT_ORG,
          }),
        ),
        scope,
      ).toMatchObject({ brokerEligible: false, hostPrimitiveEligible: false });
    }
    for (const source of ['legacy-adopted', 'git-market', 'local-market'] as const) {
      expect(
        resolveGhostFirstPartyPrivilege(
          facts({
            ghostId: 'acme-feishu',
            marketRecord: market({ scope: 'organization', organizationId: 'org-acme', source }),
            currentOrganization: CURRENT_ORG,
          }),
        ),
        source,
      ).toEqual({
        brokerEligible: false,
        hostPrimitiveEligible: false,
        basis: 'denied-unknown-origin',
      });
    }
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'cindy-art',
          builtin: true,
          marketRecord: market({ scope: 'organization', source: 'legacy-adopted' }),
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });

  it('denies Forge broker when the install namespace is not the current organization', () => {
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'helper',
          namespace: 'acme',
          currentOrganization: { organizationId: 'org-b', pluginPrefix: 'beta', orgSlug: 'beta' },
          installOrigin: 'agent-forge',
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-foreign-org',
    });
  });

  it('preserves only a verified pending pre-namespace Forge for its original organization', () => {
    const pending = facts({
      ghostId: 'acme-helper',
      currentOrganization: CURRENT_ORG,
      installOrigin: 'agent-forge',
      legacyPendingForge: true,
    });
    expect(resolveGhostFirstPartyPrivilege(pending).brokerEligible).toBe(true);
    expect(resolveGhostFirstPartyPrivilege({ ...pending, legacyPendingForge: false }).brokerEligible).toBe(false);
    expect(resolveGhostFirstPartyPrivilege({ ...pending, ghostId: 'helper' }).brokerEligible).toBe(false);
    expect(resolveGhostFirstPartyPrivilege({ ...pending, currentOrganization: {
      organizationId: 'org-b', pluginPrefix: 'beta', orgSlug: 'beta',
    } }).brokerEligible).toBe(false);
  });

  it('fail-closes unknown origin, missing prefix, and unmatched prefix', () => {
    expect(resolveGhostFirstPartyPrivilege(facts({ ghostId: 'mystery' }))).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'acme-feishu',
          currentOrganization: { organizationId: 'org-acme', pluginPrefix: null, orgSlug: 'acme' },
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
    expect(
      resolveGhostFirstPartyPrivilege(
        facts({
          ghostId: 'xd-evil',
          currentOrganization: CURRENT_ORG,
        }),
      ),
    ).toEqual({
      brokerEligible: false,
      hostPrimitiveEligible: false,
      basis: 'denied-unknown-origin',
    });
  });
});

it('only admits current enterprise market bytes and explicitly installed current-org Forge plugins', () => {
  const orgMarket = market({ scope: 'organization', organizationId: CURRENT_ORG.organizationId });
  const base = { ghostId: 'engine-fixture', currentOrganization: CURRENT_ORG, namespace: CURRENT_ORG.orgSlug };
  expect(byokModelRelayOrganization(facts({ ...base, marketRecord: orgMarket }))).toBe(CURRENT_ORG.organizationId);
  expect(byokModelRelayOrganization(facts({ ...base, installOrigin: 'agent-forge' }))).toBe(CURRENT_ORG.organizationId);
  for (const input of [
    { ...base },
    { ...base, namespace: null, marketRecord: orgMarket, legacyPendingNamespace: true },
    { ...base, namespace: 'local', installOrigin: 'agent-forge' as const },
    { ...base, namespace: 'another-org', marketRecord: orgMarket },
    { ...base, marketRecord: { ...orgMarket, approvedPackageSha256: null } },
    { ...base, marketRecord: { ...orgMarket, scope: 'public' as const, organizationId: null } },
    { ...base, marketRecord: { ...orgMarket, source: 'legacy-adopted' as const } },
  ]) expect(byokModelRelayOrganization(facts(input))).toBeNull();
});

describe('public official slack token broker eligibility', () => {
  it('authorizes verified public-market slack package only for broker slug slack, for personal and org users', () => {
    const publicSlack = facts({
      ghostId: 'slack',
      namespace: null,
      marketRecord: market({ scope: 'public', organizationId: null }),
    });
    expect(authorizeGhostTokenBroker('slack', { kind: 'ready', facts: publicSlack }, 'slack')).toBe(true);
    expect(authorizeGhostTokenBroker('slack', { kind: 'ready', facts: { ...publicSlack, currentOrganization: CURRENT_ORG } }, 'slack')).toBe(true);
    expect(authorizeGhostTokenBroker('slack', { kind: 'ready', facts: publicSlack }, 'feishu')).toBe(false);
    expect(authorizeGhostTokenBroker('slack', { kind: 'ready', facts: publicSlack }, 'jira')).toBe(false);
    expect(authorizeGhostTokenBroker('slack', { kind: 'ready', facts: publicSlack })).toBe(false);
  });

  it('rejects untrusted, tampered, custom-market, local, enterprise, or non-slack packages for slack broker', () => {
    const orgMarket = facts({
      ghostId: 'acme-slack',
      namespace: CURRENT_ORG.orgSlug,
      marketRecord: market({ scope: 'organization', organizationId: CURRENT_ORG.organizationId }),
      currentOrganization: CURRENT_ORG,
    });
    const orgMarketNamedSlack = facts({
      ghostId: 'slack',
      namespace: CURRENT_ORG.orgSlug,
      marketRecord: market({ scope: 'organization', organizationId: CURRENT_ORG.organizationId }),
      currentOrganization: CURRENT_ORG,
    });
    const orgForge = facts({
      ghostId: 'acme-forge',
      namespace: CURRENT_ORG.orgSlug,
      installOrigin: 'agent-forge',
      currentOrganization: CURRENT_ORG,
    });
    const cases: GhostFirstPartyFacts[] = [
      facts({ ghostId: 'slack', namespace: 'local', marketRecord: market({ scope: 'public', organizationId: null }) }),
      facts({ ghostId: 'slack', namespace: null, marketRecord: market({ scope: 'public', organizationId: null, source: 'git-market' }) }),
      facts({ ghostId: 'slack', namespace: null, marketRecord: market({ scope: 'public', organizationId: null, approvedPackageSha256: 'b'.repeat(64) }) }),
      facts({ ghostId: 'slack', namespace: null, marketRecord: null }),
      facts({ ghostId: 'other-plugin', namespace: null, marketRecord: market({ scope: 'public', organizationId: null }) }),
      orgMarket,
      orgMarketNamedSlack,
      orgForge,
    ];
    for (const candidate of cases) {
      expect(authorizeGhostTokenBroker(candidate.ghostId, { kind: 'ready', facts: candidate }, 'slack')).toBe(false);
    }
    expect(authorizeGhostTokenBroker(orgMarket.ghostId, { kind: 'ready', facts: orgMarket }, 'feishu')).toBe(true);
    expect(authorizeGhostTokenBroker(orgMarket.ghostId, { kind: 'ready', facts: orgMarket }, 'jira')).toBe(true);
    expect(authorizeGhostTokenBroker(orgForge.ghostId, { kind: 'ready', facts: orgForge }, 'feishu')).toBe(true);
  });
});
