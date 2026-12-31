import type { BatchPermissionExpectation } from '../../shared/batchPermission.js';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { batchPermissionCheck } from '../localDb/batchPermissionCore.js';
import { getCurrentDbClientSnapshot } from '../localDb/client/current.js';
import { readModelGroupSessionBinding } from '../model-groups/sessionBindings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { hasSendToSessionLock, withSendToSessionLock } from './sendToSessionLock.js';
import { isSessionPermissionMode } from './sessionPermissionModes.js';

interface BatchPermissionPorts {
  owner: () => DataOwnerPushStamp;
  busy: (id: string) => boolean;
  leased?: (id: string) => Promise<boolean>;
  runtimeGeneration: (id: string) => number;
  operation: 'model' | 'permission';
}

function isExpectation(value: unknown): value is BatchPermissionExpectation {
  if (!isDataOwnerPushStamp(value) || !value.dataOwnerId) return false;
  const config = value as Partial<BatchPermissionExpectation>;
  return (config.agentKind === 'cc' || config.agentKind === 'codex' || config.agentKind === 'pi')
    && typeof config.model === 'string' && typeof config.effort === 'string'
    && (typeof config.providerId === 'string' || config.providerId === null)
    && (typeof config.fastMode === 'boolean' || config.fastMode === 'ultrafast')
    && typeof config.permissionMode === 'string' && isSessionPermissionMode(config.permissionMode)
    && (config.activeTurnStartedAt === null || Number.isSafeInteger(config.activeTurnStartedAt))
    && Number.isSafeInteger(config.runtimeGeneration);
}

export function parseBatchPermissionExpectation(value: unknown): BatchPermissionExpectation {
  if (!isExpectation(value)) throwIpcError('INVALID_PARAMS', 'Invalid batch session expectation');
  return value;
}

export function parseBatchPermissionRequest(sessionId: unknown, request: unknown) {
  if (typeof sessionId !== 'string' || !sessionId || !request || typeof request !== 'object' ||
      !('mode' in request) || typeof request.mode !== 'string' || !isSessionPermissionMode(request.mode) ||
      !('expected' in request)) {
    throwIpcError('INVALID_PARAMS', 'Invalid local batch permission request');
  }
  return { id: sessionId, mode: request.mode, expected: parseBatchPermissionExpectation(request.expected) };
}

export function batchPermissionGuard(id: string, expected: BatchPermissionExpectation, ports: BatchPermissionPorts) {
  const snapshot = getCurrentDbClientSnapshot();
  const assertIdle = () => {
    const owner = ports.owner();
    if (!snapshot || snapshot !== getCurrentDbClientSnapshot() || snapshot.userId !== expected.dataOwnerId ||
        owner.dataOwnerId !== expected.dataOwnerId || owner.ownerGeneration !== expected.ownerGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'Task owner changed');
    }
    if (ports.busy(id)) throwIpcError('SESSION_RUNNING', 'Task is busy');
  };
  const assertCurrent = async () => {
    assertIdle();
    if (await ports.leased?.(id)) throwIpcError('SESSION_RUNNING', 'Task has an active turn');
    const { sql, params } = batchPermissionCheck(id, expected);
    if (!snapshot?.client || !await snapshot.client.queryOne(sql, params)) {
      throwIpcError('PRECONDITION_FAILED', 'Task changed before batch update');
    }
    if (ports.runtimeGeneration(id) !== expected.runtimeGeneration) {
      throwIpcError('PRECONDITION_FAILED', 'Task runtime changed before batch update');
    }
    assertIdle();
    if (ports.operation === 'model' && readModelGroupSessionBinding(id, { repair: false })) {
      throwIpcError('PRECONDITION_FAILED', 'Task model group binding changed before batch update');
    }
  };
  return {
    expected,
    assertIdle,
    assertCurrent,
    run<T>(commit: () => Promise<T>): Promise<T> {
      if (hasSendToSessionLock(id)) throwIpcError('SESSION_RUNNING', 'Task is busy');
      return withSendToSessionLock(id, async () => {
        await assertCurrent();
        return commit();
      });
    },
  };
}

export type BatchPermissionGuard = ReturnType<typeof batchPermissionGuard>;
