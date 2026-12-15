import { createPluginInstallProgress } from '../../../desktop/src/main/plugin-market/installProgress.js';
import { countRunningPluginEngineTurns } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.js';
import { isIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isValidPluginNamespace, isValidPluginResourceId, type VisiblePluginDetail, type PluginObjectUrlOptions } from '@cindy/plugin-protocol';
import { confirmHostMarketInstance, marketSeedRoots } from '../plugins-installed.js';
import { buildUnconfirmedConfirmationEvidence } from '../../../desktop/src/main/cindy-brain/pluginInstanceConfirmation.js';
import { hasDeliveryNamespace, installedGhostPhysicalRelId, installedGhostStoragePart, pluginNewInstallRelId } from '../../../desktop/src/shared/pluginIdentity.js';
import { LEGACY_SIMULATOR_ID, isSimulatorMigrationTarget } from '../../../desktop/src/shared/simulatorIdentityMigration.js';
import { isTrustedBuiltinSeedSource, readBuiltinSeededIds, readBuiltinSeedVersion, seedIsNewerThanStore } from '../../../desktop/src/main/cindy-brain/builtinGhostProvisioner.js';
import * as compat from '../../../desktop/src/main/plugin-market/marketInstallCompatCore.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import type { createHostPluginRuntime } from './runtime.js';
import { throwHostPluginInstallError } from './remote-mutation-errors.js';
import type { ActiveAppSession } from '../../../desktop/src/main/appSessionState.js';
import { ghostInstallApprovalToken, ghostRequiresCindyAccount, GHOST_INSTALL_MANIFEST_MAX_BYTES } from '../../../desktop/src/shared/ghost.js';
import { installedGhostMatchingMarketPlugin } from '../../../desktop/src/main/plugin-market/marketRemovalCore.js';
import { customMarketReleaseId, marketSourceKey, parseCustomMarketPluginId, type PluginMarketSourceIdentity, type PluginMarketInstallProgress, type PluginMarketInstallResult } from '../../../desktop/src/shared/pluginMarket.js';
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
import { recordGhostAdded, recordGhostUpdated } from '../../../desktop/src/main/cindy-brain/ghostRecommendationStore.js';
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
  effects?: {
    assertDocumentCurrent(): void;
    progress(event: PluginMarketInstallProgress): void;
    markInstalled(instanceId: string): void;
  };
}

export async function installReviewedMarketPlugin(runtime: Runtime, owner: ActiveAppSession, check: () => void,
  sources: MarketSourceManager, id: string, selection: unknown, prompt: GhostInstallConsentPrompt, access: MarketInstallAccess, log: { warn(message: string, data?: object): void }) {
  const effects = access.effects;
  const progress = createPluginInstallProgress(id, event => {
    if (!effects) return;
    check();
    effects.assertDocumentCurrent();
    effects.progress(event);
  });
  try {
    const result = await install(runtime, owner, check, sources, id, selection, prompt, access, log, progress);
    check();
    progress.settle('completed');
    return result;
  } catch (error) {
    progress.settle(isIpcError(error) && error.code === 'MUTATION_CANCELLED' ? 'cancelled' : 'failed');
    throw error;
  }
}

