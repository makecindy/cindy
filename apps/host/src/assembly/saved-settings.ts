import { constants, lstatSync, realpathSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { normalizeCompanionWallpapers, type CompanionWallpaperSettings } from '../../../desktop/src/shared/companionWallpapers.js';
import { isDataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { chatAttachmentCacheRoot } from '../../../desktop/src/main/cindy-media/profileCachePaths.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { isSettingsRecord } from '../../../desktop/src/main/maker-host/inspect-settings-json.js';
import { isAbsoluteDirectorySetting, isOwnerDirectoryPath, locateDirectory, matchesPhysicalDirectory } from '../../../desktop/src/main/ownerDirectoryReadCore.js';
import {
  ANDROID_DEFAULTS, MAX_MEMBER_NOTES_BYTES, legacyWechatChannelSettings, normalizeAndroidSettings, normalizeMemberNotes,
  normalizeWechatSettings,
} from '../../../desktop/src/main/savedSettingsProjections.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { directoryIdentity, workspaceEntryIdentity } from '../../../desktop/src/main/workspace-migration/tree.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';

function captureProfileRoot(configured: string) {
  try {
    const physical = realpathSync.native(configured);
    const stat = lstatSync(physical, { bigint: true });
    if (!stat.isDirectory() || !stat.ino) return null;
    const identity = workspaceEntryIdentity(stat);
    return { physical, identity, isCurrent() {
      try {
        return realpathSync.native(configured) === physical
          && workspaceEntryIdentity(lstatSync(physical, { bigint: true })) === identity;
      } catch { return false; }
    } };
  } catch { return null; }
}

function permitsWorkingDirectory(candidate: string, ownerRoot: string): boolean {
  const parts = candidate.split(path.sep);
  const key = path.basename(ownerRoot);
  const owners = path.dirname(ownerRoot);
  const attachmentCache = chatAttachmentCacheRoot(path.dirname(owners));
  const privateRoots = [path.basename(owners).toLowerCase(), path.basename(attachmentCache).toLowerCase()];
  if (parts.some((part, i) => privateRoots.includes(part.toLowerCase())
    && /^[a-f0-9]{20}$/i.test(parts[i + 1] ?? '') && parts[i + 1].toLowerCase() !== key)) return false;
  return isOwnerDirectoryPath(candidate, ownerRoot, [owners, attachmentCache]);
}

async function workingDirectoryAvailable(candidate: string | null, ownerRoot: string): Promise<boolean> {
  if (candidate === null) return true;
  if (!isAbsoluteDirectorySetting(candidate)) return false;
  const absolute = path.resolve(candidate);
  if (!permitsWorkingDirectory(absolute, ownerRoot)) return false;
  try {
    const root = path.parse(absolute).root;
    let current = root;
    const chain = new Map([[root, await directoryIdentity(root)]]);
    for (const segment of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
      current = path.join(current, segment);
      chain.set(current, await directoryIdentity(current));
    }
    const physical = await fs.realpath(absolute);
    if (!permitsWorkingDirectory(physical, ownerRoot) || path.relative(absolute, physical) !== '') return false;
    for (const [dir, identity] of [...chain].reverse()) {
      if (await directoryIdentity(dir) !== identity) return false;
    }
    return true;
  } catch { return false; }
}

async function readSettings(profile: ReturnType<typeof captureProfileRoot>, directory: string, file: string, limit: number, strict = false) {
  if (!profile) throwIpcError('PERMISSION_DENIED', 'Profile directory is unavailable');
  const filePath = path.join(directory, file);
  const parts = path.relative(profile.physical, filePath).split(path.sep);
  const flags = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const root = await fs.open(profile.physical, flags);
  let bytes: Buffer | null;
  try {
    const stat = await root.stat({ bigint: true });
    if (!stat.isDirectory() || workspaceEntryIdentity(stat) !== profile.identity) {
      throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
    }
    const { attestOpenFileWithinDirectory } = await import('../../../../packages/lizi-im/src/feishu/outbound.js');
    bytes = await readBoundedFileNoFollow(filePath, limit, {
      containWithin: directory, rejectHardLinks: true, nonBlocking: true, verifyContentStability: true,
      attestOpenFile: fd => attestOpenFileWithinDirectory(fd, root.fd, parts),
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return Buffer.from('{}');
      throwIpcError('PRECONDITION_FAILED', 'Settings file is unavailable');
    });
  } finally { await root.close(); }
  if (!bytes) throwIpcError('PRECONDITION_FAILED', 'Settings file is unavailable');
  try {
    const value: unknown = JSON.parse(bytes.toString('utf8'));
    if (isSettingsRecord(value)) return value;
  } catch {}
  if (strict) throwIpcError('PRECONDITION_FAILED', 'Invalid settings file');
  return {};
}

const androidFields = { defaultDeviceSerial: 'required', adbPathOverride: 'required' } as const;
const wallpaperFields = {
  wallpaperId: 'optional', wallpaperMotion: 'optional', wallpaperOverlay: 'optional', wallpaperVisibility: 'optional',
  desktopVisibility: 'optional', wallpaperBlur: 'optional', customWallpaperUrl: 'optional',
} as const satisfies ResultFields<CompanionWallpaperSettings>;

export const savedSettingsFamily = {
  family: 'saved-settings',
  resultFields: {
    'companion-wallpapers:get': { 'result[*]': wallpaperFields },
    'maker:android:get-config': {
      result: { value: 'required', defaults: 'required', customizedKeys: 'required', isCustomized: 'required' },
      'result.value': androidFields, 'result.defaults': androidFields,
    },
    'maker:lsp-mode:get': { result: { enabled: 'required' } },
    'wechatBot:get-channel-settings': {
      result: { version: 'required', workingDir: 'required', companionBotId: 'optional', workingDirAvailable: 'required' },
    },
    'wechatBot:get-channel-settings:v2': {
      result: {
        version: 'required', workingDir: 'required', companionBotId: 'optional',
        syncDesktopReplies: 'optional', workingDirAvailable: 'required',
      },
    },
  },
  replyChannels: ['companion-wallpapers:get', 'maker:android:get-config', 'maker:lsp-mode:get', 'provider-share:read-received-notes', 'wechatBot:get-channel-settings', 'wechatBot:get-channel-settings:v2'],
  replyScope: ctx => {
    const owner = ctx.localDbAdmission.readOwnerStamp();
    return () => !ctx.localDbAdmission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
  },
  bind(ctx) {
    const { profile, read, readWechatSettings } = createSavedSettingsReaders(ctx);
    return {
      'companion-wallpapers:get': read('profile', async root =>
        normalizeCompanionWallpapers((await readSettings(profile, root, 'companion-wallpapers.json', 128 * 1024)).entries)),
      'maker:android:get-config': read('profile', async root => {
        const saved = await readSettings(profile, root, 'android-automation-settings.json', 1024 * 1024);
        const customizedKeys = Object.keys(saved);
        return { value: normalizeAndroidSettings(saved), defaults: ANDROID_DEFAULTS, isCustomized: customizedKeys.length > 0, customizedKeys };
      }),
      'maker:lsp-mode:get': read('profile', async root => ({
        enabled: (await readSettings(profile, root, 'lsp-mode-settings.json', 1024 * 1024)).enabled === true,
      })),
      'provider-share:read-received-notes': read('owner', async (root, [stamp], owner) => {
        if (!isDataOwnerPushStamp(stamp) || !stamp.dataOwnerId) throwIpcError('INVALID_PARAMS', 'Missing note owner');
        if (!matchesHostIpcOwnerStamp(owner, stamp)) throwIpcError('PRECONDITION_FAILED', 'The account changed');
        return normalizeMemberNotes(await readSettings(profile, root, 'provider-share-received-notes.json', MAX_MEMBER_NOTES_BYTES, true)).notes;
      }),
      'wechatBot:get-channel-settings': read('owner', async (root, _args, _owner, check) =>
        legacyWechatChannelSettings(await readWechatSettings(root, check))),
      'wechatBot:get-channel-settings:v2': read('owner', async (root, _args, _owner, check) => {
        const { longTaskProcessingNotice: _notice, ...settings } = await readWechatSettings(root, check);
        return settings;
      }),
    };
  },
} satisfies HostFamilyAssembly;

export function createSavedSettingsReaders(ctx: HostAssemblyContext) {
  const profile = captureProfileRoot(ctx.profileDir);
  function read(scope: 'profile' | 'owner', project: (directory: string, args: readonly unknown[], owner: HostIpcOwnerStamp, check: () => void) => Promise<unknown>): HostIpcBinding {
    return async (args, request) => {
      const { owner, signal } = request;
      const holdGeneration = ctx.localDbAdmission.profileHoldGeneration();
      const current = () => !ctx.localDbAdmission.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(owner, ctx.localDbAdmission.readOwnerStamp());
      const check = () => {
        signal.throwIfAborted();
        if (!current()) throwIpcError('OWNER_CHANGED', 'The active account changed');
        if (ctx.localDbAdmission.profileHoldGeneration() !== holdGeneration) {
          throwIpcError('PRECONDITION_FAILED', 'The profile hold changed during the settings read');
        }
      };
      check();
      if (!owner.dataOwnerId) throwIpcError('PRECONDITION_FAILED', 'Account is unavailable');
      if (!profile?.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
      request.registerReplyCheck?.(() => current() && profile.isCurrent());
      const profileRoot = profile.physical;
      const root = scope === 'owner' ? ownerScopedPath(profileRoot, owner.dataOwnerId) : profileRoot;
      if (scope === 'owner') {
        const directory = await locateDirectory(root);
        check();
        const matches = await matchesPhysicalDirectory(directory.physical, root);
        check();
        if (!matches) throwIpcError('PERMISSION_DENIED', 'Account directory is unavailable');
      }
      const result = await project(root, args, owner, check);
      check();
      if (!profile.isCurrent()) throwIpcError('PERMISSION_DENIED', 'Profile directory changed');
      return result;
    };
  }
  async function readWechatSettings(root: string, check: () => void) {
    const settings = normalizeWechatSettings(await readSettings(profile, root, 'wechat-channel.json', 1024 * 1024));
    check();
    const workingDirAvailable = await workingDirectoryAvailable(settings.workingDir, root);
    return { ...settings, workingDirAvailable };
  }
  return { profile, read, readWechatSettings };
}
