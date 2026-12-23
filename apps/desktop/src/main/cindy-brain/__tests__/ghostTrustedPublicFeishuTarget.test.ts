import { describe, expect, it } from 'vitest';
import { LEGACY_FEISHU_PLUGIN_ID, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { GhostFirstPartyFactsIdentity } from '../ghostFirstPartyFacts.js';
import { hasConnectedDefaultOauthAccounts } from '../ghostScriptAccountConnection.js';
import { isTrustedPublicFeishuGhostForScriptTarget } from '../ghostTrustedPublicFeishuTarget.js';
import {
  OTHER_ORG_ACCOUNT,
  OTHER_SHA256,
  PERSONAL_ACCOUNT,
  XD_ACCOUNT,
  localInstall,
  organizationMarketInstall,
  publicFeishuInstall,
  publicMarketInstall,
  scriptGhostTrustHarness,
  type ScriptGhostInstallFixture,
} from './scriptGhostTrustFixture.js';

const ACCOUNTS: ReadonlyArray<[string, GhostFirstPartyFactsIdentity]> = [
  ['an XD organization account', XD_ACCOUNT],
  ['another organization account', OTHER_ORG_ACCOUNT],
  ['a personal account', PERSONAL_ACCOUNT],
];

const UNTRUSTED_FEISHU_INSTALLS: ReadonlyArray<[string, () => ScriptGhostInstallFixture]> = [
  ['a local or development install', () => localInstall(PUBLIC_FEISHU_PLUGIN_ID)],
  ['a local install that claims a public market record', () => localInstall(PUBLIC_FEISHU_PLUGIN_ID, {
    marketRecord: { namespace: 'local' },
  })],
  ['a root install without any market record', () => publicFeishuInstall({ marketRecord: null })],
  ['a sideloaded package replacing the market release', () => publicFeishuInstall({
    approvedPackageSha256: OTHER_SHA256,
  })],
  ['a market record for a different release', () => publicFeishuInstall({
    marketRecord: { sha256: OTHER_SHA256 },
  })],
  ['a package without approved install evidence', () => publicFeishuInstall({ approvedPackageSha256: null })],
  ['a market record with a malformed digest', () => publicFeishuInstall({
    marketRecord: { sha256: 'not-a-digest' },
    approvedPackageSha256: 'not-a-digest',
  })],
  ['a market record marked as uninstalled', () => publicFeishuInstall({ marketRecord: { installed: false } })],
  ['a git custom market install', () => publicFeishuInstall({ marketRecord: { source: 'git-market' } })],
  ['a local custom market install', () => publicFeishuInstall({ marketRecord: { source: 'local-market' } })],
  ['a legacy adopted record', () => publicFeishuInstall({ marketRecord: { source: 'legacy-adopted' } })],
  ['an organization record placed in the root namespace', () => publicFeishuInstall({
    marketRecord: { scope: 'organization', organizationId: 'org-xd' },
  })],
  ['a personal scope record', () => publicFeishuInstall({ marketRecord: { scope: 'personal' } })],
  ['a public record bound to an organization', () => publicFeishuInstall({
    marketRecord: { organizationId: 'org-acme' },
  })],
  ['an install forged by an agent', () => publicFeishuInstall({ installOrigin: 'agent-forge' })],
  ['another organization namespace install', () => organizationMarketInstall(
    PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-acme', namespace: 'acme' },
  )],
  ['an XD organization namespace install', () => organizationMarketInstall(
    PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-xd', namespace: 'xd' },
  )],
  ['a pre-namespace legacy install', () => publicFeishuInstall({
    ghost: { namespace: undefined, namespaceState: 'pending', dir: '/plugins/' + PUBLIC_FEISHU_PLUGIN_ID },
  })],
  ['an unconfirmed namespace', () => publicFeishuInstall({ ghost: { namespaceState: 'unconfirmed' } })],
  ['an install without a namespace state', () => publicFeishuInstall({ ghost: { namespaceState: undefined } })],
  ['an unapproved legacy receipt', () => publicFeishuInstall({ ghost: { approval: { state: 'legacy-unapproved' } } })],
  ['an invalid receipt', () => publicFeishuInstall({ ghost: { approval: { state: 'invalid' } } })],
];

describe('trusted public Feishu script target', () => {
  it.each(ACCOUNTS)('accepts the public market release for %s', (_label, account) => {
    const feishu = publicFeishuInstall();
    const harness = scriptGhostTrustHarness([feishu], account);
    expect(harness.findTrustedPublicFeishuGhostForScript()).toBe(feishu.ghost);
  });

  it('accepts the release regardless of whether the plugin is enabled', () => {
    const feishu = publicFeishuInstall({ ghost: { enabled: false } });
    expect(scriptGhostTrustHarness([feishu], PERSONAL_ACCOUNT).findTrustedPublicFeishuGhostForScript())
      .toBe(feishu.ghost);
  });

  describe.each(ACCOUNTS)('for %s', (_label, account) => {
    it.each(UNTRUSTED_FEISHU_INSTALLS)('rejects %s', (_origin, build) => {
      const harness = scriptGhostTrustHarness([build()], account);
      expect(harness.findTrustedPublicFeishuGhostForScript()).toBeNull();
    });

    it.each(['feishu-tools', LEGACY_FEISHU_PLUGIN_ID, 'xd-atlassian'])(
      'rejects the trusted public market plugin %s',
      (id) => {
        const other = publicMarketInstall(id);
        const harness = scriptGhostTrustHarness([other], account);
        expect(harness.findTrustedPublicFeishuGhostForScript()).toBeNull();
        expect(isTrustedPublicFeishuGhostForScriptTarget(other.ghost, harness.loadFacts(other.ghost))).toBe(false);
      },
    );
  });

  it('still finds the public release next to untrusted installs that reuse the id', () => {
    const feishu = publicFeishuInstall();
    const harness = scriptGhostTrustHarness([
      localInstall(PUBLIC_FEISHU_PLUGIN_ID),
      organizationMarketInstall(PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-acme', namespace: 'acme' }),
      feishu,
    ], OTHER_ORG_ACCOUNT);
    expect(harness.findTrustedPublicFeishuGhostForScript()).toBe(feishu.ghost);
  });

  it('rejects an ambiguous pair of root installs', () => {
    const harness = scriptGhostTrustHarness([
      publicFeishuInstall(),
      publicFeishuInstall({ ghost: { dir: '/plugins/' + PUBLIC_FEISHU_PLUGIN_ID } }),
    ], PERSONAL_ACCOUNT);
    expect(harness.findTrustedPublicFeishuGhostForScript()).toBeNull();
  });

  it('rejects trust facts that describe a different install', () => {
    const feishu = publicFeishuInstall();
    const other = publicMarketInstall('feishu-tools');
    const harness = scriptGhostTrustHarness([feishu, other], PERSONAL_ACCOUNT);
    expect(isTrustedPublicFeishuGhostForScriptTarget(feishu.ghost, harness.loadFacts(feishu.ghost))).toBe(true);
    expect(isTrustedPublicFeishuGhostForScriptTarget(feishu.ghost, harness.loadFacts(other.ghost))).toBe(false);
  });

  it('fails closed while the organization identity cannot be resolved', () => {
    const feishu = publicFeishuInstall();
    for (const kind of ['absent', 'unavailable'] as const) {
      const harness = scriptGhostTrustHarness([feishu], OTHER_ORG_ACCOUNT, { organizationPrefix: { kind } });
      expect(harness.loadFacts(feishu.ghost).kind).toBe('unavailable');
      expect(harness.findTrustedPublicFeishuGhostForScript()).toBeNull();
    }
  });
});

describe('script plugin account connection', () => {
  const ghost = publicFeishuInstall().ghost;

  it('requires a connected default account for every OAuth credential', () => {
    expect(hasConnectedDefaultOauthAccounts(ghost, () => [{ isDefault: true, status: 'connected' }])).toBe(true);
    expect(hasConnectedDefaultOauthAccounts(ghost, () => [])).toBe(false);
    expect(hasConnectedDefaultOauthAccounts(ghost, () => [{ isDefault: true, status: 'expired' }])).toBe(false);
    expect(hasConnectedDefaultOauthAccounts(ghost, () => [{ isDefault: false, status: 'connected' }])).toBe(false);
  });

  it('reads the account list of the installed instance and its declared credential', () => {
    const reads: Array<[string, string]> = [];
    hasConnectedDefaultOauthAccounts(ghost, (instanceKey, secretKey) => {
      reads.push([instanceKey, secretKey]);
      return [];
    });
    expect(reads).toEqual([['_root__' + PUBLIC_FEISHU_PLUGIN_ID, 'feishu_account']]);
  });

  it('does not report a disconnected account when the state cannot be read or nothing is declared', () => {
    expect(hasConnectedDefaultOauthAccounts(ghost, () => { throw new Error('vault unavailable'); })).toBe(true);
    const withoutCredentials = publicFeishuInstall().ghost;
    delete withoutCredentials.manifest.network;
    expect(hasConnectedDefaultOauthAccounts(withoutCredentials, () => [])).toBe(true);
  });
});
