import type { BigIntStats } from 'node:fs';
import { lstat, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { builtInSkillProjectionLinks } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { getAppDataDir } from '../../../desktop/src/main/userDataPath.js';

export interface ManagedSkillLinks {
  verify(path: string, stat: BigIntStats): Promise<string | null>;
}

const NO_MANAGED_LINKS: ManagedSkillLinks = { async verify() { return null; } };

function comparable(value: string): string {
  const plain = process.platform === 'win32'
    ? value.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\/, '')
    : value;
  const resolved = resolve(plain);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

async function canonicalEntryKey(value: string): Promise<string | undefined> {
  const parent = await realpath(dirname(value)).catch(() => undefined);
  return parent === undefined ? undefined : comparable(join(parent, basename(value)));
}

function configuredAppDataDir(): string | undefined {
  try { return getAppDataDir(); } catch { return undefined; }
}

function sameEntry(before: BigIntStats, after: BigIntStats): boolean {
  return after.isSymbolicLink() && before.dev === after.dev && before.ino === after.ino &&
    before.birthtimeNs === after.birthtimeNs && before.ctimeNs === after.ctimeNs && before.mode === after.mode;
}

export async function readManagedSkillLinks(
  profile: string,
  appDataDir: string | undefined = configuredAppDataDir(),
): Promise<ManagedSkillLinks> {
  if (!appDataDir || !isAbsolute(appDataDir)) return NO_MANAGED_LINKS;
  const appData = await realpath(appDataDir).catch(() => undefined);
  if (!appData) return NO_MANAGED_LINKS;
  let links = await builtInSkillProjectionLinks(profile, appDataDir);
  if (links.length === 0 && appData !== appDataDir) links = await builtInSkillProjectionLinks(profile, appData);
  const expected = new Map<string, string>();
  for (const link of links) {
    if (!isAbsolute(link.path) || !isAbsolute(link.target)) return NO_MANAGED_LINKS;
    expected.set(comparable(link.path), link.target);
    const canonical = await canonicalEntryKey(link.path);
    if (canonical !== undefined) expected.set(canonical, link.target);
  }
  if (expected.size === 0) return NO_MANAGED_LINKS;
  return {
    async verify(path, stat) {
      if (!stat.isSymbolicLink()) return null;
      let target = expected.get(comparable(path));
      if (target === undefined) {
        const canonical = await canonicalEntryKey(path);
        if (canonical !== undefined) target = expected.get(canonical);
      }
      if (target === undefined) return null;
      const raw = await readlink(path).catch(() => {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (!isAbsolute(raw) || comparable(raw) !== comparable(target)) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const [destination, declared] = await Promise.all([realpath(path), realpath(target)]).catch(() => {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (destination !== declared) throw new AdmissionError('HANDOVER_UNVERIFIED');
      const [landed, after] = await Promise.all([
        lstat(destination, { bigint: true }),
        lstat(path, { bigint: true }),
      ]).catch(() => {
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      });
      if (!landed.isDirectory() || !sameEntry(stat, after))
        throw new AdmissionError('HANDOVER_UNVERIFIED');
      return raw;
    },
  };
}
