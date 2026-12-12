import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isOwnerLocationChooser } from '@cindy/maker-shared/host-ipc-registry';
import path from 'node:path';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { OverrideSettingsError } from '../../../desktop/src/main/maker-host/override-settings-file.js';
import {
  BUDDY_WORKSPACE_SETTINGS_FILE, DIALOGUE_WORKSPACE_SETTINGS_FILE, PROJECTS_ROOT_SETTINGS_FILE,
  commitWorkspaceDirectory, createProjectsRootStore, createWorkspaceDirectoryStore, resetWorkspaceDirectory,
} from '../../../desktop/src/main/ownerDirectorySettingsCore.js';
import { isAbsoluteDirectorySetting } from '../../../desktop/src/main/ownerDirectoryReadCore.js';
import { inside } from '../../../desktop/src/main/workspace-migration/tree.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import {
  createOwnerLocationReaders, OWNER_LOCATION_RESULT_FIELDS, type OwnerLocationReadsDeps,
} from '../ipc-bindings/owner-location-reads.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const channels = {
  'buddy-workspace:reset': { file: BUDDY_WORKSPACE_SETTINGS_FILE, kind: 'buddy' },
  'dialogue-workspace:reset': { file: DIALOGUE_WORKSPACE_SETTINGS_FILE, kind: 'dialogue' },
  'projects-root:reset': { file: PROJECTS_ROOT_SETTINGS_FILE, kind: null },
} as const;
const log = createLogger('owner-location-resets');

export type OwnerLocationResetPorts = HostTaskWriteAdmissionDeps & OwnerLocationReadsDeps['ownerLocations'];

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

function assertPhysicalDirectory(directory: string, expected: string, required = false) {
  let missing = '';
  for (let current = directory; ; current = path.dirname(current)) {
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat) {
      const physical = path.join(fs.realpathSync.native(current), missing);
      if ((required && missing) || !fs.statSync(current).isDirectory() || path.relative(expected, physical) !== '') {
        throwIpcError('PRECONDITION_FAILED', 'Selected directory changed');
      }
      return;
    }
    if (current === path.dirname(current)) throwIpcError('PRECONDITION_FAILED', 'Selected directory is unavailable');
    missing = path.join(path.basename(current), missing);
  }
}

function probeWorkspace(directory: string) {
  fs.mkdirSync(directory, { recursive: true });
  const probe = path.join(directory, '.cindy-write-probe-' + randomUUID());
  const fd = fs.openSync(probe, 'wx');
  try { fs.closeSync(fd); }
  finally { fs.unlinkSync(probe); }
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly ownerLocationResets?: () => OwnerLocationResetPorts; }
}

export const ownerLocationResetAssembly = {
  ports: { ownerLocationResets: 'eager' },
  family: 'owner-location-resets',
  replyChannels: [
    'buddy-workspace:choose', 'buddy-workspace:reset', 'dialogue-workspace:choose',
    'dialogue-workspace:reset', 'projects-root:choose', 'projects-root:reset',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: {
    'buddy-workspace:choose': OWNER_LOCATION_RESULT_FIELDS['buddy-workspace:get'],
    'buddy-workspace:reset': OWNER_LOCATION_RESULT_FIELDS['buddy-workspace:get'],
    'dialogue-workspace:choose': OWNER_LOCATION_RESULT_FIELDS['dialogue-workspace:get'],
    'dialogue-workspace:reset': OWNER_LOCATION_RESULT_FIELDS['dialogue-workspace:get'],
    'projects-root:choose': OWNER_LOCATION_RESULT_FIELDS['projects-root:get'],
    'projects-root:reset': OWNER_LOCATION_RESULT_FIELDS['projects-root:get'],
  },
  bind(ctx) {
    return Object.fromEntries(Object.entries(channels).flatMap(([reset, config]) => {
      const handle = (channel: string): HostIpcBinding => async ([selected], call) => {
        const ports = ctx.ownerLocationResets?.();
        const database = getCurrentDbClientSnapshot();
        const ownerId = call.owner.dataOwnerId;
        if (!ports || !ownerId || !database || database.userId !== ownerId) {
          throwIpcError('PRECONDITION_FAILED', 'Account storage is not ready');
        }
        const assertAdmission = captureHostTaskWriteAdmission(ports, call);
        assertAdmission();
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
        const readers = createOwnerLocationReaders({ ownerLocations: ports });
        try {
          if (isOwnerLocationChooser(channel)) {
            const limit = config.kind === 'buddy' ? 4096 : 32_768;
            if (!isAbsoluteDirectorySetting(selected, limit)) {
              throwIpcError('INVALID_PARAMS', 'An absolute selected directory is required');
            }
            const base = await readers.projectSelection(call, selected);
            if (!base.exists) throwIpcError('PRECONDITION_FAILED', 'Selected directory is unavailable');
            const kind = config.kind;
            const directory = kind
              ? path.join(base.path, kind === 'buddy' ? 'buddy-workspaces' : 'dialogues', path.basename(ownerRoot))
              : base.path;
            if (!isAbsoluteDirectorySetting(directory, limit)) throwIpcError('INVALID_PARAMS', 'Selected path is too long');
            const chosen = kind ? await readers.projectSelection(call, directory) : base;
            const checkSelected = () => {
              assertCommit();
              assertPhysicalDirectory(base.path, base.physical, true);
              assertPhysicalDirectory(chosen.path, chosen.physical);
            };
            if (kind === 'buddy') {
              if (chosen.physical === ownerRoot || inside(ownerRoot, chosen.physical) || inside(chosen.physical, ownerRoot)
                || (process.platform === 'win32' && (directory.startsWith('\\\\') || directory.includes(':', 2)))) {
                throwIpcError('PRECONDITION_FAILED', 'Selected workspace overlaps Cindy data or is not on a local disk');
              }
            }
            if (!kind) {
              await createProjectsRootStore(storePorts).commitAtomic({ set: { directory } }, { assertWritable: checkSelected });
              return { path: directory, source: 'setting', exists: true };
            }
            await commitWorkspaceDirectory(createWorkspaceDirectoryStore(storePorts, kind), directory, checkSelected, () => {
              probeWorkspace(directory);
            });
            return { directory, isCustomized: true };
          }
          if (config.kind) {
            const result = await readers.projectReset(call, config.kind);
            await resetWorkspaceDirectory(createWorkspaceDirectoryStore(storePorts, config.kind), assertCommit);
            return result;
          }
          let result!: Awaited<ReturnType<typeof readers.projectReset>>;
          await createProjectsRootStore(storePorts).commitAtomic({ clear: ['directory'] }, {
            assertWritable: assertCommit,
            async beforePublish() {
              result = await readers.projectReset(call, null);
            },
          });
          return result;
        } catch (error) {
          if (error instanceof OverrideSettingsError) {
            throwIpcError('PRECONDITION_FAILED', 'Directory settings are unavailable');
          }
          throw error;
        }
      };
      const choose = reset.replace(':reset', ':choose');
      return [[reset, handle(reset)], [choose, handle(choose)]];
    }));
  },
} satisfies HostFamilyAssembly;
