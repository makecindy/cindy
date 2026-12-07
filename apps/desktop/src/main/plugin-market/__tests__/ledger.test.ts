import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  NS_LEDGER_FILE,
  PluginMarketLedger,
  ghostManifestDigest,
  type PluginMarketInstallationRecord,
} from '../ledger';
import { loadGhostFirstPartyFactsLoader } from '../../cindy-brain/ghostFirstPartyFacts';
import { authorizeGhostTokenBroker } from '../../cindy-brain/ghostFirstPartyPrivilege';
import { loadConnectionAudienceResolver } from '../../cindy-brain/connectionAudienceResolver';
import type { GhostManifest } from '../../../shared/ghost';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-ledger-'));
  roots.push(root);
  const filePath = path.join(root, 'plugin-market', 'ledger.v1.json');
  return { filePath, ledger: new PluginMarketLedger(filePath) };
}

function record(
  overrides: Partial<PluginMarketInstallationRecord> = {},
): PluginMarketInstallationRecord {
  return {
    pluginId: `c${'a'.repeat(24)}`,
    ghostId: 'cindy-test',
    releaseId: 'release-1',
    version: '1.0.0',
    sha256: 'b'.repeat(64),
    scope: 'public',
    organizationId: null,
    source: 'market',
    installed: true,
    updatedAt: '2026-07-23T00:00:00.000Z',
    ...overrides,
  };
}

function sameNameNamespaceHarness(rootInstalled = true) {
  const h = harness();
  h.ledger.upsertInstallation(record({
    ghostId: 'helper', namespace: null, installed: rootInstalled,
  }));
  h.ledger.upsertInstallation(record({
    ghostId: 'helper', namespace: 'acme', pluginId: `c${'b'.repeat(24)}`,
    scope: 'organization', organizationId: 'org_1',
  }));
  return h;
}

