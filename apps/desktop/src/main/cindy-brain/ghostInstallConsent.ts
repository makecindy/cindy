import { byokBindingMayDeferNetwork } from '../../shared/ghostInstallConsent.js';
import { draftAppendGrant, isDraftAppend, composerPetApproval, getPluginHostUi, getPluginToolUi, isInlineComposerAction, pluginHasToolUi } from '@cindy/plugin-protocol';
import {
  declaredAutoApproveTools,
  declaredGhostCindyModelActions,
  type GhostCindyModelsAction,
  declaredGhostControlPoints,
  declaredGhostHarnesses,
  GHOST_CONTROL_POINTS,
  isByokAcpBridgeManifest,
  type GhostControlPointId,
  type GhostManifest,
  type InstalledGhost,
} from '../../shared/ghost.js';
import type { PluginTaskCapability } from './taskCapability.js';
import {
  byokAcpBridgeHasExtraPermissions,
  evaluateGhostInstallConsent,
  ghostInstallConsentKey,
  ghostInstallConsentReceiverIdentity,
  type GhostInstallConsentFacts,
  type GhostInstallConsentInitiator,
  type GhostInstallConsentOrigin,
  type GhostInstallConsentRequest,
  type GhostInstallUiPresentation,
} from '../../shared/ghostInstallConsent.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { createLogger } from '../logger.js';
import { extractSafeTransportErrorCode } from '../utils/errorChain.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { countRunningPluginEngineTurns } from './pluginHarnesses.js';

export type GhostInstallConsentOutcome =
  | boolean
  | 'defer'
  | 'recheck'
  | { approved: true; alwaysAllowForge?: true };

export class GhostInstallConsentRecheckError extends Error {
  constructor() {
    super('Plugin install confirmation needs recheck');
    this.name = 'GhostInstallConsentRecheckError';
  }
}

export type GhostInstallConsentPrompt = ((
  request: Omit<GhostInstallConsentRequest, 'requestId'>,
) => Promise<boolean>) & {
  uiCapabilityApproval?: boolean;
  composerPetApproval?: boolean;
  draftAppendApproval?: boolean;
  messageActionApproval?: boolean;
  requestOutcome?: (
    request: Omit<GhostInstallConsentRequest, 'requestId'>,
    recheckSignal?: AbortSignal,
  ) => Promise<GhostInstallConsentOutcome>;
};

export type GhostInstallConsentPolicy = ByokDownloadUpdate & (
  | {
      mode: 'prompt';
      prompt: GhostInstallConsentPrompt;
      initiator: GhostInstallConsentInitiator;
      origin: GhostInstallConsentOrigin;
      communityMarket?: GhostInstallConsentRequest['communityMarket'];
      pluginScope?: GhostInstallConsentRequest['pluginScope'];
      originLabel?: string;
      originSource?: GhostInstallConsentRequest['originSource'];
      originSourceChanged?: GhostInstallConsentRequest['originSourceChanged'];
      freshGrant?: boolean;
      trust?: GhostInstallConsentRequest['trust'];
      target?: GhostInstallConsentRequest['target'];
      force?: boolean;
      runningEngineTurnCount?: number;
      allowDeferAfterEngineTurns?: true;
      autoApproveForge?: boolean;
      allowAlwaysForForge?: boolean;
      recheckSignal?: AbortSignal;
    }
  | { mode: 'exempt'; reason: 'server-default-install' | 'byok-binding' }
) | { mode: 'automatic'; retainByokDownloadConfirmation?: never };

type ByokDownloadUpdate = { retainByokDownloadConfirmation?: true };

export type GhostInstallConsentDecision = ByokDownloadUpdate & (
  | { mode: 'confirmed'; key: string; forced?: true; uiCapabilityUnsupported?: true; composerPetUnsupported?: true; draftAppendUnsupported?: true; messageActionUnsupported?: true; freshGrant?: true; confirmedEngineTurnCount?: number; deferAfterEngineTurns?: true; grantForgeAlwaysAllow?: true }
  | { mode: 'unprompted' }
  | { mode: 'exempt'; reason: 'server-default-install' | 'byok-binding' }
);

