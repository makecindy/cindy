import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { PluginMarketService } from './service.js';
import { type PluginMarketItem } from '../../shared/pluginMarket.js';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { deliveryNamespaceFields } from '../../shared/pluginIdentity.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { ServerApiError } from '../serverApiClient.desktop.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  isPluginMarketPassthroughErrorCode,
  type PluginMarketPassthroughErrorCode,
} from './api.js';

interface InstalledState {
  exists: boolean;
  /** null means the installed plugin is callable in this task. */
  errorCode: string | null;
  ghost?: Pick<InstalledGhost, 'manifest' | 'namespace' | 'namespaceState' | 'approval'>;
}

interface MarketSelection { pluginId: string; releaseId: string }
interface UpdateTarget { ghostId: string; namespace: string | null }

export interface PluginMarketAgentDeps {
  market: Pick<PluginMarketService, 'query' | 'detail' | 'install'>;
  installedState(ghostId: string, namespace?: string | null): InstalledState;
  loadedVersion?(ghost: InstalledGhost, current: () => boolean): string | null | Promise<string | null>;
  /** Owner generation and caller identity are captured before discovery's first await. */
  captureRead(): () => void;
  /**
   * Captures live task authority before install. Confirmation must not hold an
   * owner lease; package placement rechecks `assertCurrent` and takes its own lease.
   * `consentPrompt` shows the Host-owned install confirmation in the calling task.
   */
  captureInstall(signal?: AbortSignal): {
    assertCurrent(): void;
    release(): void;
    ownerGeneration: number;
    consentPrompt(publisher: string | null): GhostInstallConsentPrompt;
  };
}

export function catalogItem(item: PluginMarketItem, installed: InstalledState) {
  return {
    plugin_id: item.pluginId, ghost_id: item.ghostId, ...deliveryNamespaceFields(item), release_id: item.releaseId,
    name: item.name, description: item.description, author: item.author,
    version: item.version, scope: item.scope,
    source: item.sourceType, marketplace: item.sourceMarketName,
    install_state: item.installState,
    installed: installed.exists,
    availability: installed.exists ? installed.errorCode ?? 'available' : 'not-installed',
  };
}

// All task adapters on this Host share pending offers. A second caller never
// borrows the first task's decision or repeats its mutation.
const pendingInstalls = new Set<string>();

