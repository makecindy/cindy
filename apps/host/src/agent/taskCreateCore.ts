import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { createUserSession, type UserSessionCreatePorts } from '../../../desktop/src/main/localDb/ipc/createUserSession.js';
import { WritableDirectoryPickerGrantError } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { statWorkingDirectory } from '../../../desktop/src/main/workdir-probe-host/index.js';
import { hostPrimaryRepository, type HostWorktreeWritePorts, worktreeLifecycleIpcBindings } from '../ipc-bindings/worktree-lifecycle.js';
import { captureNewTaskDirectories, getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import { throwHostEngineUnavailable, type HostRuntimeSessionCreatePorts } from './create-runtime-session.js';
import { assertCreateRemoteTargetSupported, remoteTargetKindOf } from './remoteTargetCore.js';
import { captureHostWorktreeWrite } from './worktree-lifecycle.js';

export interface HostTaskCreateGuard {
  assertCurrent(): void;
  beforeInsert(): void;
  didInsert(): void;
  expectedWorkspaceKind?: 'project' | 'dialogue';
  window?: Pick<UserSessionCreatePorts, 'authorizeWritableDirs' | 'localPluginWorktrees' | 'onWorktreeCreateProgress'>;
}

export interface HostTaskCreatePorts extends Pick<HostRuntimeSessionCreatePorts, 'getAgentGraph' | 'isPiSelectionInvalid'>,
  Pick<UserSessionCreatePorts, 'userDataDir' | 'notifyPluginSessionCreated'> {
  hasStorage(): boolean;
  isOwnerReady(): boolean;
  publish(event: { type: 'session_changed'; action: 'create'; session: unknown; sessionId: string }): void;
}

const FIELDS = new Set(['id', 'title', 'workingDir', 'model', 'effort', 'permissionMode', 'fastMode', 'planModeEnabled', 'agentKind',
  'providerId', 'provisional', 'workspaceKind', 'projectDir', 'extraDirs', 'writableDirs', 'agentDeviceId']);

export function createHostTaskCreate(ports: HostTaskCreatePorts) {
  return async (input: Record<string, unknown>, guard?: HostTaskCreateGuard) => {
    guard?.assertCurrent();
    assertCreateRemoteTargetSupported(input);
    const graph = ports.getAgentGraph();
    if (graph && !remoteTargetKindOf(input) && graph.maker.listAvailableAgents?.().length === 0 && !graph.hasEngine?.('acp')
      && ports.hasStorage() && ports.isOwnerReady()) throwHostEngineUnavailable(ports.isPiSelectionInvalid());
    if (!graph || !ports.hasStorage()) throw new Error('agent runtime is not ready');
    if (Object.keys(input).some(key => !FIELDS.has(key) && !(key === 'localPluginWorktree' && guard?.window?.localPluginWorktrees)))
      throw new Error('unsupported session field');
    if (typeof input.workingDir === 'string' && input.workingDir.trim()) {
      if (!path.isAbsolute(input.workingDir) || !(await statWorkingDirectory(input.workingDir)).isDirectory()) {
        throw new Error('working directory must exist and be absolute');
      }
    } else if (input.workspaceKind !== 'dialogue') {
      throw new Error('choose a project directory or create a dialogue task');
    }
    guard?.assertCurrent();
    const row = await createUserSession({ ...input, agentKind: input.agentKind === 'claude-code' ? 'cc' : input.agentKind }, {
      senderId: 0, userDataDir: ports.userDataDir, assertCurrent: guard?.assertCurrent,
      expectedWorkspaceKind: guard?.expectedWorkspaceKind, assertBeforeInsert: guard?.beforeInsert, didInsert: guard?.didInsert,
      notifyPluginSessionCreated: ports.notifyPluginSessionCreated, ...guard?.window,
    });
    guard?.assertCurrent();
    if (input.provisional !== true) {
      ports.publish({ type: 'session_changed', action: 'create', session: row, sessionId: row.id });
    }
    return row;
  };
}

const CREATION_KEY = 'window-task-';
const creating = new Map<string, Promise<unknown>>();

export async function reclaimUnfinishedWindowTasks(writes: HostWorktreeWritePorts): Promise<void> {
  await Promise.allSettled(creating.values());
  const caller = { caller: 'local', owner: writes.readOwnerStamp(), signal: new AbortController().signal } as const;
  const discard = worktreeLifecycleIpcBindings({ writes })['worktree:discard-precreated'];
  for (const { sessionId, recoveryKey } of await writes.getLifecycle().listAll(caller.owner)) {
    if (!recoveryKey?.startsWith(CREATION_KEY) || creating.has(recoveryKey)) continue;
    await Promise.resolve(discard([{ sessionId, recoveryKey }], caller)).catch(() => undefined);
  }
}

export async function createHostWindowTask(ports: {
  writes: HostWorktreeWritePorts;
  createSession: HostRuntimeSessionCreatePorts['serverDeps']['createSession'];
}, raw: unknown, caller: HostIpcHandlerContext) {
  const document = caller.callerDocument;
  if (getDeviceLinkInvokeContext() || caller.caller !== 'local' || !document)
    throwIpcError('PERMISSION_DENIED', 'Native document required');
  const body = requireObject(raw);
  const id = requireString(body.id, 'id');
  const { writes } = ports;
  const signal = AbortSignal.any([caller.signal, getHostDocumentLifetime(caller)]);
  const scope = captureHostWorktreeWrite(writes, { owner: caller.owner });
  const assertRequest = () => { signal.throwIfAborted(); scope.assertWriteAllowed(); };
  assertRequest();
  const recoveryKey = CREATION_KEY + randomUUID();
  const running = ports.createSession(body, {
    assertCurrent: scope.assertWriteAllowed, beforeInsert: assertRequest, didInsert() {},
    window: {
      authorizeWritableDirs(dirs) {
        assertRequest();
        try {
          captureNewTaskDirectories(caller, id).assertDirectories(dirs);
        } catch {
          throw new WritableDirectoryPickerGrantError(dirs.every(dir => existsSync(dir))
            ? 'WRITABLE_DIRECTORY_AUTHORIZATION_REQUIRED' : 'WRITABLE_DIRECTORY_UNAVAILABLE',
          'Choose the writable directory again');
        }
      },
      localPluginWorktrees: {
        async create(request, assertCurrent, onProgress) {
          const lifecycle = writes.getLifecycle();
          if (await lifecycle.getForSession(id, caller.owner))
            throwIpcError('PRECONDITION_FAILED', 'The task already has a worktree');
          const baseRepo = await hostPrimaryRepository(writes, request, caller, async root => root);
          return lifecycle.createWorktree({ ...request, baseRepo, recoveryKey }, { awaitFullCheckout: true, refreshDefaultSource: true,
            deferDbSync: true, signal, assertCurrent, assertWriteAllowed: scope.assertWriteAllowed, ...(onProgress ? { onProgress } : {}) });
        },
        discard: (sessionId, managedPath, canRemove) => writes.getLifecycle().discardPrecreatedWorktree(sessionId, managedPath,
          { canRemove, ownerId: scope.ownerId, assertWriteAllowed: scope.assertWriteAllowed }),
      },
      onWorktreeCreateProgress: (sessionId, progress) => writes.publishProgress?.({ sessionId, progress, document }, caller.owner),
    },
  });
  creating.set(recoveryKey, running);
  try { return await running; } finally { creating.delete(recoveryKey); }
}