const pendingPromptAborts = new Set<AbortController>();
const log = createLogger('plugin-install-consent');

function consentBaseline(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
): InstalledGhost | null | undefined {
  return decision.mode === 'confirmed' && decision.freshGrant ? null : installed;
}

export function confirmedCindyModelActions(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest): GhostCindyModelsAction[] {
  const declared = declaredGhostCindyModelActions(next);
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return declared.filter(action => shown?.some(item => item.key === `cindy:models.${action}`));
}
export function confirmedTaskCapability(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
  capability: PluginTaskCapability = 'tasks',
): true | undefined {
  if (decision.mode !== 'confirmed') return undefined;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === `agent:${capability}`) ? true : undefined;
}

export function confirmedControlPoints(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): GhostControlPointId[] {
  const declared = declaredGhostControlPoints(next);
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = new Set((facts?.kind === 'install' ? facts.permissions : facts?.added ?? []).map(item => item.key));
  return declared.filter(point => shown.has(GHOST_CONTROL_POINTS[point].permissionKey));
}

export function confirmedHarnesses(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = declaredGhostHarnesses(next).map((harness) => harness.id);
  if (decision.mode === 'exempt' && decision.reason === 'byok-binding') return isByokAcpBridgeManifest(next) ? declared : [];
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'harnesses') ? declared : [];
}

export function confirmedRuntimeDefaultOn(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): boolean {
  if (next.subscribe?.defaultOn !== true) return false;
  if (decision.mode !== 'confirmed') return false;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'runtime-default-on') ?? false;
}

function confirmedByokModelRelay(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'harnesses:byok-model-relay')
    ? declaredGhostHarnesses(next).filter(harness => harness.byokModelRelay).map(harness => harness.id)
    : [];
}

export function confirmedFileOpenerExtensions(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = next.fileOpener?.extensions ?? [];
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'file-opener') ? declared : [];
}

export function confirmedAutoTools(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
): string[] {
  const declared = declaredAutoApproveTools(next);
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return declared;
  if (decision.mode !== 'confirmed') return [];
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = new Set((facts?.kind === 'install' ? facts.permissions : facts?.added ?? []).map(item => item.key));
  return declared.filter(tool => shown.has(`tool-auto:${tool}`));
}

export function trackGhostInstallConsentPrompt(controller: AbortController): () => void {
  pendingPromptAborts.add(controller);
  return () => {
    pendingPromptAborts.delete(controller);
  };
}

export function abortAllGhostInstallConsentPrompts(): void {
  for (const controller of Array.from(pendingPromptAborts)) controller.abort();
  pendingPromptAborts.clear();
}

export class GhostInstallConsentRequiredError extends Error {
  readonly code = 'PRECONDITION_FAILED' as const;

  constructor(readonly facts: GhostInstallConsentFacts) {
    super(
      facts.kind === 'install'
        ? 'Plugin installation requires user confirmation'
        : 'Plugin update adds permissions and requires user confirmation',
    );
    this.name = 'GhostInstallConsentRequiredError';
  }
}

export function isGhostInstallConsentRequiredError(
  error: unknown,
): error is GhostInstallConsentRequiredError {
  return error instanceof GhostInstallConsentRequiredError;
}

function describeConsentUi(manifest: GhostManifest | undefined): GhostInstallUiPresentation | undefined {
  if (!manifest) return;
  const ui = getPluginToolUi(manifest);
  const host = getPluginHostUi(manifest);
  if (!ui && !host) return;
  const contributions = host?.contributions ?? [];
  const inline = contributions.filter(item => isInlineComposerAction(item, host?.views));
  const backingViews = (host?.views ?? []).filter(view =>
    inline.some(item => item.view === view.id) &&
    !contributions.some(item => item.view === view.id && !inline.includes(item)) &&
    !host?.commands?.some(command => command.view === view.id),
  ).map(view => view.id);
  const inlineButtons: GhostInstallUiPresentation['inlineButtons'] = [];
  for (const item of inline) {
    if (item.position === 'composer.header' || item.position === 'composer.toolbar')
      inlineButtons.push({ id: item.id, position: item.position });
  }
  return {
    conversationPage: !!ui && Object.values(ui.tools).some(tool =>
      Boolean(tool.resourceUri) && tool.visibility?.includes('model') !== false,
    ),
    inlineButtons,
    backingViews,
  };
}

