import {
  pickNewSessionDefaultDevice,
  type NewSessionDeviceOption,
  type NewSessionWorkspaceKind,
  type RecentWorkspaceOption,
} from './newSession';
import type { NewSessionOrigin } from './newSessionOrigin';

export type NewSessionDefaultProfileKey = 'app' | 'widget';

export const newSessionDefaultProfileForOrigin = (origin: NewSessionOrigin): NewSessionDefaultProfileKey =>
  origin === 'widget' ? 'widget' : 'app';

export type NewSessionDefaultDevice =
  | { kind: 'follow-app' }
  | { kind: 'follow-last' }
  | { kind: 'device'; deviceId: string; name: string };

export type NewSessionDefaultWorkspace =
  | { kind: 'follow-app' }
  | { kind: 'follow-last' }
  | { kind: 'dialogue' }
  | { kind: 'project'; deviceId: string; workingDir: string };

export interface NewSessionDefaultProfile {
  device: NewSessionDefaultDevice;
  workspace: NewSessionDefaultWorkspace;
}

export interface NewSessionDefaults {
  app: NewSessionDefaultProfile;
  widget: NewSessionDefaultProfile;
}

export function createDefaultNewSessionDefaults(): NewSessionDefaults {
  return {
    app: {
      device: { kind: 'follow-last' },
      workspace: { kind: 'follow-last' },
    },
    widget: {
      device: { kind: 'follow-app' },
      workspace: { kind: 'follow-app' },
    },
  };
}

export const DEFAULT_NEW_SESSION_DEFAULTS: NewSessionDefaults = createDefaultNewSessionDefaults();

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function readString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function normalizeDevice(
  value: unknown,
  fallback: NewSessionDefaultDevice,
  allowFollowApp: boolean,
): NewSessionDefaultDevice {
  if (!isRecord(value)) return fallback;
  if (value.kind === 'follow-last') return { kind: 'follow-last' };
  if (value.kind === 'follow-app' && allowFollowApp) return { kind: 'follow-app' };
  if (value.kind === 'device') {
    const deviceId = readString(value.deviceId).trim();
    if (deviceId) {
      return { kind: 'device', deviceId, name: readString(value.name).trim() || deviceId };
    }
  }
  return fallback;
}

function normalizeWorkspace(
  value: unknown,
  fallback: NewSessionDefaultWorkspace,
  allowFollowApp: boolean,
): NewSessionDefaultWorkspace {
  if (!isRecord(value)) return fallback;
  if (value.kind === 'follow-last') return { kind: 'follow-last' };
  if (value.kind === 'follow-app' && allowFollowApp) return { kind: 'follow-app' };
  if (value.kind === 'dialogue') return { kind: 'dialogue' };
  if (value.kind === 'project') {
    const deviceId = readString(value.deviceId).trim();
    const workingDir = readString(value.workingDir);
    if (deviceId && workingDir.trim()) return { kind: 'project', deviceId, workingDir };
  }
  return fallback;
}

export function normalizeNewSessionDefaults(value: unknown): NewSessionDefaults {
  const fallback = createDefaultNewSessionDefaults();
  if (!isRecord(value)) return fallback;
  const app = isRecord(value.app) ? value.app : {};
  const widget = isRecord(value.widget) ? value.widget : {};
  return {
    app: {
      device: normalizeDevice(app.device, fallback.app.device, false),
      workspace: normalizeWorkspace(app.workspace, fallback.app.workspace, false),
    },
    widget: {
      device: normalizeDevice(widget.device, fallback.widget.device, true),
      workspace: normalizeWorkspace(widget.workspace, fallback.widget.workspace, true),
    },
  };
}

export interface ResolvedNewSessionDefaultDevice {
  device: NewSessionDeviceOption | null;
  source: 'entry' | 'default' | 'last';
  unavailable: { deviceId: string; name: string } | null;
}

export interface NewSessionDefaultDeviceInput {
  defaults: NewSessionDefaults;
  profile: NewSessionDefaultProfileKey;
  deviceOptions: readonly NewSessionDeviceOption[];
  rememberedDeviceId?: string | null;
  routeDevice?: NewSessionDeviceOption | null;
  routeDeviceExplicit: boolean;
}

function findUsableDevice(
  deviceOptions: readonly NewSessionDeviceOption[],
  deviceId: string,
): NewSessionDeviceOption | null {
  return deviceOptions.find((option) => option.deviceId === deviceId) ?? null;
}

function followLastDevice(input: NewSessionDefaultDeviceInput): ResolvedNewSessionDefaultDevice {
  return {
    device: pickNewSessionDefaultDevice({
      deviceOptions: input.deviceOptions,
      preferredDeviceId: input.rememberedDeviceId ?? null,
      routeDevice: input.routeDevice ?? null,
      routeDeviceExplicit: false,
    }),
    source: 'last',
    unavailable: null,
  };
}

export function resolveNewSessionDefaultDevice(
  input: NewSessionDefaultDeviceInput,
): ResolvedNewSessionDefaultDevice {
  if (input.routeDeviceExplicit && input.routeDevice) {
    return { device: input.routeDevice, source: 'entry', unavailable: null };
  }

  const resolveApp = (): ResolvedNewSessionDefaultDevice => {
    const field = input.defaults.app.device;
    if (field.kind !== 'device') return followLastDevice(input);
    const found = findUsableDevice(input.deviceOptions, field.deviceId);
    if (found) return { device: found, source: 'default', unavailable: null };
    const last = followLastDevice(input);
    if (last.device?.deviceId === field.deviceId) {
      return { ...last, source: 'default', unavailable: null };
    }
    return { ...last, unavailable: { deviceId: field.deviceId, name: field.name || field.deviceId } };
  };

  const resolveProfile = (profile: NewSessionDefaultProfileKey): ResolvedNewSessionDefaultDevice => {
    const field = input.defaults[profile].device;
    if (field.kind === 'follow-app') return resolveApp();
    if (field.kind === 'follow-last') return followLastDevice(input);
    const found = findUsableDevice(input.deviceOptions, field.deviceId);
    if (found) return { device: found, source: 'default', unavailable: null };
    const last = followLastDevice(input);
    if (last.device?.deviceId === field.deviceId) {
      return { ...last, source: 'default', unavailable: null };
    }
    return { ...last, unavailable: { deviceId: field.deviceId, name: field.name || field.deviceId } };
  };

  return resolveProfile(input.profile);
}