describe('PluginMarketLedger', () => {
  // PB97, unit: list projection repeats three ledger reads per plugin. A scan
  // snapshot must keep precise namespace/invalid semantics and detect changes.
  it('shares source facts for one listing and detects ledger changes before publication', () => {
    const { filePath, ledger } = sameNameNamespaceHarness();
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      const snapshot = ledger.createListingLookup();
      const reads = read.mock.calls.length;
      expect(snapshot.lookup({ ghostId: 'helper', namespace: null })).toMatchObject({ kind: 'found', record: { namespace: null } });
      expect(snapshot.lookup({ ghostId: 'helper', namespace: 'acme' })).toMatchObject({ kind: 'found', record: { namespace: 'acme' } });
      expect(snapshot.lookup({ ghostId: 'missing', namespace: null })).toEqual({ kind: 'absent' });
      expect(snapshot.isDefaultInstallSuppressed('account', 'plugin')).toBe(false);
      expect(read.mock.calls.length).toBe(reads);
      expect(snapshot.isCurrent()).toBe(true);
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      raw.installations.helper.sha256 = 42;
      fs.writeFileSync(filePath, JSON.stringify(raw));
      expect(snapshot.isCurrent()).toBe(false);
      expect(ledger.createListingLookup().lookup({ ghostId: 'helper', namespace: null })).toEqual({ kind: 'invalid' });
      expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null })).toEqual({ kind: 'invalid' });
    } finally { read.mockRestore(); }
  });
  // Unit/performance: one synchronous registry scan must not read three ledgers
  // per installed plugin. The next scan must still observe a changed ledger.
  it('shares migration ledger reads within a scan without retaining stale authority', () => {
    const { filePath, ledger } = sameNameNamespaceHarness();
    const read = vi.spyOn(fs, 'readFileSync');
    try {
      const lookup = ledger.createNamespaceMigrationLookup();
      const count = read.mock.calls.length;
      expect(lookup('helper')).toMatchObject({ kind: 'found' });
      expect(lookup('unrelated')).toEqual({ kind: 'absent' });
      expect(read.mock.calls.length).toBe(count);
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      raw.installations.helper.sha256 = 42;
      fs.writeFileSync(filePath, JSON.stringify(raw));
      expect(ledger.createNamespaceMigrationLookup()('helper')).toEqual({ kind: 'invalid' });
    } finally { read.mockRestore(); }
  });

  it.each(['main', 'custom', 'namespaced'] as const)(
    'keeps namespace migration invalid instead of absent for a malformed target in %s',
    (source) => {
      const { filePath, ledger } = harness();
      const target = record({ ghostId: 'helper', namespace: 'acme', scope: 'organization', organizationId: 'org-1' });
      const targetPath = source === 'main' ? filePath : path.join(
        path.dirname(filePath), source === 'custom' ? 'custom-ledger.v1.json' : NS_LEDGER_FILE,
      );
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(targetPath, JSON.stringify({
        schemaVersion: 1, installations: { _ns__acme__helper: { ...target, sha256: 42 } },
      }));
      expect(ledger.lookupInstallationsForNamespaceMigration('helper')).toEqual({ kind: 'invalid' });
      expect(ledger.lookupInstallationsForNamespaceMigration('unrelated')).toEqual({ kind: 'absent' });
    },
  );

  it('keeps every namespace migration candidate and rejects a malformed sibling', () => {
    const { filePath, ledger } = sameNameNamespaceHarness();
    expect(ledger.lookupInstallationsForNamespaceMigration('helper')).toMatchObject({
      kind: 'found', records: [expect.objectContaining({ namespace: null }), expect.objectContaining({ namespace: 'acme' })],
    });
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    raw.installations.helper.sha256 = 42;
    fs.writeFileSync(filePath, JSON.stringify(raw));
    expect(ledger.lookupInstallationsForNamespaceMigration('helper')).toEqual({ kind: 'invalid' });
  });

  it.each(['ledger.v1.json', 'custom-ledger.v1.json', NS_LEDGER_FILE].flatMap((fileName) =>
    ['record', 'key'].map((damage) => ({ fileName, damage })),
  ))('refuses whole-ledger rewrites with a damaged $damage in $fileName', ({ fileName, damage }) => {
    const { filePath, ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'public-helper' }));
    ledger.upsertInstallation(record({
      ghostId: 'org-helper', scope: 'organization', organizationId: 'org-1',
    }));
    const ledgerPaths = [filePath, ...['custom-ledger.v1.json', NS_LEDGER_FILE].map((name) =>
      path.join(path.dirname(filePath), name),
    )];
    const damagedPath = path.join(path.dirname(filePath), fileName);
    const raw = JSON.parse(fs.readFileSync(damagedPath, 'utf8'));
    raw.installations[damage === 'key' ? 'wrong-key' : '_ns__acme__broken'] = {
      ...record({
        ghostId: 'broken', namespace: 'acme', scope: 'organization', organizationId: 'org-1',
        source: fileName === 'custom-ledger.v1.json' ? 'local-market' : 'market',
      }),
      ...(damage === 'record' ? { sha256: 42 } : {}),
    };
    fs.writeFileSync(damagedPath, JSON.stringify(raw));
    const before = new Map(ledgerPaths.map((ledgerPath) => [ledgerPath, fs.readFileSync(ledgerPath, 'utf8')]));
    const target = { ghostId: 'broken', namespace: 'acme' };
    expect(ledger.lookupInstallationsForNamespaceMigration('broken')).toEqual({ kind: 'invalid' });
    expect(ledger.lookupInstallationsForNamespaceMigration('public-helper')).toMatchObject({ kind: 'found' });
    expect(ledger.installationsForGhost('broken')).toEqual([]);
    expect(ledger.installationForGhost('org-helper')).toMatchObject({ scope: 'organization' });

    for (const mutate of [
      () => ledger.stampNamespaceIfAbsent('public-helper', null),
      () => ledger.stampNamespaceIfAbsent('org-helper', 'acme'),
      () => ledger.upsertInstallation(record({ ghostId: 'new-helper' })),
    ]) {
      expect(mutate).toThrow(/market ledger is unreadable/i);
      for (const ledgerPath of ledgerPaths) {
        expect(fs.readFileSync(ledgerPath, 'utf8')).toBe(before.get(ledgerPath));
      }
      expect(ledger.lookupInstallationsForNamespaceMigration('broken')).toEqual({ kind: 'invalid' });
      expect(ledger.lookupInstallationForAuthorization(target)).toEqual({ kind: 'invalid' });
      expect(ledger.lookupInstallationForOidc(target)).toEqual({ kind: 'invalid' });
    }
    expect(ledger.lookupInstallationForOidc('public-helper')).toMatchObject({ kind: 'found' });
  });

  it.each([false, true])('does not authorize a known root through an org sibling with a root tombstone=%s', (tombstone) => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'helper', namespace: 'acme', scope: 'organization', organizationId: 'org-1' }));
    if (tombstone) ledger.upsertInstallation(record({ ghostId: 'helper', namespace: null, installed: false }));
    const preciseRoot = ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null });
    expect(preciseRoot).toEqual(tombstone
      ? { kind: 'found', record: expect.objectContaining({ namespace: null, installed: false }) }
      : { kind: 'absent' });
    expect(ledger.lookupInstallationForOidc('helper', null)).toEqual(preciseRoot);
    expect(ledger.lookupInstallationForOidc({ ghostId: 'helper', namespace: null })).toEqual(preciseRoot);
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: 'acme' })).toMatchObject({ kind: 'found', record: { namespace: 'acme' } });
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: 'other' })).toEqual({ kind: 'absent' });
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper' })).toMatchObject({ kind: 'found', record: { namespace: 'acme' } });
  });

  it('resolves an old unnamespaced organization row only for a pending target, not known root', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'helper', scope: 'organization', organizationId: 'org-1' }));
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null })).toEqual({ kind: 'absent' });
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper' })).toMatchObject({ kind: 'found' });
  });

  it('keeps precise authorization fail-closed for malformed records and files', () => {
    const { filePath, ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'helper', namespace: null }));
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    raw.installations.helper.sha256 = 42;
    fs.writeFileSync(filePath, JSON.stringify(raw));
    const target = { ghostId: 'helper', namespace: null };
    expect(ledger.lookupInstallationForAuthorization(target)).toEqual({ kind: 'invalid' });
    expect(ledger.lookupInstallationForOidc(target)).toEqual({ kind: 'invalid' });
    expect(() => ledger.installationForAuthorization(target)).toThrow(/unreadable/);
    fs.writeFileSync(filePath, '{');
    expect(ledger.lookupInstallationForOidc(target)).toEqual({ kind: 'invalid' });
  });

  it.each([null, 'acme'])('grants enterprise Broker and OIDC only to the org copy of identical package bytes (namespace=%s)', (namespace) => {
    const { ledger } = harness();
    const manifest: GhostManifest = {
      schemaVersion: 2, id: 'helper', name: 'Helper', version: '1.0.0', kind: 'chip', entry: 'main.js',
      network: { hosts: ['service.test'], secrets: [{
        key: 'identity', label: 'Identity', source: 'oidc-token',
        inject: { header: 'Authorization', hosts: ['service.test'], format: 'Bearer {value}' },
      }] },
    };
    const packageSha256 = 'a'.repeat(64);
    const manifestDigest = ghostManifestDigest(manifest);
    ledger.upsertInstallation(record({ ghostId: 'helper', namespace: 'acme', scope: 'organization',
      organizationId: 'org-1', sha256: packageSha256, manifestDigest, rawManifestSha256: manifestDigest }));
    const identity = { membershipId: 'member-1', membershipKind: 'org' as const, orgId: 'org-1', orgSlug: 'acme' };
    const target = { ghostId: 'helper', namespace };
    const factsLoader = loadGhostFirstPartyFactsLoader({
      readInstalledBuiltin: () => false, readInstallOrigin: () => 'manual',
      readInstallNamespace: () => namespace, readApprovedPackageSha256: () => packageSha256,
      readMarketInstallation: () => ledger.installationForAuthorization(target),
      lookupOrganizationPrefix: () => ({ kind: 'known', pluginPrefix: 'acme' }),
    });
    expect(authorizeGhostTokenBroker('helper', factsLoader.load('helper', 'runtime', identity))).toBe(namespace !== null);
    const resolver = loadConnectionAudienceResolver({
      readInstalledManifestIdentity: () => ({ manifest, rawManifestSha256: manifestDigest,
        legacyManifestDigest: manifestDigest, legacyManifestDigests: [manifestDigest] }),
      readApprovedPackageSha256: () => packageSha256, readInstallNamespace: () => namespace,
      readMarketInstallation: () => ledger.lookupInstallationForOidc(target),
    });
    expect(resolver.resolve('helper', identity) !== null).toBe(namespace !== null);
  });
  it('never falls back from an explicit root uninstall to a same-id organization sibling', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ namespace: 'acme', scope: 'organization', organizationId: 'org-1' }));
    expect(ledger.installationForLocalUninstall({ ghostId: 'cindy-test', namespace: null })).toBeNull();
    expect(ledger.installationForLocalUninstall({ ghostId: 'cindy-test', namespace: 'acme' })).toMatchObject({ namespace: 'acme' });
    ledger.upsertInstallation(record({ namespace: null, installed: false }));
    expect(ledger.installationForLocalUninstall({ ghostId: 'cindy-test', namespace: null })).toBeNull();
  });

  it('retires only the unchanged provenance captured for local uninstall', () => {
    const { ledger } = harness();
    const original = record({ namespace: null });
    ledger.upsertInstallation(original);
    const replacement = record({ namespace: null, source: 'local-market', sourceKey: 'new-source' });
    ledger.upsertInstallation(replacement);
    ledger.markRemovedRecordIfUnchanged(original, 'user-1');
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: true, sourceKey: 'new-source' });
    ledger.markRemovedRecordIfUnchanged(replacement, 'user-1');
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: false });
  });
  it('pins a verified server root once and refuses stale ledger backfills', () => {
    const { ledger, filePath } = harness();
    const legacy = record();
    ledger.upsertInstallation(legacy);
    expect(ledger.backfillServerRoot(legacy, 'https://one')).toBe(true);
    expect(new PluginMarketLedger(filePath).installationForGhost(legacy.ghostId)).toEqual({ ...legacy, serverRoot: 'https://one' });
    expect(ledger.backfillServerRoot(legacy, 'https://two')).toBe(false);
    const replaced = record({ releaseId: 'replacement' });
    ledger.upsertInstallation(replaced);
    expect(ledger.backfillServerRoot(legacy, 'https://one')).toBe(false);
  });
  it('writes provenance atomically and reads it back', () => {
    const { filePath, ledger } = harness();
    ledger.upsertInstallation(record({
      manifestDigest: 'c'.repeat(64),
      rawManifestSha256: 'd'.repeat(64),
    }));

    expect(ledger.installationForGhost('cindy-test')).toMatchObject({
      pluginId: `c${'a'.repeat(24)}`,
      installed: true,
      source: 'market',
      manifestDigest: 'c'.repeat(64),
      rawManifestSha256: 'd'.repeat(64),
    });
    expect(ledger.lookupInstallationForOidc('cindy-test')).toMatchObject({
      kind: 'found',
      record: { ghostId: 'cindy-test', installed: true },
    });
    expect(ledger.lookupInstallationForOidc('missing')).toEqual({ kind: 'absent' });
    expect(fs.existsSync(filePath)).toBe(true);
    expect(
      fs.readdirSync(path.dirname(filePath)).filter((name) => name.endsWith('.tmp')),
    ).toEqual([]);
  });

  it('persists known namespace and drops invalid namespace records as unreadable', () => {
    const { filePath, ledger } = harness();
    ledger.upsertInstallation(record({ namespace: null }));
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ namespace: null });
    ledger.upsertInstallation(record({ ghostId: 'org-helper', namespace: 'acme' }));
    expect(ledger.installationForGhost('org-helper')).toMatchObject({ namespace: 'acme' });
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      schemaVersion: number;
      installations: Record<string, Record<string, unknown>>;
      defaultInstallOptOuts: Record<string, string[]>;
    };
    parsed.installations['cindy-test'] = {
      ...parsed.installations['cindy-test'],
      namespace: 'Bad Namespace',
    };
    fs.writeFileSync(filePath, JSON.stringify(parsed));
    expect(ledger.installationForGhost('cindy-test')).toBeNull();
    expect(ledger.installationForGhost('org-helper')).toMatchObject({ namespace: 'acme' });
  });

  it('stamps namespace onto a pre-namespace row and refuses to overwrite a known value', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'helper' }));
    expect(ledger.stampNamespaceIfAbsent('helper', 'acme')).toBe(true);
    expect(ledger.installationForGhost('helper')).toMatchObject({ namespace: 'acme' });
    expect(ledger.stampNamespaceIfAbsent('helper', 'acme')).toBe(true);
    expect(ledger.stampNamespaceIfAbsent('helper', null)).toBe(false);
    expect(ledger.installationForGhost('helper')).toMatchObject({ namespace: 'acme' });
    expect(ledger.stampNamespaceIfAbsent('missing', 'acme')).toBe(false);
  });

  it('stamps the installed record even when a removed record shares its ghost id', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'helper' }));
    ledger.upsertInstallation(record({ ghostId: 'helper', pluginId: 'removed',
      namespace: 'other', scope: 'organization', organizationId: 'org-other', installed: false }));
    expect(ledger.hasInstalledRecordForGhostId('helper')).toBe(true);
    expect(ledger.stampNamespaceIfAbsent('helper', 'acme')).toBe(true);
    expect(ledger.installationsForGhost('helper')).toEqual(expect.arrayContaining([
      expect.objectContaining({ installed: true, namespace: 'acme' }),
      expect.objectContaining({ installed: false, namespace: 'other' }),
    ]));
  });

  it('backfills raw manifest identity without changing legacy routing fields', () => {
    const { ledger } = harness();
    const legacy = record({ manifestDigest: 'c'.repeat(64) });
    ledger.upsertInstallation(legacy);

    expect(ledger.backfillRawManifestSha256(legacy, 'd'.repeat(64))).toBe(true);
    expect(ledger.installationForGhost(legacy.ghostId)).toEqual({
      ...legacy,
      rawManifestSha256: 'd'.repeat(64),
    });
    expect(ledger.backfillRawManifestSha256(legacy, 'e'.repeat(64))).toBe(false);
  });

  it('replaces both identities after a package commit without changing route metadata', () => {
    const { ledger } = harness();
    const previous = record({
      manifestDigest: 'c'.repeat(64),
      rawManifestSha256: 'd'.repeat(64),
    });
    ledger.upsertInstallation(previous);

    expect(
      ledger.replaceManifestIdentityAfterPackageCommit(
        previous,
        'e'.repeat(64),
        'f'.repeat(64),
      ),
    ).toBe(true);
    expect(ledger.installationForGhost(previous.ghostId)).toEqual({
      ...previous,
      manifestDigest: 'e'.repeat(64),
      rawManifestSha256: 'f'.repeat(64),
    });
    expect(
      ledger.replaceManifestIdentityAfterPackageCommit(
        previous,
        'a'.repeat(64),
        'b'.repeat(64),
      ),
    ).toBe(false);
  });

  it('records defaultInstall opt-out per authenticated user on removal', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record());
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');

    expect(ledger.installationForGhost('cindy-test')?.installed).toBe(false);
    expect(
      ledger.isDefaultInstallSuppressed('user-a', `c${'a'.repeat(24)}`),
    ).toBe(true);
    expect(
      ledger.isDefaultInstallSuppressed('user-b', `c${'a'.repeat(24)}`),
    ).toBe(false);
  });

  it('detaches a replacement source without creating or clearing explicit opt-out', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record());
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');
    ledger.restoreInstallation(record());
    expect(ledger.isDefaultInstallSuppressed('user-a', `c${'a'.repeat(24)}`)).toBe(true);

    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, null);
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: false });
    expect(ledger.isDefaultInstallSuppressed('user-a', `c${'a'.repeat(24)}`)).toBe(true);
    expect(ledger.isDefaultInstallSuppressed('user-b', `c${'a'.repeat(24)}`)).toBe(false);

    ledger.restoreInstallation(record());
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: true });
    expect(ledger.isDefaultInstallSuppressed('user-a', `c${'a'.repeat(24)}`)).toBe(true);
  });

  it('atomically reconnects an unchanged server record and clears its false opt-out', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({ rawManifestSha256: 'd'.repeat(64) }));
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');
    const disconnected = ledger.installationForGhost('cindy-test');
    expect(disconnected).not.toBeNull();
    if (!disconnected) return;

    expect(ledger.restoreDisconnectedInstallation(disconnected, 'user-a')).toBe(true);
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({
      installed: true,
      rawManifestSha256: 'd'.repeat(64),
    });
    expect(
      ledger.isDefaultInstallSuppressed('user-a', disconnected.pluginId),
    ).toBe(false);
  });

  // An explicit market reinstall re-subscribes only the installing user to that one
  // Plugin; other users' and other Plugins' uninstall opt-outs must survive the write.
  it('clears only the installing user opt-out for that Plugin on an explicit reinstall', () => {
    const { ledger } = harness();
    const other = record({ pluginId: `c${'c'.repeat(24)}`, ghostId: 'cindy-other' });
    ledger.upsertInstallation(record());
    ledger.upsertInstallation(other);
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-b');
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-other')!, 'user-a');

    expect(ledger.upsertInstallationAndClearOptOut(record({ releaseId: 'release-2' }), 'user-a')).toBe(true);
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: true, releaseId: 'release-2' });
    expect(ledger.isDefaultInstallSuppressed('user-a', `c${'a'.repeat(24)}`)).toBe(false);
    expect(ledger.isDefaultInstallSuppressed('user-b', `c${'a'.repeat(24)}`)).toBe(true);
    expect(ledger.isDefaultInstallSuppressed('user-a', other.pluginId)).toBe(true);
  });

  // Historical installed + opt-out repair is a compare-and-write: an uninstall that
  // lands after the reconciliation captured the record re-writes the opt-out and wins.
  it.each([
    ['still installed', false, true],
    ['uninstalled after capture', true, false],
  ] as const)('repairs a stale opt-out only when the record is %s', (_label, uninstall, cleared) => {
    const { ledger } = harness();
    ledger.upsertInstallation(record());
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');
    ledger.upsertInstallation(record());
    const captured = ledger.installationForGhost('cindy-test')!;
    if (uninstall) ledger.markRemovedRecord(captured, 'user-a');

    expect(ledger.clearOptOutIfStillInstalled(captured, 'user-a')).toBe(cleared);
    expect(ledger.isDefaultInstallSuppressed('user-a', captured.pluginId)).toBe(!cleared);
  });

  it('keeps a recovered organization route out of market-only authorization', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(record({
      scope: 'organization',
      organizationId: 'org-a',
    }));
    ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, 'user-a');
    const disconnected = ledger.installationForGhost('cindy-test');
    expect(disconnected).not.toBeNull();
    if (!disconnected) return;

    expect(ledger.restoreDisconnectedInstallation(disconnected, 'user-a')).toBe(true);
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({
      installed: true,
      source: 'legacy-adopted',
      scope: 'organization',
    });
  });

  it('does not overwrite a disconnected record that changed after recovery captured it', () => {
    const { ledger } = harness();
    const disconnected = record({ installed: false });
    ledger.upsertInstallation(disconnected);
    ledger.upsertInstallation({ ...disconnected, sha256: 'c'.repeat(64) });

    expect(ledger.restoreDisconnectedInstallation(disconnected, 'user-a')).toBe(false);
    expect(ledger.installationForGhost('cindy-test')).toMatchObject({
      installed: false,
      sha256: 'c'.repeat(64),
    });
  });

  it('refuses to rewrite a future ledger version', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{"schemaVersion":99,"installations":{"x":{}}}');

    expect(() => ledger.read()).toThrow(/market ledger is unreadable/i);
    expect(ledger.lookupInstallationForOidc('cindy-test')).toEqual({ kind: 'invalid' });
  });

  it('filters a schema-v1 installation record with required fields missing', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          'cindy-test': {
            pluginId: `c${'a'.repeat(24)}`,
            ghostId: 'cindy-test',
            source: 'market',
            installed: true,
          },
        },
        defaultInstallOptOuts: {},
      }),
    );

    expect(ledger.installationForGhost('cindy-test')).toBeNull();
    expect(ledger.lookupInstallationForOidc('cindy-test')).toEqual({ kind: 'invalid' });
  });

  it('treats malformed ledger JSON as invalid for OIDC lookup', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, '{not-json');

    expect(() => ledger.installationForGhost('cindy-test')).toThrow(/market ledger is unreadable/i);
    expect(ledger.lookupInstallationForOidc('cindy-test')).toEqual({ kind: 'invalid' });
  });

  it('treats a missing or non-object installations field as invalid for OIDC lookup', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify({ schemaVersion: 1, installations: null }));

    expect(() => ledger.installationForGhost('cindy-test')).toThrow(/market ledger is unreadable/i);
    expect(ledger.lookupInstallationForOidc('cindy-test')).toEqual({ kind: 'invalid' });
  });

  it('treats a mistyped ghostId key as invalid for OIDC lookup', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          other: {
            ...record(),
            ghostId: 'mivo-canvas',
          },
        },
        defaultInstallOptOuts: {},
      }),
    );

    expect(ledger.installationForGhost('mivo-canvas')).toBeNull();
    expect(ledger.lookupInstallationForOidc('mivo-canvas')).toEqual({ kind: 'invalid' });
  });

  it('rejects malformed raw manifest identities while keeping legacy records valid', () => {
    const { filePath, ledger } = harness();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(
      filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          valid: record({ ghostId: 'valid', rawManifestSha256: undefined }),
          invalid: record({ ghostId: 'invalid', rawManifestSha256: 'ABC' }),
        },
        defaultInstallOptOuts: {},
      }),
    );

    expect(ledger.installationForGhost('valid')).not.toBeNull();
    expect(ledger.installationForGhost('invalid')).toBeNull();
  });

  it('resolves the owner-scoped path for every operation', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-ledger-owner-'));
    roots.push(root);
    let owner = 'owner-a';
    const ledger = new PluginMarketLedger(() =>
      path.join(root, owner, 'ledger.v1.json'),
    );

    ledger.upsertInstallation(record());
    owner = 'owner-b';

    expect(ledger.installationForGhost('cindy-test')).toBeNull();
    expect(fs.existsSync(path.join(root, 'owner-a', 'ledger.v1.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'owner-b', 'ledger.v1.json'))).toBe(false);
  });

  it('keeps a bound owner path stable after the active owner changes', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-ledger-bound-'));
    roots.push(root);
    let owner = 'owner-a';
    const ledger = new PluginMarketLedger(() =>
      path.join(root, owner, 'ledger.v1.json'),
    );
    const bound = ledger.bind(path.join(root, owner, 'ledger.v1.json'));

    owner = 'owner-b';
    bound.upsertInstallation(record());

    expect(fs.existsSync(path.join(root, 'owner-a', 'ledger.v1.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'owner-b', 'ledger.v1.json'))).toBe(false);
  });

  it('recovers installations from .bak instead of reading a missing file as empty', () => {
    const h = harness();
    h.ledger.upsertInstallation(record({ ghostId: 'cindy-kept' }));
    // 模拟 Windows 备份交换与回滚都失败:主文件缺失,.bak 是唯一有效快照。
    fs.renameSync(h.filePath, `${h.filePath}.bak`);

    // 读取入口必须恢复 .bak;否则这里读成空账本,下面的写入会把唯一快照覆盖掉,
    // 已安装插件的溯源记录永久丢失。
    expect(h.ledger.read().installations['cindy-kept']).toMatchObject({
      ghostId: 'cindy-kept',
      installed: true,
    });

    h.ledger.upsertInstallation(record({ ghostId: 'cindy-added' }));
    const after = h.ledger.read().installations;
    expect(Object.keys(after).sort()).toEqual(['cindy-added', 'cindy-kept']);
  });

  it('keeps custom-market provenance out of the main ledger file', () => {
    const h = harness();
    const customPath = path.join(path.dirname(h.filePath), 'custom-ledger.v1.json');
    h.ledger.upsertInstallation(record({ ghostId: 'cindy-server', source: 'market' }));
    h.ledger.upsertInstallation(
      record({
        ghostId: 'cindy-custom',
        pluginId: 'custom:team-lib/cindy-custom',
        source: 'git-market',
        sourceKey: 'git:https://x.test/r.git#:',
      }),
    );

    // 主账本文件不得出现旧版本不认识的 source:旧版 validRecord 是封闭枚举,
    // 会把它们过滤并重写落盘,自定义安装的溯源随降级永久丢失。
    const main = JSON.parse(fs.readFileSync(h.filePath, 'utf8'));
    expect(Object.keys(main.installations)).toEqual(['cindy-server']);
    const custom = JSON.parse(fs.readFileSync(customPath, 'utf8'));
    expect(Object.keys(custom.installations)).toEqual(['cindy-custom']);
    // 合并读仍是完整视图。
    expect(Object.keys(h.ledger.read().installations).sort()).toEqual([
      'cindy-custom',
      'cindy-server',
    ]);
  });

  /* 测试价值（契约 V2.10，PR #12731：「操作号相等 ⇒ 当前包就是那次操作装的」）
   * - 生产入口与可观察结果：PluginMarketLedger 的四条沿用旧记录写回的路径（标记卸载、断开路由的恢复、同发行重新
   *   提交包、模拟器路由迁移）与换装失败的原样恢复，写回后记录上的 remoteOperationBinding／sourceIdBinding。
   * - 缺口：这些路径原来整条复制旧记录，会把旧操作证据带过去，卸载后恢复或重新提交包都会让旧操作号复活，
   *   原控制端随后仍被判成「是我那次装的」。
   * - 最小失败输入：带两种绑定的已装记录各走一次这四条路径；以及标记卸载后原样恢复。
   * - 改前失败：四条各自失败（写回后仍带 remoteOperationBinding）；原样恢复一条改前即通过（覆盖既有行为）。
   *   远程操作的新证据改为整次安装成功后经 attachRemoteOperationBinding 补写，另有一条断言它只补进提交时写下的那条记录。
   * - tier：unit。
   */
  describe('remote operation evidence on ledger rewrites (V2.10)', () => {
    const operation = { operationId: 'op-0000000000000001', controller: 'AbCdEfGhIjKlMnOpQrStUv', keyId: 'AbCdEfGhIjKl',
      rawManifestSha256: 'd'.repeat(64) };
    const bound = (overrides: Partial<PluginMarketInstallationRecord> = {}) =>
      record({ rawManifestSha256: 'd'.repeat(64), remoteOperationBinding: operation, ...overrides });

    it('drops the evidence when an installation is marked removed, and keeps the source binding', () => {
      const { ledger } = harness();
      const sourceIdBinding = { sourceId: 'AbCdEfGhIjKlMnOpQrStUv', sourceKey: 'k', rawManifestSha256: 'd'.repeat(64), keyId: 'AbCdEfGhIjKl' };
      ledger.upsertInstallation(bound({ ghostId: 'bound', pluginId: 'custom:team-lib/bound', source: 'local-market',
        sourceKey: 'k', sourceIdBinding }));
      ledger.markRemovedRecord(ledger.installationForGhost('bound')!, null);
      const removed = ledger.installationForGhost('bound');
      expect(removed).toMatchObject({ installed: false, sourceIdBinding });
      expect(removed).not.toHaveProperty('remoteOperationBinding');
    });

    it('does not bring the evidence back when a disconnected server route is reconnected', () => {
      const { ledger } = harness();
      ledger.upsertInstallation(bound());
      // Reconnect the exact record as captured before removal (the strongest case for resurrection).
      const disconnected = { ...ledger.installationForGhost('cindy-test')!, installed: false };
      ledger.upsertInstallation(disconnected);
      expect(ledger.restoreDisconnectedInstallation(disconnected, 'user-a')).toBe(true);
      const reconnected = ledger.installationForGhost('cindy-test');
      expect(reconnected).toMatchObject({ installed: true, rawManifestSha256: 'd'.repeat(64) });
      expect(reconnected).not.toHaveProperty('remoteOperationBinding');
    });

    it('drops the evidence when a package of the same release is committed again', () => {
      const { ledger } = harness();
      const previous = bound({ manifestDigest: 'c'.repeat(64) });
      ledger.upsertInstallation(previous);
      // Same raw manifest bytes: the binding digest would still match, so only dropping it prevents a false 'self'.
      expect(ledger.replaceManifestIdentityAfterPackageCommit(previous, 'c'.repeat(64), 'd'.repeat(64))).toBe(true);
      expect(ledger.installationForGhost('cindy-test')).not.toHaveProperty('remoteOperationBinding');
    });

    it('drops the evidence on a simulator migration', () => {
      const { ledger } = harness();
      const legacy = bound({ ghostId: 'baguette-simulator' });
      ledger.upsertInstallation(legacy);
      // Whatever binding `next` carries is inherited and dropped (an interrupted-migration repair copies the old record).
      expect(ledger.migrateSimulatorInstallation(legacy, { ...legacy, ghostId: 'cindy-simulator', namespace: null }))
        .toBe(true);
      const migrated = ledger.installationForGhost('cindy-simulator');
      expect(migrated).toMatchObject({ installed: true, ghostId: 'cindy-simulator' });
      expect(migrated).not.toHaveProperty('remoteOperationBinding');
    });

    it('attaches an operation\'s evidence only to the exact record its commit wrote', () => {
      const { ledger } = harness();
      const written = record({ rawManifestSha256: 'd'.repeat(64), updatedAt: '2026-11-26T07:00:00.000Z' });
      ledger.upsertInstallation(written);
      const evidence = { ...operation, approval: 'approved:00000000-0000-4000-8000-000000000001' };
      expect(ledger.attachRemoteOperationBinding(written, evidence)).toBe(true);
      expect(ledger.installationForGhost('cindy-test')?.remoteOperationBinding).toEqual(evidence);
      // Never twice, never over someone else's evidence.
      expect(ledger.attachRemoteOperationBinding(written, { ...evidence, operationId: 'op-0000000000000009' })).toBe(false);
      // A later rewrite (reinstall, another operation) makes the commit's record disappear: nothing is attached.
      const rewritten = record({ rawManifestSha256: 'd'.repeat(64), updatedAt: '2026-11-26T07:00:01.000Z' });
      ledger.upsertInstallation(rewritten);
      expect(ledger.attachRemoteOperationBinding(written, evidence)).toBe(false);
      expect(ledger.installationForGhost('cindy-test')).not.toHaveProperty('remoteOperationBinding');
      // Removed in between: nothing is attached either.
      ledger.markRemovedRecord(rewritten, null);
      expect(ledger.attachRemoteOperationBinding(rewritten, evidence)).toBe(false);
    });

    // 自审（推送前）：证据在安装成功收尾后才补写，恰在补写前捕获记录的比较并写入不能因此永久失败（否则卸载、
    // 默认安装退订、迁移、信任补写都会落空）。改前失败。
    it('does not let a late attach defeat compare-and-write on a record captured just before it', () => {
      const { ledger } = harness();
      const written = record({ rawManifestSha256: 'd'.repeat(64) });
      ledger.upsertInstallation(written);
      const captured = ledger.installationForGhost('cindy-test')!;
      expect(ledger.attachRemoteOperationBinding(written, { ...operation, approval: 'approved:00000000-0000-4000-8000-000000000001' }))
        .toBe(true);
      expect(ledger.markRemovedRecordIfUnchanged(captured, 'user-a')).toBe(true);
      expect(ledger.installationForGhost('cindy-test')).toMatchObject({ installed: false });
      expect(ledger.installationForGhost('cindy-test')).not.toHaveProperty('remoteOperationBinding');
    });

    it('keeps the evidence when a failed replacement restores the exact previous record', () => {
      const { ledger } = harness();
      const previous = bound();
      ledger.upsertInstallation(previous);
      ledger.markRemovedRecord(ledger.installationForGhost('cindy-test')!, null);
      ledger.restoreInstallation(previous);
      expect(ledger.installationForGhost('cindy-test')).toEqual(previous);
    });
  });

  /* 测试价值（PR #12731：账本只增可选字段 sourceIdBinding，存量兼容红线）
   * - 生产入口与可观察结果：PluginMarketLedger 读写 custom-ledger.v1.json 后的记录。validRecord 与 main 相同
   *   （未改），所以这里的行为也就是旧版本读到新字段时的行为。
   * - 缺口：新字段若触发读取校验失败，整条安装记录会在下一次写入时被过滤掉，插件变成「本地冲突项」。
   * - 最小失败输入：带 sourceIdBinding 的自定义记录；以及该字段形状损坏的记录。
   * - tier：unit。
   */
  it('keeps custom records carrying the optional source id binding, well-formed or not, across a rewrite', () => {
    const h = harness();
    const customPath = path.join(path.dirname(h.filePath), 'custom-ledger.v1.json');
    const binding = { sourceId: 'AbCdEfGhIjKlMnOpQrStUv', sourceKey: 'k', rawManifestSha256: 'c'.repeat(64), keyId: 'AbCdEfGhIjKl' };
    h.ledger.upsertInstallation(record({ ghostId: 'bound', pluginId: 'custom:team-lib/bound', source: 'local-market',
      sourceKey: 'k', rawManifestSha256: 'c'.repeat(64), sourceIdBinding: binding }));
    h.ledger.upsertInstallation(record({ ghostId: 'broken', pluginId: 'custom:team-lib/broken', source: 'git-market',
      sourceKey: 'k2', sourceIdBinding: 42 as unknown as typeof binding }));
    // An unrelated write rewrites both files; both records and the field survive as they were.
    h.ledger.upsertInstallation(record({ ghostId: 'cindy-server', source: 'market' }));
    const reread = new PluginMarketLedger(h.filePath);
    expect(reread.installationForGhost('bound')).toMatchObject({ installed: true, sourceIdBinding: binding });
    expect(reread.installationForGhost('broken')).toMatchObject({ installed: true, sourceIdBinding: 42 });
    expect(Object.keys(JSON.parse(fs.readFileSync(customPath, 'utf8')).installations).sort()).toEqual(['bound', 'broken']);
  });

  it('survives an old-version rewrite that drops unknown sources from the main ledger', () => {
    const h = harness();
    h.ledger.upsertInstallation(record({ ghostId: 'cindy-server', source: 'market' }));
    h.ledger.upsertInstallation(
      record({
        ghostId: 'cindy-custom',
        pluginId: 'custom:team-lib/cindy-custom',
        source: 'local-market',
        sourceKey: 'local:/tmp/team-lib',
      }),
    );

    // 模拟降级后的旧版本写入:旧版 read() 只保留 market/legacy-adopted,
    // 任意一次写入都会把过滤后的主账本整份重写。
    const main = JSON.parse(fs.readFileSync(h.filePath, 'utf8'));
    main.installations = Object.fromEntries(
      Object.entries(main.installations).filter(([, value]) =>
        ['market', 'legacy-adopted'].includes((value as { source: string }).source),
      ),
    );
    fs.writeFileSync(h.filePath, JSON.stringify(main));

    // 再升级:自定义溯源在独立文件里,原样还在,不会被投影成本地冲突项。
    expect(h.ledger.read().installations['cindy-custom']).toMatchObject({
      source: 'local-market',
      sourceKey: 'local:/tmp/team-lib',
      installed: true,
    });
  });

  it('does not let a stale custom record shadow a newer server record for the same ghostId', () => {
    const h = harness();
    const customPath = path.join(path.dirname(h.filePath), 'custom-ledger.v1.json');
    // 降级窗口:新版装过自定义 X(记录在 custom 账本)→ 降级后旧版卸载它并从
    // 服务端装了同 ghostId(只写主账本)→ 升级回来。custom 账本里的陈旧记录若
    // 无条件覆盖,服务端安装会被错误归属给自定义来源,并允许该来源提供更新。
    fs.mkdirSync(path.dirname(h.filePath), { recursive: true });
    fs.writeFileSync(
      customPath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          'cindy-x': record({
            ghostId: 'cindy-x',
            pluginId: 'custom:team-lib/cindy-x',
            source: 'git-market',
            sourceKey: '["git","https://x.test/r.git",null,[]]',
            updatedAt: '2026-07-01T00:00:00.000Z',
          }),
        },
      }),
    );
    fs.writeFileSync(
      h.filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          'cindy-x': record({
            ghostId: 'cindy-x',
            source: 'market',
            updatedAt: '2026-08-01T00:00:00.000Z',
          }),
        },
        defaultInstallOptOuts: {},
      }),
    );

    expect(h.ledger.read().installations['cindy-x']).toMatchObject({ source: 'market' });

    // 反向仍成立:custom 记录更新(正常使用中主账本残留陈旧 server 记录)时 custom 胜。
    fs.writeFileSync(
      h.filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          'cindy-x': record({
            ghostId: 'cindy-x',
            source: 'market',
            installed: false,
            updatedAt: '2026-06-01T00:00:00.000Z',
          }),
        },
        defaultInstallOptOuts: {},
      }),
    );
    expect(h.ledger.read().installations['cindy-x']).toMatchObject({ source: 'git-market' });
  });

  it('migrates stray custom records out of the main ledger on the next write', () => {
    const h = harness();
    const customPath = path.join(path.dirname(h.filePath), 'custom-ledger.v1.json');
    // 早期开发版把自定义记录直接写进了主账本。
    fs.mkdirSync(path.dirname(h.filePath), { recursive: true });
    fs.writeFileSync(
      h.filePath,
      JSON.stringify({
        schemaVersion: 1,
        installations: {
          'cindy-custom': record({
            ghostId: 'cindy-custom',
            pluginId: 'custom:team-lib/cindy-custom',
            source: 'git-market',
          }),
        },
        defaultInstallOptOuts: {},
      }),
    );

    // 读取兼容合并;任意一次写入即按 source 归位。
    expect(h.ledger.read().installations['cindy-custom']).toBeDefined();
    h.ledger.upsertInstallation(record({ ghostId: 'cindy-server', source: 'market' }));

    const main = JSON.parse(fs.readFileSync(h.filePath, 'utf8'));
    expect(Object.keys(main.installations)).toEqual(['cindy-server']);
    const custom = JSON.parse(fs.readFileSync(customPath, 'utf8'));
    expect(Object.keys(custom.installations)).toEqual(['cindy-custom']);
  });

  it('keeps same-name root and organization rows and writes the org row to the ns sidecar', () => {
    const { filePath, ledger } = sameNameNamespaceHarness();
    expect(ledger.installationForPlugin({ ghostId: 'helper', namespace: null })).toMatchObject({
      namespace: null,
      pluginId: `c${'a'.repeat(24)}`,
    });
    expect(ledger.installationForPlugin({ ghostId: 'helper', namespace: 'acme' })).toMatchObject({
      namespace: 'acme',
      pluginId: `c${'b'.repeat(24)}`,
    });
    expect(ledger.installationForGhost('helper')).toBeNull();
    expect(ledger.installationsForGhost('helper')).toHaveLength(2);
    expect(ledger.installationForAuthorization({ ghostId: 'helper' })).toMatchObject({ namespace: null });
    expect(ledger.installationForAuthorization({ ghostId: '_ns/_root/helper' })).toMatchObject({ namespace: null });
    expect(ledger.installationForAuthorization({ ghostId: '_root__helper' })).toMatchObject({ namespace: null });
    expect(ledger.installationForAuthorization({ ghostId: '_ns__acme__helper' })).toMatchObject({ namespace: 'acme' });
    const main = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      installations: Record<string, { namespace?: string | null }>;
    };
    expect(main.installations.helper).toMatchObject({ namespace: null });
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(path.dirname(filePath), NS_LEDGER_FILE), 'utf8'),
    ) as { installations: Record<string, { namespace?: string | null; ghostId: string }> };
    expect(sidecar.installations['_ns__acme__helper']).toMatchObject({
      ghostId: 'helper',
      namespace: 'acme',
    });
  });

  it('skips an uninstalled public row when a unique live organization row remains', () => {
    const { ledger } = sameNameNamespaceHarness(false);
    expect(ledger.installationForAuthorization({ ghostId: 'helper' })).toMatchObject({
      namespace: 'acme',
      installed: true,
    });
    expect(ledger.lookupInstallationForOidc('helper')).toMatchObject({
      kind: 'found',
      record: { namespace: 'acme', installed: true },
    });
  });

  it('still returns the public tombstone when nothing remains installed', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(
      record({ ghostId: 'helper', namespace: null, installed: false }),
    );
    expect(ledger.installationForAuthorization({ ghostId: 'helper' })).toMatchObject({
      namespace: null,
      installed: false,
    });
  });

  it('keeps a unique organization row in the main ledger keyed by ghostId', () => {
    const { filePath, ledger } = harness();
    ledger.upsertInstallation(record({ ghostId: 'xd-feishu', namespace: 'xd' }));
    expect(ledger.installationForGhost('xd-feishu')).toMatchObject({ namespace: 'xd' });
    const main = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      installations: Record<string, { namespace?: string | null }>;
    };
    expect(main.installations['xd-feishu']).toMatchObject({ namespace: 'xd' });
    expect(fs.existsSync(path.join(path.dirname(filePath), NS_LEDGER_FILE))).toBe(true);
    const sidecar = JSON.parse(
      fs.readFileSync(path.join(path.dirname(filePath), NS_LEDGER_FILE), 'utf8'),
    ) as { installations: Record<string, unknown> };
    expect(sidecar.installations).toEqual({});
  });

  it("does not wipe namespaced org rows when ns-ledger JSON is unreadable", () => {
    const { filePath, ledger } = sameNameNamespaceHarness();
    const nsPath = path.join(path.dirname(filePath), NS_LEDGER_FILE);
    const before = fs.readFileSync(nsPath, "utf8");
    fs.writeFileSync(nsPath, "{not-json");
    expect(() => ledger.read()).toThrow(/market ledger is unreadable/i);
    expect(() =>
      ledger.upsertInstallation(record({ ghostId: "other", pluginId: `c${"c".repeat(24)}` })),
    ).toThrow(/market ledger is unreadable/i);
    expect(fs.readFileSync(nsPath, "utf8")).toBe("{not-json");
    expect(ledger.lookupInstallationForOidc("helper")).toEqual({ kind: "invalid" });
    fs.writeFileSync(nsPath, before);
    expect(ledger.installationForPlugin({ ghostId: "helper", namespace: "acme" })).toMatchObject({
      namespace: "acme",
      pluginId: `c${"b".repeat(24)}`,
    });
  });

  it.each(['ledger.v1.json', 'custom-ledger.v1.json'])(
    'does not overwrite a damaged %s during a later installation',
    (name) => {
      const { filePath, ledger } = harness();
      ledger.upsertInstallation(record({ ghostId: 'kept' }));
      const damagedPath = path.join(path.dirname(filePath), name);
      fs.writeFileSync(damagedPath, '{corrupt');
      expect(() => ledger.upsertInstallation(record({ ghostId: 'new' }))).toThrow(/market ledger is unreadable/i);
      expect(fs.readFileSync(damagedPath, 'utf8')).toBe('{corrupt');
      expect(ledger.lookupInstallationForOidc('kept')).toEqual({ kind: 'invalid' });
    },
  );

});


