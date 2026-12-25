import type { ProviderView } from '@cindy/model-providers';
import {
  createProviderShareOwnerViews,
  isProviderShareOwnerViewAction,
  parseProviderShareOwnerViewCommand,
  PROVIDER_SHARE_OWNER_VIEW_ACTIONS,
  type ProviderShareOwnerViewSources,
} from '../../../../desktop/src/main/device-link/providerShareOwnerViewCore.js';
import {
  executeProviderShareFastPolicyCommand,
  isProviderShareFastPolicyAction,
  parseProviderShareFastPolicyCommand,
  type ProviderShareFastPolicyPorts,
} from '../../../../desktop/src/main/device-link/providerShareFastPolicyCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { pluginEngineKeyFromProviderId } from '../../../../desktop/src/shared/pluginEngines.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';

export const PROVIDER_SHARE_OWNER_LOCAL_ACTIONS = [...PROVIDER_SHARE_OWNER_VIEW_ACTIONS, 'get-fast-policy', 'set-fast-policy'] as const;

export const PROVIDER_SHARE_OWNER_ACTIVE_MS = 60_000;

export interface ProviderShareOwnerLocalViews extends ProviderShareOwnerViewSources {
  markActive(ms: number): void;
}

export interface ProviderShareOwnerLocalSources {
  views?(): ProviderShareOwnerLocalViews | null;
  fastPolicy?: Pick<ProviderShareFastPolicyPorts, 'allows' | 'save'>;
  fastPolicyChanged?: ProviderShareFastPolicyPorts['changed'];
  listProviders?(): Promise<readonly ProviderView[]>;
  captureOwner(): () => void;
  assertCurrent(): void;
}

type Prepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };

export interface ProviderShareLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<Prepared>;
}

export type ProviderShareLocal = (registration: DocumentRegistration, action: string) => ProviderShareLocalPort | undefined;

export function composeProviderShareLocal(...locals: readonly ProviderShareLocal[]): ProviderShareLocal {
  return (registration, action) => {
    for (const local of locals) {
      const port = local(registration, action);
      if (port) return port;
    }
    return undefined;
  };
}

function unavailable(message: string): never {
  throwIpcError('PRECONDITION_FAILED', message);
}

export function createProviderShareOwnerLocal(sources: ProviderShareOwnerLocalSources): ProviderShareLocal {
  const requireViews = () => sources.views?.() ?? unavailable('Shared provider usage is unavailable on this computer');
  const pinned = (views: ProviderShareOwnerLocalViews, scope: RequestDocumentScope) => () => {
    scope.assertCurrent();
    if (sources.views?.() !== views) unavailable('Provider share scope changed');
  };
  const requireProviders = (providerId: string) => {
    if (!pluginEngineKeyFromProviderId(providerId) && !sources.listProviders) {
      unavailable('Provider settings are unavailable on this computer');
    }
  };
  const requireFastPolicyStore = () => sources.fastPolicy ?? unavailable('Subscription Fast policy is unavailable on this computer');

  function fastPolicyPorts(): ProviderShareFastPolicyPorts {
    return {
      listProviders: () => sources.listProviders?.() ?? unavailable('Provider settings are unavailable on this computer'),
      allows: providerId => requireFastPolicyStore().allows(providerId),
      save: (...args) => requireFastPolicyStore().save(...args),
      captureOwner: () => sources.captureOwner(),
      changed: (...args) => sources.fastPolicyChanged?.(...args)
        ?? unavailable('Subscription Fast policy updates are unavailable on this computer'),
    };
  }

  async function view(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<unknown> {
    const command = parseProviderShareOwnerViewCommand(raw);
    const views = requireViews();
    const current = pinned(views, scope);
    current();
    const owner = createProviderShareOwnerViews(views);
    let result: unknown;
    try {
      switch (command.action) {
        case 'shared-provider-ids':
          result = owner.sharedProviderIds();
          break;
        case 'owned':
          if (command.includeUsage !== false) views.markActive(PROVIDER_SHARE_OWNER_ACTIVE_MS);
          result = await owner.ownerState(command.range, command.includeUsage);
          break;
        case 'own-usage':
          result = await owner.ownUsage(command.providerId, command.range);
          break;
        case 'usage-history':
          result = await owner.usageHistory(command.providerId);
          break;
      }
    } catch (error) {
      current();
      throw error;
    }
    current();
    return result;
  }

  return (registration, action) => {
    if (!isProviderShareOwnerViewAction(action) && !isProviderShareFastPolicyAction(action)) return undefined;
    return {
      registration,
      assertCurrent: () => sources.assertCurrent(),
      async prepare(raw, scope): Promise<Prepared> {
        if (raw.action !== action) throwIpcError('INVALID_PARAMS', 'Unknown command');
        scope.assertCurrent();
        if (isProviderShareOwnerViewAction(action)) return { result: await view(raw, scope) };
        const command = parseProviderShareFastPolicyCommand(raw);
        const pluginEngine = pluginEngineKeyFromProviderId(command.providerId) !== null;
        if (!pluginEngine) {
          requireProviders(command.providerId);
          requireFastPolicyStore();
        }
        if (pluginEngine || command.action === 'get-fast-policy') {
          return { result: await executeProviderShareFastPolicyCommand(command, fastPolicyPorts(), () => scope.assertCurrent()) };
        }
        if (!sources.fastPolicyChanged) unavailable('Subscription Fast policy updates are unavailable on this computer');
        return {
          commit: async check => {
            check();
            return executeProviderShareFastPolicyCommand(command, fastPolicyPorts(), check);
          },
        };
      },
    };
  };
}
