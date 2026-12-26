import type { ProviderView } from '@cindy/model-providers';
import { getSharedProjectPref } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import {
  resolveSharedImProjectConfig,
  sharedImProjectDefaultsFingerprint,
} from '../../../desktop/src/main/hook-control/session-runner.js';
import {
  getImProjectPorts,
  setImProjectPorts,
  type ImProjectPorts,
} from '../../../desktop/src/main/im/shared/imProjectPorts.js';

export interface HostImProjectPortsDeps {
  workspaces(): Readonly<Record<string, string>>;
  syncWorkspaces(): Promise<unknown>;
  routePorts: Parameters<typeof resolveSharedImProjectConfig>[0];
  listProviders(allowSideEffects: boolean): Promise<ProviderView[]>;
  isCurrent(): boolean;
  assertCurrent(): void;
  log: { warn(message: string): void };
}

export function createHostImProjectPorts(deps: HostImProjectPortsDeps): ImProjectPorts {
  return {
    projectWorkspaces: () => (deps.isCurrent() ? deps.workspaces() : {}),
    async syncProjectWorkspaces() {
      deps.assertCurrent();
      await deps.syncWorkspaces();
    },
    projectPermissionMode(alias) {
      deps.assertCurrent();
      return getSharedProjectPref(alias).permissionMode;
    },
    projectFingerprint: alias => sharedImProjectDefaultsFingerprint(alias),
    async resolveProject(alias, providers, options) {
      deps.assertCurrent();
      const resolved = await resolveSharedImProjectConfig(deps.routePorts, alias, deps.log, providers, options);
      deps.assertCurrent();
      return resolved;
    },
    async listProviders() {
      deps.assertCurrent();
      const providers = await deps.listProviders(true);
      deps.assertCurrent();
      return providers;
    },
  };
}

export function installHostImProjectPorts(ports: ImProjectPorts): () => void {
  setImProjectPorts(ports);
  return () => {
    if (getImProjectPorts() === ports) setImProjectPorts(null);
  };
}
