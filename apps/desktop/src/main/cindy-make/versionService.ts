import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import originalFs from 'original-fs';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import {
  CINDY_PERSONAL_VERSION,
  type CindyVersionInfo,
  type CindyVersionsState,
} from '../../shared/cindyVersions.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { desktopRuntimeKind } from '../hostDelegationEnv.js';
import { hasManagedRetirement } from '../profileHandoverLauncher.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  captureDataOwnerBroadcastScope,
  isDataOwnerBroadcastScopeCurrent,
} from '../device-link/broadcast-tap.js';
import {
  describeOriginalVersion,
  getCurrentCindyVersionId,
  isCindyVersionSwitching,
  startVersionHandoff,
} from './versionStartup.js';
import {
  assertVersionDirectory,
  describePersonalVersion,
  listPersonalVersions,
  personalVersionId,
  readOriginalVersion,
  readVersionJson,
  selectedVersion,
  versionDirectory,
  versionError,
  versionsRoot,
  VERSION_ID,
  withVersionStore,
  writeVersionJson,
} from './versionStore.js';
import { cleanupPersonalVersions } from './personalVersionCleanup.js';

let makeBusy: () => boolean = () => true;
let buildBusy: () => boolean = () => false;
export function configureCindyVersions(probe: () => boolean, buildProbe: () => boolean = () => false): void {
  makeBusy = probe;
  buildBusy = buildProbe;
}
function isPersonalVersionBlockedByHost(profile: string): boolean {
  return (
    hasManagedRetirement() ||
    desktopRuntimeKind(process.env) === 'client' ||
    isHostProfileAdopted(profile)
  );
}

export async function getCindyVersions(): Promise<CindyVersionsState> {
  const profile = resolveBusinessUserDataDir(app.getPath('userData'));
  const hostBlocked = isPersonalVersionBlockedByHost(profile);
  const currentId = getCurrentCindyVersionId();
  const original =
    currentId === 'original' ? describeOriginalVersion() : readOriginalVersion(profile);
  let version = original?.version;
  if (!version && original) {
    try {
      version = readVersionJson<{ version?: string }>(
        path.join(original.appPath, 'package.json'),
      )?.version;
    } catch {}
  }
  const originalInfo: CindyVersionInfo = {
    id: 'original',
    kind: 'original',
    development: Boolean(original?.development),
    version: typeof version === 'string' ? version : undefined,
    commit: typeof original?.commit === 'string' ? original.commit : undefined,
    dirty: original?.dirty === true,
    available: !!original && fs.existsSync(original.executable),
    compatible: true,
  };
  const personal = listPersonalVersions(profile, original)[0];
  const personalInfo = personal
    ? { ...personal, id: CINDY_PERSONAL_VERSION, ...(hostBlocked ? { compatible: false } : {}) }
    : undefined;
  const publicId = (id: string) => (id === 'original' ? id : CINDY_PERSONAL_VERSION);
  return {
    currentId: publicId(currentId),
    selectedId: publicId(selectedVersion(profile)),
    switching: isCindyVersionSwitching(),
    versions: [originalInfo, ...(personalInfo ? [personalInfo] : [])],
    currentVersion:
      currentId === 'original'
        ? originalInfo
        : {
            ...describePersonalVersion(profile, currentId, original),
            id: CINDY_PERSONAL_VERSION,
          },
    personalUpdateAvailable: currentId !== 'original' && !!personal && personal.id !== currentId,
  };
}
export async function actCindyVersion(action: unknown, id: unknown): Promise<CindyVersionsState> {
  if (
    (action !== 'switch' && action !== 'remove') ||
    typeof id !== 'string' ||
    (id !== 'original' && id !== CINDY_PERSONAL_VERSION && !VERSION_ID.test(id))
  )
    throwIpcError('INVALID_PARAMS', 'Invalid version action');
  const scope = captureDataOwnerBroadcastScope();
  const profile = resolveBusinessUserDataDir(app.getPath('userData'));
  const current = () =>
    isDataOwnerBroadcastScopeCurrent(scope) && resolveBusinessUserDataDir(app.getPath('userData')) === profile;
  try {
    if (action === 'switch' && buildBusy())
      throwIpcError('PRECONDITION_FAILED', 'building');
    if ((action === 'remove' && makeBusy()) || isCindyVersionSwitching())
      throwIpcError('PRECONDITION_FAILED', 'busy');
    if (action === 'switch') {
      if (id !== 'original' && isPersonalVersionBlockedByHost(profile)) {
        throw versionError('incompatible');
      }
      const targetId = id === 'original' ? id : personalVersionId(profile);
      if (!targetId) throwIpcError('PRECONDITION_FAILED', 'unavailable');
      if (getCurrentCindyVersionId() === targetId) return getCindyVersions();
      await startVersionHandoff(
        targetId,
        async () =>
          current() &&
          !buildBusy() &&
          (targetId === 'original' || personalVersionId(profile) === targetId),
      );
      if (!current()) throwIpcError('PRECONDITION_FAILED', 'busy');
      setImmediate(() => app.quit());
    } else {
      await withVersionStore(profile, async () => {
        const targetId = personalVersionId(profile);
        if (
          !current() ||
          id === 'original' ||
          getCurrentCindyVersionId() !== 'original' ||
          selectedVersion(profile) !== 'original'
        )
          throwIpcError('PRECONDITION_FAILED', 'busy');
        if (!targetId || (id !== CINDY_PERSONAL_VERSION && id !== targetId))
          throwIpcError('PRECONDITION_FAILED', 'unavailable');
        const active = readVersionJson<{ id: string; pid: number }>(
          path.join(versionsRoot(profile), 'active.json'),
        );
        if (active && active.id !== 'original') {
          try {
            process.kill(active.pid, 0);
            throwIpcError('PRECONDITION_FAILED', 'busy');
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
        const directory = versionDirectory(profile, targetId);
        assertVersionDirectory(profile, directory);
        const runtime = path.join(directory, 'runtime');
        if (fs.existsSync(runtime)) {
          assertVersionDirectory(profile, runtime);
          await originalFs.promises.rm(runtime, {
            recursive: true,
            force: true,
            maxRetries: 3,
            retryDelay: 200,
          });
        }
        writeVersionJson(path.join(versionsRoot(profile), 'personal.json'), { id: null });
      });
      await cleanupPersonalVersions(profile);
    }
    return getCindyVersions();
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === 'busy' || code === 'building' || code === 'incompatible' || code === 'launchFailed')
      throwIpcError('PRECONDITION_FAILED', code);
    if (isIpcError(error)) throw error;
    throwIpcError('PRECONDITION_FAILED', 'unavailable');
  }
}
