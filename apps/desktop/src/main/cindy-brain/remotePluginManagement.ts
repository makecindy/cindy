import { extractIpcError } from '../../shared/ipcError.js';
import { createHash, randomUUID } from 'node:crypto';
import { isSharedTaskPeer, isProviderSharePeer, type RemoteActionInvokeRequest, type RemoteActionInvokeResponse } from '@cindy/device-link';
import { parseLocalPluginShareSnapshot, type LocalPluginShareSnapshot, type PluginRecommendationPublishers } from '@cindy/plugin-protocol';
import {
  GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS,
  GHOST_PIPE_CALL_MAX_TOTAL_MS,
  isGhostInstallApprovalToken,
  ghostInstallApprovalToken,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { deliveryNamespaceFields, installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { projectPluginUiConsent } from '../../shared/pluginUiConsent.js';
import type {
  PluginMarketDetail,
  PluginMarketInstallOptions,
  PluginMarketInstallResult,
  PluginMarketSnapshot,
  PluginMarketQuery,
  PluginMarketPage,
  PluginMarketItem,
} from '../../shared/pluginMarket.js';
import { isPluginMarketInstallEntry, projectInstalledOperationAttribution, type InstalledInstanceFacts } from '../../shared/pluginMarket.js';
import {
  AGENT_PLUGIN_OPERATION_TIMEOUT_MS,
  type PluginManagementProject,
  type PluginManagementProjectState,
  type PluginManagementReceipt,
  type PluginUninstallConfirmation,
  type RemotePluginPublicationStatus,
} from '../../shared/pluginManagement.js';
import type {
  ContributionInstallationBinding,
  ContributionTransferView,
  PreparedPluginContribution,
} from '../../shared/pluginContributions.js';
import type { GhostInstallConsentPrompt } from './ghostInstallConsent.js';
import { RemoteResourceRegistryError } from '../device-link/remoteResourceRegistry.js';
import { isDesktopPlatform, isMobilePlatform } from '../device-link/controllerPlatform.js';
import { getDeviceLinkInvokeContext } from '../device-link/invoke-context.js';
import type { PluginMarketInstallContext, PluginMarketInstallReporter } from '../plugin-market/service.js';
import type { RemotePluginPreferences } from './remotePluginPreferences.js';
import type { RemotePluginProject } from './remotePluginProjects.js';
import { agentPluginOperationSchema, isAgentWrite, type AgentPluginOperation } from './agentPluginManagement.js';
import { agentPluginUninstallRequestSchema, type PrepareAgentPluginUninstall } from './agentPluginUninstall.js';
import { compactIconDataUrlForRemote } from './ghostIconCompaction.js';
import { remoteAccountReconnect, type ReconnectSuggestionLookup } from './remoteAccountReconnect.js';

interface Operation {
  peer: string;
  fingerprint: string;
  receipt: PluginManagementReceipt;
  current(): boolean;
  visible(): boolean;
  abort: AbortController;
  timer: ReturnType<typeof setTimeout>;
  answer?: (accepted: boolean) => void;
}
interface PublicationPreview {
  peer: string;
  current(): boolean;
  visible(): boolean;
  expiresAt: number;
  submission?: Promise<RemotePluginPublicationStatus>;
  transferId?: string;
  discarded?: boolean;
}
function publicationStatus(transfer: ContributionTransferView): RemotePluginPublicationStatus {
  if (transfer.stage !== 'complete') return { stage: 'pending' };
  if (transfer.operation?.status === 'succeeded' && transfer.operation.receipt) return { stage: 'submitted' };
  return { stage: 'failed', errorCode: transfer.operation?.failure?.code ?? transfer.errorCode ?? 'INTERNAL' };
}
export interface RemotePublicationCaller {
  readonly peer: string;
  current(): boolean;
  visible(): boolean;
}
export interface RemotePluginManagementDeps {
  list(): InstalledGhost[];
  listForRead?(): Promise<InstalledGhost[]>;
  find?(id: string): InstalledGhost | undefined;
  exposeLocation?: false;
  reconnectSuggestion?: ReconnectSuggestionLookup;
  instance?(instanceKey: string): InstalledInstanceFacts | undefined;
  preferences?: RemotePluginPreferences;
  settingsPage?: true;
  ui?: {
    suppressed(ghost: InstalledGhost): boolean;
    approve(id: string, prompt: GhostInstallConsentPrompt, assertCurrent: () => void): Promise<boolean>;
    defer(id: string, assertCurrent: () => void): void;
  };
  projects?: {
    list(): Promise<Array<PluginManagementProject & { workdir: string }>>;
    resolve?(workdir: string): Promise<RemotePluginProject>;
    disabled(workdir: string): string[];
    setDisabled(
      workdir: string,
      instance: string,
      disabled: boolean,
      assertCurrent: () => void,
    ): void;
  };
  publication?: {
    prepare(instanceId: string, expected: ContributionInstallationBinding, caller: RemotePublicationCaller): Promise<PreparedPluginContribution>;
    submit(preparedId: string, assertCaller: () => Promise<void>, caller: RemotePublicationCaller): Promise<ContributionTransferView>;
    status(transferId: string, caller: RemotePublicationCaller): Promise<ContributionTransferView> | ContributionTransferView;
    discard(preparedId: string, caller: RemotePublicationCaller): Promise<void>;
  };
  publicationOffered?(): boolean;
  capture(peer: string): () => boolean;
  captureReceipt(peer: string): () => boolean;
  agentOperation?(ghost: InstalledGhost, request: AgentPluginOperation, current: () => boolean): Promise<Record<string, unknown>>;
  prepareAgentPluginUninstall?: PrepareAgentPluginUninstall;
  market?: {
    installSource?: true;
    captureInstallationReporter?(): PluginMarketInstallReporter | null;
    snapshot(legacyCatalog?: boolean): Promise<PluginMarketSnapshot>;
    query?(input: PluginMarketQuery): Promise<PluginMarketPage>;
    recommendations?(publishers: PluginRecommendationPublishers): Promise<PluginMarketItem[]>;
    detail(id: string): Promise<PluginMarketDetail>;
    install(
      id: string,
      options: PluginMarketInstallOptions,
      prompt: GhostInstallConsentPrompt,
      assertCurrent: () => void,
      assertScope: () => void,
      remoteOperation?: { operationId: string; controller: string },
      statistics?: Pick<PluginMarketInstallContext, 'installInitiator' | 'installReporter'>,
    ): Promise<PluginMarketInstallResult>;
    installedOperations?<T extends PluginMarketItem>(
      items: readonly T[],
      controller: string,
      live?: {
        ghosts?(): readonly InstalledGhost[];
        instance?(instanceKey: string): InstalledInstanceFacts | undefined;
        onChanged?(): void;
      },
    ): Promise<T[]>;
  };
  setEnabled(
    id: string,
    enabled: boolean,
    approval: string,
    assertCurrent: () => void,
  ): Promise<void>;
  uninstall(id: string, approval: string, assertCurrent: () => void, fingerprint?: string): Promise<void>;
  advertiseFileInstall?: boolean;
  installShare?(
    snapshot: LocalPluginShareSnapshot,
    prompt: GhostInstallConsentPrompt,
    assertScope: () => void,
  ): Promise<void>;
  installFile?(
    peer: string,
    attachment: string,
    target: string | undefined,
    approval: string | undefined,
    prompt: GhostInstallConsentPrompt,
    assertScope: () => void,
  ): Promise<void>;
}
const invalid = (): never => {
  throw new RemoteResourceRegistryError('INVALID_PARAMS', 'Invalid plugin management request');
};
const unavailable = (): never => {
  throw new RemoteResourceRegistryError(
    'NOT_FOUND',
    'Plugin management request is no longer available',
  );
};
const str = (v: unknown, max = 256): string =>
  typeof v === 'string' && v.length > 0 && v.length <= max ? v : invalid();
const approval = (v: unknown): string =>
  isGhostInstallApprovalToken(v) ? (v as string) : invalid();
const damagedApproval = /^invalid:([a-f0-9]{64})$/;
function parseInstalledApproval(value: unknown): { approval: string; fingerprint?: string } {
  const match = typeof value === 'string' ? damagedApproval.exec(value) : null;
  return match ? { approval: 'invalid', fingerprint: match[1] } : { approval: approval(value) };
}
function projectedApprovalToken(ghost: InstalledGhost): string {
  return ghost.approval.state === 'invalid' && ghost.approval.fingerprint
    ? 'invalid:' + ghost.approval.fingerprint : ghostInstallApprovalToken(ghost.approval);
}
function approvalMatches(ghost: InstalledGhost, expected: { approval: string; fingerprint?: string }): boolean {
  return expected.fingerprint !== undefined
    ? projectedApprovalToken(ghost) === 'invalid:' + expected.fingerprint
    : ghostInstallApprovalToken(ghost.approval) === expected.approval;
}
const unavailableMarket: PluginMarketSnapshot = {
  items: [],
  unavailableReason: 'UNSUPPORTED_CAPABILITY',
  customSourceNames: [],
  unavailableCustomSourceNames: [],
};

export function projectManagedGhost(g: InstalledGhost, exposeLocation = true): InstalledGhost {
  return {
    manifest: g.manifest,
    dir: exposeLocation ? g.dir : '',
    instanceKey: installedGhostStoragePart(g),
    namespace: g.namespace,
    namespaceState: g.namespaceState,
    enabled: g.enabled,
    approval: g.approval.state === 'invalid'
      ? { state: 'invalid', ...(g.approval.fingerprint ? { fingerprint: g.approval.fingerprint } : {}) }
      : g.approval,
    trust: g.trust,
    installationSource: g.installationSource,
    iconDataUrl: g.iconDataUrl,
    builtin: g.builtin,
    retirement: g.retirement,
    ...(g.organizationAdopted === true ? { organizationAdopted: true as const } : {}),
    ...(g.uiCapabilityApproved === true ? { uiCapabilityApproved: true as const } : {}),
    taskCapabilityApproved: g.taskCapabilityApproved,
    targetCapabilityApproved: g.targetCapabilityApproved,
    delegationCapabilityApproved: g.delegationCapabilityApproved,
    observeCapabilityApproved: g.observeCapabilityApproved,
    companionsCapabilityApproved: g.companionsCapabilityApproved,
    checksCapabilityApproved: g.checksCapabilityApproved,
    oauthScopeStale: g.oauthScopeStale,
    oauthAuthorizationExpired: g.oauthAuthorizationExpired,
  };
}

export class RemotePluginManagement {
  private readonly operations = new Map<string, Operation>();
  private readonly publicationPreviews = new Map<string, PublicationPreview>();
  private readonly browsedProjects = new Map<string, { project: RemotePluginProject; current(): boolean }>();
  private readonly inFlight = new Set<Promise<void>>();
  constructor(private readonly deps: RemotePluginManagementDeps) {}
  private listForRead() {
    return this.deps.listForRead?.() ?? this.deps.list();
  }
  activeCount(): number {
    return this.inFlight.size;
  }
  async drain(): Promise<void> {
    await Promise.allSettled(this.inFlight);
  }
  private find(id: string): InstalledGhost {
    const ghost = this.deps.find ? this.deps.find(id)
      : this.deps.list().find((g) => installedGhostStoragePart(g) === id);
    return ghost ?? unavailable();
  }
  private operation(peer: string, id: string): Operation {
    const op = this.operations.get(id);
    if (!op || op.peer !== peer || !op.visible()) return unavailable();
    return op;
  }
  private assertScope(op: Operation): void {
    if (!op.current() || op.abort.signal.aborted) return unavailable();
  }
  private async confirmAgentWrite(op: Operation, uninstallTarget?: PluginUninstallConfirmation) {
    const confirmation = new Promise<boolean>(resolve => {
      op.receipt = {
        operationId: op.receipt.operationId, phase: 'confirmation', writeConfirmationId: randomUUID(),
        ...(uninstallTarget ? { uninstallTarget } : {}),
      };
      op.answer = resolve;
    });
    const timeout = setTimeout(() => op.answer?.(false), AGENT_PLUGIN_OPERATION_TIMEOUT_MS);
    timeout.unref?.();
    return confirmation.finally(() => clearTimeout(timeout));
  }
  private async project(id: string, peer: string): Promise<RemotePluginProject> {
    const browsed = this.browsedProjects.get(peer);
    if (browsed?.project.id === id && browsed.current() && this.deps.projects?.resolve) {
      const resolved = await this.deps.projects.resolve(browsed.project.workdir);
      if (!browsed.current() || resolved.id !== id) return unavailable();
      return resolved;
    }
    return (
      (await this.deps.projects?.list())?.find((project) => project.id === id) ?? unavailable()
    );
  }
  private projectState(projectId: string, workdir: string): PluginManagementProjectState {
    const disabled = [...new Set(this.deps.projects!.disabled(workdir))].sort();
    const visible = new Set(this.deps.list().map(installedGhostStoragePart));
    return {
      projectId,
      revision: createHash('sha256').update(JSON.stringify(disabled)).digest('hex'),
      disabled: disabled.filter((id) => visible.has(id)),
    };
  }
  private publicationOffered(): boolean {
    return !!this.deps.publication && this.deps.publicationOffered?.() !== false;
  }
  private async publish(peer: string, request: RemoteActionInvokeRequest): Promise<unknown> {
    const preparing = request.actionId === 'management:publish-prepare';
    const publication = !preparing || this.publicationOffered() ? this.deps.publication : undefined;
    if (!publication) throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the target computer');
    const input = request.input ?? {};
    const target = request.resourceRef?.id;

    if (preparing) {
      if (!target || Object.keys(input).some(key => key !== 'expectedInstalledApproval' && key !== 'expectedVersion'))
        return invalid();
      const current = this.deps.capture(peer);
      const visible = this.deps.captureReceipt(peer);
      if (!current() || !visible() || this.publicationPreviews.size >= 128) return unavailable();
      const installed = this.find(target);
      const expectedApproval = approval(input.expectedInstalledApproval);
      const expectedVersion = str(input.expectedVersion, 32);
      if (installed.publishingSource?.kind !== 'local' ||
        ghostInstallApprovalToken(installed.approval) !== expectedApproval || installed.manifest.version !== expectedVersion)
        return { errorCode: 'CONTRIBUTION_PACKAGE_CHANGED' };
      const caller: RemotePublicationCaller = { peer, current, visible };
      const preview = await publication.prepare(target, { directory: installed.dir, approvalToken: expectedApproval }, caller)
        .catch((error: unknown) => ({ errorCode: extractIpcError(error)?.code ?? 'INTERNAL' }));
      if ('errorCode' in preview) return preview;
      if (!current() || !visible() || this.publicationPreviews.size >= 128) {
        await publication.discard(preview.preparedId, caller).catch(() => undefined);
        return unavailable();
      }
      if (preview.instanceId !== target || preview.version !== expectedVersion) {
        await publication.discard(preview.preparedId, caller).catch(() => undefined);
        return { errorCode: 'CONTRIBUTION_PACKAGE_CHANGED' };
      }
      this.publicationPreviews.set(preview.preparedId, { peer, current, visible, expiresAt: Date.parse(preview.expiresAt) });
      return { preview };
    }

    if (target || Object.keys(input).some(key => key !== 'preparedId')) return invalid();
    const id = str(input.preparedId);
    const preview = this.publicationPreviews.get(id);
    if (!preview || preview.peer !== peer || !preview.visible()) return unavailable();
    const caller: RemotePublicationCaller = { peer, current: preview.current, visible: preview.visible };

    const action = request.actionId;
    if (action !== 'management:publish-submit' && action !== 'management:publish-status' && action !== 'management:publish-discard')
      return invalid();
    if (preview.submission) {
      if (action === 'management:publish-discard') return { discarded: false };
      const status = preview.transferId
        ? publicationStatus(await publication.status(preview.transferId, caller))
        : await preview.submission;
      return preview.visible() ? status : unavailable();
    }
    if (action !== 'management:publish-submit') {
      if (!preview.discarded) {
        preview.discarded = true;
        await publication.discard(id, caller).catch(() => undefined);
      }
      return action === 'management:publish-status'
        ? { stage: 'failed', errorCode: 'MUTATION_CANCELLED' }
        : { discarded: true };
    }
    if (preview.discarded) return unavailable();

    const assertCaller = async () => {
      if (!preview.current() || !preview.visible()) return unavailable();
    };
    if (!preview.current() || !preview.visible()) return unavailable();
    preview.expiresAt = Date.now() + 30 * 60_000;
    preview.submission = publication.submit(id, assertCaller, caller).then(transfer => {
      preview.transferId = transfer.localId;
      return publicationStatus(transfer);
    }).catch((error: unknown) => ({ stage: 'failed', errorCode: extractIpcError(error)?.code ?? 'INTERNAL' }));
    const status = await preview.submission;
    return preview.visible() ? status : unavailable();
  }

  private prune(): void {
    for (const [id, preview] of this.publicationPreviews) {
      if (preview.expiresAt > Date.now() && preview.visible()) continue;
      this.publicationPreviews.delete(id);
      if (!preview.submission && !preview.discarded)
        void this.deps.publication?.discard(id, { peer: preview.peer, current: preview.current, visible: preview.visible }).catch(() => undefined);
    }
    for (const [peer, selection] of this.browsedProjects) {
      if (!selection.current()) this.browsedProjects.delete(peer);
    }
    for (const [id, op] of this.operations) {
      if (!op.visible()) {
        op.abort.abort();
        op.answer?.(false);
        clearTimeout(op.timer);
        this.operations.delete(id);
      } else if (!op.current() && ['running', 'confirmation'].includes(op.receipt.phase)) {
        op.abort.abort();
        op.answer?.(false);
      }
    }
  }
  invalidate(): void {
    this.prune();
  }
  private async withOperations<T extends PluginMarketItem>(
    peer: string,
    items: readonly T[],
    withGhosts: boolean,
  ): Promise<{ items: T[]; ghosts: InstalledGhost[] | undefined; changed: boolean }> {
    let ghosts: InstalledGhost[] | undefined;
    let changed = false;
    const onChanged = () => { changed = true; };
    const market = this.deps.market;
    const projected = market?.installedOperations
      ? await market.installedOperations(items, peer, withGhosts
        ? { ghosts: () => (ghosts = this.deps.list()), onChanged }
        : { instance: (instanceKey) => this.deps.instance?.(instanceKey), onChanged })
      : items.map((item) => projectInstalledOperationAttribution(item, null));
    return {
      items: projected.map((item) => projectInstalledOperationAttribution(
        item,
        item.installedOperationAttribution === 'self' ? item.installedOperationId : null,
      )),
      ghosts: withGhosts ? ghosts : undefined,
      changed,
    };
  }

  private async readAttributed<V>(
    peer: string,
    current: () => boolean,
    read: () => Promise<V>,
    itemsOf: (value: V) => readonly PluginMarketItem[],
    withGhosts = false,
  ): Promise<{ value: V; items: PluginMarketItem[]; ghosts: InstalledGhost[] | undefined } | null> {
    for (let attempt = 0; ; attempt++) {
      const value = await read();
      if (!current()) return null;
      const projected = await this.withOperations(peer, itemsOf(value), withGhosts);
      if (!current()) return null;
      if (!projected.changed || attempt >= 1) return { value, items: projected.items, ghosts: projected.ghosts };
    }
  }
  async invoke(
    peer: string,
    request: RemoteActionInvokeRequest,
    controllerPlatform = getDeviceLinkInvokeContext()?.controllerPlatform,
  ): Promise<RemoteActionInvokeResponse> {
    if (isSharedTaskPeer(peer) || isProviderSharePeer(peer)) return unavailable();
    this.prune();
    const input = request.input ?? {};
    const result = (value: unknown): RemoteActionInvokeResponse => ({ effects: [], result: value });
    if (request.actionId.startsWith('management:publish-')) return result(await this.publish(peer, request));
    if (request.actionId === 'management:ui-consent') {
      if (Object.keys(input).length) return invalid();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const snapshot = projectPluginUiConsent(this.deps.list(), !!this.deps.ui,
        ghost => this.deps.ui?.suppressed(ghost) === true);
      if (!current()) return unavailable();
      return result(snapshot);
    }
    if (request.actionId === 'management:snapshot') {
      const read = input.read;
      if (Object.keys(input).some(key => key !== 'read' && key !== 'query')) return invalid();
      if (read !== undefined && !['capabilities', 'installed', 'catalog', 'recommendations'].includes(String(read))) return invalid();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const marketService = this.deps.market;
      if (read === 'capabilities') return result({
        ...(this.deps.ui ? { composerPetConsent: true, sessionBadgeConsent: true } : {}),
        catalogPaging: !!marketService?.query && !!marketService.recommendations,
        ...(marketService?.installSource ? { installSource: true } : {}),
        ...(this.deps.agentOperation ? { agentPluginManagement: true, agentPluginWriteReceipts: true } : {}),
        ...(this.deps.prepareAgentPluginUninstall ? { agentPluginUninstall: true } : {}),
      });
      if (read === 'catalog' || read === 'recommendations') {
        const publishers = (input.query as { publishers?: unknown } | undefined)?.publishers;
        const read$ = async (): Promise<PluginMarketPage | PluginMarketItem[] | null> =>
          read === 'catalog' && marketService?.query
            ? await marketService.query(input.query as PluginMarketQuery ?? {})
            : read === 'recommendations' && marketService?.recommendations
              ? await marketService.recommendations(publishers === 'public' ? 'public' : 'official') : null;
        const attributed = await this.readAttributed(peer, current, read$,
          (value) => !value ? [] : Array.isArray(value) ? value : value.items);
        if (!attributed) return unavailable();
        const { value, items } = attributed;
        return result(!value ? value : Array.isArray(value) ? items : { ...value, items });
      }
      const readSnapshot = () => this.readAttributed(peer, current,
        () => Promise.all([marketService?.snapshot(read === undefined) ?? unavailableMarket, this.deps.projects?.list()]),
        ([snapshot]) => snapshot.items, true);
      let attributed = await readSnapshot();
      if (!attributed) return unavailable();
      let ghosts = attributed.ghosts ?? await this.listForRead();
      if (!current()) return unavailable();
      const oversizedIcons = new Set(ghosts.flatMap(({ iconDataUrl }) =>
        iconDataUrl && iconDataUrl.length > GHOST_ICON_REMOTE_MAX_DATA_URL_CHARS ? [iconDataUrl] : []));
      const compactedIcons = new Map<string, string | undefined>();
      const offered = this.publicationOffered();
      if (oversizedIcons.size) {
        await Promise.all([...oversizedIcons].map(async (icon) => {
          compactedIcons.set(icon, await compactIconDataUrlForRemote(icon));
        }));
        if (!current()) return unavailable();
        attributed = await readSnapshot();
        if (!attributed) return unavailable();
        ghosts = attributed.ghosts ?? await this.listForRead();
        if (!current()) return unavailable();
      }
      const { value: [snapshot, projects] } = attributed;
      const market = { ...snapshot, items: attributed.items };
      const browsed = this.browsedProjects.get(peer)?.project;
      const scopeProjects = browsed && projects
        ? [browsed, ...projects.filter((project) => project.id !== browsed.id)]
        : projects;
      const projectedGhosts = ghosts.map((ghost) => {
        const iconDataUrl = ghost.iconDataUrl
          ? compactedIcons.get(ghost.iconDataUrl) ?? ghost.iconDataUrl
          : undefined;
        const projected = projectManagedGhost(
          iconDataUrl === ghost.iconDataUrl ? ghost : { ...ghost, iconDataUrl },
          this.deps.exposeLocation,
        );
        const accountReconnect = remoteAccountReconnect(ghost, this.deps.reconnectSuggestion);
        return {
          ...projected,
          ...(accountReconnect ? { accountReconnect } : {}),
          ...(offered && ghost.publishingSource?.kind === 'local' ? { publishingSource: ghost.publishingSource } : {}),
          ...(this.deps.ui?.suppressed(ghost) ? { uiPromptSuppressed: true } : {}),
        };
      });
      return result({
        version: 1,
        ghosts: projectedGhosts,
        ...(this.deps.ui ? { uiCapabilityApproval: true, composerPetConsent: true, sessionBadgeConsent: true } : {}),
        market,
        ...(marketService?.installSource ? { installSource: true } : {}),
        ...(this.deps.preferences ? { hostPreferences: true } : {}),
        ...(this.deps.settingsPage ? { settingsPage: true } : {}),
        ...(this.deps.advertiseFileInstall ? { installFile: !!this.deps.installFile } : {}),
        ...(this.deps.installShare ? { localShares: true } : {}),
        ...(offered ? { communityPublication: true } : {}),
        ...(scopeProjects ? { projects: scopeProjects.map(({ id, name, path }) => ({ id, name, ...(path ? { path } : {}) })) } : {}),
        ...(this.deps.projects?.resolve ? { projectBrowse: true } : {}),
      });
    }
    if (request.actionId === 'management:project-select') {
      if (Object.keys(input).some((key) => key !== 'path')) return invalid();
      if (!this.deps.projects?.resolve) return unavailable();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const project = await this.deps.projects.resolve(str(input.path, 32768));
      if (!current()) return unavailable();
      this.browsedProjects.set(peer, { project, current });
      return result({ id: project.id, name: project.name, path: project.path });
    }
    if (
      request.actionId === 'management:preferences' ||
      request.actionId === 'management:preferences-set'
    ) {
      const settings = this.deps.preferences;
      if (
        !settings ||
        !request.resourceRef?.id ||
        Object.keys(input).some(
          (key) =>
            ![
              'expectedInstalledApproval',
              'expectedRevision',
              'kind',
              'patch',
              'visible',
            ].includes(key),
        )
      )
        return invalid();
      const id = str(request.resourceRef.id);
      const expected = approval(input.expectedInstalledApproval);
      const current = this.deps.capture(peer);
      const assertCurrent = () => {
        const ghost = this.find(id);
        if (!current() || !ghost.enabled || ghostInstallApprovalToken(ghost.approval) !== expected)
          return unavailable();
      };
      assertCurrent();
      const ghost = this.find(id);
      const value =
        request.actionId === 'management:preferences'
          ? settings.read(id, ghost)
          : await settings.update(id, ghost, input, assertCurrent);
      assertCurrent();
      return result(value);
    }
    if (request.actionId === 'management:project-state') {
      if (Object.keys(input).some((key) => key !== 'projectId')) return invalid();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const project = await this.project(str(input.projectId), peer);
      if (!current()) return unavailable();
      return result(this.projectState(project.id, project.workdir));
    }
    if (request.actionId === 'management:market-detail') {
      const market = this.deps.market;
      if (!market) return unavailable();
      if (Object.keys(input).some((k) => k !== 'pluginId')) return invalid();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const pluginId = str(input.pluginId, 1024);
      const attributed = await this.readAttributed(peer, current, () => market.detail(pluginId), (detail) => [detail]);
      if (!attributed) return unavailable();
      return result(attributed.items[0]);
    }
    if (request.actionId === 'management:agent-plugin') {
      if (!this.deps.agentOperation) {
        throw new RemoteResourceRegistryError('UNSUPPORTED_CAPABILITY', 'Update Cindy on the target computer');
      }
      if (Object.keys(input).some(key => !['ghostId', 'namespace', 'request'].includes(key))) return invalid();
      const id = str(input.ghostId, 32);
      const namespace = input.namespace === null ? null : str(input.namespace, 128);
      const parsed = agentPluginOperationSchema.safeParse(input.request);
      if (!parsed.success) return invalid();
      if (isAgentWrite(parsed.data)) return invalid();
      const current = this.deps.capture(peer);
      if (!current()) return unavailable();
      const matches = (await this.listForRead()).filter(ghost =>
        ghost.manifest.id === id && ghost.namespace === namespace && ghost.namespaceState === 'confirmed');
      if (!current() || matches.length !== 1) return unavailable();
      const ghost = matches[0]!;
      const reply = await this.deps.agentOperation(ghost, parsed.data, current);
      if (!current()) return unavailable();
      return result(parsed.data.kind === 'inspect' && reply.ok === true
        ? { ...reply, instanceId: installedGhostStoragePart(ghost), approval: ghostInstallApprovalToken(ghost.approval) }
        : reply);
    }
    if (request.actionId === 'management:operation') {
      if (Object.keys(input).some((k) => k !== 'operationId')) return invalid();
      return result(this.operation(peer, str(input.operationId)).receipt);
    }
    if (request.actionId === 'management:answer') {
      if (
        Object.keys(input).some((k) => !['operationId', 'requestId', 'confirmed', 'interruptEngineTurns'].includes(k)) ||
        typeof input.confirmed !== 'boolean' ||
        (input.interruptEngineTurns !== undefined && input.interruptEngineTurns !== true)
      )
        return invalid();
      const op = this.operation(peer, str(input.operationId));
      if (!op.answer || (op.receipt.consent?.requestId ?? op.receipt.writeConfirmationId) !== input.requestId) return unavailable();
      this.assertScope(op);
      const requiresInterruption = (op.receipt.consent?.runningEngineTurnCount ?? 0) > 0;
      const answer = op.answer;
      delete op.answer;
      delete op.receipt.consent;
      delete op.receipt.writeConfirmationId;
      delete op.receipt.uninstallTarget;
      op.receipt.phase = 'running';
      answer(input.confirmed && (!requiresInterruption || input.interruptEngineTurns === true));
      return result(op.receipt);
    }
    if (request.actionId === 'management:cancel') {
      if (Object.keys(input).some((k) => k !== 'operationId')) return invalid();
      const op = this.operation(peer, str(input.operationId));
      if (op.receipt.phase === 'running' || op.receipt.phase === 'confirmation') {
        op.abort.abort();
        op.answer?.(false);
      }
      return result(op.receipt);
    }
    if (request.actionId !== 'management:begin') return invalid();
    if (
      Object.keys(input).some(
        (k) =>
          ![
            'operationId',
            'uiConsentVersion',
            'kind',
            'pluginId',
            'expectedReleaseId',
            'expectedInstalledApproval',
            'expectedManifest',
            'expectedSnapshot',
            'attachment',
            'projectId',
            'expectedProjectRevision',
            'agentRequest',
            'installSource',
          ].includes(k),
      )
    )
      return invalid();
    const id = str(input.operationId, 128);
    const kind = str(input.kind, 32);
    const market = this.deps.market;
    if (!['install', 'enable', 'disable', 'uninstall', 'install-file', 'install-share', 'approve-ui', 'defer-ui', 'agent-write'].includes(kind))
      return invalid();
    const agentUninstall = kind === 'agent-write' ? agentPluginUninstallRequestSchema.safeParse(input.agentRequest).data : undefined;
    const agentRequest = kind === 'agent-write' && !agentUninstall ? agentPluginOperationSchema.safeParse(input.agentRequest) : undefined;
    if (kind === 'agent-write' ?
      (agentUninstall
        ? (!this.deps.prepareAgentPluginUninstall || request.resourceRef !== undefined ||
            Object.keys(input).some(key => !['operationId', 'kind', 'agentRequest'].includes(key)))
        : (!this.deps.agentOperation || !agentRequest?.success || !isAgentWrite(agentRequest.data))) :
      input.agentRequest !== undefined) return invalid();
    if (kind === 'install' && !market) return unavailable();
    const installSource = input.installSource;
    if (installSource !== undefined && (
      kind !== 'install' || !market?.installSource || !isPluginMarketInstallEntry(installSource)
    )) return invalid();
    const petConsent = (input.uiConsentVersion === 2 || input.uiConsentVersion === 3) && !!this.deps.ui && ['install', 'install-file', 'install-share'].includes(kind);
    if (input.uiConsentVersion !== undefined && input.uiConsentVersion !== 1 && !petConsent) return invalid();
    if (['approve-ui', 'defer-ui'].includes(kind) && (!this.deps.ui || input.uiConsentVersion !== 1)) return invalid();
    const projectId = input.projectId === undefined ? undefined : str(input.projectId);
    const projectRevision =
      input.expectedProjectRevision === undefined ? undefined : str(input.expectedProjectRevision);
    if (
      projectId
        ? !projectRevision || !['enable', 'disable'].includes(kind)
        : projectRevision !== undefined
    )
      return invalid();
    const target = request.resourceRef?.id;
    let sharedSnapshot: LocalPluginShareSnapshot | undefined;
    if (kind === 'install-share') {
      if (!this.deps.installShare || target || Object.keys(input).some(key =>
        !['operationId', 'kind', 'expectedSnapshot'].includes(key))) return invalid();
      try { sharedSnapshot = parseLocalPluginShareSnapshot(input.expectedSnapshot); }
      catch { return invalid(); }
    } else if (input.expectedSnapshot !== undefined) return invalid();
    const fingerprint = JSON.stringify([target ?? null, input]);
    const previous = this.operations.get(id);
    if (previous) {
      if (previous.peer !== peer || previous.fingerprint !== fingerprint || !previous.visible())
        return unavailable();
      return result(previous.receipt);
    }
    const installedExpectation = input.expectedInstalledApproval === undefined
      ? undefined : parseInstalledApproval(input.expectedInstalledApproval);
    const installedApproval = installedExpectation?.approval;
    let ghost: InstalledGhost | undefined;
    if (target) {
      ghost = this.find(target);
      if (!installedExpectation || !approvalMatches(ghost, installedExpectation)) return unavailable();
    } else if (!agentUninstall && !['install', 'install-file', 'install-share'].includes(kind)) return invalid();
    const pluginId = kind === 'install' ? str(input.pluginId, 1024) : undefined;
    const releaseId = kind === 'install' ? str(input.expectedReleaseId, 1024) : undefined;
    if (kind === 'install-file' && (!this.deps.installFile || typeof input.attachment !== 'string'))
      return invalid();
    if (
      this.operations.size >= 128 ||
      [...this.operations.values()].filter(
        (op) => op.peer === peer && ['running', 'confirmation'].includes(op.receipt.phase),
      ).length >= 8
    )
      return unavailable();
    const current = this.deps.capture(peer);
    if (!current()) return unavailable();
    const installReporter = kind === 'install' ? market?.captureInstallationReporter?.() ?? null : null;
    const statistics = { installReporter, ...(installReporter ? { installInitiator: isMobilePlatform(controllerPlatform)
      ? 'mobile' as const : isDesktopPlatform(controllerPlatform) ? 'desktop' as const : 'unknown' as const } : {}) };
    const op: Operation = {
      peer,
      fingerprint,
      current,
      visible: this.deps.captureReceipt(peer),
      abort: new AbortController(),
      receipt: { operationId: id, phase: 'running' },
      timer: setTimeout(() => {
        op.abort.abort();
        op.answer?.(false);
        this.operations.delete(id);
      }, 15 * 60_000 + (kind === 'agent-write' ? GHOST_PIPE_CALL_MAX_TOTAL_MS : 0)),
    };
    op.timer.unref?.();
    this.operations.set(id, op);
    const assertCurrent = () => {
      this.assertScope(op);
      if (target && (!installedExpectation || !approvalMatches(this.find(target), installedExpectation)))
        return unavailable();
    };
    const prompt: GhostInstallConsentPrompt = (facts) => {
      assertCurrent();
      const requestId = randomUUID();
      op.receipt = { operationId: id, phase: 'confirmation', consent: { ...facts, requestId } };
      return new Promise((resolve) => {
        const cancel = () => {
          delete op.answer;
          delete op.receipt.consent;
          resolve(false);
        };
        op.abort.signal.addEventListener('abort', cancel, { once: true });
        op.answer = (accepted) => {
          op.abort.signal.removeEventListener('abort', cancel);
          if (!op.current() || op.abort.signal.aborted) return resolve(false);
          resolve(accepted);
        };
      });
    };
    prompt.uiCapabilityApproval = input.uiConsentVersion === 1 || petConsent;
    prompt.composerPetApproval = petConsent;
    prompt.sessionBadgeApproval = input.uiConsentVersion === 3;
    prompt.messageActionApproval = false;
    const work = (async () => {
      try {
        assertCurrent();
        switch (kind) {
          case 'agent-write': {
            if (agentUninstall) {
              const prepared = this.deps.prepareAgentPluginUninstall!(agentUninstall.target, assertCurrent);
              if (!prepared.ok) {
                op.receipt = { operationId: id, phase: 'failed', value: prepared };
                return;
              }
              if (!await this.confirmAgentWrite(op, prepared.target)) {
                throw Object.assign(new Error('Uninstall cancelled'), { code: 'MUTATION_CANCELLED' });
              }
              await prepared.commit(assertCurrent);
              op.receipt = { operationId: id, phase: 'succeeded', value: {
                status: 'uninstalled', ...prepared.target,
              } };
              return;
            }
            const request = agentRequest!.data!;
            if (request.kind === 'automation-host') {
              const confirmed = await this.confirmAgentWrite(op);
              assertCurrent();
              if (!confirmed) throw Object.assign(new Error('Selection cancelled'), { code: 'MUTATION_CANCELLED' });
            }
            const value = await this.deps.agentOperation!(ghost!, request, () => {
              try { assertCurrent(); return true; } catch { return false; }
            });
            op.receipt = { operationId: id, phase: value.ok === true ? 'succeeded' : 'failed', value };
            return;
          }
          case 'install-share':
            await this.deps.installShare!(sharedSnapshot!, prompt, () => this.assertScope(op));
            break;
          case 'approve-ui':
            if (!await this.deps.ui!.approve(target!, prompt, assertCurrent)) {
              assertCurrent();
              throw Object.assign(new Error('Page approval cancelled'), { code: 'MUTATION_CANCELLED' });
            }
            break;
          case 'defer-ui':
            this.deps.ui!.defer(target!, assertCurrent);
            break;
          case 'install': {
            const previousVersion = ghost?.manifest.version;
            const { ghost: installed } = await market!.install(
              pluginId!,
              {
                expectedReleaseId: releaseId!,
                allowSourceReplacement: false,
                ...(installSource !== undefined ? { installSource } : {}),
                ...(installedApproval ? { expectedInstalledApproval: installedApproval } : {}),
                ...(input.expectedManifest
                  ? { expectedManifest: input.expectedManifest as PluginMarketDetail['manifest'] }
                  : {}),
              },
              prompt,
              assertCurrent,
              () => this.assertScope(op),
              { operationId: id, controller: peer },
              statistics,
            );
            if (previousVersion !== undefined) {
              const installedVersion = installed.manifest.version;
              const observed = await this.deps.agentOperation?.(
                installed, { kind: 'inspect', observeRuntime: true },
                () => op.current() && !op.abort.signal.aborted,
              ).catch(() => undefined);
              op.receipt = {
                operationId: id, phase: 'succeeded',
                value: {
                  status: 'update-committed', ghost_id: installed.manifest.id, ...deliveryNamespaceFields(installed),
                  plugin_id: pluginId, release_id: releaseId,
                  previous_version: previousVersion, installed_version: installedVersion,
                  loaded_version: observed?.ok === true && observed.loaded_version === installedVersion ? installedVersion : null,
                },
              };
              return;
            }
            break;
          }
          case 'install-file':
            await this.deps.installFile!(
              peer,
              str(input.attachment, 2048),
              target,
              installedApproval,
              prompt,
              () => this.assertScope(op),
            );
            break;
          case 'enable':
          case 'disable':
            if (projectId) {
              const project = await this.project(projectId, peer);
              const assertProjectCurrent = () => {
                assertCurrent();
                if (this.projectState(projectId, project.workdir).revision !== projectRevision)
                  return unavailable();
                if (kind === 'enable' && !this.find(target!).enabled) return unavailable();
              };
              assertProjectCurrent();
              this.deps.projects!.setDisabled(
                project.workdir,
                target!,
                kind === 'disable',
                assertProjectCurrent,
              );
            } else {
              await this.deps.setEnabled(
                target!,
                kind === 'enable',
                installedApproval!,
                assertCurrent,
              );
            }
            break;
          case 'uninstall':
            await this.deps.uninstall(target!, installedApproval!, assertCurrent, installedExpectation?.fingerprint);
            break;
        }
        op.receipt = { operationId: id, phase: 'succeeded' };
      } catch (error) {
        const code =
          extractIpcError(error)?.code ??
          (error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
            ? error.code
            : 'INTERNAL');
        op.receipt = {
          operationId: id,
          phase:
            op.abort.signal.aborted || code === 'MUTATION_CANCELLED' || code === 'SETUP_CANCELLED'
              ? 'cancelled'
              : 'failed',
          errorCode: code,
        };
      } finally {
        delete op.answer;
      }
    })();
    this.inFlight.add(work);
    const forget = () => this.inFlight.delete(work);
    void work.then(forget, forget);
    return result(op.receipt);
  }
}