describe('backfill missing namespace from the server catalog', () => {
  const pluginId = 'c' + 'd'.repeat(24);
  function installedRow(overrides: Partial<PluginMarketInstallationRecord> = {}) {
    const row = record({
      pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd',
      sha256: 'ab'.repeat(32), source: 'market', installed: true,
      ...overrides,
    });
    delete row.namespace;
    return row;
  }
  it('fills a missing namespace and does not overwrite or cross organizations', () => {
    const { ledger } = harness();
    ledger.upsertInstallation(installedRow());
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'other', namespace: 'xd',
    }])).toBe(0);
    expect(ledger.installationForPlugin({ ghostId: 'xd-feishu' })).not.toHaveProperty('namespace');
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd',
    }])).toBe(0);
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd', namespace: null,
    }])).toBe(0);
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd', namespace: 'XD',
    }])).toBe(0);
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd', namespace: 'xd',
    }])).toBe(1);
    expect(ledger.installationForPlugin({ ghostId: 'xd-feishu', namespace: 'xd' })).toMatchObject({ namespace: 'xd' });
    expect(ledger.backfillMissingNamespacesFromCatalog([{
      id: pluginId, ghostId: 'xd-feishu', scope: 'organization', organizationId: 'org-xd', namespace: 'other',
    }])).toBe(0);
    expect(ledger.installationForPlugin({ ghostId: 'xd-feishu', namespace: 'xd' })?.namespace).toBe('xd');
  });
});

