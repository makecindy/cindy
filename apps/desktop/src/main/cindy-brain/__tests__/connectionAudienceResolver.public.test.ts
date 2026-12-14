import { describe, expect, it, vi } from 'vitest';
import { ghostInstallApprovalToken, type GhostInstallApproval, type GhostManifest } from '../../../shared/ghost.js';
import {
  ghostManifestDigest,
  type PluginMarketInstallationRecord,
} from '../../plugin-market/ledger.js';
import {
  loadConnectionAudienceResolver,
  type LoadConnectionAudienceResolverOptions,
} from '../connectionAudienceResolver.js';

const PACKAGE_SHA = 'b'.repeat(64);

function manifestOf(overrides: Partial<GhostManifest> & { hosts?: string[] } = {}): GhostManifest {
  const { hosts, ...rest } = overrides;
  return {
    schemaVersion: 2,
    id: 'plugin-a',
    name: 'Plugin A',
    version: '1.0.0',
    kind: 'chip' as const,
    entry: 'index.js',
    network: {
      hosts: hosts ?? ['service-a.x.test'],
      secrets: [
        {
          key: 'cindy_identity',
          label: 'Cindy identity',
          source: 'oidc-token' as const,
          inject: {
            header: 'Authorization',
            format: 'Bearer {value}',
            hosts: hosts ?? ['service-a.x.test'],
          },
        },
      ],
    },
    ...rest,
  };
}

const personal = {
  membershipId: 'membership-1',
  membershipKind: 'personal' as const,
  orgId: null,
  orgSlug: null,
};

const enterprise = {
  membershipId: 'membership-2',
  membershipKind: 'org' as const,
  orgId: 'org-id-1',
  orgSlug: 'org-example',
};

function publicRecord(manifest: GhostManifest, overrides: Partial<PluginMarketInstallationRecord> = {}): PluginMarketInstallationRecord {
  return {
    pluginId: 'plugin-market-1',
    ghostId: manifest.id,
    releaseId: 'release-7',
    version: manifest.version,
    sha256: PACKAGE_SHA,
    scope: 'public',
    organizationId: null,
    namespace: null,
    source: 'market',
    installed: true,
    updatedAt: '2026-12-09T00:00:00.000Z',
    rawManifestSha256: ghostManifestDigest(manifest),
    ...overrides,
  };
}

function build(
  manifest: GhostManifest,
  installation: PluginMarketInstallationRecord | null,
  overrides: Partial<LoadConnectionAudienceResolverOptions> & { installedManifest?: GhostManifest | null; rawSha?: string } = {},
) {
  const { installedManifest, rawSha, ...rest } = overrides;
  const installed = installedManifest === undefined ? manifest : installedManifest;
  return loadConnectionAudienceResolver({
    readInstalledManifestIdentity: () => installed
      ? {
          manifest: installed,
          rawManifestSha256: rawSha ?? ghostManifestDigest(installed),
          legacyManifestDigest: ghostManifestDigest(installed),
          legacyManifestDigests: [ghostManifestDigest(installed)],
        }
      : null,
    readMarketInstallation: () => installation,
    readApprovedPackageSha256: () => PACKAGE_SHA,
    readInstallOrigin: () => 'manual',
    readInstallNamespace: () => null,
    ...rest,
  });
}

