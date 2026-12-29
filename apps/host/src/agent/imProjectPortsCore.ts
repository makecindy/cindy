import type { ProviderView } from '@cindy/model-providers';
import { getSharedProjectPref } from '../../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import {
  resolveSharedImProjectConfig,
  sharedImProjectDefaultsFingerprint,
} from '../../../desktop/src/main/hook-control/session-runner.js';
import { setControlProjectCatalogSource, type ControlProjectCatalog } from '../../../desktop/src/main/im/shared/controlProjects.js';
import {
  getImProjectPorts,
  setImProjectPorts,
  type ImProjectPorts,
} from '../../../desktop/src/main/im/shared/imProjectPorts.js';

export interface HostImProjectPortsDeps {
  workspaces(): Readonly<Record<string, string>>;
  removedProjects(): Readonly<Record<string, string>>;
  syncWorkspaces(): Promise<unknown>;
  loadCatalog(): Promise<ControlProjectCatalog | null>;
  routePorts: Parameters<typeof resolveSharedImProjectConfig>[0];
  listProviders(allowSideEffects: boolean): Promise<ProviderView[]>;
  isCurrent(): boolean;
  assertCurrent(): void;
  log: { warn(message: string): void };
}

export interface HostImProjectPorts extends ImProjectPorts {
  loadCatalog(): Promise<ControlProjectCatalog | null>;
}

export function createHostImProjectPorts(deps: HostImProjectPortsDeps): HostImProjectPorts {
  return {
    projectWorkspaces: () => (deps.isCurrent() ? deps.workspaces() : {}),
    removedProjects: () => (deps.isCurrent() ? deps.removedProjects() : {}),
    async syncProjectWorkspaces() {
      deps.assertCurrent();
      await deps.syncWorkspaces();
    },
    async loadCatalog() {
      if (!deps.isCurrent()) return null;
      const catalog = await deps.loadCatalog();
      return deps.isCurrent() ? catalog : null;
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

export function installHostImProjectPorts(ports: HostImProjectPorts): () => void {
  setImProjectPorts(ports);
  setControlProjectCatalogSource(() => ports.loadCatalog());
  return () => {
    if (getImProjectPorts() !== ports) return;
    setImProjectPorts(null);
    setControlProjectCatalogSource(null);
  };
}
