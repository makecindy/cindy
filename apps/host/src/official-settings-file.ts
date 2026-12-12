import fs from 'node:fs';
import path from 'node:path';

export const OFFICIAL_SETTINGS_FILE = 'slack-hook.json';
export const HOST_PREVIEW_OFFICIAL_SETTINGS_FILE = 'official-hook-settings.json';

export interface ImWriterAdmission {
  assertCurrent(): void;
}

export type OfficialSettingsAdoption = 'none' | 'adopted' | 'superseded' | 'refused';

async function lstatOrNull(file: string): Promise<fs.BigIntStats | null> {
  try {
    return await fs.promises.lstat(file, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function syncDirectory(dir: string): Promise<void> {
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(dir, 'r');
    await handle.sync();
  } catch {
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function linkWithoutReplace(from: string, to: string): Promise<'linked' | 'exists' | 'unsupported'> {
  try {
    await fs.promises.link(from, to);
    return 'linked';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'EEXIST') return 'exists';
    if (code === 'EPERM' || code === 'ENOTSUP' || code === 'EXDEV' || code === 'ENOSYS') return 'unsupported';
    throw error;
  }
}

type DirectoryIdentity = { dev: bigint; ino: bigint };

interface PinnedDirectory {
  readonly path: string;
  verify(): Promise<boolean>;
  close(): Promise<void>;
}

function directoryChain(dir: string): string[] {
  const chain: string[] = [];
  let current = path.resolve(dir);
  for (;;) {
    chain.unshift(current);
    const parent = path.dirname(current);
    if (parent === current) return chain;
    current = parent;
  }
}

async function identifyChain(chain: readonly string[]): Promise<DirectoryIdentity[] | null> {
  const identities: DirectoryIdentity[] = [];
  for (const segment of chain) {
    const stat = await lstatOrNull(segment);
    if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
    identities.push({ dev: stat.dev, ino: stat.ino });
  }
  return identities;
}

const sameIdentity = (left: DirectoryIdentity, right: DirectoryIdentity) => left.dev === right.dev && left.ino === right.ino;

async function pinDirectory(dir: string): Promise<PinnedDirectory | null> {
  const chain = directoryChain(dir);
  const pinned = await identifyChain(chain);
  if (!pinned) return null;
  const leaf = pinned[pinned.length - 1]!;
  let handle: fs.promises.FileHandle | undefined;
  if (process.platform !== 'win32') {
    try {
      handle = await fs.promises.open(chain[chain.length - 1]!,
        fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0));
      const opened = await handle.stat({ bigint: true });
      if (!opened.isDirectory() || !sameIdentity(opened, leaf)) {
        await handle.close().catch(() => undefined);
        return null;
      }
    } catch {
      await handle?.close().catch(() => undefined);
      return null;
    }
  }
  return {
    path: chain[chain.length - 1]!,
    async verify() {
      const current = await identifyChain(chain);
      if (!current || current.some((identity, index) => !sameIdentity(identity, pinned[index]!))) return false;
      if (!handle) return true;
      const opened = await handle.stat({ bigint: true }).catch(() => null);
      return Boolean(opened?.isDirectory() && sameIdentity(opened, leaf));
    },
    async close() {
      await handle?.close().catch(() => undefined);
    },
  };
}

async function withPinnedDirectory<T>(dir: string, refused: T, run: (pinned: PinnedDirectory) => Promise<T>): Promise<T> {
  const pinned = await pinDirectory(dir);
  if (!pinned) return refused;
  try {
    return await run(pinned);
  } finally {
    await pinned.close();
  }
}

export function adoptHostPreviewOfficialSettings(
  ownerRoot: string,
  admission: ImWriterAdmission,
  now: () => number = Date.now,
): Promise<OfficialSettingsAdoption> {
  admission.assertCurrent();
  return withPinnedDirectory<OfficialSettingsAdoption>(ownerRoot, 'refused', async pinned => {
    const preview = path.join(pinned.path, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE);
    const canonical = path.join(pinned.path, OFFICIAL_SETTINGS_FILE);
    const beforeChange = async () => {
      const inPlace = await pinned.verify();
      admission.assertCurrent();
      return inPlace;
    };
    const previewStat = await lstatOrNull(preview);
    if (!previewStat) return 'none';
    if (!previewStat.isFile()) return 'refused';
    let canonicalStat = await lstatOrNull(canonical);
    if (canonicalStat && !canonicalStat.isFile()) return 'refused';
    if (!await beforeChange()) return 'refused';
    if (!canonicalStat) {
      const linked = await linkWithoutReplace(preview, canonical);
      admission.assertCurrent();
      if (linked === 'unsupported') {
        if (await lstatOrNull(canonical)) return 'refused';
        if (!await beforeChange()) return 'refused';
        await fs.promises.rename(preview, canonical);
        await syncDirectory(pinned.path);
        return 'adopted';
      }
      canonicalStat = await lstatOrNull(canonical);
      admission.assertCurrent();
      if (!canonicalStat) return 'refused';
    }
    if (!canonicalStat.isFile()) return 'refused';
    const current = await lstatOrNull(preview);
    if (!await beforeChange()) return 'refused';
    if (!current) return 'adopted';
    if (!current.isFile()) return 'refused';
    if (sameIdentity(current, canonicalStat)) {
      await fs.promises.unlink(preview);
      await syncDirectory(pinned.path);
      return 'adopted';
    }
    await fs.promises.rename(preview, `${preview}.superseded-${now()}`);
    await syncDirectory(pinned.path);
    return 'superseded';
  });
}

export async function verifyOfficialSettingsFile(file: string, admission: ImWriterAdmission): Promise<boolean> {
  admission.assertCurrent();
  const safe = await withPinnedDirectory(path.dirname(file), false, async pinned => {
    const stat = await lstatOrNull(path.join(pinned.path, path.basename(file)));
    return (!stat || stat.isFile()) && await pinned.verify();
  });
  admission.assertCurrent();
  return safe;
}

export async function prepareOfficialSettingsFile(
  ownerRoot: string,
  admission: ImWriterAdmission | null | undefined,
  log: { warn(message: string, detail?: Record<string, unknown>): void },
): Promise<string | null> {
  if (!admission) return path.join(ownerRoot, HOST_PREVIEW_OFFICIAL_SETTINGS_FILE);
  const result = await adoptHostPreviewOfficialSettings(ownerRoot, admission);
  if (result === 'superseded') log.warn('Official IM settings adoption kept the Desktop copy', { result });
  const canonical = path.join(ownerRoot, OFFICIAL_SETTINGS_FILE);
  if (result === 'refused' || !await verifyOfficialSettingsFile(canonical, admission)) {
    log.warn('Official IM settings file is not a regular file in a link-free owner directory', { result });
    return null;
  }
  return canonical;
}