export class ByokAcpBridgePermissionsError extends Error {
  constructor() {
    super('The BYOK ACP bridge requests permissions beyond running the engine.');
    this.name = 'ByokAcpBridgePermissionsError';
  }
}

export function assertByokAcpBridgePermissions(manifest: GhostManifest): void {
  if (byokAcpBridgeHasExtraPermissions(manifest)) throw new ByokAcpBridgePermissionsError();
}

function managedDownloadHosts(installed: InstalledGhost | null | undefined, next: GhostManifest): string[] {
  if (installed?.approval.state !== 'approved' || !isByokAcpBridgeManifest(installed.manifest)
      || !byokBindingMayDeferNetwork(next)) return [];
  return next.network!.hosts.filter(host => !installed.manifest.network?.hosts.includes(host));
}

function updateConsentFacts(
  installed: InstalledGhost | null | undefined, manifest: GhostManifest, force: boolean, retainDownloads: boolean,
): GhostInstallConsentFacts | null {
  return evaluateGhostInstallConsent(installed, manifest, force,
    retainDownloads ? managedDownloadHosts(installed, manifest) : undefined);
}

function assertByokBindingConsent(installed: InstalledGhost | null | undefined, manifest: GhostManifest, retainDownloads = false): void {
  assertByokAcpBridgePermissions(manifest);
  const facts = updateConsentFacts(installed, manifest, false, retainDownloads);
  if (!facts) return;
  if (!isByokAcpBridgeManifest(manifest) || (facts.kind === 'update' &&
      (facts.builtinOauthClientChanged || (retainDownloads && facts.added.some(item => item.labelKey === 'downloadHost'))))) {
    throw new GhostInstallConsentRequiredError(facts);
  }
}

