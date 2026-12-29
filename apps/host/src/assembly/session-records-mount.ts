import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { normalizeSnapshot } from '../../../desktop/src/main/github-issue/myIssuesQueryCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { captureMountedSessionWriter } from './sessions-mount.js';
import type { HostIpcHandlerContext, HostIpcBinding } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import { captureDomainAdmission } from './domain-admission.js';
import type { SessionRecordsServices } from './wiring/session-records.js';

export function sessionRecordsBindings(services: SessionRecordsServices): Record<string, HostIpcBinding> {
  function capture(call: HostIpcHandlerContext) {
    const { admission, profileDir, sessionControlAdmission, taskWriteAdmission } = services;
    if (call.caller !== 'local' || !call.callerDocument || !call.registerReplyCheck)
      throwIpcError('PERMISSION_DENIED', 'Native document required');
    const snapshot = getCurrentDbClientSnapshot();
    const owner = call.owner.dataOwnerId;
    if (!snapshot || !owner || snapshot.userId !== owner || !admission || sessionControlAdmission?.profile !== admission.profile)
      throwIpcError('PRECONDITION_FAILED', 'Original session writer unavailable');
    captureDomainAdmission(profileDir, admission);
    const writer = captureMountedSessionWriter(() => services.sessionControlAdmission, () => services.admission);
    const writable = captureHostTaskWriteAdmission(taskWriteAdmission, call);
    function deliver() {
      call.signal.throwIfAborted();
      call.assertCallerAuthorized?.();
      assertHostTaskOwner(taskWriteAdmission, call.owner);
      if (getCurrentDbClientSnapshot() !== snapshot || services.admission !== admission)
        throwIpcError('OWNER_CHANGED', 'Account database changed');
      writer.deliver();
    }
    deliver();
    call.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
    return { owner, deliver, write() { deliver(); writer.write(); writable(); } };
  }
  return {
    'maker:input:session-reference-capability': (_, call) => {
      capture(call);
      return { supported: true, version: 1 };
    },
    'maker:issues:snapshot-mine': async (_, call) => {
      const scope = capture(call);
      const profile = services.profileDir;
      const file = ownerScopedPath(profile, scope.owner, 'my-issues-snapshot.json');
      const root = await open(profile, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
      try {
        const { attestOpenFileWithinDirectory } = await import('../../../../packages/lizi-im/src/feishu/outbound.js');
        const parts = path.relative(profile, file).split(path.sep);
        const bytes = await readBoundedFileNoFollow(file, 1024 * 1024, {
          nonBlocking: true, rejectHardLinks: true, verifyContentStability: true,
          attestOpenFile: fd => attestOpenFileWithinDirectory(fd, root.fd, parts),
        });
        return bytes ? normalizeSnapshot(JSON.parse(bytes.toString('utf8'))?.snapshot) : null;
      } catch {
        return null;
      } finally {
        await root.close();
        scope.deliver();
      }
    },
    'maker:input:set-expanded': ([id, expanded, opts], call) => {
      const scope = capture(call);
      scope.write();
      return services.inputQueue.setExpandedLocal(id, expanded, opts, scope.write);
    },
  };
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionRecordOperations?: ReturnType<typeof sessionRecordsBindings> }
}

export const sessionRecordsMount = {
  family: 'session-records-mount',
  ports: { sessionRecordOperations: 'lazy' },
  resultFields: {
    'maker:input:session-reference-capability': { result: { supported: 'required', version: 'required' } },
    'maker:issues:snapshot-mine': { result: { cachedAt: 'required', githubEnhancement: 'required', items: 'required' },
      'result.githubEnhancement': { login: 'required', source: 'required' },
      'result.items[]': { number: 'required', url: 'required', title: 'required', type: 'required', state: 'required',
        createdAt: 'required', updatedAt: 'required', commentCount: 'required', sources: 'required' } },
  },
  bind(ctx) {
    const bindings: Record<string, HostIpcBinding> = {};
    for (const { channel } of HOST_IPC_FAMILIES['session-records-mount']) {
      bindings[channel] = (args, caller) => {
        const handle = ctx.sessionRecordOperations?.[channel];
        if (!handle) throwIpcError('PRECONDITION_FAILED', 'Session records unavailable');
        return handle(args, caller);
      };
    }
    return bindings;
  },
} satisfies HostFamilyAssembly;
