import type { CompanionCloudActor, CompanionCloudHomeDevice, CompanionCloudSnapshot, CompanionCindyCopy, CompanionRestoreReport,
  CompanionCloudActionResult, CompanionDeleteOptions, CompanionProfileRepairRequest, CompanionProfileRepairResult,
  CompanionSwitchOptions, CompanionTakeOverOptions, CompanionHomeChoices, CompanionTransferTarget, CompanionTranscriptMessage, CompanionTranscriptPage } from '../../../desktop/src/shared/companionCloud.js';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { BotGroupAttachment } from '../../../desktop/src/shared/botGroupChat.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { WorkRequestDeferred } from '../../../desktop/src/main/maker-ipc/chatWorkPolling.js';
import { ServerApiError } from '../../../desktop/src/main/serverApiClient.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import type { CompanionReadAdmission, CompanionReadAuthority, HostCompanionReadSource } from '../agent/companion-runtime.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

type Active = HostCompanionReadSource;

export interface CompanionCloudReadDeps {
  runtime(): Active | null;
  readAuthority(): CompanionReadAuthority | undefined;
  assertWritable(): void;
  captureWriteReplyScope(): () => boolean;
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
      ownerCurrent(includeDb = true) {
        const now = deps.readOwner();
        return now !== null && matchesHostIpcOwnerStamp(owner, now) && (!includeDb || readDb() === db);
      },
    };
  }

  return {
    captureReplyScope(read: boolean) {
      const capability = () => deps.readAuthority()?.capabilityRevision;
      return read ? captureReplyIdentity(readDb, deps.readAuthority, capability) : deps.captureWriteReplyScope();
    },
    async write<T extends CompanionCloudActionResult | CompanionProfileRepairResult | void>(
      ctx: HostIpcHandlerContext, run: Parameters<NonNullable<Active['runCloudAction']>>[3], readDraft = false,
    ): Promise<T> {
      const scope = capture();
      let rejection: { error: unknown } | undefined;
      const assertWritable = () => {
        try {
          ctx.signal.throwIfAborted();
          if (!scope.ownerCurrent() || !matchesHostIpcOwnerStamp(scope.owner, ctx.owner)) throw new HostIpcOwnerScopeChangedError();
          deps.assertWritable();
          if (deps.holdGeneration() !== scope.hold)
            throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed; retry the companion action');
        } catch (error) {
          rejection = { error };
          throw error;
        }
      };
      assertWritable();
      const runtime = deps.runtime();
      if (!scope.db || scope.db.userId !== ctx.owner.dataOwnerId || !runtime?.runCloudAction) {
        throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      }
      if (readDraft) ctx.registerReplyCheck?.(() => scope.ownerCurrent());
      const value = await runtime.runCloudAction(assertWritable, ctx.signal, check => {
        ctx.registerReplyCheck?.(() => {
          try { check(); return true; } catch { return false; }
        });
      }, run) as T;
      if (!scope.ownerCurrent(false)) throw new HostIpcOwnerScopeChangedError();
      if (rejection && value && !value.ok && value.code !== 'REMOTE_RESULT_UNKNOWN') throw rejection.error;
      return value;
    },
    async read<T>(ctx: HostIpcHandlerContext, read: (runtime: Active, access: CompanionReadAdmission) => Promise<T>, botId?: string) {
      const scope = capture();
      const assertCurrent = () => {
        ctx.signal.throwIfAborted();
        if (!scope.ownerCurrent() || !matchesHostIpcOwnerStamp(scope.owner, ctx.owner)) throw new HostIpcOwnerScopeChangedError();
      };
      assertCurrent();
      const readIdentity = () => {
        const authority = deps.readAuthority();
        return botId === undefined ? authority?.revision : authority?.actors.get(botId);
      };
      const authorizationCurrent = captureReplyIdentity(deps.readAuthority, () => deps.readAuthority()?.capabilityRevision, readIdentity);
      ctx.registerReplyCheck?.(authorizationCurrent);
      const runtime = deps.runtime();
      if (!scope.db || scope.db.userId !== scope.owner?.dataOwnerId || !runtime) {
        deps.assertWritable();
        throwIpcError('PRECONDITION_FAILED', 'Cloud companions are not ready');
      }
      const assertAuthorized = () => {
        assertCurrent();
        if (!authorizationCurrent()) throw new HostIpcOwnerScopeChangedError();
      };
      const assertWritable = () => {
        assertAuthorized();
        deps.assertWritable();
        if (deps.holdGeneration() !== scope.hold)
          throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed; retry the companion read');
      };
      try {
        return await read(runtime, { signal: ctx.signal, assertCurrent: assertAuthorized, assertWritable, registerReplyCheck: ctx.registerReplyCheck, onReplyFinished: ctx.onReplyFinished });
      } catch (error) {
        assertCurrent();
        const status = (error as { status?: unknown } | null)?.status;
        if (status === 403 || status === 404 || (error instanceof Error && error.message === 'COMPANION_NOT_FOUND')) {
          throwIpcError('PERMISSION_DENIED', 'Cloud companion is not available');
        }
        if (typeof status !== 'number' && !(error instanceof ServerApiError) && !(error instanceof WorkRequestDeferred)) deps.assertWritable();
        throwIpcError('PRECONDITION_FAILED', 'Cloud companion data is not available');
      } finally {
        assertCurrent();
      }
    },
  };
}

