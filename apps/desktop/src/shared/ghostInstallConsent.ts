import { validByokDownloadHosts } from './byokBridgeDownloadHosts.js';
import {
  diffInstalledGhostPermissionItems,
  ghostInstallApprovalToken,
  ghostPermissionItems,
  isByokAcpBridgeManifest,
  ghostPermissionProjectionKey,
  isOidcTokenPermissionItem,
  type GhostManifest,
  type GhostTrustLevel,
  type GhostPermissionItem,
  type InstalledGhost,
} from './ghost.js';
import { isPluginMarketSourceIdentity, type PluginMarketSourceIdentity } from './pluginMarket.js';

export const GHOST_INSTALL_CONSENT_TOOL_NAME = 'cindy.plugin.install';

export type GhostInstallConsentInitiator = 'user' | 'agent';

export type GhostInstallConsentOrigin = 'market' | 'custom-market' | 'local-file' | 'forge';

export function ghostInstallSourceNoticeKey(origin: GhostInstallConsentOrigin | undefined, communityMarket?: true) {
  if (origin === 'market' && communityMarket) return 'settings.ghosts.market.communityDisclaimer';
  if (origin === 'custom-market') return 'settings.ghosts.installConsent.customMarketSourceNotice';
  if (origin === 'local-file') return 'settings.ghosts.installConsent.localFileSourceNotice';
  return undefined;
}

export function ghostInstallConsentOriginSourceText(
  request: Pick<GhostInstallConsentRequest, 'origin' | 'originSource'>,
  text: (
    key: 'originRepository' | 'originRepositoryRef' | 'originLocalFolder',
    args?: Record<string, string>,
  ) => string,
): string | null {
  const source = request.origin === 'custom-market' ? request.originSource : undefined;
  if (!isPluginMarketSourceIdentity(source)) return null;
  if (source.kind === 'local') return text('originLocalFolder');
  return source.ref
    ? text('originRepositoryRef', { repository: source.repository, ref: source.ref })
    : text('originRepository', { repository: source.repository });
}

export interface GhostInstallUiPresentation {
  conversationPage: boolean;
  inlineButtons: { id: string; position: 'composer.header' | 'composer.toolbar' }[];
  backingViews: string[];
}

const consentRiskConsequences = {
  'node:execute': 'localProgram',
  'node:resident': 'residentProgram',
  harnesses: 'taskEngine',
  'agent:host-tools:terminal': 'localProgram',
  'agent:host-tools:ssh': 'remoteCommands',
  'agent:host-tools:computer': 'computerControl',
  'agent:host-tools:browser': 'browserControl',
  'agent:host-tools:files': 'userFiles',
  'agent:host-tools:control': 'taskControl',
  'agent:host-tools:scheduler': 'automationControl',
  'agent:host-tools:settings': 'safetySettings',
} as const;

type ConsentRiskConsequence = typeof consentRiskConsequences[keyof typeof consentRiskConsequences] | 'unrestrictedTasks';

export interface GhostInstallConsentRisk {
  permission: GhostPermissionItem;
  consequence: ConsentRiskConsequence;
  retained?: true;
  credentialNames?: string[];
}

function mayStartUnrestrictedTask(manifest: GhostManifest | undefined): boolean {
  return manifest?.showTaskPreferences === false && manifest.agent?.tasks === true;
}

function consentRiskConsequence(item: GhostPermissionItem, unrestrictedDispatch: boolean): ConsentRiskConsequence | undefined {
  if (Object.hasOwn(consentRiskConsequences, item.key)) {
    return consentRiskConsequences[item.key as keyof typeof consentRiskConsequences];
  }
  if (item.key.startsWith('browser-native-host:')) return 'localProgram';
  if (item.key === 'browser-extension' && item.detailKey === 'browserExtensionPageControlDetail') return 'browserControl';
  if (item.key === 'agent:tasks' && unrestrictedDispatch) return 'unrestrictedTasks';
  return undefined;
}

