import path from 'node:path';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createHelpFeedbackDrafts } from '../../../desktop/src/main/maker-ipc/helpOperationsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { assertHostTaskOwner, captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { Wave4SessionToolsServices } from './wiring/wave4-session-tools.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly sessionToolMemory: Wave4SessionToolsServices['captureMakerMemory']; }
}

function captureSessionToolsRequest(ctx: HostAssemblyContext, request: HostIpcHandlerContext) {
  const lease: typeof ctx.admission & { assertDeliveryCurrent?(): void } = ctx.admission;
  const db = getCurrentDbClientSnapshot();
  const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
  const deliver = () => {
    request.signal.throwIfAborted();
    getHostDocumentLifetime(request);
    assertHostTaskOwner(ctx.localDbAdmission, request.owner);
    if (!db || db.userId !== request.owner.dataOwnerId || getCurrentDbClientSnapshot() !== db)
      throwIpcError('PRECONDITION_FAILED', 'Original account database unavailable');
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  deliver();
  request.registerReplyCheck?.(() => { deliver(); return true; });
  return { deliver, write() { deliver(); admit(); } };
}

export const wave4SessionToolsAssembly = {
  family: 'wave4-session-tools',
  ports: { sessionToolMemory: 'lazy' },
  resultFields: {
    'maker:help:feedback:create': { result: { id: 'required', createdAt: 'required', question: 'required',
      answer: 'required', title: 'required', body: 'required', locale: 'required' } },
    'maker:maker-memory:reset': { result: { removedCount: 'required' } },
  },
  bind(ctx) {
    const drafts = createHelpFeedbackDrafts({ file: () => path.join(ctx.profileDir, 'help-feedback-drafts.json') });
    return {
      'maker:help:feedback:create'([input], request) {
        const guard = captureSessionToolsRequest(ctx, request);
        return drafts.create(input, guard.write, guard.deliver);
      },
      async 'maker:maker-memory:reset'(_args, request) {
        const guard = captureSessionToolsRequest(ctx, request);
        guard.write();
        const memory = ctx.sessionToolMemory(ownerScopedUserDataPath(), operation => {
          if (operation !== 'reset') throwIpcError('PERMISSION_DENIED', 'Expected memory reset');
          guard.deliver();
        });
        if (!memory) throwIpcError('MAKER_MEMORY_NOT_READY', 'Memory manager unavailable');
        const result = await memory.resetAll();
        guard.deliver();
        return result;
      },
    };
  },
} satisfies HostFamilyAssembly;