export async function obtainGhostInstallConsent(
  policy: GhostInstallConsentPolicy,
  installed: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
): Promise<GhostInstallConsentDecision> {
  const retained = policy.retainByokDownloadConfirmation && managedDownloadHosts(installed, manifest).length > 0
    ? { retainByokDownloadConfirmation: true as const } : {};
  if (policy.mode === 'exempt') {
    if (policy.reason === 'byok-binding') {
      assertByokBindingConsent(installed, manifest, retained.retainByokDownloadConfirmation);
      if (!isByokAcpBridgeManifest(manifest)) return { mode: 'unprompted' };
    }
    return { mode: 'exempt', reason: policy.reason, ...retained };
  }
  const rawRunningEngineTurnCount = policy.mode === 'prompt' && installed
    ? (policy.runningEngineTurnCount ?? countRunningPluginEngineTurns(installedGhostStoragePart(installed)))
    : 0;
  const runningEngineTurnCount = Number.isFinite(rawRunningEngineTurnCount) && rawRunningEngineTurnCount > 0
    ? Math.floor(rawRunningEngineTurnCount)
    : 0;
  const forced = policy.mode === 'prompt' && (policy.force === true || runningEngineTurnCount > 0);
  const localReplacement = policy.mode === 'prompt' && (policy.origin === 'local-file' || policy.origin === 'forge') &&
    policy.target?.sourceChanged === true;
  const freshGrant = policy.mode === 'prompt' && (policy.freshGrant === true || localReplacement);
  const updateDownloads = freshGrant ? {} : retained;
  const facts = updateConsentFacts(freshGrant ? null : installed, manifest, forced,
    updateDownloads.retainByokDownloadConfirmation === true);
  if (!facts) return { mode: 'unprompted', ...updateDownloads };
  if (policy.mode === 'automatic') throw new GhostInstallConsentRequiredError(facts);
  const canAutoApproveForge =
    policy.origin === 'forge' &&
    policy.autoApproveForge === true &&
    !localReplacement &&
    !forced &&
    runningEngineTurnCount === 0;
  if (canAutoApproveForge) {
    return {
      mode: 'confirmed',
      ...updateDownloads,
      ...(policy.prompt.uiCapabilityApproval === false ? { uiCapabilityUnsupported: true as const } : {}),
      ...(policy.prompt.composerPetApproval === false ? { composerPetUnsupported: true as const } : {}),
      ...(policy.prompt.draftAppendApproval === false ? { draftAppendUnsupported: true as const } : {}),
      ...(policy.prompt.messageActionApproval === false ? { messageActionUnsupported: true as const } : {}),
      ...(freshGrant ? { freshGrant: true as const } : {}),
      key: ghostInstallConsentKey(
        facts,
        packageSha256,
        ghostInstallConsentReceiverIdentity(installed),
      ),
    };
  }
  const nextUi = describeConsentUi(manifest);
  const previousUi = describeConsentUi(installed?.manifest);
  const update = localReplacement && installed ? evaluateGhostInstallConsent(installed, manifest, true) : null;
  const displayed = update?.kind === 'update' && facts.kind === 'install'
    ? { ...update, added: facts.permissions, unchangedCount: 0, risks: facts.risks }
    : facts;
  const summary = (displayed.kind === 'install' ? manifest.description : manifest.releaseNotes)?.trim();
  const canDefer =
    policy.allowDeferAfterEngineTurns === true &&
    runningEngineTurnCount > 0 &&
    typeof policy.prompt.requestOutcome === 'function';
  const canOfferAlwaysForForge =
    policy.origin === 'forge' &&
    policy.allowAlwaysForForge === true &&
    !localReplacement &&
    runningEngineTurnCount === 0 &&
    typeof policy.prompt.requestOutcome === 'function';
  let outcome: GhostInstallConsentOutcome;
  try {
    const requestPayload: Omit<GhostInstallConsentRequest, 'requestId'> = {
      initiator: policy.initiator,
      origin: policy.origin,
      ...(policy.communityMarket ? { communityMarket: policy.communityMarket } : {}),
      installationSource: policy.origin === 'custom-market' ? { kind: 'third-party' }
        : policy.origin === 'local-file' || policy.origin === 'forge' ? { kind: 'local' }
        : policy.target?.namespace && policy.target.namespace !== 'local' ? { kind: 'organization', namespace: policy.target.namespace }
        : { kind: policy.trust === 'cindy-official' ? 'official' : 'market' },
      ...((policy.origin === 'market' || policy.origin === 'forge') && policy.pluginScope ? { pluginScope: policy.pluginScope } : {}),
      ...(policy.trust ? { trust: policy.trust } : {}),
      ...(policy.originLabel ? { originLabel: policy.originLabel } : {}),
      ...(policy.origin === 'custom-market' && policy.originSource ? { originSource: policy.originSource } : {}),
      ...((policy.origin === 'custom-market' || policy.origin === 'market') && policy.originSourceChanged
        ? { originSourceChanged: true as const } : {}),
      ...(policy.target ? { target: { ...policy.target, ...(policy.target.namespace === 'local'
        && !(policy.origin === 'forge' && policy.pluginScope === 'public')
        && manifest.network?.secrets?.some(secret => secret.source === 'oidc-token') ? { organizationIdentityUnavailable: true as const } : {}) } } : {}),
      ...(runningEngineTurnCount > 0 ? { runningEngineTurnCount } : {}),
      ...(canDefer ? { allowDeferAfterEngineTurns: true as const } : {}),
      ...(canOfferAlwaysForForge ? { allowAlwaysForForge: true as const } : {}),
      facts: {
        ...displayed,
        ...(summary ? { summary } : {}),
        ...(nextUi || previousUi ? { uiPresentation: { next: nextUi, previous: previousUi } } : {}),
      },
    };
    outcome = (canDefer || canOfferAlwaysForForge) && policy.prompt.requestOutcome
      ? policy.recheckSignal
        ? await policy.prompt.requestOutcome(requestPayload, policy.recheckSignal)
        : await policy.prompt.requestOutcome(requestPayload)
      : await policy.prompt(requestPayload);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) {
      log.warn('plugin install confirmation prompt failed', { code: extractSafeTransportErrorCode(error) });
    }
    throwIpcError('PRECONDITION_FAILED', '当前无法显示插件安装确认，请稍后重试');
  }
  if (outcome === 'recheck') {
    throw new GhostInstallConsentRecheckError();
  }
  if (!outcome) {
    throwIpcError(
      'MUTATION_CANCELLED',
      displayed.kind === 'install' ? '用户取消了插件安装' : '用户取消了插件更新',
    );
  }
  const deferred = canDefer && outcome === 'defer';
  const grantForgeAlwaysAllow =
    canOfferAlwaysForForge &&
    typeof outcome === 'object' &&
    outcome !== null &&
    outcome.alwaysAllowForge === true;
  return {
    mode: 'confirmed',
    ...updateDownloads,
    ...(policy.prompt.uiCapabilityApproval === false ? { uiCapabilityUnsupported: true as const } : {}),
    ...(policy.prompt.composerPetApproval === false ? { composerPetUnsupported: true as const } : {}),
    ...(policy.prompt.draftAppendApproval === false ? { draftAppendUnsupported: true as const } : {}),
    ...(policy.prompt.messageActionApproval === false ? { messageActionUnsupported: true as const } : {}),
    ...(forced ? { forced: true as const } : {}),
    ...(freshGrant ? { freshGrant: true as const } : {}),
    ...(grantForgeAlwaysAllow ? { grantForgeAlwaysAllow: true as const } : {}),
    ...(deferred
      ? { deferAfterEngineTurns: true as const }
      : runningEngineTurnCount > 0
        ? { confirmedEngineTurnCount: runningEngineTurnCount }
        : {}),
    key: ghostInstallConsentKey(
      facts,
      packageSha256,
      ghostInstallConsentReceiverIdentity(installed),
    ),
  };
}

