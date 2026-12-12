import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { compareCindyVersions, isValidPluginNamespace, isValidPluginResourceId, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import type { createHostPluginRuntime } from './runtime.js';
import { throwHostPluginInstallError } from './remote-mutation-errors.js';
import type { ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { ghostInstallApprovalToken, ghostRequiresCindyAccount, GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../desktop/src/shared/ghost.js';
import { installedGhostMatchingMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { customMarketReleaseId, marketSourceKey, parseCustomMarketPluginId, type PluginMarketSourceIdentity } from '../../../desktop/src/shared/pluginMarket.js';
import type { PluginMarketApi } from '../../../desktop/src/main/plugin-market/api.js';
import { marketInstallSelection } from '../../../desktop/src/main/plugin-market/marketLifecycleCore.js';
import { assertReviewedMarketDownload, recordFrom } from '../../../desktop/src/main/plugin-market/marketReleaseCore.js';
import { assertDetailMatchesSummary } from '../../../desktop/src/main/plugin-market/officialModelPageCore.js';
import { downloadVerifiedPluginObject } from '../../../desktop/src/main/plugin-market/downloadVerifiedPluginCore.js';
import { customSourceIdsOf, installedSourceProofOf, installedSourceIdFromProof, packReviewedMarketDirectory } from '../../../desktop/src/main/plugin-market/customMarketPackageCore.js';
import { marketRouteDigest, PluginMarketLedger, type PluginMarketInstallationRecord } from '../../../desktop/src/main/plugin-market/ledger.js';
import { readInstalledGhostManifestSnapshot } from '../../../desktop/src/main/installedGhostManifest.js';
import { installedMarketManifestIdentity, verifyInstalledMarketManifest } from '../../../desktop/src/main/plugin-market/installedManifestIdentity.js';
import type { MarketSourceManager } from '../../../desktop/src/main/plugin-market/sources/index.js';
import { inspectMarketCommit } from '../../../desktop/src/main/cindy-brain/pluginSourceReplacementCore.js';
import { withPluginDeliveryInstallLock } from '../../../desktop/src/main/cindy-brain/ghostInstallLock.js';
import { installApprovedGhostPackage } from '../../../desktop/src/main/cindy-brain/ghostPackageInstallCore.js';
import { obtainGhostInstallConsent, type GhostInstallConsentPrompt } from '../../../desktop/src/main/cindy-brain/ghostInstallConsent.js';
import { authorizeGhostTokenBroker } from '../../../desktop/src/main/cindy-brain/ghostFirstPartyPrivilege.js';
import { isReservedConnectionPluginSlug } from '../../../desktop/src/main/cindy-brain/connectionAudienceResolver.js';
import { ghostBrokerRedirectPortInstallError } from '../../../desktop/src/main/cindy-brain/ghostBrokerRedirectPort.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Runtime = Awaited<ReturnType<typeof createHostPluginRuntime>>;
type Inspection = Exclude<Awaited<ReturnType<Runtime['manager']['inspect']>>, { rejection: unknown }>;
export interface MarketInstallAccess {
  api: Pick<PluginMarketApi, 'resolve' | 'detail' | 'download'>;
  endpoint(): string;
  fetch: typeof fetch;
  urlOptions?: PluginObjectUrlOptions;
}

export async function installReviewedMarketPlugin(runtime: Runtime, owner: ActiveAppSession, check: () => void,
  sources: MarketSourceManager, id: string, selection: unknown, prompt: GhostInstallConsentPrompt, access: MarketInstallAccess, log: { warn(message: string, data?: object): void }) {
  const options = marketInstallSelection(selection);
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const custom = parseCustomMarketPluginId(id);
  function changed(): never { throwIpcError('PRECONDITION_FAILED', 'The selected market installation changed'); }
  function rejectReserved(ghostId: string) {
    if (isReservedConnectionPluginSlug(ghostId)) throwIpcError('GHOST_ID_RESERVED', 'Reserved Plugin ID');
  }
  async function publish(file: string, inspected: Inspection, replacement: PluginMarketInstallationRecord,
    checkSource: () => void, originSource?: PluginMarketSourceIdentity, communityMarket = false) {
    const assertCurrent = () => { check(); checkSource(); };
    assertCurrent();
    rejectReserved(replacement.ghostId);
    const invalid = ghostBrokerRedirectPortInstallError(inspected.canonicalManifest);
    if (invalid) throwIpcError(invalid.code, invalid.reason);
    if (owner.mode === 'local' && ghostRequiresCindyAccount(inspected.manifest)) throwIpcError('PERMISSION_DENIED', 'Plugin requires an account');
    const target = { ghostId: replacement.ghostId, namespace: replacement.namespace ?? null };
    const current = () => installedGhostMatchingMarketPlugin(replacement, runtime.manager.listReadOnly());
    const existing = current();
    if (existing && existing.manifest.id !== replacement.ghostId) changed();
    const prior = ledger.installationForPlugin(target);
    const previous = prior ? marketRouteDigest(prior) : null;
    const snapshot = existing && readInstalledGhostManifestSnapshot(existing.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    const proof = custom && existing && prior ? installedSourceProofOf(prior, customSourceIdsOf(sources), existing) : null;
    const sameRoute = prior?.installed && snapshot?.ok && verifyInstalledMarketManifest(prior, installedMarketManifestIdentity(snapshot.snapshot)) &&
      prior.pluginId === replacement.pluginId && prior.scope === replacement.scope && prior.organizationId === replacement.organizationId &&
      (custom ? prior.sourceKey === replacement.sourceKey && proof && proof.kind !== 'receipt-mismatch' &&
        installedSourceIdFromProof(proof) === originSource?.sourceId : prior.source === 'market' || prior.source === 'legacy-adopted');
    const managed = prior?.installed && prior.byokManaged;
    if (managed && !sameRoute) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin is managed by an enterprise BYOK supplier');
    }
    const next = managed ? { ...replacement, byokManaged: prior.byokManaged,
      byokBindingId: prior.byokBindingId, byokBindingProviderIds: prior.byokBindingProviderIds } : replacement;
    const sourceChanged = Boolean(existing && !sameRoute);
    if (sourceChanged && !options.allowSourceReplacement) throwIpcError('ALREADY_EXISTS', 'Replacing this Plugin requires confirmation');
    if (existing && ((!sourceChanged && compareCindyVersions(next.version, existing.manifest.version) === -1) ||
        options.expectedInstalledApproval !== ghostInstallApprovalToken(existing.approval))) changed();
    const brokerSlugs = (inspected.canonicalManifest.network?.secrets ?? [])
      .map(secret => secret.oauth?.tokenBroker)
      .filter((slug): slug is string => slug !== undefined);
    if (brokerSlugs.length > 0) {
      const facts = runtime.identity.loadFirstPartyFacts(next.ghostId, 'install', {
        namespace: target.namespace, legacyFirstPartyEligible: false,
        marketRecord: { ...next, approvedPackageSha256: inspected.packageSha256 }, trustedSource: null,
      });
      if (brokerSlugs.some(slug => !authorizeGhostTokenBroker(next.ghostId, facts, slug))) {
        throwIpcError('PERMISSION_DENIED', 'Plugin is not authorized to use the token broker');
      }
    }
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', prompt, origin: custom ? 'custom-market' : 'market',
      ...(managed ? { retainByokDownloadConfirmation: true as const } : {}),
      originSource, originLabel: custom?.marketName, communityMarket: communityMarket || undefined, trust: inspected.trust.level,
      ...(sourceChanged ? { originSourceChanged: true, force: true, freshGrant: true } : {}),
    }, existing, inspected.manifest, inspected.packageSha256);
    function checkRoute() {
      assertCurrent();
      const row = ledger.installationForPlugin(target);
      if ((row ? marketRouteDigest(row) : null) !== previous) changed();
    }
    const change = { previous, next };
    const manifestSource = custom ? undefined : 'stored-release';
    const trustOverride = !custom && next.ghostId === 'cindy-github' && next.scope === 'public' && !target.namespace ? 'cindy-official' : undefined;
    const ghost = existing ? await runtime.updateLocalPackage(file, existing, inspected, decision, checkRoute,
      { assertMutationCurrent: assertCurrent, market: { change, sourceChanged, trustOverride }, manifestSource })
      : await withPluginDeliveryInstallLock(target, async () => {
        checkRoute();
        if (current()) changed();
        const release = runtime.acquireMutationLease(owner);
        try {
          return await installApprovedGhostPackage(runtime.manager, file, {
            ...target, expectedPackageSha256: inspected.packageSha256, enable: true, registrySource: 'market', pluginId: next.pluginId,
            consent: { decision, manifest: inspected.manifest }, beforePackagePlacement: checkRoute, assertMutationCurrent: assertCurrent,
            marketRouteChange: change, manifestSource, trustOverride,
          }, { reject: throwHostPluginInstallError, committed() {} });
        } finally { release(); }
      });
    check();
    const recorded = ledger.installationForPlugin(target);
    if (!recorded?.installed || recorded.releaseId !== next.releaseId || recorded.updatedAt !== next.updatedAt) changed();
    return { ghost };
  }

  if (custom) {
    if (!options.expectedManifest) throwIpcError('INVALID_PARAMS', 'Select the custom market manifest');
    return sources.withDiscoveredSource(custom.marketName, async discovered => {
      check();
      if (!discovered.result.ok) throwIpcError(discovered.result.code, discovered.result.detail ?? discovered.result.code);
      const plugin = discovered.result.marketplace.plugins.find(item => item.ghostId === custom.ghostId);
      if (!plugin || customMarketReleaseId(custom.marketName, custom.ghostId, plugin.version) !== options.expectedReleaseId) changed();
      const config = discovered.config;
      const keyId = sources.sourceKeyId();
      const sourceKey = marketSourceKey(config.source);
      if (config.source.type === 'git' && (!discovered.sourceId || !discovered.sourceIdentity || !config.lastRevision)) changed();
      const checkSource = () => { if (JSON.stringify(sources.getConfig(custom.marketName)) !== JSON.stringify(config) ||
        sources.sourceKeyId() !== keyId) changed(); };
      const packed = await packReviewedMarketDirectory({ pluginDir: plugin.dir, expected: options.expectedManifest,
        expectedGhostId: plugin.ghostId, expectedVersion: plugin.version }, { tempRoot: tmpdir, rejectReserved,
        inspect: file => runtime.manager.inspect(file), warn: (message, data) => log.warn(message, data) });
      try {
        if ('rejection' in packed.inspected) throwHostPluginInstallError(packed.inspected.rejection);
        const evidence = inspectMarketCommit(packed.inspected, plugin);
        return await publish(packed.tempPath, packed.inspected, { ghostId: plugin.ghostId, namespace: null, pluginId: id,
          releaseId: options.expectedReleaseId, scope: 'public', organizationId: null, installed: true, updatedAt: new Date().toISOString(),
          source: config.source.type === 'git' ? 'git-market' : 'local-market', sourceKey, sha256: 'custom-unverified',
          version: plugin.version, rawManifestSha256: evidence.rawManifestSha256, manifestDigest: evidence.legacyManifestDigest,
          ...(discovered.sourceId && keyId ? { sourceIdBinding: { sourceKey, sourceId: discovered.sourceId, keyId, rawManifestSha256: evidence.rawManifestSha256 } } : {}),
        }, checkSource, discovered.sourceIdentity ?? undefined);
      } finally { await fs.rm(packed.tempPath, { force: true }); }
    }, { verifyGitRevision: true });
  }

  if (!isValidPluginResourceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid Plugin ID');
  const serverRoot = access.endpoint().replace(/\/+$/, '');
  const resolved = await access.api.resolve([{ key: 'selected', pluginId: id }]);
  check();
  const selected = resolved.results.find(row => row.status === 'available' && row.plugin.id === id);
  if (selected?.status !== 'available' || (owner.mode === 'local' && selected.plugin.scope !== 'public')) changed();
  const detail = await access.api.detail(id);
  check();
  assertDetailMatchesSummary(selected.plugin, detail);
  if (detail.currentRelease.id !== options.expectedReleaseId) changed();
  const namespace = detail.namespace ?? (detail.scope === 'organization' ? runtime.marketUser()?.orgSlug : null);
  const checkSource = () => {
    if (!serverRoot || serverRoot !== access.endpoint().replace(/\/+$/, '')) changed();
    if (detail.scope === 'organization' && (!isValidPluginNamespace(namespace) ||
        runtime.marketUser()?.orgId !== detail.organizationId || runtime.marketUser()?.orgSlug !== namespace)) changed();
  };
  checkSource();
  const ticket = await access.api.download(id, options.expectedReleaseId);
  check();
  assertReviewedMarketDownload(ticket, detail);
  const file = path.join(tmpdir(), 'cindy-market-' + crypto.randomUUID() + '.cindy');
  try {
    await downloadVerifiedPluginObject(ticket.url, ticket, file, access.urlOptions, undefined, async (url, init) => ({ response: await access.fetch(url, init) }));
    check();
    const inspected = await runtime.manager.inspect(file, 'stored-release');
    if ('rejection' in inspected) throwHostPluginInstallError(inspected.rejection);
    const evidence = inspectMarketCommit(inspected, { ghostId: detail.ghostId, version: detail.currentRelease.version });
    if (ticket.sha256 !== inspected.packageSha256) changed();
    return await publish(file, inspected, { ...recordFrom(detail, 'market', { ...evidence, manifest: inspected.canonicalManifest, legacyManifestDigests: [] }),
      namespace: namespace ?? null, serverRoot }, checkSource, undefined, detail.scope === 'public' && detail.publisherKind === 'personal');
  } finally { await fs.rm(file, { force: true }); }
}
