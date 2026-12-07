import fs from 'node:fs';
import path from 'node:path';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { OverrideSettingsError } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import {
  BUDDY_WORKSPACE_SETTINGS_FILE, DIALOGUE_WORKSPACE_SETTINGS_FILE, PROJECTS_ROOT_SETTINGS_FILE,
  createProjectsRootStore, createWorkspaceDirectoryStore, resetWorkspaceDirectory,
} from '../../../desktop/src/main/ownerDirectorySettingsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import {
  OWNER_LOCATION_RESULT_FIELDS, ownerLocationIpcBindings, type OwnerLocationReadsDeps,
} from '../ipc-bindings/owner-location-reads.js';
import type { HostFamilyAssembly } from './context.js';

const channels = {
  'buddy-workspace:reset': { read: 'buddy-workspace:get', file: BUDDY_WORKSPACE_SETTINGS_FILE, kind: 'buddy' },
  'dialogue-workspace:reset': { read: 'dialogue-workspace:get', file: DIALOGUE_WORKSPACE_SETTINGS_FILE, kind: 'dialogue' },
  'projects-root:reset': { read: 'projects-root:get', file: PROJECTS_ROOT_SETTINGS_FILE, kind: null },
} as const;
const log = createLogger('owner-location-resets');

export type OwnerLocationResetPorts = HostTaskWriteAdmissionDeps & OwnerLocationReadsDeps['ownerLocations'];

export function captureOwnerLocationResetReplyScope(channel: string, holdGeneration: () => number) {
  if (!Object.hasOwn(channels, channel)) return undefined;
  const database = getCurrentDbClientSnapshot();
  const generation = holdGeneration();
  return () => database === getCurrentDbClientSnapshot() && generation === holdGeneration();
}

function assertUnredirected(root: string, ownerRoot: string, file: string) {
  const directoryExists = (directory: string) => {
    const entry = fs.lstatSync(directory, { throwIfNoEntry: false, bigint: true });
    if (!entry) return false;
    if (!entry.isDirectory() || fs.realpathSync.native(directory) !== directory) {
      throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
    }
    return true;
  };
  if (!directoryExists(root)) throwIpcError('PRECONDITION_FAILED', 'Account profile is unavailable');
  if (!directoryExists(path.dirname(ownerRoot)) || !directoryExists(ownerRoot)) return;
  for (const candidate of [file, file + '.lock']) {
    const entry = fs.lstatSync(candidate, { throwIfNoEntry: false, bigint: true });
    if (entry && (!entry.isFile() || entry.nlink !== 1n)) {
      throwIpcError('PERMISSION_DENIED', 'Directory settings are unavailable');
    }
  }
}

export const ownerLocationResetAssembly: HostFamilyAssembly = {
  family: 'owner-location-resets',
  resultFields: {
    'buddy-workspace:reset': OWNER_LOCATION_RESULT_FIELDS['buddy-workspace:get'],
    'dialogue-workspace:reset': OWNER_LOCATION_RESULT_FIELDS['dialogue-workspace:get'],
    'projects-root:reset': OWNER_LOCATION_RESULT_FIELDS['projects-root:get'],
  },
  bind(ctx) {
    return Object.fromEntries(Object.entries(channels).map(([channel, config]) => {
      const reset: HostIpcBinding = async (_args, call) => {
        const ports = ctx.ownerLocationResets?.();
        const database = getCurrentDbClientSnapshot();
        const ownerId = call.owner.dataOwnerId;
        if (!ports || !ownerId || !database || database.userId !== ownerId) {
          throwIpcError('PRECONDITION_FAILED', 'Account storage is not ready');
        }
        const assertAdmission = captureHostTaskWriteAdmission(ports, call);
        assertAdmission();
        // The configured profile may itself be a user-selected alias. Pin its
        // physical location, then require real directories beneath it.
        const root = fs.realpathSync.native(ports.profileDir);
        const ownerRoot = ownerScopedPath(root, ownerId);
        const file = path.join(ownerRoot, config.file);
        const assertCommit = () => {
          assertAdmission();
          if (getCurrentDbClientSnapshot() !== database
            || fs.realpathSync.native(ports.profileDir) !== root) {
            throwIpcError('PRECONDITION_FAILED', 'Account storage changed');
          }
          assertUnredirected(root, ownerRoot, file);
        };
        const storePorts = { filePath: () => file, log };
        try {
          if (config.kind) {
            await resetWorkspaceDirectory(createWorkspaceDirectoryStore(storePorts, config.kind), assertCommit);
          } else {
            await createProjectsRootStore(storePorts).commitAtomic({ clear: ['directory'] }, { assertWritable: assertCommit });
          }
        } catch (error) {
          if (error instanceof OverrideSettingsError) {
            throwIpcError('PRECONDITION_FAILED', 'Directory settings are unavailable');
          }
          throw error;
        }
        assertCommit();
        return ownerLocationIpcBindings({ ownerLocations: ports })[config.read]([], call);
      };
      return [channel, reset];
    }));
  },
};