export type CompanionCloudReadPort = ReturnType<typeof createHostCompanionCloudReadPort>;

const ACTION_FIELDS = {
  ok: 'required', code: 'optional', homeDeviceId: 'optional', oversizedSkill: 'optional', handOverFailure: 'optional',
  conflictingBotId: 'optional', conflictingDeviceId: 'optional', profileFailure: 'optional', profileRepairError: 'optional',
} as const;

const ACTION_OBJECTS = {
  result: ACTION_FIELDS,
  'result.oversizedSkill': { slug: 'required', bodyBytes: 'required' },
  'result.profileFailure': { field: 'required', maxLength: 'required' },
} as const;

const STATE_FIELDS = {
  result: { enabled: 'required', selfDeviceId: 'required', humanActorId: 'required', actors: 'required',
    demotedBotIds: 'required' } satisfies ResultFields<Omit<CompanionCloudSnapshot, 'localOnly'>>,
  'result.actors[]': { id: 'required', externalId: 'required', name: 'required', avatar: 'required',
    homeDeviceId: 'required', homeDevice: 'optional', arrivalNotices: 'optional',
    profileFailure: 'optional', needsModelSetup: 'optional' } satisfies ResultFields<Omit<CompanionCloudActor, 'localPrunedBefore' | 'restoreReport'>>,
  'result.actors[].homeDevice': { deviceId: 'required', name: 'required', online: 'required',
    remoteControlEnabled: 'optional', isSelf: 'required' } satisfies ResultFields<CompanionCloudHomeDevice>,
} as const;

