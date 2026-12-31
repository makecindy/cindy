import { accessSync, constants, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  AdmissionError, WRITER_ADMISSION_LEDGER_FILE, WRITER_ADMISSION_MARKER_FILE,
} from '@cindy/maker-core/handover-gate';
import {
  profileRefusal, rememberRefusedPath, type ProfileCheck, type ProfileEntryKind,
} from '../../../desktop/src/main/managedProfileCheckCore.js';
import { readManagedCodexLinks } from './managedCodexLinksCore.js';
import { readManagedSkillLinks } from './managedSkillLinksCore.js';
import { profileLinkKind } from './profileLinksCore.js';
import { scanSharedProfile } from './retirement-coordinator.js';

const ATTEMPTS = 3;
const SETTLE_MS = 300;
const LINUX_SOURCE_TRANSIENT = new Set([
  '.dev-instances',
  'SingletonLock',
  'SingletonCookie',
  'SingletonSocket',
  'DevToolsActivePort',
  'host-endpoint.json',
  WRITER_ADMISSION_LEDGER_FILE,
  'handover-reboot.sqlite',
  'cindy-host-service.lock.db',
  'dev-single-instance-lock',
  'cindy-versions',
  'host-api-token',
]);
const LINUX_SOURCE_TRANSIENT_SQLITE = /^(?:writer-admission\.sqlite|handover-reboot\.sqlite|cindy-host-.*\.lock\.db)(?:-(?:shm|wal|journal))?$/;
const LINUX_ACCOUNT_COMPANION = /^(cindy-.+\.db)-(?:wal|shm)$/;
const LINUX_IMPORT_MARKER = '.host-profile-import';

function isLinuxSourceTransient(name: string): boolean {
  return LINUX_SOURCE_TRANSIENT.has(name) || LINUX_SOURCE_TRANSIENT_SQLITE.test(name);
}

function entryKind(path: string | undefined): ProfileEntryKind {
  if (path === undefined) return 'unknown';
  try {
    const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'missing';
    if (stat.isSymbolicLink()) return 'link';
    if (stat.isDirectory()) return 'directory';
    if (stat.isFile()) return stat.nlink > 1n ? 'hard-link' : 'file';
    return stat.isSocket() ? 'socket' : stat.isFIFO() ? 'pipe' : 'device';
  } catch { return 'unknown'; }
}

async function scanLinuxImportConstraints(root: string): Promise<void> {
  const canonicalRoot = realpathSync.native(root);
  const logsRoot = join(canonicalRoot, 'logs');
  const [managedLinks, managedCodexLinks] = await Promise.all([
    readManagedSkillLinks(canonicalRoot),
    readManagedCodexLinks(canonicalRoot),
  ]);
  let reading: string | undefined;
  async function visit(directory: string, transientDir: boolean): Promise<void> {
    const names = new Set(readdirSync(directory).sort());
    for (const name of names) {
      const entryPath = reading = join(directory, name);
      const stat = lstatSync(entryPath, { bigint: true });
      if (directory === canonicalRoot) {
        if (name === WRITER_ADMISSION_MARKER_FILE || name === LINUX_IMPORT_MARKER || name.startsWith('.host-import-')) {
          throw new AdmissionError('HANDOVER_UNVERIFIED');
        }
        if (isLinuxSourceTransient(name)) {
          if (name === 'cindy-versions' && stat.isDirectory()) continue;
          if ((name === 'SingletonLock' || name === 'SingletonCookie' || name === 'SingletonSocket') && stat.isSymbolicLink()) continue;
          if (stat.isDirectory()) {
            await visit(entryPath, true);
            continue;
          }
          if (!stat.isFile() || stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
          continue;
        }
        const companion = LINUX_ACCOUNT_COMPANION.exec(name);
        if (companion) {
          if (!names.has(companion[1])) throw new AdmissionError('HANDOVER_UNVERIFIED');
          continue;
        }
      }
      if (directory === logsRoot && name === 'current.log') continue;
      if (stat.isSymbolicLink()) {
        if (transientDir) throw new AdmissionError('HANDOVER_UNVERIFIED');
        if (directory !== logsRoot) {
          if (await managedLinks.verify(entryPath, stat) !== null) continue;
          if (await managedCodexLinks.verify(entryPath, stat) !== null) continue;
        }
        if (profileLinkKind(canonicalRoot, entryPath) !== null) continue;
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
      if (stat.isDirectory()) {
        await visit(entryPath, transientDir);
      } else if (stat.isFile()) {
        const allowHardLink = !transientDir && profileLinkKind(canonicalRoot, entryPath) === 'recorded';
        if (!allowHardLink && stat.nlink !== 1n) throw new AdmissionError('HANDOVER_UNVERIFIED');
        accessSync(entryPath, constants.R_OK);
      } else {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      }
    }
  }
  try {
    await visit(canonicalRoot, false);
  } catch (error) {
    rememberRefusedPath(error, reading);
    throw error;
  }
}

export async function checkSharedProfile(
  root: string,
  hostOwned: boolean,
  options?: { linuxImport?: boolean },
): Promise<ProfileCheck> {
  let previous: ProfileCheck | undefined;
  for (let attempt = 1; ; attempt++) {
    try {
      await scanSharedProfile(root, hostOwned);
      if (options?.linuxImport && !hostOwned) await scanLinuxImportConstraints(root);
      return { ok: true };
    } catch (error) {
      const refused = profileRefusal(error);
      const result = { ok: false, ...refused, kind: entryKind(refused.path) } as const;
      const again = previous?.ok === false && previous.path === result.path && result.kind !== 'missing';
      if (again || attempt === ATTEMPTS) return result;
      previous = result;
      await delay(SETTLE_MS);
    }
  }
}
