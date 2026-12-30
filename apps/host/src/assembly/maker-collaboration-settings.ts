import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { readHostCollaborationSettings } from '../../../desktop/src/main/maker-host/collaborationSettingsCore.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const channel = 'maker:collaboration-settings:get';
const limits = { workerSoftLimit: 'required', workerHardLimit: 'required', workerIdleReleaseMinutes: 'required' } as const;

export const makerCollaborationSettingsFamily = {
  family: 'maker-collaboration-settings',
  resultFields: {
    [channel]: {
      result: { ...limits, botRotation: 'optional', remoteWorkerModel: 'optional', defaults: 'required', customizedKeys: 'required', isCustomized: 'required' },
      'result.botRotation': {
        softMessages: 'required', hardMessages: 'required', softBytes: 'required', hardBytes: 'required',
        idleMinutes: 'required', intervalMinutes: 'required', contextTokens: 'optional',
      },
      'result.remoteWorkerModel': { agent: 'required', model: 'required', providerId: 'optional', effort: 'optional' },
      'result.defaults': limits,
    },
  },
  bind: ctx => ({
    async [channel](_args, request) {
      request.signal.throwIfAborted();
      const db = getCurrentDbClientSnapshot();
      if (!db || db.userId !== request.owner.dataOwnerId) throwIpcError('OWNER_CHANGED', 'Active account changed');
      const current = captureReplyIdentity(getCurrentDbClientSnapshot);
      request.registerReplyCheck?.(current);
      const settings = await readHostCollaborationSettings(ctx.profileDir);
      request.signal.throwIfAborted();
      if (!current()) throwIpcError('OWNER_CHANGED', 'Active account changed');
      return settings;
    },
  }),
  replyChannels: [channel],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;
