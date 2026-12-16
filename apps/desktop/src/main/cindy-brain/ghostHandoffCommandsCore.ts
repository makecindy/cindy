import { lstatSync } from 'node:fs';
import path from 'node:path';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { GHOST_HANDOFF_REF_RE } from '../../shared/ghost.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { handoffDirectory, type createHandoffFolderReceipts } from './handoffFolder.js';
import type { GhostHandoffStore } from './handoffStore.js';

export interface HandoffAccess {
  assertCurrent(): void;
  assertWritable?: () => void;
}

export function captureHandoffDirectory(root: string, key: string, access: HandoffAccess): HandoffAccess {
  access.assertCurrent();
  const identity = handoffDirectory(root, key)?.identity;
  const assertCurrent = () => {
    access.assertCurrent();
    const directory = path.join(root, key);
    if ((!identity && lstatSync(directory, { throwIfNoEntry: false })) ||
        identity !== handoffDirectory(root, key)?.identity)
      throwIpcError('PRECONDITION_FAILED', 'Handoff directory changed');
  };
  assertCurrent();
  return { assertCurrent, assertWritable: access.assertWritable && (() => {
    assertCurrent();
    access.assertWritable!();
    const staging = lstatSync(path.join(root, key, '.tmp'), { throwIfNoEntry: false });
    if (staging && !staging.isDirectory()) throwIpcError('PRECONDITION_FAILED', 'Invalid handoff staging directory');
  }) };
}

export function createGhostHandoffCommands(ports: {
  store: GhostHandoffStore;
  key(id: string): string;
  folders: ReturnType<typeof createHandoffFolderReceipts>;
}) {
  function capture(id: unknown, access: HandoffAccess) {
    access.assertCurrent();
    if (!isGhostInstanceId(id)) throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    const key = ports.key(id);
    const root = ports.store.currentRoot();
    const scope = captureHandoffDirectory(root, key, access);
    return { id, key, root, scope };
  }
  return {
    async list(document: object, id: unknown, source: unknown, access: HandoffAccess) {
      const request = capture(id, access);
      if (typeof source === 'string') return ports.folders.revoke(document, source);
      const result = source === true
        ? await ports.folders.list(document, request.id, () => request.key, request.scope)
        : await ports.store.list(request.key, request.root, request.scope);
      request.scope.assertCurrent();
      return result;
    },
    async delete(id: unknown, ref: unknown, access: HandoffAccess) {
      const { key, root, scope } = capture(id, access);
      if (!scope.assertWritable) throwIpcError('PERMISSION_DENIED', 'Handoff deletion requires write admission');
      if (typeof ref !== 'string' || !GHOST_HANDOFF_REF_RE.test(ref)) throwIpcError('INVALID_PARAMS', 'Invalid file reference');
      const release = ports.store.hold(key);
      if (!release) throwIpcError('PRECONDITION_FAILED', 'Plugin source is changing');
      try {
        scope.assertWritable();
        const existed = await ports.store.delete(key, ref, root, scope.assertWritable);
        scope.assertCurrent();
        return { existed };
      } finally { release(); }
    },
  };
}