export const COMPANION_CLOUD_RESULT_FIELDS = {
  'maker:companion-cloud:repair-profile': {
    ...ACTION_OBJECTS,
    result: { ...ACTION_FIELDS, draft: 'optional' },
    'result.draft': { token: 'required', fields: 'required' },
    'result.draft.fields[]': { field: 'required', maxLength: 'required', source: 'required' },
  },
  'maker:companion-cloud:delete': ACTION_OBJECTS,
  'maker:companion-cloud:switch-home': ACTION_OBJECTS,
  'maker:companion-cloud:take-over': ACTION_OBJECTS,
  'maker:companion-cloud:state': STATE_FIELDS,
  'maker:companion-cloud:resume-local': ACTION_OBJECTS,
  'maker:companion-cloud:migration-state': {
    ...STATE_FIELDS,
    'result.actors[]': { ...STATE_FIELDS['result.actors[]'], restoreReport: 'optional' } satisfies ResultFields<Omit<CompanionCloudActor, 'localPrunedBefore'>>,
    'result.actors[].restoreReport': {
      completedAt: 'required', profile: 'required', memories: 'required', restoredMemories: 'required',
      skills: 'required', restoredSkills: 'required', inserted: 'required', hasMoreOlder: 'required',
      missingAttachments: 'required', missingModelAtArrival: 'optional', incomplete: 'required',
    } satisfies ResultFields<CompanionRestoreReport>,
  },
  'maker:companion-cloud:home-choices': {
    result: { homeDeviceId: 'required', homeName: 'optional', mode: 'required', reason: 'optional',
      targets: 'required', thisComputer: 'optional' } satisfies ResultFields<CompanionHomeChoices>,
    'result.targets[]': { deviceId: 'required', name: 'required', online: 'required', isSelf: 'optional',
      outdated: 'optional', projectAutomationNotice: 'optional' } satisfies ResultFields<CompanionTransferTarget>,
  },
  'maker:companion-cloud:profile-snapshot': {
    result: { ok: 'required', code: 'optional', snapshot: 'optional' },
    'result.snapshot': {
      name: 'required', description: 'required', identitySource: 'required', userContextSource: 'required',
      avatar: 'optional', avatarImageBase64: 'optional', skills: 'required', capabilities: 'required',
    },
    'result.snapshot.skills[]': {
      slug: 'required', name: 'required', description: 'required', body: 'required', enabled: 'required',
    },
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
    'maker:companion-cloud:delete': ([id, options], ctx) => reads().write(ctx,
      active => active.deleteCompanion(id as string, options as CompanionDeleteOptions | undefined)),
    'maker:companion-cloud:dismiss-notices': ([id], ctx) => reads().write(ctx, active => active.dismissArrivalNotices(id as string)),
    'maker:companion-cloud:repair-profile': ([id, action], ctx) => reads().write(ctx,
      active => active.repairProfile(id as string, action as CompanionProfileRepairRequest),
      (action as CompanionProfileRepairRequest).action === 'read'),
    'maker:companion-cloud:switch-home': ([id, target, options], ctx) => reads().write(ctx,
      active => active.switchHome(id as string, target as string, options as CompanionSwitchOptions | undefined)),
    'maker:companion-cloud:take-over': ([id, options], ctx) => reads().write(ctx,
      active => active.takeOver(id as string, options as CompanionTakeOverOptions | undefined)),
    'maker:companion-cloud:migration-state': (_args, ctx) => reads().read(ctx, active => active.readCloudState(true)),
    'maker:companion-cloud:resume-local': ([id, target, actor], ctx) => reads().write(ctx,
      active => active.resumeLocalRestore(id as string, target as string, actor as string)),
    'maker:companion-cloud:state': (_args, ctx) => reads().read(ctx, active => active.readCloudState()),
    'maker:companion-cloud:home-choices': ([id], ctx) => reads().read(ctx,
      (active, access) => active.readCloud(access, runtime => runtime.homeChoices(id as string)), id as string),
    'maker:companion-cloud:profile-snapshot': ([id], ctx) => reads().read(ctx,
      (active, access) => active.readCloud(access, runtime => runtime.profileConfigSnapshot(id as string)), id as string),
    'maker:companion-cloud:cindy-copies': (_args, ctx) => reads().read(ctx,
      (active, access) => active.readCloud(access, runtime => runtime.cindyCopies())),
    'maker:companion-cloud:transcript': ([id, cursor], ctx) => {
      if (cursor != null && (typeof cursor !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cursor))) {
        throwIpcError('INVALID_PARAMS', 'Invalid cursor');
      }
      return reads().read(ctx, (active, access) => active.readCloud(access,
        (runtime, write) => runtime.transcript(id as string, typeof cursor === 'string' ? cursor : undefined, write)), id as string);
    },
    'maker:companion-cloud:attachment': ([id, mediaId], ctx) => {
      if (typeof mediaId !== 'string' || !/^[0-9a-f-]{1,64}$/i.test(mediaId)) {
        throwIpcError('INVALID_PARAMS', 'Invalid media id');
      }
      return reads().read(ctx, (active, access) => active.readCloud(access, async (runtime, write) => {
        const { name, category, mimeType, size, url, path } = await runtime.attachment(id as string, mediaId, write);
        return { id: mediaId, name, category, mimeType, size, url, path };
      }), id as string);
    },
  };
}
