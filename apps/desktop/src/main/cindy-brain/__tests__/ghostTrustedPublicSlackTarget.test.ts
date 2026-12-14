import { describe, expect, it } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost.js';
import type { GhostFirstPartyFactsLoad } from '../ghostFirstPartyFacts.js';
import type { GhostFirstPartyFacts } from '../ghostFirstPartyPrivilege.js';
import {
  isOfficialSlackPluginActiveForWorkdir,
  isTrustedPublicSlackInstall,
} from '../ghostTrustedPublicSlackTarget.js';

const PACKAGE_SHA = 'a'.repeat(64);

function installedSlack(overrides: Partial<InstalledGhost> = {}): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3,
      id: 'slack',
      name: 'Slack',
      version: '1.0.0',
      description: 'Slack',
      command: 'slack',
    } as InstalledGhost['manifest'],
    dir: '/tmp/slack',
    enabled: true,
    builtin: false,
    namespace: null,
    namespaceState: 'confirmed',
    approval: { state: 'approved', revision: 1 },
    ...overrides,
  } as InstalledGhost;
}

function readyFacts(overrides: Partial<GhostFirstPartyFacts> = {}): GhostFirstPartyFactsLoad {
  return {
    kind: 'ready',
    facts: {
      ghostId: 'slack',
      namespace: null,
      builtin: false,
      legacyPendingNamespace: false,
      legacyFirstPartyEligible: false,
      installOrigin: 'manual',
      trustedSource: null,
      marketRecord: {
        installed: true,
        scope: 'public',
        source: 'market',
        organizationId: null,
        sha256: PACKAGE_SHA,
        approvedPackageSha256: PACKAGE_SHA,
      },
      currentOrganization: null,
      ...overrides,
    },
  };
}

describe('ghostTrustedPublicSlackTarget', () => {
  it('accepts verified public-market or builtin-official root slack installs', () => {
    const publicGhost = installedSlack();
    expect(isTrustedPublicSlackInstall(publicGhost, readyFacts())).toBe(true);

    const builtinGhost = installedSlack({ builtin: true });
    expect(
      isTrustedPublicSlackInstall(
        builtinGhost,
        readyFacts({
          builtin: true,
          marketRecord: null,
          approvedPackageSha256: PACKAGE_SHA,
          trustedSource: {
            kind: 'builtin-official',
            ghostId: 'slack',
            namespace: null,
            packageSha256: PACKAGE_SHA,
          },
        }),
      ),
    ).toBe(true);
  });

  it('rejects custom-market, organization-namespaced, local, unconfirmed, tampered, or unavailable slack installs', () => {
    const customMarketGhost = installedSlack();
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [customMarketGhost],
        workingDir: '/work',
        loadFacts: () =>
          readyFacts({
            marketRecord: {
              installed: true,
              scope: 'public',
              source: 'git-market',
              organizationId: null,
              sha256: PACKAGE_SHA,
              approvedPackageSha256: PACKAGE_SHA,
            },
          }),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    const tamperedGhost = installedSlack();
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [tamperedGhost],
        workingDir: '/work',
        loadFacts: () =>
          readyFacts({
            marketRecord: {
              installed: true,
              scope: 'public',
              source: 'market',
              organizationId: null,
              sha256: PACKAGE_SHA,
              approvedPackageSha256: 'b'.repeat(64),
            },
          }),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    const orgGhost = installedSlack({ namespace: 'acme' });
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [orgGhost],
        workingDir: '/work',
        loadFacts: () =>
          readyFacts({
            namespace: 'acme',
            marketRecord: {
              installed: true,
              scope: 'organization',
              source: 'market',
              organizationId: 'org-acme',
              sha256: PACKAGE_SHA,
              approvedPackageSha256: PACKAGE_SHA,
            },
          }),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    const localGhost = installedSlack({ namespace: 'local' });
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [localGhost],
        workingDir: '/work',
        loadFacts: () => readyFacts({ namespace: 'local' }),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    const unconfirmedGhost = installedSlack({ namespaceState: 'unconfirmed' });
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [unconfirmedGhost],
        workingDir: '/work',
        loadFacts: () => readyFacts(),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [installedSlack()],
        workingDir: '/work',
        loadFacts: () => ({
          kind: 'unavailable',
          reason: 'market-installation-read-failed',
          purpose: 'runtime',
          action: 'load-without-privilege',
        }),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);
  });

  it('respects active session availability, workdir disable overrides, and __session__ sentinel', () => {
    const ghost = installedSlack();
    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [ghost],
        workingDir: '/work',
        loadFacts: () => readyFacts(),
        isAvailableForActiveSession: () => false,
        isDisabledForWorkdir: () => false,
      }),
    ).toBe(false);

    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [ghost],
        workingDir: '/work',
        loadFacts: () => readyFacts(),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: (_part, dir) => dir === '/work',
      }),
    ).toBe(false);

    expect(
      isOfficialSlackPluginActiveForWorkdir({
        ghosts: [ghost],
        workingDir: '__session__',
        loadFacts: () => readyFacts(),
        isAvailableForActiveSession: () => true,
        isDisabledForWorkdir: () => true,
      }),
    ).toBe(true);
  });
});