function installConsentRisks(
  manifest: GhostManifest,
  changed: readonly GhostPermissionItem[],
  unchanged: readonly GhostPermissionItem[] = [],
  previous?: GhostManifest,
): GhostInstallConsentRisk[] {
  const unrestrictedDispatch = mayStartUnrestrictedTask(manifest);
  const changedKeys = new Set(changed.map(item => item.key));
  const addedNativeCredentials = changed.some(item => item.key.startsWith('node:secret:'));
  const permissions = [...changed, ...unchanged];
  const credentialNames = [...new Set(permissions.flatMap(item => {
    const name = item.labelArgs?.name;
    return item.key.startsWith('node:secret:') && name ? [name] : [];
  }))];
  return permissions.flatMap(permission => {
    const consequence = consentRiskConsequence(permission, unrestrictedDispatch);
    if (!consequence) return [];
    const nativeProgram = permission.key === 'node:execute';
    const scopeExpanded = (nativeProgram && addedNativeCredentials)
      || (consequence === 'unrestrictedTasks' && !mayStartUnrestrictedTask(previous));
    const retained = !changedKeys.has(permission.key) && !scopeExpanded;
    return [{
      permission,
      consequence,
      ...(retained ? { retained: true as const } : {}),
      ...(nativeProgram && credentialNames.length ? { credentialNames } : {}),
    }];
  });
}

export type GhostInstallConsentFacts = {
  summary?: string;
  risks?: GhostInstallConsentRisk[];
  uiPresentation?: { next?: GhostInstallUiPresentation; previous?: GhostInstallUiPresentation };
} & (
  | {
      kind: 'install';
      ghostId: string;
      name: string;
      version: string;
      permissions: GhostPermissionItem[];
    }
  | {
      kind: 'update';
      ghostId: string;
      name: string;
      version: string;
      previousVersion: string;
      added: GhostPermissionItem[];
      removed: GhostPermissionItem[];
      unchangedCount: number;
      unchangedPageBrowserFeatures?: GhostPermissionItem['pageBrowserFeatures'];
      builtinOauthClientChanged: boolean;
    });

export interface GhostInstallConsentRequest {
  purpose?: 'task-capability' | 'share-replace' | 'ui-capability';
  requestId: string;
  installationSource?: import('@cindy/maker-shared/mcp-apps').PluginInstallationSource;
  pluginScope?: 'public' | 'organization';
  trust?: GhostTrustLevel;
  initiator: GhostInstallConsentInitiator;
  origin: GhostInstallConsentOrigin;
  communityMarket?: true;
  originLabel?: string;
  originSource?: PluginMarketSourceIdentity;
  originSourceChanged?: true;
  target?: { namespace: string | null; sourceChanged: boolean; otherCopies: number; organizationIdentityUnavailable?: true };
  runningEngineTurnCount?: number;
  allowDeferAfterEngineTurns?: true;
  facts: GhostInstallConsentFacts;
}

export function validRunningEngineTurnCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function ghostInstallConsentDeclaresIdentity(facts: GhostInstallConsentFacts): boolean {
  return (facts.kind === 'install' ? facts.permissions : facts.added).some(isOidcTokenPermissionItem);
}

const BYOK_BRIDGE_ENGINE_PERMISSIONS = new Set(['code', 'resident', 'node:execute', 'harnesses', 'harnesses:byok-model-relay', 'confirm']);

export function byokBindingMayDeferNetwork(manifest: GhostManifest): boolean {
  const network = manifest.network;
  return isByokAcpBridgeManifest(manifest) && !!network && !network.connections?.length
    && !network.secrets?.length && validByokDownloadHosts(network.hosts);
}

export function isByokBindingBasePermission(key: string, manifest: GhostManifest): boolean {
  return BYOK_BRIDGE_ENGINE_PERMISSIONS.has(key)
    || (key.startsWith('network:host:') && byokBindingMayDeferNetwork(manifest));
}

export function byokAcpBridgeHasExtraPermissions(manifest: GhostManifest): boolean {
  return isByokAcpBridgeManifest(manifest)
    && ghostPermissionItems(manifest).some(item => item.kind !== 'tool' && !isByokBindingBasePermission(item.key, manifest));
}

