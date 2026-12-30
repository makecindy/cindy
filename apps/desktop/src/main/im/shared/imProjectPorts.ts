import { readImDefaults as readImDefaultSettings } from './runtimePorts.js';
import fs from 'node:fs';

import type { ProviderView } from '@cindy/model-providers';

import { HOOK_CHAT_WORKSPACE_ALIAS } from '../../../shared/hookControlIpc.js';
import {
  isImDefaultAgentKind,
  isImDefaultEffort,
  isImDefaultPermissionMode,
  type ImDefaultAgentKind,
  type ImDefaultEffort,
  type ImDefaultPermissionMode,
} from '../../../shared/imDefaultSettings.js';
import { normalizeWorkingDirForStorage } from '../../../shared/workingDir.js';
import { createLogger, maskPath } from '../../logger.js';
import { getImDefaultEffortFor, type ResolvedImSessionDefaults } from '../defaultSessionSettings.js';
import { listProjectsForControl } from './controlProjects.js';
import { readPersonalChannelChoice, type PersonalChannel } from './personalChannelStore.js';
import type { ImDefaultResolutionOptions, ImLaneProjectDefaults } from './types.js';

const log = createLogger('im/project-ports');

export interface ImSharedProjectResolution {
  agentKind: string;
  model: string;
  effort?: string | null;
  providerId: string | null;
  agentDeviceId?: string | null;
  permissionMode?: string;
  fingerprint: string;
  modelGroupStart?: string;
}

export interface ImProjectPorts {
  projectWorkspaces(): Readonly<Record<string, string>>;
  removedProjects?(): Readonly<Record<string, string>>;
  syncProjectWorkspaces(): Promise<void>;
  projectPermissionMode(alias: string): string | null;
  projectFingerprint(alias: string): string;
  resolveProject(
    alias: string,
    providers?: ProviderView[],
    options?: ImDefaultResolutionOptions,
  ): Promise<ImSharedProjectResolution>;
  listProviders(): Promise<ProviderView[] | null>;
}

let ports: ImProjectPorts | null = null;

export function setImProjectPorts(next: ImProjectPorts | null): void {
  ports = next;
}

export function getImProjectPorts(): ImProjectPorts | null {
  return ports;
}

export function imProjectAliasForDir(dir: string): string | null {
  if (!ports) return null;
  const normalized = normalizeWorkingDirForStorage(dir);
  if (!normalized) return null;
  for (const [alias, directory] of Object.entries(ports.projectWorkspaces())) {
    if (alias === HOOK_CHAT_WORKSPACE_ALIAS) continue;
    if (normalizeWorkingDirForStorage(directory) === normalized) return alias;
  }
  return null;
}

export function imProjectPermissionMode(alias: string): ImDefaultPermissionMode | null {
  if (!ports) return null;
  const mode = ports.projectPermissionMode(alias) ?? 'bypassPermissions';
  return isImDefaultPermissionMode(mode) ? mode : null;
}

export interface ImProjectRoute {
  agentKind: ImDefaultAgentKind;
  model: string;
  providerId: string | null;
  agentDeviceId: string | null;
  effort: ImDefaultEffort | '';
}

export function imProjectRouteOf(resolved: ImSharedProjectResolution): ImProjectRoute | null {
  if (!isImDefaultAgentKind(resolved.agentKind) || !resolved.model) return null;
  if (resolved.agentKind === 'acp') {
    return {
      agentKind: 'acp',
      model: resolved.model,
      providerId: resolved.providerId,
      agentDeviceId: resolved.agentDeviceId ?? null,
      effort: isImDefaultEffort(resolved.effort) ? resolved.effort : '',
    };
  }
  let effort: ImDefaultEffort = 'high';
  if (isImDefaultEffort(resolved.effort)) effort = resolved.effort;
  else {
    const fallback = getImDefaultEffortFor(resolved.agentKind, resolved.model);
    if (isImDefaultEffort(fallback)) effort = fallback;
  }
  return {
    agentKind: resolved.agentKind,
    model: resolved.model,
    providerId: resolved.providerId,
    agentDeviceId: resolved.agentDeviceId ?? null,
    effort,
  };
}

export async function syncImProjectWorkspaces(): Promise<void> {
  try {
    await ports?.syncProjectWorkspaces();
  } catch (err) {
    log.warn(`IM project names not refreshed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function imProjectDefaultsForDir(
  projectDir: string,
  label: string,
  permission: (projectPermissionMode: ImDefaultPermissionMode | null) => ImDefaultPermissionMode,
): ImLaneProjectDefaults | null {
  const bound = ports;
  if (!bound) return null;
  const alias = imProjectAliasForDir(projectDir);
  if (!alias) return null;
  const permissionMode = imProjectPermissionMode(alias);
  return {
    fingerprint: `${label}:${bound.projectFingerprint(alias)}`,
    permissionMode,
    async resolve(providerSnapshot, options): Promise<ResolvedImSessionDefaults> {
      const resolved = options
        ? await bound.resolveProject(alias, providerSnapshot ?? undefined, options)
        : await bound.resolveProject(alias, providerSnapshot ?? undefined);
      const route = imProjectRouteOf(resolved);
      if (!route) throw new Error('The selected project model is unavailable');
      return {
        ...route,
        permissionMode: permission(permissionMode),
        fastMode: false,
        fingerprint: `${label}:${resolved.fingerprint}`,
        ...(resolved.modelGroupStart ? { modelGroupStart: resolved.modelGroupStart } : {}),
      };
    },
  };
}

export async function liveImProjectDir(projectDir: string, context: string): Promise<string | null> {
  const projects = await listProjectsForControl({ projectsOnly: true, all: true });
  const project = projects.find((p) => normalizeWorkingDirForStorage(p.workingDir) === projectDir);
  if (!project) {
    log.warn(`${context}: project is no longer a sidebar project; using the bot dialogue dir`);
    return null;
  }
  try {
    if (!fs.statSync(project.workingDir).isDirectory()) throw new Error('not a directory');
  } catch {
    log.warn(`${context}: project folder missing; using the bot dialogue dir dir=${maskPath(project.workingDir)}`);
    return null;
  }
  await syncImProjectWorkspaces();
  return project.workingDir;
}

export async function personalChannelProjectDir(channel: PersonalChannel): Promise<string | null | undefined> {
  const projectDir = readPersonalChannelChoice(channel).projectDir;
  if (!projectDir) return undefined;
  return liveImProjectDir(projectDir, `${channel} default project`);
}

export function personalChannelProjectDefaults(channel: PersonalChannel, workingDir: string): ImLaneProjectDefaults | null {
  const projectDir = readPersonalChannelChoice(channel).projectDir;
  if (!projectDir || normalizeWorkingDirForStorage(workingDir) !== projectDir) return null;
  return imProjectDefaultsForDir(projectDir, `${channel}-channel-project`,
    (mode) => mode ?? readImDefaultSettings(channel).permissionMode);
}