describe('public market branch of the Connection audience resolver', () => {
  const manifest = manifestOf();

  it.each([
    ['a personal identity', personal],
    ['an enterprise identity', enterprise],
  ])('resolves an official-market public install for %s with kind and releaseId from the ledger', (_name, identity) => {
    const resolver = build(manifest, publicRecord(manifest));
    expect(resolver.resolve('plugin-a', identity)).toEqual({
      kind: 'public',
      membershipId: identity.membershipId,
      audience: 'cindy:public:plugin-a',
      pluginSlug: 'plugin-a',
      allowedHosts: ['service-a.x.test'],
      releaseId: 'release-7',
      revision: ghostManifestDigest(manifest),
    });
  });

  it('takes the installed ledger release as releaseId when the version changes', () => {
    const resolver = build(manifest, publicRecord(manifest, { releaseId: 'release-8' }));
    expect(resolver.resolve('plugin-a', personal)?.releaseId).toBe('release-8');
  });

  it.each(['git-market', 'local-market', 'legacy-adopted'] as const)(
    'rejects an install whose ledger source is %s',
    (source) => {
      expect(build(manifest, publicRecord(manifest, { source })).resolve('plugin-a', personal)).toBeNull();
    },
  );

  it('rejects an organization scoped record under a personal identity', () => {
    const record = publicRecord(manifest, { scope: 'organization', organizationId: 'org-id-1' });
    expect(build(manifest, record).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects a manually imported package with no ledger record', () => {
    expect(build(manifest, null).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects an uninstalled ledger record', () => {
    expect(build(manifest, publicRecord(manifest, { installed: false })).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects a local-share install recorded in the local namespace', () => {
    const resolver = build(manifest, publicRecord(manifest), { readInstallNamespace: () => 'local' });
    expect(resolver.resolve('_ns__local__plugin-a', personal)).toBeNull();
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects a non-root namespace instance', () => {
    const record = publicRecord(manifest, { namespace: 'acme' });
    expect(build(manifest, record, { readInstallNamespace: () => 'acme' }).resolve('_ns__acme__plugin-a', personal)).toBeNull();
    expect(build(manifest, record).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects a ledger package hash that differs from the approved receipt hash', () => {
    const resolver = build(manifest, publicRecord(manifest), { readApprovedPackageSha256: () => 'c'.repeat(64) });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects when no approved package hash is recorded', () => {
    const resolver = build(manifest, publicRecord(manifest), { readApprovedPackageSha256: () => null });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects an install created by Forge', () => {
    const resolver = build(manifest, publicRecord(manifest), { readInstallOrigin: () => 'agent-forge' });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('requires rawManifestSha256 in the ledger even when a legacy digest matches', () => {
    const record = publicRecord(manifest);
    delete record.rawManifestSha256;
    record.manifestDigest = ghostManifestDigest(manifest);
    expect(build(manifest, record).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects when the installed ghost.json bytes differ from the ledger hash', () => {
    const resolver = build(manifest, publicRecord(manifest), { rawSha: 'd'.repeat(64) });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects when manifest.id differs from the instance id', () => {
    const other = manifestOf({ id: 'plugin-b' });
    const resolver = build(manifest, publicRecord(manifest), { installedManifest: other });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects when the plugin is not installed on disk', () => {
    const resolver = build(manifest, publicRecord(manifest), { installedManifest: null });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects a manifest with no oidc-token declaration', () => {
    const plain: GhostManifest = { ...manifest, network: { hosts: ['service-a.x.test'] } };
    expect(build(plain, publicRecord(plain)).resolve('plugin-a', personal)).toBeNull();
  });

  it('exposes only the declared inject hosts as allowed hosts', () => {
    const wide = manifestOf({ hosts: ['service-a.x.test', 'other.x.test'] });
    const narrow: GhostManifest = {
      ...wide,
      network: {
        hosts: wide.network!.hosts,
        secrets: [{ ...wide.network!.secrets![0]!, inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['service-a.x.test'] } }],
      },
    };
    const resolution = build(narrow, publicRecord(narrow)).resolve('plugin-a', personal);
    expect(resolution?.allowedHosts).toEqual(['service-a.x.test']);
    expect(resolution?.allowedHosts).not.toContain('other.x.test');
  });

  it('rejects the reserved mivo-canvas id even with a verified public record', () => {
    const canvas = manifestOf({ id: 'mivo-canvas', hosts: ['mivo-canvas.dsworks.cn'] });
    expect(build(canvas, publicRecord(canvas)).resolve('mivo-canvas', personal)).toBeNull();
  });

  it('rejects the reserved publisher slugs', () => {
    const publisher = manifestOf({ id: 'cindy-publisher' });
    expect(build(publisher, publicRecord(publisher)).resolve('cindy-publisher', personal)).toBeNull();
  });

  it('rejects a manifest that also declares login-email', () => {
    const both = manifestOf();
    both.network!.secrets!.push({
      key: 'email',
      label: 'Email',
      source: 'login-email' as const,
      inject: { header: 'X-User', format: '{value}' },
    });
    expect(build(both, publicRecord(both)).resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects an empty membership id', () => {
    expect(build(manifest, publicRecord(manifest)).resolve('plugin-a', { ...personal, membershipId: '' })).toBeNull();
  });

  it('rejects an invalid ledger', () => {
    const resolver = build(manifest, null, { readMarketInstallation: () => ({ kind: 'invalid' }) });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('rejects when reading the ledger throws', () => {
    const resolver = build(manifest, null, { readMarketInstallation: () => { throw new Error('unreadable'); } });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('re-evaluates on every call so a changed ledger takes effect immediately', () => {
    let record: PluginMarketInstallationRecord | null = publicRecord(manifest);
    const resolver = build(manifest, null, { readMarketInstallation: () => record });
    expect(resolver.resolve('plugin-a', personal)).not.toBeNull();
    record = publicRecord(manifest, { installed: false });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('reads the installed manifest only once per resolution', () => {
    const read = vi.fn(() => ({
      manifest,
      rawManifestSha256: ghostManifestDigest(manifest),
      legacyManifestDigest: ghostManifestDigest(manifest),
      legacyManifestDigests: [ghostManifestDigest(manifest)],
    }));
    const resolver = build(manifest, publicRecord(manifest), { readInstalledManifestIdentity: read });
    expect(resolver.resolve('plugin-a', enterprise)).not.toBeNull();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the organization branch first and unchanged for an organization record', () => {
    const record = publicRecord(manifest, { scope: 'organization', organizationId: 'org-id-1', namespace: undefined });
    delete record.namespace;
    const resolver = build(manifest, record, { readInstallNamespace: () => undefined });
    expect(resolver.resolve('plugin-a', enterprise)).toEqual({
      kind: 'organization',
      membershipId: 'membership-2',
      audience: 'org-example:plugin-a',
      pluginSlug: 'plugin-a',
      allowedHosts: ['service-a.x.test'],
    });
  });
});

describe('debug branch of the Connection audience resolver', () => {
  const manifest = manifestOf();
  const approval: GhostInstallApproval = { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' };
  const confirmation = {
    approvalRevision: ghostInstallApprovalToken(approval),
    packageSha256: PACKAGE_SHA,
    rawManifestSha256: ghostManifestDigest(manifest),
    hosts: ['service-a.x.test'],
  };
  const debugOptions = {
    readInstallOrigin: () => 'agent-forge' as const,
    readInstallNamespace: () => 'local' as string | null,
    readInstallApproval: () => approval,
    readDebugIdentityConfirmation: () => confirmation,
  };

  it('gives a Forge copy without a typed plugin id confirmation no debug identity', () => {
    const warn = vi.fn();
    const resolver = build(manifest, null, {
      ...debugOptions,
      readDebugIdentityConfirmation: () => null,
      log: { info: vi.fn(), warn },
    });
    expect(resolver.resolve('_ns__local__plugin-a', personal)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatchObject({
      reason: 'membership-not-org',
      otherReasons: expect.stringContaining('debug-confirmation-missing'),
    });
  });

  it.each([
    ['the manifest bytes', { readDebugIdentityConfirmation: () => ({ ...confirmation, rawManifestSha256: 'c'.repeat(64) }) }],
    ['the identity hosts', { readDebugIdentityConfirmation: () => ({ ...confirmation, hosts: ['other.x.test'] }) }],
    ['the package', { readApprovedPackageSha256: () => 'd'.repeat(64) }],
    ['the install approval', { readInstallApproval: () => ({ state: 'approved' as const, revision: '22222222-2222-4222-8222-222222222222' }) }],
    ['an unapproved install', { readInstallApproval: () => ({ state: 'legacy-unapproved' as const }) }],
  ])('drops the confirmation after a change of %s', (_name, change) => {
    expect(build(manifest, null, { ...debugOptions, ...change }).resolve('_ns__local__plugin-a', personal)).toBeNull();
  });

  it('drops the confirmation when the installed manifest declares other identity hosts', () => {
    const moved = manifestOf({ hosts: ['moved.x.test'] });
    expect(build(manifest, null, { ...debugOptions, installedManifest: moved }).resolve('_ns__local__plugin-a', personal)).toBeNull();
  });

  it('fails closed when the confirmation record cannot be read', () => {
    const resolver = build(manifest, null, {
      ...debugOptions,
      readDebugIdentityConfirmation: () => { throw new Error('disk unavailable'); },
    });
    expect(resolver.resolve('_ns__local__plugin-a', personal)).toBeNull();
  });

  it('resolves a Forge local development copy for a personal identity without releaseId', () => {
    const resolver = build(manifest, null, debugOptions);
    const resolution = resolver.resolve('_ns__local__plugin-a', personal);
    expect(resolution).toEqual({
      kind: 'debug',
      membershipId: 'membership-1',
      audience: 'cindy:dev:plugin-a',
      pluginSlug: 'plugin-a',
      allowedHosts: ['service-a.x.test'],
      revision: ghostManifestDigest(manifest),
    });
    expect(resolution).not.toHaveProperty('releaseId');
  });

  it('does not issue debug identity for an enterprise identity', () => {
    expect(build(manifest, null, debugOptions).resolve('_ns__local__plugin-a', enterprise)).toBeNull();
  });

  it('does not issue debug identity for a manual local install', () => {
    const resolver = build(manifest, null, { ...debugOptions, readInstallOrigin: () => 'manual' });
    expect(resolver.resolve('_ns__local__plugin-a', personal)).toBeNull();
  });

  it('does not issue debug identity for a root namespace Forge copy', () => {
    const resolver = build(manifest, null, { ...debugOptions, readInstallNamespace: () => null });
    expect(resolver.resolve('plugin-a', personal)).toBeNull();
  });

  it('does not issue debug identity when the id differs or login-email is declared', () => {
    const other = manifestOf({ id: 'plugin-b' });
    expect(build(manifest, null, { ...debugOptions, installedManifest: other }).resolve('_ns__local__plugin-a', personal)).toBeNull();
    const both = manifestOf();
    both.network!.secrets!.push({ key: 'email', label: 'Email', source: 'login-email' as const, inject: { header: 'X-User', format: '{value}' } });
    expect(build(both, null, debugOptions).resolve('_ns__local__plugin-a', personal)).toBeNull();
  });

  it('does not issue debug identity for mivo-canvas-style reserved publisher slugs', () => {
    const publisher = manifestOf({ id: 'cindy-publisher' });
    expect(build(publisher, null, debugOptions).resolve('_ns__local__cindy-publisher', personal)).toBeNull();
  });
});

describe('explaining why the Connection audience resolver gave no identity', () => {
  const manifest = manifestOf();
  const approval: GhostInstallApproval = { state: 'approved', revision: '11111111-1111-4111-8111-111111111111' };
  const debugOptions = {
    readInstallOrigin: () => 'agent-forge' as const,
    readInstallNamespace: () => 'local' as string | null,
    readInstallApproval: () => approval,
    readDebugIdentityConfirmation: () => null,
  };

  it('explains nothing when the identity resolves', () => {
    expect(build(manifest, publicRecord(manifest)).explain('plugin-a', personal)).toBeNull();
  });

  it('does not log a second rejection while explaining', () => {
    const warn = vi.fn();
    build(manifest, null, { log: { info: vi.fn(), warn } }).explain('plugin-a', personal);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['a git market install', publicRecord(manifest, { source: 'git-market' }), {}, 'not-from-market'],
    ['files that differ from the reviewed release', publicRecord(manifest), { rawSha: 'e'.repeat(64) }, 'package-mismatch'],
    ['a package hash that differs from the approved one', publicRecord(manifest), { readApprovedPackageSha256: () => 'd'.repeat(64) }, 'package-mismatch'],
    ['plugin files that are gone', publicRecord(manifest), { installedManifest: null }, 'package-mismatch'],
    ['a record without a release id', publicRecord(manifest, { releaseId: undefined }), {}, 'reinstall-required'],
    ['a declaration that also asks for the login email', publicRecord(manifestOf({ network: { hosts: ['service-a.x.test'], secrets: [
      ...manifestOf().network!.secrets!, { key: 'email', label: 'Email', source: 'login-email' as const,
        inject: { header: 'X-Email', format: '{value}', hosts: ['service-a.x.test'] } }] } })),
    { installedManifest: manifestOf({ network: { hosts: ['service-a.x.test'], secrets: [
      ...manifestOf().network!.secrets!, { key: 'email', label: 'Email', source: 'login-email' as const,
        inject: { header: 'X-Email', format: '{value}', hosts: ['service-a.x.test'] } }] } }) }, 'declaration-invalid'],
    ['a manifest that cannot be read right now', publicRecord(manifest), { readInstalledManifestIdentity: () => { throw new Error('busy'); } }, 'unavailable'],
  ] as const)('explains a public market plugin with %s by its own reason', (_name, record, overrides, rejection) => {
    expect(build(manifest, record as PluginMarketInstallationRecord | null, overrides as never).explain('plugin-a', personal)).toBe(rejection);
  });

  it('explains a public plugin under an enterprise identity by its own reason', () => {
    expect(build(manifest, publicRecord(manifest), { rawSha: 'e'.repeat(64) }).explain('plugin-a', enterprise)).toBe('package-mismatch');
  });

  it('keeps the enterprise explanation for organization plugins under either identity', () => {
    const record = publicRecord(manifest, { scope: 'organization', organizationId: 'org-id-2' });
    expect(build(manifest, record).explain('plugin-a', personal)).toBe('organization');
    expect(build(manifest, record).explain('plugin-a', enterprise)).toBe('organization');
    expect(build(manifest, null, { readInstallNamespace: () => 'org-example' }).explain('_ns__org-example__plugin-a', personal))
      .toBe('organization');
    expect(build(manifest, null, { readInstallNamespace: () => 'org-example' }).explain('_ns__org-example__plugin-a', enterprise))
      .toBe('organization');
  });

  it.each([
    ['a root plugin with no market record', null, {}],
    ['an invalid ledger', null, { readMarketInstallation: () => ({ kind: 'invalid' }) }],
    ['an unreadable ledger', null, { readMarketInstallation: () => { throw new Error('locked'); } }],
    ['an unreadable install namespace', publicRecord(manifest), { readInstallNamespace: () => { throw new Error('locked'); } }],
    ['a public record installed outside the root namespace', publicRecord(manifest, { namespace: 'org-example' }), {}],
    ['an uninstalled public record', publicRecord(manifest, { installed: false }), {}],
  ] as const)('keeps the enterprise explanation when the plugin may not be public: %s', (_name, record, overrides) => {
    for (const identity of [personal, enterprise]) {
      expect(build(manifest, record as PluginMarketInstallationRecord | null, overrides as never).explain('plugin-a', identity))
        .toBe('organization');
    }
  });

  it('keeps the enterprise explanation for reserved plugin ids under either identity', () => {
    const canvas = manifestOf({ id: 'mivo-canvas', hosts: ['mivo-canvas.dsworks.cn'] });
    for (const identity of [personal, enterprise]) {
      expect(build(canvas, publicRecord(canvas)).explain('mivo-canvas', identity)).toBe('organization');
      expect(build(manifest, null).explain('plugin-member-publisher', identity)).toBe('organization');
    }
  });

  it('keeps the enterprise explanation for a Forge local copy under an enterprise identity', () => {
    expect(build(manifest, null, debugOptions).explain('_ns__local__plugin-a', enterprise)).toBe('organization');
  });

  it('explains a Forge development copy by its debug reason under a personal identity', () => {
    expect(build(manifest, null, debugOptions).explain('_ns__local__plugin-a', personal)).toBe('debug-not-confirmed');
    expect(build(manifest, null, { ...debugOptions, readInstallOrigin: () => 'manual' }).explain('_ns__local__plugin-a', personal))
      .toBe('not-from-market');
  });

  it('asks a signed-out user to sign in only for public market plugins and local copies', () => {
    expect(build(manifest, publicRecord(manifest)).explain('plugin-a', null)).toBe('signed-out');
    expect(build(manifest, null, debugOptions).explain('_ns__local__plugin-a', null)).toBe('signed-out');
    expect(build(manifest, null).explain('plugin-a', null)).toBe('organization');
    expect(build(manifest, publicRecord(manifest, { scope: 'organization', organizationId: 'org-id-1' })).explain('plugin-a', null))
      .toBe('organization');
    expect(build(manifest, null, { readInstallNamespace: () => 'org-example' }).explain('_ns__org-example__plugin-a', null))
      .toBe('organization');
  });

  it('keeps the enterprise explanation for an enterprise identity whose membership id is missing', () => {
    expect(build(manifest, null).explain('plugin-a', { ...enterprise, membershipId: '' })).toBe('organization');
  });
});