export function assertGhostInstallConsent(
  decision: GhostInstallConsentDecision,
  installedNow: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
): void {
  if (decision.mode === 'exempt') {
    if (decision.reason === 'byok-binding')
      assertByokBindingConsent(installedNow, manifest, decision.retainByokDownloadConfirmation);
    return;
  }
  const facts = updateConsentFacts(
    consentBaseline(decision, installedNow),
    manifest,
    decision.mode === 'confirmed' && decision.forced === true,
    decision.retainByokDownloadConfirmation === true,
  );
  if (!facts) {
    if (decision.mode === 'unprompted') return;
    throwIpcError('PRECONDITION_FAILED', '插件内容在确认后发生了变化，请重新安装');
  }
  if (
    decision.mode === 'confirmed' &&
    decision.key ===
      ghostInstallConsentKey(
        facts,
        packageSha256,
        ghostInstallConsentReceiverIdentity(installedNow),
      )
  ) {
    return;
  }
  if (decision.mode === 'unprompted') throw new GhostInstallConsentRequiredError(facts);
  throwIpcError('PRECONDITION_FAILED', '插件内容在确认后发生了变化，请重新安装');
}

export function assertGhostEngineInterruptionConsent(
  decision: GhostInstallConsentDecision,
  installed: InstalledGhost,
): void {
  if (decision.mode === 'exempt') return;
  const confirmedCount = decision.mode === 'confirmed' ? decision.confirmedEngineTurnCount ?? 0 : 0;
  if (countRunningPluginEngineTurns(installedGhostStoragePart(installed)) > confirmedCount) {
    throwIpcError('PRECONDITION_FAILED', '插件有未经确认的运行中任务，请重新发起更新并确认中断，或等任务结束后再更新');
  }
}

