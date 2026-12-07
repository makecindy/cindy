import type { CompanionCloudActor, CompanionCloudHomeDevice, CompanionCloudSnapshot, CompanionCindyCopy,
  CompanionHomeChoices, CompanionTransferTarget, CompanionTranscriptMessage, CompanionTranscriptPage } from '../../../desktop/src/shared/companionCloud.js';
import type { BotGroupAttachment } from '../../../desktop/src/shared/botGroupChat.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import type { HostCompanionReadSource } from '../agent/companion-runtime.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type Active = HostCompanionReadSource;

export interface CompanionCloudReadDeps {
  runtime(): Active | null;
  assertWritable(): void;
  holdGeneration(): number;
  readDb?(): ReturnType<typeof getCurrentDbClientSnapshot>;
  readOwner(): HostIpcHandlerContext['owner'] | null;
}

export function createHostCompanionCloudReadPort(deps: CompanionCloudReadDeps) {
  const readDb = deps.readDb ?? getCurrentDbClientSnapshot;
  function capture() {
    const owner = deps.readOwner();
    const db = readDb();
    const hold = deps.holdGeneration();
    return {
      owner, db, hold,
      ownerCurrent() {
        const now = deps.readOwner();
        return owner !== null && now !== null && owner.dataOwnerId === now.dataOwnerId
          && owner.ownerGeneration === now.ownerGeneration && readDb() === db;
      },
    };
  }

  return {
    captureReplyScope() {
      const scope = capture();
      return () => scope.ownerCurrent() && deps.holdGeneration() === scope.hold;
    },
    async read<T>(ctx: HostIpcHandlerContext, read: (runtime: Active, access: {
      signal: AbortSignal; assertCurrent(): void; assertWritable(): void;
    }) => Promise<T>) {
      const scope = capture();
      const assertCurrent = () => {
        ctx.signal.throwIfAborted();
        if (!scope.ownerCurrent() || !scope.owner || scope.owner.dataOwnerId !== ctx.owner.dataOwnerId
          || scope.owner.ownerGeneration !== ctx.owner.ownerGeneration) throw new HostIpcOwnerScopeChangedError();
        if (deps.holdGeneration() !== scope.hold) {
          deps.assertWritable();
          throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed; retry the companion read');
        }
      };
      assertCurrent();
      const runtime = deps.runtime();
      if (!scope.db || scope.db.userId !== scope.owner?.dataOwnerId || !runtime) {
        deps.assertWritable();
        throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      }
      const assertWritable = () => { assertCurrent(); deps.assertWritable(); };
      try {
        return await read(runtime, { signal: ctx.signal, assertCurrent, assertWritable });
      } catch (error) {
        assertCurrent();
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 403 || status === 404 || (error instanceof Error && error.message === 'COMPANION_NOT_FOUND')) {
          throwIpcError('PERMISSION_DENIED', 'Cloud companion is not available');
        }
        deps.assertWritable();
        throwIpcError('PRECONDITION_FAILED', 'Cloud companion data is not available');
      } finally {
        assertCurrent();
      }
    },
  };
}

export type CompanionCloudReadPort = ReturnType<typeof createHostCompanionCloudReadPort>;

export const COMPANION_CLOUD_RESULT_FIELDS = {
  'maker:companion-cloud:state': {
    result: { enabled: 'required', selfDeviceId: 'required', humanActorId: 'required', actors: 'required',
      demotedBotIds: 'required' } satisfies ResultFields<CompanionCloudSnapshot>,
    'result.actors[]': { id: 'required', externalId: 'required', name: 'required', avatar: 'required',
      homeDeviceId: 'required', homeDevice: 'optional', arrivalNotices: 'optional',
      profileFailure: 'optional', needsModelSetup: 'optional' } satisfies ResultFields<CompanionCloudActor>,
    'result.actors[].homeDevice': { deviceId: 'required', name: 'required', online: 'required',
      remoteControlEnabled: 'optional', isSelf: 'required' } satisfies ResultFields<CompanionCloudHomeDevice>,
  },
  'maker:companion-cloud:home-choices': {
    result: { homeDeviceId: 'required', homeName: 'optional', mode: 'required', reason: 'optional',
      targets: 'required', thisComputer: 'optional' } satisfies ResultFields<CompanionHomeChoices>,
    'result.targets[]': { deviceId: 'required', name: 'required', online: 'required', isSelf: 'optional',
      outdated: 'optional', projectAutomationNotice: 'optional' } satisfies ResultFields<CompanionTransferTarget>,
  },
  'maker:companion-cloud:cindy-copies': {
    'result[]': { botId: 'required', name: 'required', homeDeviceId: 'required' } satisfies ResultFields<CompanionCindyCopy>,
  },
  'maker:companion-cloud:transcript': {
    result: { messages: 'required', nextBefore: 'optional' } satisfies ResultFields<CompanionTranscriptPage>,
    'result.messages[]': { id: 'required', seq: 'required', role: 'required', text: 'required', createdAt: 'required',
      attachments: 'optional' } satisfies ResultFields<CompanionTranscriptMessage>,
    'result.messages[].attachments[]': { mediaId: 'required', name: 'required' },
  },
  'maker:companion-cloud:attachment': {
    result: { id: 'required', name: 'required', mimeType: 'required', category: 'required', size: 'required',
      url: 'required', path: 'required' } satisfies ResultFields<Pick<BotGroupAttachment, 'id' | 'name' | 'mimeType' | 'category' | 'size' | 'url' | 'path'>>,
  },
} satisfies HostIpcResultFields;

export function companionCloudBindings(getReads: () => CompanionCloudReadPort | undefined): Record<string, HostIpcBinding> {
  const reads = () => getReads() ?? throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
  return {
    'maker:companion-cloud:state': (_args, ctx) => reads().read(ctx, active => active.readCloudState()),
    'maker:companion-cloud:home-choices': ([id], ctx) => reads().read(ctx,
      (active, access) => active.readCloud(access, runtime => runtime.homeChoices(id as string))),
    'maker:companion-cloud:cindy-copies': (_args, ctx) => reads().read(ctx,
      (active, access) => active.readCloud(access, runtime => runtime.cindyCopies())),
    'maker:companion-cloud:transcript': ([id, cursor], ctx) => {
      if (cursor != null && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor))) {
        throwIpcError('INVALID_PARAMS', 'Invalid cursor');
      }
      return reads().read(ctx, (active, access) => active.readCloud(access,
        (runtime, write) => runtime.transcript(id as string, typeof cursor === 'string' ? cursor : undefined, write)));
    },
    'maker:companion-cloud:attachment': ([id, mediaId], ctx) => {
      if (typeof mediaId !== 'string' || !/^[0-9a-f-]{1,64}$/i.test(mediaId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid media id');
      }
      return reads().read(ctx, (active, access) => active.readCloud(access, async (runtime, write) => {
        const { name, category, mimeType, size, url, path } = await runtime.attachment(id as string, mediaId, write);
        return { id: mediaId, name, category, mimeType, size, url, path };
      }));
    },
  };
}