it('backfills a verified reporting root only in the exact same-name namespace row', () => {
  const { ledger } = sameNameNamespaceHarness();
  const root = ledger.installationForPlugin({ ghostId: 'helper', namespace: null })!;
  const org = ledger.installationForPlugin({ ghostId: 'helper', namespace: 'acme' })!;
  expect(ledger.backfillServerRoot(org, 'https://org-origin')).toBe(true);
  expect(ledger.installationForPlugin({ ghostId: 'helper', namespace: 'acme' })).toMatchObject({ serverRoot: 'https://org-origin' });
  expect(ledger.installationForPlugin({ ghostId: 'helper', namespace: null })).toEqual(root);
  expect(ledger.backfillServerRoot(org, 'https://other')).toBe(false);
});

it('keeps a pending local uninstall valid after reporting-root backfill without accepting an origin replacement', () => {
  const { ledger } = harness();
  const captured = record({ namespace: null });
  ledger.upsertInstallation(captured);
  expect(ledger.backfillServerRoot(captured, 'https://original')).toBe(true);
  expect(ledger.markRemovedRecordIfUnchanged({ ...captured, serverRoot: 'https://other' }, 'user-1')).toBe(false);
  expect(ledger.markRemovedRecordIfUnchanged(captured, 'user-1')).toBe(true);
  expect(ledger.installationForPlugin(captured)).toMatchObject({ installed: false, serverRoot: 'https://original' });
});