export function confirmedUiCapability(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest): boolean | undefined {
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') {
    return pluginHasToolUi(next) ? true : undefined;
  }
  if (decision.mode !== 'confirmed') return undefined;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.some(item => item.key === 'ui:pages') ? decision.uiCapabilityUnsupported !== true : undefined;
}

function confirmedComposerPet(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest) {
  if (decision.mode === 'exempt' && decision.reason === 'server-default-install') return composerPetApproval(getPluginHostUi(next));
  if (decision.mode !== 'confirmed' || decision.uiCapabilityUnsupported || decision.composerPetUnsupported) return;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  if (shown?.some(item => item.key === 'ui:host:composerPet')) return composerPetApproval(getPluginHostUi(next));
}

function confirmedDraftAppends(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest) {
  const entries = getPluginHostUi(next)?.contributions?.filter(isDraftAppend);
  if (!entries?.length) return;
  const baseline = consentBaseline(decision, installed);
  const facts = decision.mode === 'confirmed' && !decision.uiCapabilityUnsupported && !decision.draftAppendUnsupported ? evaluateGhostInstallConsent(baseline, next) : undefined;
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return entries.filter(entry => shown?.some(item => item.key === 'ui:host:contribution:' + entry.id) ||
    baseline?.approval.state === 'approved' && baseline.approvedDraftAppends?.includes(draftAppendGrant(entry))).map(draftAppendGrant);
}

function confirmedMessageActions(decision: GhostInstallConsentDecision, installed: InstalledGhost | null | undefined, next: GhostManifest) {
  if (decision.mode !== 'confirmed' || decision.uiCapabilityUnsupported || decision.messageActionUnsupported) return;
  const facts = evaluateGhostInstallConsent(consentBaseline(decision, installed), next);
  const shown = facts?.kind === 'install' ? facts.permissions : facts?.added;
  return shown?.find(item => item.key.startsWith('ui:host:messageAccess:'))?.detailArgs?.access;
}

export function verifyGhostPackageApproval(
  decision: GhostInstallConsentDecision,
  receiver: InstalledGhost | null | undefined,
  manifest: GhostManifest,
  packageSha256: string,
) {
  assertGhostInstallConsent(decision, receiver, manifest, packageSha256);
  const deferredDownloadHosts = decision.retainByokDownloadConfirmation
    ? managedDownloadHosts(receiver, manifest)
    : decision.mode === 'exempt' && decision.reason === 'byok-binding' && byokBindingMayDeferNetwork(manifest)
    ? manifest.network!.hosts.filter(host => receiver?.approval.state !== 'approved' || !receiver.manifest.network?.hosts.includes(host))
    : undefined;
  return {
    expectedPackageSha256: packageSha256,
    ...(deferredDownloadHosts?.length ? { deferredDownloadHosts } : {}),
    taskCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest),
    targetCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'targets'),
    uiCapabilityApproved: confirmedUiCapability(decision, receiver, manifest),
    delegationCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'delegation'),
    approvedControlPoints: confirmedControlPoints(decision, receiver, manifest),
    approvedAutoTools: confirmedAutoTools(decision, receiver, manifest),
    approvedCindyModelActions: confirmedCindyModelActions(decision, receiver, manifest),
    approvedHarnesses: confirmedHarnesses(decision, receiver, manifest),
    approvedByokModelRelay: confirmedByokModelRelay(decision, receiver, manifest),
    approvedRuntimeDefaultOn: confirmedRuntimeDefaultOn(decision, receiver, manifest),
    approvedComposerPet: confirmedComposerPet(decision, receiver, manifest),
    approvedDraftAppends: confirmedDraftAppends(decision, receiver, manifest),
    approvedMessageActions: confirmedMessageActions(decision, receiver, manifest),
    approvedFileOpenerExtensions: confirmedFileOpenerExtensions(decision, receiver, manifest),
    observeCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'observe'),
    companionsCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'companions'),
    checksCapabilityApproved: confirmedTaskCapability(decision, receiver, manifest, 'checks'),
  };
}
