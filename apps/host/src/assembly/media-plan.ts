import { createHash } from 'node:crypto';
import path from 'node:path';
import { assertTaskAcceptsInput } from '../../../desktop/src/main/task-migration/moveFence.js';
import { assertCindyMakeSessionAvailable } from '../../../desktop/src/main/cindy-make/featureGate.js';
import { claudeConfigDirectory } from '@cindy/maker-core/claude-cli-login-status';
import { readBoundClaudeConfigDir } from '../../../desktop/src/main/subscription-accounts/store.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { CACHEABLE_IMAGE_EXTS, mimeTypeForExt, REMOTE_IMAGE_MAX_BYTES } from '../../../desktop/src/main/lightboxMediaActions.js';
import { readToLength } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { getBlobInfo } from '../../../desktop/src/main/cindy-media/ledger.js';
import { readSessionImageTransfer, type SessionImageTransfer } from '../../../desktop/src/main/cindy-media/sessionImageTransferCore.js';
import { hostBlobStore, hostChatAttachments } from '../media-store.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import { writePendingPlan, type PlanEdit, type PlanAuthority } from '../agent/plan-file.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';
import { captureReplyIdentity } from './reply-scope.js';

interface MediaPlanSources {
  recover(sessionId: string, imageId: string, check: () => void): Promise<void>;
  control(sessionId: string, options: undefined): Promise<{ inputAbortSignal?: AbortSignal }>;
  readSession(sessionId: string): Promise<{ agentDeviceId?: string | null; remoteHostId?: string | null; sdkSessionId?: string | null;
    workingDir?: string | null; source?: string | null } | null>;
  pending: PlanAuthority['pending'];
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly mediaPlan: MediaPlanSources; }
}

export const mediaPlanAssembly = {
  ports: { mediaPlan: 'lazy' },
  family: 'media-plan',
  resultFields: {
    'media:cache-for-session': { result: { name: 'required', ext: 'required', url: 'required', size: 'required', mimeType: 'required' } },
    'maker:write-plan-file': { result: { success: 'required', error: 'optional' } },
  },
  replyChannels: ['maker:images:retry', 'media:cache-for-session', 'maker:write-plan-file'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind(ctx) {
    function admit(request: HostIpcHandlerContext) {
      const snapshot = getCurrentDbClientSnapshot();
      if (!snapshot || snapshot.userId !== request.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Session owner changed');
      const checkWrite = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      const check = () => {
        checkWrite();
        if (snapshot !== getCurrentDbClientSnapshot()) throwIpcError('OWNER_CHANGED', 'Session owner changed');
      };
      check();
      return { check, db: snapshot.client.drizzle };
    }
    return {
      'maker:images:retry': async ([id, image], request) => {
        const sessionId = id as string;
        if (typeof image !== 'string' || !/^[a-f0-9]{64}$/.test(image)) throwIpcError('INVALID_PARAMS', 'Invalid image id');
        const { check } = admit(request);
        const session = await ctx.mediaPlan.readSession(sessionId);
        assertTaskAcceptsInput(sessionId);
        assertCindyMakeSessionAvailable(session?.source);
        if (!session || session.source === 'review' || session.source === 'plugin-page') throwIpcError('PERMISSION_DENIED', 'Task unavailable');
        check();
        const boundary = await ctx.mediaPlan.control(sessionId, undefined);
        check();
        const checkRetry = () => {
          check();
          boundary.inputAbortSignal?.throwIfAborted();
        };
        checkRetry();
        try { await ctx.mediaPlan.recover(sessionId, image, checkRetry); }
        catch { checkRetry(); throwIpcError('INTERNAL', 'Image delivery is unavailable'); }
      },
      'maker:write-plan-file': async ([input], request) => {
        const { check } = admit(request);
        return writePendingPlan(input as PlanEdit, {
          pending: ctx.mediaPlan.pending,
          async roots(id) {
            const row = await ctx.mediaPlan.readSession(id);
            if (!row || row.agentDeviceId || row.remoteHostId) return [];
            const bound = row.sdkSessionId ? readBoundClaudeConfigDir(row.sdkSessionId) : undefined;
            return [path.join(claudeConfigDirectory(bound || process.env.CLAUDE_CONFIG_DIR), 'plans'), ...(row.workingDir ? [row.workingDir] : [])];
          },
        }, check);
      },
      'media:cache-for-session': async ([value], request) => {
        const input = value as SessionImageTransfer | { sessionId: string; url: string };
        const { db, check } = admit(request);
        let bytes: Buffer, name: string, mimeType: string, ext: string;
        if ('url' in input) {
          const ref = hostBlobStore.parseBlobUrl(input.url);
          if (!ref || !CACHEABLE_IMAGE_EXTS.has(ref.ext)) throwIpcError('INVALID_PARAMS', 'Invalid managed image');
          const info = await getBlobInfo(ref.hash, db);
          check();
          if (!info || info.ext !== ref.ext) throwIpcError('NOT_FOUND', 'Image unavailable');
          const opened = await hostBlobStore.openBlobFile(input.url);
          try {
            if (opened.totalSize > REMOTE_IMAGE_MAX_BYTES) throwIpcError('INVALID_PARAMS', 'Image too large');
            bytes = await readToLength(opened.file, opened.totalSize);
            if (bytes.length !== opened.totalSize || createHash('sha256').update(bytes).digest('hex') !== ref.hash) throwIpcError('PRECONDITION_FAILED', 'Image changed');
          } finally { await opened.file.close(); }
          ext = ref.ext;
          name = ref.hash + ext;
          mimeType = opened.mimeType;
        } else {
          bytes = await readSessionImageTransfer(ctx.profileDir, input);
          name = input.name;
          mimeType = input.mimeType;
          ext = input.ext;
          if (mimeTypeForExt(ext) !== mimeType) throwIpcError('INVALID_PARAMS', 'Image extension does not match its type');
        }
        check();
        const draft = { buffer: bytes, mimeType, sessionId: input.sessionId, lifecycle: 'draft' as const, assertStillValid: check };
        const cached = await hostChatAttachments.ingestChatImageBuffer(draft, db);
        return { url: cached.url, name, ext, mimeType, size: bytes.byteLength };
      },
    };
  },
} satisfies HostFamilyAssembly;
