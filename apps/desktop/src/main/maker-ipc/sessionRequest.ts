import { expandLocalHomeWorkingDir } from '../device-link/remote-workdir-guard.js';
import { isSafeSessionPathSegment } from '../sessionIds.js';
import { isLibraryExtraDirSlot } from './extraDirsValidator.js';

import { acpHarnessKeyFromProviderId, type CreateSessionOptions, type EngineKind, type WorkspaceKind } from '@cindy/maker-core';

import { isSharedTaskPeer, parseProviderSharePeer } from '@cindy/device-link';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';

export interface MakerSessionCreateOpts extends CreateSessionOptions {
  deferRuntimeStart?: boolean;
  orcaRole?: 'lead' | 'worker' | null;
  codexHistoryHasProductPrompt?: boolean;
  userPrompt?: string;
  userPromptRevision?: string;
  makerMemoryEnabled?: boolean;
  extraDirs?: string[];
  writableDirs?: string[];
  remoteHostId?: string;
  agentDeviceId?: string;
  providerId?: string | null;
  modelGroup?: string;
  modelGroupStart?: string;
  [key: string]: unknown;
}

type StderrLogger = (agentKind: EngineKind, line: string) => void;

export interface ReadCreateSessionOptsDeps {
  allocateDialogueWorkspace?: (sessionId: string, nowMs: number) => string;
  createSessionId?: () => string;
  now?: () => number;
  homeDir?: string;
}

function readAgentKind(value: unknown): EngineKind {
  if (value === 'claude-code' || value === 'codex' || value === 'pi') return value;
  if (value === 'acp') return value;
  throwIpcError('INVALID_PARAMS', 'agentKind required');
}

function readVendorOptions(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function readExplicitWorkingDir(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function readWorkspaceKind(value: unknown): WorkspaceKind | undefined {
  if (value === undefined || value === null) return undefined;
  if (value === 'project' || value === 'dialogue') return value;
  throwIpcError('INVALID_PARAMS', `invalid workspaceKind: ${String(value)}`);
}

function readDialogueSessionId(value: unknown, createSessionId: (() => string) | undefined): string {
  if (value === undefined || value === null) {
    const id = createSessionId?.();
    if (!id) throwIpcError('INVALID_PARAMS', 'id generator required for dialogue workspace');
    return id;
  }
  if (typeof value !== 'string' || value.trim() === '') {
    throwIpcError('INVALID_PARAMS', 'id must be a non-empty string');
  }
  if (!isSafeSessionPathSegment(value)) {
    throwIpcError('INVALID_PARAMS', 'id must be a safe path segment (no separators or ..)');
  }
  return value;
}

export function readCreateSessionOpts(
  input: unknown,
  deps: ReadCreateSessionOptsDeps = {},
): MakerSessionCreateOpts {
  if (Array.isArray(input)) {
    throwIpcError('INVALID_PARAMS', 'createSession opts must be an object');
  }
  const body = requireObject(input, 'createSession opts');
  if (body.planMode !== undefined && typeof body.planMode !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'planMode must be a boolean');
  }
  if (Array.isArray(body.extraDirs) && body.extraDirs.some((dir) =>
    typeof dir === 'string' && isLibraryExtraDirSlot(dir.trim()))) {
    throwIpcError('INVALID_PARAMS', 'extraDirs must not contain Host-owned library slots');
  }
  const agentKind = readAgentKind(body.agentKind);
  const model = requireString(body.model, 'model');
  const workspaceKind = readWorkspaceKind(body.workspaceKind);
  const explicitWorkingDir = readExplicitWorkingDir(body.workingDir);
  const needsDialogueWorkspace =
    workspaceKind === 'dialogue' && !explicitWorkingDir && !!deps.allocateDialogueWorkspace;
  const id = needsDialogueWorkspace
    ? readDialogueSessionId(body.id, deps.createSessionId)
    : body.id;
  if (typeof id === 'string' && id.length > 0 && !isSafeSessionPathSegment(id)) {
    throwIpcError('INVALID_PARAMS', 'session id must be a safe path segment');
  }
  const hasRemoteHostId = typeof body.remoteHostId === 'string' && body.remoteHostId.trim() !== '';
  const workingDir = needsDialogueWorkspace
    ? deps.allocateDialogueWorkspace!(
        id as string,
        deps.now ? deps.now() : Date.now(),
      )
    : (() => {
        const raw = requireString(body.workingDir, 'workingDir');
        return hasRemoteHostId
          ? raw
          : expandLocalHomeWorkingDir(raw, { homeDir: deps.homeDir });
      })();
  if (body.agentDeviceId !== undefined && body.agentDeviceId !== null) {
    if (typeof body.agentDeviceId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(body.agentDeviceId)) {
      throwIpcError('INVALID_PARAMS', 'agentDeviceId must be a device id');
    }
    if (typeof body.remoteHostId === 'string' && body.remoteHostId.trim()) {
      throwIpcError('INVALID_PARAMS', 'agentDeviceId cannot be combined with remoteHostId');
    }
  }
  if (agentKind === 'acp') {
    if (!acpHarnessKeyFromProviderId(typeof body.providerId === 'string' ? body.providerId : null)) {
      throwIpcError('INVALID_PARAMS', 'a plugin engine task needs providerId acp-plugin:<plugin>:<harness>');
    }
    if (typeof body.remoteHostId === 'string' && body.remoteHostId.trim()) {
      throwIpcError('INVALID_PARAMS', 'plugin engine tasks do not run in SSH workspaces');
    }
    if (typeof body.agentDeviceId === 'string' && (isSharedTaskPeer(body.agentDeviceId) || parseProviderSharePeer(body.agentDeviceId))) {
      throwIpcError('INVALID_PARAMS', 'invalid plugin engine target device');
    }
  }
  const callerOpts: Record<string, unknown> = { ...body };
  delete callerOpts.modelGroupStart;
  delete callerOpts.hostStartupPreferences;
  delete callerOpts.isNewMakerTask;
  return {
    ...callerOpts,
    id,
    agentKind,
    workspaceKind,
    workingDir,
    model,
  } as MakerSessionCreateOpts;
}

export function withCreateSessionStderr(
  opts: MakerSessionCreateOpts,
  warnStderr: StderrLogger,
): MakerSessionCreateOpts {
  const vendorOptions = readVendorOptions(opts.vendorOptions);
  const existingHook = vendorOptions.onStderrLine;
  const onStderrLine =
    typeof existingHook === 'function'
      ? existingHook
      : (line: string) => {
          if (line.trim()) warnStderr(opts.agentKind, opts.agentKind === 'claude-code'
            ? `Received ${Buffer.byteLength(line, 'utf8')} bytes on stderr`
            : line);
        };
  return {
    ...opts,
    vendorOptions: { ...vendorOptions, onStderrLine },
  };
}

export function createSessionStderrOptions(log: { warn(message: string): void }) {
  return function buildCreateOptsWithStderr(o: MakerSessionCreateOpts) {
    return withCreateSessionStderr(o, (agentKind, line) =>
      log.warn(`[${agentKind}/stderr] ${line}`),
    );
  };
}

export function isSessionRunningError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (code === 'SESSION_RUNNING') return true;
  const message = (err as { message?: unknown }).message;
  return typeof message === 'string' && message.startsWith('SESSION_RUNNING:');
}
