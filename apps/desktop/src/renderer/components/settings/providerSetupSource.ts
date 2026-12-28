import { createContext, useContext, type ReactNode } from 'react';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

import {
  createCustomProvider,
  deleteCustomProvider,
  readCustomProviderKey,
  updateCustomProvider,
} from '@/lib/customProviders';

type Maker = Window['electronAPI']['maker'];

export interface ProviderSetupSource {
  localRuntimes: boolean;
  scopeKey?: string;
  listProviderPresets: Maker['listProviderPresets'];
  scanLocalCli: Maker['scanLocalCli'];
  readProvider(providerId: string): Promise<ProviderView | undefined>;
  fetchProviderModels: Maker['fetchProviderModels'];
  detectProvider?: Maker['detectProvider'];
  testProviderConnection: Maker['testProviderConnection'];
  builtinApiKeyStore(providerId: string, apiKey: string): Promise<unknown>;
  createCustomProvider: typeof createCustomProvider;
  updateCustomProvider: typeof updateCustomProvider;
  deleteCustomProvider(providerId: string): Promise<unknown>;
  readCustomProviderKey(providerId: string, agent: AgentKind): Promise<string | null>;
  providerOAuthLogin: Maker['providerOAuthLogin'];
  providerOAuthCancel: Maker['providerOAuthCancel'];
  localAccountLogin?(kind: 'claude' | 'codex'): Promise<{ ok: boolean; reason?: string }>;
  cancelLocalAccountLogin?(): void;
  loginPrompt?: ReactNode;
}

export const localProviderSetup: Omit<ProviderSetupSource, 'localAccountLogin'> = {
  localRuntimes: true,
  listProviderPresets: () => window.electronAPI.maker.listProviderPresets(),
  scanLocalCli: () => window.electronAPI.maker.scanLocalCli(),
  readProvider: async (providerId) =>
    (await window.electronAPI.maker.listProviders()).providers.find((p) => p.id === providerId),
  fetchProviderModels: (input) => window.electronAPI.maker.fetchProviderModels(input),
  get detectProvider() {
    const detect = window.electronAPI.maker.detectProvider;
    return detect
      ? (input: Parameters<NonNullable<Maker['detectProvider']>>[0]) => detect(input)
      : undefined;
  },
  testProviderConnection: (input) => window.electronAPI.maker.testProviderConnection(input),
  builtinApiKeyStore: (providerId, apiKey) =>
    window.electronAPI.builtinApiKeyStore(providerId, apiKey),
  createCustomProvider: (...args) => createCustomProvider(...args),
  updateCustomProvider: (...args) => updateCustomProvider(...args),
  deleteCustomProvider: (providerId) => deleteCustomProvider(providerId),
  readCustomProviderKey: (...args) => readCustomProviderKey(...args),
  providerOAuthLogin: (providerId, options) =>
    window.electronAPI.maker.providerOAuthLogin(providerId, options),
  providerOAuthCancel: (providerId, options) =>
    window.electronAPI.maker.providerOAuthCancel(providerId, options),
};

export const ProviderSetupSourceContext = createContext<ProviderSetupSource | null>(null);

export function isCloudSetupUnknownError(error: unknown): boolean {
  return error instanceof Error && error.message === 'SETUP_UNKNOWN';
}

export function isCloudDisconnectUnknownError(error: unknown): boolean {
  return error instanceof Error && error.message === 'DISCONNECT_UNKNOWN';
}

export function cloudScopedProviderId(id: string, scopeKey: string | undefined): string {
  return scopeKey ? `${id.slice(0, 31)}-${crypto.randomUUID().slice(0, 8)}` : id;
}

export function useProviderSetupSource(): ProviderSetupSource | null {
  return useContext(ProviderSetupSourceContext);
}