export interface ResolvedNewSessionDefaultWorkspace {
  kind: NewSessionWorkspaceKind;
  workingDir: string;
  source: 'entry' | 'default' | 'last';
  needsBrowse: boolean;
  unavailableDefault: boolean;
}

export interface NewSessionDefaultWorkspaceInput {
  defaults: NewSessionDefaults;
  profile: NewSessionDefaultProfileKey;
  deviceId: string;
  initialWorkingDir?: string | null;
  followLastKind?: NewSessionWorkspaceKind | null;
  rememberedKind?: NewSessionWorkspaceKind | null;
  initialKind?: NewSessionWorkspaceKind;
  rememberedWorkingDir?: string | null;
  recentWorkspaces: readonly RecentWorkspaceOption[];
}

const dialogueDecision = (
  source: ResolvedNewSessionDefaultWorkspace['source'],
): ResolvedNewSessionDefaultWorkspace => ({
  kind: 'dialogue',
  workingDir: '',
  source,
  needsBrowse: false,
  unavailableDefault: false,
});

const projectDecision = (
  workingDir: string,
  source: ResolvedNewSessionDefaultWorkspace['source'],
): ResolvedNewSessionDefaultWorkspace => ({
  kind: 'project',
  workingDir,
  source,
  needsBrowse: false,
  unavailableDefault: false,
});

export function resolveNewSessionDefaultWorkspace(
  input: NewSessionDefaultWorkspaceInput,
): ResolvedNewSessionDefaultWorkspace {
  const entryWorkingDir = input.initialWorkingDir?.trim() ? input.initialWorkingDir : '';
  if (entryWorkingDir) return projectDecision(entryWorkingDir, 'entry');

  const followLast = (): ResolvedNewSessionDefaultWorkspace => {
    const kind = input.followLastKind ?? input.initialKind ?? 'project';
    const remembered = input.rememberedWorkingDir?.trim()
      ? input.rememberedWorkingDir
      : '';
    if (input.rememberedKind === 'dialogue' || (kind === 'dialogue' && !remembered))
      return dialogueDecision('last');
    const recent = input.recentWorkspaces[0]?.workingDir ?? '';
    const workingDir = remembered || recent;
    return {
      kind: 'project',
      workingDir,
      source: 'last',
      needsBrowse: !workingDir,
      unavailableDefault: false,
    };
  };

  const resolveProject = (
    deviceId: string,
    workingDir: string,
  ): ResolvedNewSessionDefaultWorkspace => {
    if (input.deviceId && deviceId === input.deviceId) return projectDecision(workingDir, 'default');
    return { ...followLast(), unavailableDefault: true };
  };

  const resolveApp = (): ResolvedNewSessionDefaultWorkspace => {
    const field = input.defaults.app.workspace;
    if (field.kind === 'dialogue') return dialogueDecision('default');
    if (field.kind === 'project') return resolveProject(field.deviceId, field.workingDir);
    return followLast();
  };

  const resolveProfile = (profile: NewSessionDefaultProfileKey): ResolvedNewSessionDefaultWorkspace => {
    const field = input.defaults[profile].workspace;
    if (field.kind === 'follow-app') return resolveApp();
    if (field.kind === 'follow-last') return followLast();
    if (field.kind === 'dialogue') return dialogueDecision('default');
    return resolveProject(field.deviceId, field.workingDir);
  };

  return resolveProfile(input.profile);
}

export function withNewSessionDefaultDevice(
  defaults: NewSessionDefaults,
  profile: NewSessionDefaultProfileKey,
  device: NewSessionDefaultDevice,
): NewSessionDefaults {
  const current = defaults[profile];
  const workspace = current.workspace.kind === 'project'
    && !(device.kind === 'device' && device.deviceId === current.workspace.deviceId)
    ? { kind: 'follow-last' as const }
    : current.workspace;
  return {
    ...defaults,
    [profile]: {
      device,
      workspace,
    },
  };
}

export function withNewSessionDefaultWorkspace(
  defaults: NewSessionDefaults,
  profile: NewSessionDefaultProfileKey,
  workspace: NewSessionDefaultWorkspace,
  projectDevice?: NewSessionDeviceOption | null,
): NewSessionDefaults {
  const device = workspace.kind === 'project' && projectDevice
    ? {
        kind: 'device' as const,
        deviceId: projectDevice.deviceId,
        name: projectDevice.name.trim() || projectDevice.deviceId,
      }
    : defaults[profile].device;
  return {
    ...defaults,
    [profile]: { device, workspace },
  };
}

export function withNewSessionDefaultProject(
  defaults: NewSessionDefaults,
  profile: NewSessionDefaultProfileKey,
  device: NewSessionDeviceOption,
  workingDir: string,
): NewSessionDefaults {
  return withNewSessionDefaultWorkspace(
    defaults,
    profile,
    { kind: 'project', deviceId: device.deviceId, workingDir },
    device,
  );
}

export function newSessionDefaultProjectName(workingDir: string): string {
  const trimmed = workingDir.replace(/[\\/]+$/, '');
  const parts = trimmed.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || workingDir;
}