function installConsentItems(items: readonly GhostPermissionItem[], manifest: GhostManifest): GhostPermissionItem[] {
  const bindingOnly = isByokAcpBridgeManifest(manifest);
  return items.filter(item => item.kind !== 'tool' && !(bindingOnly && item.key === 'harnesses:byok-model-relay'));
}

export function ghostConsentPermissionItems(manifest: GhostManifest): GhostPermissionItem[] {
  return installConsentItems(ghostPermissionItems(manifest), manifest);
}

export function evaluateGhostInstallConsent(
  installed: InstalledGhost | null | undefined,
  next: GhostManifest,
  force = false,
  deferredDownloadHosts?: readonly string[],
): GhostInstallConsentFacts | null {
  if (!installed) {
    const permissions = ghostConsentPermissionItems(next);
    const risks = installConsentRisks(next, permissions);
    return {
      kind: 'install',
      ghostId: next.id,
      name: next.name,
      version: next.version,
      permissions,
      ...(risks.length ? { risks } : {}),
    };
  }
  const diff = diffInstalledGhostPermissionItems(installed, next);
  let added = installConsentItems(diff.added, next);
  let unchangedDownloads = 0;
  if (deferredDownloadHosts?.length) {
    const deferred = new Set(deferredDownloadHosts);
    const previous = new Set(installed.deferredDownloadHosts);
    added = added.flatMap(item => {
      const host = item.labelArgs?.host;
      if (item.labelKey !== 'networkHost' || !host || !deferred.has(host)) return [item];
      if (previous.has(host)) {
        unchangedDownloads++;
        return [];
      }
      return [{ ...item, key: `network:download:${host}`, labelKey: 'downloadHost', detailKey: 'downloadHostApproval' }];
    });
  }
  if (!force && added.length === 0 && !diff.builtinOauthClientChanged) return null;
  const unchanged = installConsentItems(diff.unchanged, next);
  const unchangedPageBrowserFeatures = unchanged.find(item => item.key === 'ui:pages')?.pageBrowserFeatures;
  const risks = installConsentRisks(next, added, unchanged, installed.manifest);
  return {
    kind: 'update',
    ghostId: next.id,
    name: next.name,
    version: next.version,
    previousVersion: installed.manifest.version,
    added,
    removed: installConsentItems(diff.removed, next),
    unchangedCount: unchanged.length + unchangedDownloads,
    ...(unchangedPageBrowserFeatures ? { unchangedPageBrowserFeatures } : {}),
    builtinOauthClientChanged: diff.builtinOauthClientChanged,
    ...(risks.length ? { risks } : {}),
  };
}

export function ghostUpdateNeedsConsent(installed: InstalledGhost, next: GhostManifest): boolean {
  return evaluateGhostInstallConsent(installed, next) !== null;
}

export function ghostInstallConsentReceiverIdentity(
  installed: InstalledGhost | null | undefined,
): string | null {
  return installed ? ghostInstallApprovalToken(installed.approval) : null;
}

export function ghostInstallConsentKey(
  facts: GhostInstallConsentFacts,
  packageSha256: string,
  receiverApprovalToken: string | null,
): string {
  const items = facts.kind === 'install' ? facts.permissions : facts.added;
  return JSON.stringify([
    facts.kind,
    facts.ghostId,
    facts.version,
    facts.kind === 'update' ? facts.previousVersion : null,
    items.map(ghostPermissionProjectionKey).sort(),
    facts.kind === 'update' ? facts.builtinOauthClientChanged : false,
    packageSha256,
    receiverApprovalToken,
  ]);
}

export function ghostInstallSourceChangedNoticeKey(
  request: {
    origin?: GhostInstallConsentRequest['origin'];
    originSource?: unknown;
    originSourceChanged?: GhostInstallConsentRequest['originSourceChanged'];
  },
): string | null {
  if (request.originSourceChanged !== true) return null;
  if (request.origin === 'market') return 'settings.ghosts.installConsent.marketSourceChanged';
  if (request.origin !== 'custom-market') return null;
  return isPluginMarketSourceIdentity(request.originSource) && request.originSource.kind === 'git'
    ? 'settings.ghosts.installConsent.originSourceChanged'
    : 'settings.ghosts.installConsent.sourceChangedIsolated';
}
