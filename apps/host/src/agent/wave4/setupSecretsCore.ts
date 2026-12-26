import type { SetupTransferApplyDeps } from '../../../../desktop/src/main/setup-migration/transferApply.js';
import type { CustomMcpConfig } from '../../../../desktop/src/shared/customMcp.js';
import type { GhostManifest, InstalledGhost } from '../../../../desktop/src/shared/ghost.js';
import { extractIpcError } from '../../../../desktop/src/shared/ipcError.js';
import { installedGhostStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import { PROVIDER_SECRET_IDS, type ProviderSecretId } from '../../../../desktop/src/shared/providerSecrets.js';
import { pluginItemKey } from '../../../../desktop/src/main/setup-migration/plan.js';
import { findSetupGhost } from './setupPluginsCore.js';

export interface SetupSecretPorts {
  provider: {
    create(config: Record<string, unknown>, keys: Record<string, string>, admit: () => void): Promise<{ ok: boolean }>;
  };
  mcp: {
    create(config: CustomMcpConfig, admit: () => void): Promise<void>;
    storeToken(id: string, token: string, admit: () => void): void;
    refresh(): Promise<void>;
  };
  builtin: {
    has(id: ProviderSecretId): boolean;
    store(id: ProviderSecretId, value: string, admit: () => void): void;
  };
  plugins: {
    roster(): readonly InstalledGhost[];
    saved(instanceKey: string, key: string): boolean;
    store(instanceKey: string, key: string, value: string, admit: () => void): boolean;
    changed(instanceKey: string, key: string): void;
  };
}

export type SetupSecretWriter = Pick<SetupTransferApplyDeps,
  'createProvider' | 'createMcpServer' | 'hasBuiltinKey' | 'storeBuiltinKey' | 'pluginInstanceKey' | 'storePluginSecrets'>;

const builtinIds = new Set<string>(PROVIDER_SECRET_IDS);

function userSecretKeys(manifest: GhostManifest) {
  const network = (manifest.network?.secrets ?? [])
    .filter(secret => (!secret.source || secret.source === 'user') && !secret.oauth)
    .map(secret => secret.key);
  const node = (manifest.node?.secretBindings ?? [])
    .filter(binding => !binding.oauthSecret)
    .map(binding => binding.key);
  return new Set([...network, ...node]);
}

export function createSetupSecretWriter(ports: SetupSecretPorts, check: () => void): SetupSecretWriter {
  return {
    async createProvider(config, keys) {
      check();
      const result = await ports.provider.create(config, keys, check);
      return result.ok ? 'done' : 'skipped';
    },
    async createMcpServer(config, token) {
      check();
      await ports.mcp.create(config, check);
      let stored: 'not-requested' | 'saved' | 'failed' = 'not-requested';
      if (token) {
        try {
          check();
          ports.mcp.storeToken(config.id, token, check);
          stored = 'saved';
        } catch {
          check();
          stored = 'failed';
        }
      }
      let refreshError = null;
      try {
        await ports.mcp.refresh();
      } catch (error) {
        refreshError = extractIpcError(error)?.code ?? 'INTERNAL';
      }
      return { configurationSaved: true, token: stored, refreshError };
    },
    hasBuiltinKey(id) {
      check();
      return builtinIds.has(id) && ports.builtin.has(id as ProviderSecretId);
    },
    storeBuiltinKey(id, value) {
      check();
      if (!builtinIds.has(id)) return false;
      try {
        ports.builtin.store(id as ProviderSecretId, value, check);
        return true;
      } catch {
        check();
        return false;
      }
    },
    pluginInstanceKey(ghostId, namespace) {
      check();
      const ghost = findSetupGhost(ports.plugins.roster(), ghostId, namespace);
      return ghost ? installedGhostStoragePart(ghost) : null;
    },
    storePluginSecrets(instanceKey, values) {
      check();
      const ghost = ports.plugins.roster().find(item => installedGhostStoragePart(item) === instanceKey);
      if (!ghost) return 0;
      const declared = userSecretKeys(ghost.manifest);
      let written = 0;
      for (const [key, value] of Object.entries(values)) {
        if (!declared.has(key) || ports.plugins.saved(instanceKey, key)) continue;
        check();
        if (!ports.plugins.store(instanceKey, key, value, check)) continue;
        ports.plugins.changed(instanceKey, key);
        written += 1;
      }
      return written;
    },
  };
}

export function setupSecretFacts(ports: Pick<SetupSecretPorts, 'builtin' | 'plugins'>, check: () => void) {
  return {
    builtinKeys() {
      check();
      return new Set<string>(PROVIDER_SECRET_IDS.filter(id => ports.builtin.has(id)));
    },
    pluginSecretsComplete() {
      check();
      const complete = new Set<string>();
      for (const ghost of ports.plugins.roster()) {
        const keys = userSecretKeys(ghost.manifest);
        const instanceKey = installedGhostStoragePart(ghost);
        if (keys.size && [...keys].every(key => ports.plugins.saved(instanceKey, key))) {
          complete.add(pluginItemKey({ ghostId: ghost.manifest.id, namespace: ghost.namespace ?? null }));
        }
      }
      return complete;
    },
  };
}