/** Narrow Agent adapter: live catalog discovery and first install, with no credential projection. */
export function createPluginMarketAgentTools(deps: PluginMarketAgentDeps) {
  const tools = {
    async search(query: string): Promise<Record<string, unknown>> {
      const assertCurrent = deps.captureRead();
      const snapshot = await deps.market.query({ query: query.trim().slice(0, 100), limit: 20, counts: false });
      assertCurrent();
      return {
        ok: true,
        items: snapshot.items.map(item => catalogItem(item, deps.installedState(item.ghostId, item.namespace))),
        has_more: snapshot.nextCursor !== null,
        complete:
          !snapshot.unavailableReason &&
          !snapshot.organizationAccessError &&
          snapshot.unavailableCustomSourceNames.length === 0,
        // Source errors can contain local paths or server responses; expose status only.
        unavailable_sources: [
          ...(snapshot.unavailableReason ? ['server'] : []),
          ...(snapshot.organizationAccessError ? ['organization'] : []),
          ...snapshot.unavailableCustomSourceNames.map(() => 'custom'),
        ],
      };
    },
    async install(request: MarketSelection, signal?: AbortSignal, target?: UpdateTarget): Promise<Record<string, unknown>> {
      const operation = target ? 'update' : 'installation';
      let claimedInstall: string | undefined;
      let release: (() => void) | undefined;
      try {
        const authority = deps.captureInstall(signal);
        release = authority.release;
        authority.assertCurrent();
        const detail = await deps.market.detail(request.pluginId, { usage: 'none' });
        authority.assertCurrent();
        if (detail.releaseId !== request.releaseId ||
            (target && (target.ghostId !== detail.ghostId || target.namespace !== detail.namespace))) {
          throwIpcError('PRECONDITION_FAILED', 'Plugin release changed after selection');
        }
        const installed = deps.installedState(detail.ghostId, detail.namespace);
        if (!target && installed.exists) return {
          ok: true, status: 'already-installed',
          plugin: catalogItem(detail, installed),
          ghost_id: detail.ghostId,
        };
        const previous = target ? installed.ghost : undefined;
        if (target && (!previous || previous.namespaceState !== 'confirmed' ||
            previous.namespace !== target.namespace || detail.installState !== 'update-available')) {
          throwIpcError('PRECONDITION_FAILED', 'No update is available for the selected installed plugin and source');
        }
        const key = JSON.stringify([authority.ownerGeneration, detail.pluginId, detail.releaseId]);
        if (pendingInstalls.has(key)) return {
          ok: false, errorCode: 'INSTALL_IN_PROGRESS',
            message: 'This release already has an installation in progress on this computer. Do not open another confirmation. Check ghost_info before continuing the unfinished step.',
        };
        pendingInstalls.add(key);
        claimedInstall = key;
        // Recheck at the service's final commit boundary, including concurrent local imports.
        const assertCurrent = () => {
          authority.assertCurrent();
          if (!target && deps.installedState(detail.ghostId, detail.namespace).exists) {
            throwIpcError('PRECONDITION_FAILED', 'Plugin appeared during installation; inspect it before continuing');
          }
        };
        // Agent installs always ask the user in the task, whatever its permission mode.
        const result = await deps.market.install(
          request.pluginId,
          {
            expectedReleaseId: request.releaseId,
            expectedManifest: detail.manifest,
            ...(previous ? { expectedInstalledApproval: ghostInstallApprovalToken(previous.approval) } : {}),
            allowSourceReplacement: false,
          },
          { consent: { prompt: authority.consentPrompt(detail.author), initiator: 'agent' }, assertCurrent },
        );
        const loadedVersion = previous ? await deps.loadedVersion?.(result.ghost, () => {
          try { authority.assertCurrent(); return true; } catch { return false; }
        }) : undefined;
        // Once committed, cancellation cannot turn the durable installation
        // into a failure. The live check runs at package placement instead.
        return {
          ok: true, status: target ? 'updated' : 'installed', ghost_id: result.ghost.manifest.id,
          ...deliveryNamespaceFields(result.ghost),
          name: result.ghost.manifest.name, version: result.ghost.manifest.version,
          enabled: result.ghost.enabled,
          ...(previous ? {
            previous_version: previous.manifest.version,
            installed_version: result.ghost.manifest.version,
            loaded_version: loadedVersion ?? null,
          } : {}),
          next: 'Inspect ghost_info for the real tools and setup. Installation is not account connection or task completion.',
        };
      } catch (error) {
        if (isIpcError(error) && error.code === 'MUTATION_CANCELLED') {
          return {
            ok: false, errorCode: 'MUTATION_CANCELLED',
            message: `The user declined this plugin ${operation}. Do not retry unless the user asks for it again.`,
          };
        }
        if (isIpcError(error) && error.code === 'GHOST_DOWNLOAD_AUTHORIZATION_EXPIRED') {
          return {
            ok: false, errorCode: error.code,
            message: 'The plugin download authorization expired. Check the system date and time before starting a new installation attempt. This attempt stopped before downloading the package.',
          };
        }
        // The service raises catalog-level outages as IPC errors; detail/download
        // failures arrive as server errors. Both carry the same fixed codes.
        const accessCode =
          isIpcError(error) || error instanceof ServerApiError ? error.code : null;
        if (accessCode && isPluginMarketPassthroughErrorCode(accessCode)) {
          return {
            ok: false,
            errorCode: accessCode,
            message: agentMarketAccessMessage(accessCode),
          };
        }
        return {
          ok: false, errorCode: isIpcError(error) ? error.code : target ? 'UPDATE_UNAVAILABLE' : 'INSTALL_UNAVAILABLE',
          message: `Plugin ${operation} was not confirmed. Inspect the selected plugin before retrying.`,
        };
      } finally {
        if (claimedInstall) pendingInstalls.delete(claimedInstall);
        release?.();
      }
    },
  };

  return {
    search: tools.search,
    install: (request: MarketSelection, signal?: AbortSignal) => tools.install(request, signal),
    update: (request: MarketSelection & UpdateTarget, signal?: AbortSignal) => tools.install(request, signal, request),
  };
}

function agentMarketAccessMessage(code: PluginMarketPassthroughErrorCode): string {
  switch (code) {
    case 'PLUGIN_NAMESPACE_CLIENT_REQUIRED':
      return 'The user must update Cindy before this organization plugin can be installed. Do not retry.';
    case 'PLUGIN_ORGANIZATION_CONTEXT_UNAVAILABLE':
    case 'PLUGIN_LIST_CHANGED':
      return 'Organization plugin access is temporarily unavailable. Retry later. Do not claim the plugin is absent.';
    case 'PLUGIN_NAMESPACE_CONFIG_REQUIRED':
      return 'The organization plugin service is unavailable. Do not retry repeatedly.';
  }
}