/* 测试价值（PR 2 性能报告 CN-PWJZ-9JN8 / CN-KYEH-YGRJ：账本内容验正解析复用，不跳过读盘且立即感知外部篡改/损坏/删除）
 * - 生产入口与可观察结果：PluginMarketLedger.lookupInstallationForAuthorization 重复读同一账本时仍新鲜读盘、但复用已验正的解析结果
 *   （JSON.parse 次数不再增长）；同长度原地篡改、写坏 JSON 或删除文件时立即失效并反映最新磁盘状态；返回记录深度冻结不可被外部污染。
 * - 规则依据：docs/dev-rules/plugin-security-and-authoring.md §3（绝不凭 mtime/inode/时间窗口跳过验盘）。
 * - 现有覆盖缺口：此前无账本解析复用与同长度篡改即时失效断言。
 * - 最小失败输入：连续读取同一账本两次，随后执行冻结后写路径、同长度改写 releaseId、写坏 JSON、删除账本文件。
 * - tier：unit（临时目录，毫秒级）。
 * - 实测耗时：~1.2s（整个 ledger.test.ts 墙钟，单条用例 < 20ms）。
 */
it('reuses content-verified parsed ledger files without skipping disk reads and invalidates on same-length tamper, corruption, or deletion', () => {
  const { ledger, filePath } = harness();
  ledger.upsertInstallation(record({ ghostId: 'helper', namespace: null, releaseId: 'rel-1000' }));

  const first = ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null });
  expect(first.kind).toBe('found');
  if (first.kind !== 'found') throw new Error('expected found');
  expect(Object.isFrozen(first.record)).toBe(true);

  const parseSpy = vi.spyOn(JSON, 'parse');
  const readSpy = vi.spyOn(fs, 'readFileSync');
  try {
    for (let index = 0; index < 5; index += 1) {
      const hit = ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null });
      expect(hit.kind).toBe('found');
      if (hit.kind === 'found') expect(hit.record.releaseId).toBe('rel-1000');
    }
    expect(readSpy).toHaveBeenCalled();
    expect(parseSpy).not.toHaveBeenCalled();

    // 缓存命中返回深度冻结记录后，紧接着执行真实写路径不能因冻结对象抛出 TypeError。
    expect(ledger.backfillServerRoot(first.record, 'https://market.example')).toBe(true);
    const afterBackfill = ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null });
    expect(afterBackfill.kind).toBe('found');
    if (afterBackfill.kind !== 'found') throw new Error('expected found after backfill');
    expect(afterBackfill.record.serverRoot).toBe('https://market.example');
    expect(ledger.markRemovedRecordIfUnchanged(afterBackfill.record, 'user-1')).toBe(true);
    ledger.upsertInstallation(record({ ghostId: 'helper', namespace: null, releaseId: 'rel-1000' }));
    parseSpy.mockClear();

    // 同长度原地改写文件（保持字节长度不变）：必须立即感知并重新解析。
    const raw = fs.readFileSync(filePath, 'utf8');
    const tampered = raw.replace('rel-1000', 'rel-2000');
    expect(tampered.length).toBe(raw.length);
    fs.writeFileSync(filePath, tampered, 'utf8');

    const afterTamper = ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null });
    expect(afterTamper.kind).toBe('found');
    if (afterTamper.kind === 'found') expect(afterTamper.record.releaseId).toBe('rel-2000');
    expect(parseSpy).toHaveBeenCalledTimes(1);

    // 写坏文件：必须立即返回 invalid，不得沿用旧缓存。
    fs.writeFileSync(filePath, '{corrupt', 'utf8');
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null })).toEqual({ kind: 'invalid' });

    // 删除文件：必须立即返回 absent。
    fs.rmSync(filePath, { force: true });
    expect(ledger.lookupInstallationForAuthorization({ ghostId: 'helper', namespace: null })).toEqual({ kind: 'absent' });
  } finally {
    parseSpy.mockRestore();
    readSpy.mockRestore();
  }
});