async function install(runtime: Runtime, owner: ActiveAppSession, check: () => void,
  sources: MarketSourceManager, id: string, selection: unknown, prompt: GhostInstallConsentPrompt, access: MarketInstallAccess, log: { warn(message: string, data?: object): void },
  progress: ReturnType<typeof createPluginInstallProgress>): Promise<PluginMarketInstallResult> {
  const options = marketInstallSelection(selection);
  const ledger = new PluginMarketLedger(runtime.root('plugin-market', 'ledger.v1.json'));
  const custom = parseCustomMarketPluginId(id);
  const installedBefore = access.effects && new Set(runtime.manager.listReadOnly().map(installedGhostStoragePart));
  function changed(): never { throwIpcError('PRECONDITION_FAILED', 'The selected market installation changed'); }
  function rejectReserved(ghostId: string) {
    if (isReservedConnectionPluginSlug(ghostId)) throwIpcError('GHOST_ID_RESERVED', 'Reserved Plugin ID');
  }
  function manifestIdentity(ghost: InstalledGhost) {
    const snapshot = readInstalledGhostManifestSnapshot(ghost.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    return snapshot.ok ? installedMarketManifestIdentity(snapshot.snapshot) : null;
  }
  async function publish(file: string, inspected: Inspection, replacement: PluginMarketInstallationRecord,
    checkSource: () => void, originSource?: PluginMarketSourceIdentity, communityMarket = false, reviewed?: VisiblePluginDetail, verifyTarget?: () => void,
    verifyRelease?: (apply: () => Promise<InstalledGhost>) => Promise<InstalledGhost>): Promise<PluginMarketInstallResult> {
    let queuedCheck: (() => void) | undefined;
    const assertCurrent = () => { check(); checkSource(); queuedCheck?.(); };
    assertCurrent();
    rejectReserved(replacement.ghostId);
    const invalid = ghostBrokerRedirectPortInstallError(inspected.canonicalManifest);
    if (invalid) throwIpcError(invalid.code, invalid.reason);
    if (owner.mode === 'local' && ghostRequiresCindyAccount(inspected.manifest)) throwIpcError('PERMISSION_DENIED', 'Plugin requires an account');
    const target = { ghostId: replacement.ghostId, namespace: replacement.namespace ?? null };
    const current = () => installedGhostMatchingMarketPlugin(replacement, runtime.manager.listReadOnly());
    const existing = current();
    const rename = existing?.manifest.id === LEGACY_SIMULATOR_ID && reviewed && isSimulatorMigrationTarget(reviewed);
    if (existing && existing.manifest.id !== replacement.ghostId && !rename) changed();
    const destination = ledger.installationForPlugin(target);
    const previous = destination ? marketRouteDigest(destination) : null;
    const prior = rename ? compat.snapshotInstallation(ledger.read(), reviewed) : destination;
    const snapshot = existing && readInstalledGhostManifestSnapshot(existing.dir, GHOST_INSTALL_MANIFEST_MAX_BYTES);
    const proof = custom && existing && prior ? installedSourceProofOf(prior, customSourceIdsOf(sources), existing) : null;
    const originalRoute = prior?.installed && snapshot?.ok && verifyInstalledMarketManifest(prior, installedMarketManifestIdentity(snapshot.snapshot)) &&
      prior.pluginId === replacement.pluginId && prior.scope === replacement.scope && prior.organizationId === replacement.organizationId &&
      (custom ? prior.sourceKey === replacement.sourceKey && proof && proof.kind !== 'receipt-mismatch' &&
        installedSourceIdFromProof(proof) === originSource?.sourceId : (!prior.serverRoot || prior.serverRoot === replacement.serverRoot) &&
        (prior.source === 'market' || prior.source === 'legacy-adopted'));
    const roots = [...marketSeedRoots(runtime.manager)];
    function seedYields(ghostId: string, version: string) {
      try { if (!readBuiltinSeededIds(runtime.root('cindy-brain')).includes(ghostId)) return false; }
      catch { return false; }
      const seedVersion = readBuiltinSeedVersion(roots, ghostId);
      return seedVersion === null || !seedIsNewerThanStore(seedVersion, version);
    }
    const seed = (!originalRoute || existing?.namespaceState === 'unconfirmed') && reviewed && compat.seededBuiltinYieldsToRelease(reviewed, existing, prior, () => runtime.manager, seedYields);
    const verifyInstalled = (ghost: InstalledGhost) => {
      verifyTarget?.();
      if (rename && (!reviewed || !prior || prior.ghostId !== LEGACY_SIMULATOR_ID || destination?.installed ||
          (prior.serverRoot && prior.serverRoot !== replacement.serverRoot) ||
          !compat.serverRecordMatchesDelivery(reviewed, ghost, prior, manifestIdentity(ghost), () => runtime.manager))) changed();
      if (seed && prior?.serverRoot && prior.serverRoot !== replacement.serverRoot) changed();
      if (seed && (!reviewed || !compat.seededBuiltinYieldsToRelease(reviewed, ghost, prior, () => runtime.manager, seedYields))) changed();
    };
    if (existing) verifyInstalled(existing);
    const sameRoute = rename || seed || originalRoute;
    const managed = prior?.installed && prior.byokManaged;
    if (managed && !sameRoute) {
      throwIpcError('PERMISSION_DENIED', 'This Plugin is managed by an enterprise BYOK supplier');
    }
    const next = managed ? { ...replacement, byokManaged: prior.byokManaged,
      byokBindingId: prior.byokBindingId, byokBindingProviderIds: prior.byokBindingProviderIds } : replacement;
    const sourceChanged = Boolean(existing && !sameRoute);
    if (sourceChanged && !options.allowSourceReplacement) throwIpcError('ALREADY_EXISTS', 'Replacing this Plugin requires confirmation');
    if (existing && ((!sourceChanged && compat.isPluginDowngrade(next.version, existing)) ||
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
    const decision = await obtainGhostInstallConsent({ mode: 'prompt', initiator: 'user', prompt: progress.consentPrompt(prompt),
      ...(existing && originalRoute && !rename && !seed && (custom || prior?.serverRoot === replacement.serverRoot)
        ? { allowDeferAfterEngineTurns: true as const } : {}), origin: custom ? 'custom-market' : 'market',
      ...(managed ? { retainByokDownloadConfirmation: true as const } : {}),
      originSource, originLabel: custom?.marketName, communityMarket: communityMarket || undefined, trust: inspected.trust.level,
      ...(sourceChanged ? { originSourceChanged: true, force: true, freshGrant: true } : {}),
    }, existing, inspected.manifest, inspected.packageSha256);
    function checkRoute() {
      assertCurrent();
      verifyTarget?.();
      const row = ledger.installationForPlugin(target);
      if ((row ? marketRouteDigest(row) : null) !== previous) changed();
      if (rename && prior) {
        const source = ledger.installationForLocalUninstall({ ghostId: LEGACY_SIMULATOR_ID, namespace: null });
        if (!source || marketRouteDigest(source) !== change.simulatorSourceDigest) changed();
      }
    }
    const legacyOrganization = existing && target.namespace && replacement.scope === 'organization' &&
      installedGhostPhysicalRelId(existing) === replacement.ghostId;
    const change = { previous, next, ...(legacyOrganization ? { legacyOrganization: true as const } : {}), ...(rename && prior ? { simulatorSourceDigest: marketRouteDigest(prior) } : {}) };
    const simulator = rename && prior && existing ? { previousRelId: installedGhostPhysicalRelId(existing),
      previousPackageSha256: prior.sha256 } : undefined;
    const confirmOrganization = existing?.namespaceState === 'unconfirmed' && next.scope === 'organization' && (seed || originalRoute);
    type Update = Awaited<ReturnType<Runtime['manager']['update']>>;
    const publishLocked = simulator || seed || legacyOrganization || confirmOrganization ? (run: () => Promise<Update>) =>
      ledger.withMarketPublication(change, checkRoute, async () => {
        const live = current();
        if (!existing || !live || live.dir !== existing.dir || ghostInstallApprovalToken(live.approval) !== options.expectedInstalledApproval) changed();
        verifyInstalled(live);
        const result = await run();
        if ('rejection' in result || !confirmOrganization || result.ghost.namespaceState !== 'unconfirmed') return result;
        const ghost = await confirmHostMarketInstance(runtime.manager, result.ghost, record => {
          assertCurrent();
          const user = runtime.marketUser();
          const row = ledger.installationForPlugin(target);
          const receipt = runtime.manager.readApprovedInstallReceipt(record.contentRelId);
          if (!user || owner.mode !== 'cloud' || user.id !== owner.dataOwnerId || user.membershipKind !== 'org' ||
              !user.orgId || user.orgId !== next.organizationId || user.orgSlug !== target.namespace ||
              record.contentRelId !== installedGhostPhysicalRelId(existing) || record.ghostId !== next.ghostId ||
              record.pluginId !== next.pluginId || !row || marketRouteDigest(row) !== marketRouteDigest(next) ||
              !receipt || receipt.namespace !== target.namespace || receipt.revision !== record.receiptRevision ||
              receipt.packageSha256 !== inspected.packageSha256) return null;
          return buildUnconfirmedConfirmationEvidence({ record, rows: [row], packageSha256: receipt.packageSha256,
            currentOrganization: { organizationId: user.orgId, orgSlug: user.orgSlug }, forgeSelfTest: false });
        });
        if (ghost.namespaceState !== 'confirmed' || ghost.namespace !== target.namespace) changed();
        return { ghost };
      }) : undefined;
    const sourceDir = seed && target.namespace && roots.map(root => path.join(root, next.ghostId))
      .find(dir => isTrustedBuiltinSeedSource(roots, next.ghostId, dir));
    const seededMarketRecovery = sourceDir ? { pluginId: next.pluginId, sourceDir } : undefined;
    const manifestSource = custom ? undefined : 'stored-release';
    const trustOverride = !custom && next.ghostId === 'cindy-github' && next.scope === 'public' && !target.namespace ? 'cindy-official' : undefined;
    function checkDeferredTarget() {
      const live = current();
      if (!existing || !live || live.dir !== existing.dir || ghostInstallApprovalToken(live.approval) !== options.expectedInstalledApproval ||
          !snapshot?.ok || manifestIdentity(live)?.rawManifestSha256 !== snapshot.snapshot.rawManifestSha256) changed();
    }
    const commit = (file: string) => existing ? runtime.updateLocalPackage(file, existing, inspected, decision, checkRoute,
      { assertMutationCurrent: assertCurrent, market: { change, sourceChanged, checkDeferredTarget: queuedCheck && checkDeferredTarget, trustOverride, simulator, seededMarketRecovery, publishLocked }, manifestSource })
      : withPluginDeliveryInstallLock(target, async () => {
        checkRoute();
        if (current()) changed();
        const release = runtime.acquireMutationLease(owner);
        try {
          return await installApprovedGhostPackage(runtime.manager, file, {
            ...target, expectedPackageSha256: inspected.packageSha256, enable: true, registrySource: 'market', pluginId: next.pluginId,
            consent: { decision, manifest: inspected.manifest }, beforePackagePlacement: checkRoute, assertMutationCurrent: assertCurrent,
            marketRouteChange: change, manifestSource, trustOverride,
          }, {
            reject: throwHostPluginInstallError,
            committed(ghost, prior) {
              const instanceKey = installedGhostStoragePart(ghost);
              try {
                if (prior) recordGhostUpdated(instanceKey);
                else recordGhostAdded(instanceKey);
              } catch {
              }
            },
          });
        } finally { release(); }
      });
    checkRoute();
    const key = existing ? installedGhostStoragePart(existing) : pluginNewInstallRelId(target);
    const busy = () => countRunningPluginEngineTurns(key) > 0;
    if (existing && decision.mode === 'confirmed' && decision.deferAfterEngineTurns && busy()) {
      await runtime.marketInstalls.enqueue(key, file, {
        check: () => { check(); checkSource(); }, busy,
        failed: () => progress.reportDeferredFailure(inspected.manifest.name),
        async apply(staged, stillQueued) {
          queuedCheck = stillQueued;
          checkRoute();
          checkDeferredTarget();
          const fresh = await runtime.manager.inspect(staged, manifestSource);
          checkRoute();
          if ('rejection' in fresh || fresh.packageSha256 !== inspected.packageSha256) changed();
          if (!verifyRelease) changed();
          await verifyRelease(async () => { checkRoute(); return commit(staged); });
        },
      });
      check();
      return { ghost: existing, deferred: true };
    }
    runtime.marketInstalls.cancel(key);
    progress.installing();
    const ghost = await commit(file);
    check();
    const recorded = ledger.installationForPlugin(target);
    if (!recorded?.installed || recorded.releaseId !== next.releaseId || recorded.updatedAt !== next.updatedAt) changed();
    if (!existing && access.effects && !installedBefore?.has(installedGhostStoragePart(ghost))) {
      try { access.effects.assertDocumentCurrent(); check(); access.effects.markInstalled(installedGhostStoragePart(ghost)); }
      catch { log.warn('Plugin recommendation installation history unavailable'); }
    }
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
        }, checkSource, discovered.sourceIdentity ?? undefined, false, undefined, undefined, apply =>
          sources.withDiscoveredSource(custom.marketName, async current => {
            checkSource();
            if (!current.result.ok || current.sourceId !== discovered.sourceId ||
                !current.result.marketplace.plugins.some(item => item.ghostId === plugin.ghostId && item.version === plugin.version &&
                  JSON.stringify(item.manifest) === JSON.stringify(plugin.manifest))) changed();
            return apply();
          }, { verifyGitRevision: true }));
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
  const legacyOrg = detail.scope === 'organization' && !hasDeliveryNamespace(detail);
  const resolveTarget = () => {
    if (!legacyOrg) return detail;
    const ghosts = runtime.manager.listReadOnly().filter(ghost => ghost.manifest.id === detail.ghostId);
    if (ghosts.some(ghost => ghost.namespace == null)) changed();
    const records = ledger.installationsForGhost(detail.ghostId).filter(row => row.installed);
    const proven = compat.legacyOrganizationDeliveryTarget(detail, ghosts, records, manifestIdentity);
    if (proven !== detail) return proven;
    const target = compat.organizationDeliveryTarget(detail, ghosts, () => runtime.marketUser()?.orgSlug ?? undefined);
    if (!ghosts.length && !records.length) return target;
    if (hasDeliveryNamespace(target) && target.namespace !== null && ghosts.length === 1 && records.length === 1) {
      const [ghost] = ghosts, [record] = records;
      if (ghost && record && ghost.namespace === target.namespace && record.namespace === target.namespace &&
          installedGhostPhysicalRelId(ghost) === pluginNewInstallRelId({ ghostId: detail.ghostId, namespace: target.namespace }) &&
          (record.rawManifestSha256 !== undefined || record.manifestDigest !== undefined) &&
          compat.serverRecordMatchesSummaryRoute(target, record) &&
          compat.serverRecordMatchesInstalledGhost(detail.id, ghost, record, manifestIdentity(ghost))) return target;
    }
    changed();
  };
  const originalSlug = runtime.marketUser()?.orgSlug;
  const resolvedTarget = resolveTarget();
  const namespace = resolvedTarget.namespace ?? null;
  const verifyTarget = () => { if (resolveTarget().namespace !== resolvedTarget.namespace) changed(); };
  const checkSource = () => {
    if (!serverRoot || serverRoot !== access.endpoint().replace(/\/+$/, '')) changed();
    if (detail.scope === 'organization' && ((legacyOrg && (owner.mode !== 'cloud' || runtime.marketUser()?.membershipKind !== 'org')) || !isValidPluginNamespace(namespace) ||
        runtime.marketUser()?.orgId !== detail.organizationId || (legacyOrg ? runtime.marketUser()?.orgSlug !== originalSlug : runtime.marketUser()?.orgSlug !== namespace))) changed();
  };
  checkSource();
  const ticket = await access.api.download(id, options.expectedReleaseId);
  check();
  assertReviewedMarketDownload(ticket, detail);
  const file = path.join(tmpdir(), 'cindy-market-' + crypto.randomUUID() + '.cindy');
  try {
    progress.expect(ticket.sizeBytes);
    await downloadVerifiedPluginObject(ticket.url, ticket, file, access.urlOptions, progress.callbacks, async (url, init) => ({ response: await access.fetch(url, init) }));
    check();
    const inspected = await runtime.manager.inspect(file, 'stored-release');
    if ('rejection' in inspected) throwHostPluginInstallError(inspected.rejection);
    const evidence = inspectMarketCommit(inspected, { ghostId: detail.ghostId, version: detail.currentRelease.version });
    if (ticket.sha256 !== inspected.packageSha256) changed();
    return await publish(file, inspected, { ...recordFrom(detail, 'market', { ...evidence, manifest: inspected.canonicalManifest, legacyManifestDigests: [] }),
      namespace: namespace ?? null, serverRoot }, checkSource, undefined, detail.scope === 'public' && detail.publisherKind === 'personal', resolvedTarget, verifyTarget,
      async apply => {
        checkSource();
        assertDetailMatchesSummary(selected.plugin, await access.api.detail(id));
        return apply();
      });
  } finally { await fs.rm(file, { force: true }); }
}