// Production ledger persistence/projection, configuration-and-overrides §2.
// Existing tests lack optional default policy facts. Minimal input: an old installed row.
// Unit: isolated temp ledger, no network; timing recorded in delivery report.
it('persists default-install changes without changing release identity and snapshots account opt-outs', () => {
  const { ledger, filePath } = harness();
  const old = record({ namespace: null });
  ledger.upsertInstallation(old);
  expect(ledger.installationForGhost(old.ghostId)).toEqual(old);
  expect(ledger.updateDefaultInstall(old, true)).toBe(true);
  expect(ledger.updateDefaultInstall(old, false)).toBe(false);
  const current = { ...old, defaultInstall: true };
  expect(ledger.installationForGhost(old.ghostId)).toEqual(current);
  expect(ledger.updateDefaultInstall(current, false)).toBe(true);
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  raw.defaultInstallOptOuts = { account: [old.pluginId] };
  fs.writeFileSync(filePath, JSON.stringify(raw));
  const snapshot = ledger.createListingLookup();
  expect(snapshot.isDefaultInstallSuppressed('account', old.pluginId)).toBe(true);
  expect(snapshot.isDefaultInstallSuppressed('other', old.pluginId)).toBe(false);
  raw.defaultInstallOptOuts = {};
  fs.writeFileSync(filePath, JSON.stringify(raw));
  expect(snapshot.isCurrent()).toBe(false);
  expect(snapshot.isDefaultInstallSuppressed('account', old.pluginId)).toBe(true);
  // The uninstall captured the row before the policy-only flip.
  expect(ledger.markRemovedRecordIfUnchanged(current, 'account')).toBe(true);
  expect(ledger.installationForPlugin(old)).toMatchObject({ installed: false, defaultInstall: false });
  expect(ledger.isDefaultInstallSuppressed('account', old.pluginId)).toBe(true);
});
