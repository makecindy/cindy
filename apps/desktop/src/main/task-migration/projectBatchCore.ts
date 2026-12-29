import path from 'node:path';
import fs from 'node:fs/promises';
import { parsePeerAttachmentRef, type MigrationFile, type ProjectOffer } from '@cindy/device-link';
import { receiveParts } from './transferParts.js';
import { assertDiskCapacity } from './resources.js';
import type { readProjectOffer } from './projectTransferCore.js';
import { migrationErrorCode } from './windowCore.js';

const denied = (): never => {
  throw new Error('MIGRATION_ACCESS_REVOKED');
};
const fold = (item: string) => item.normalize('NFC').toLowerCase();

function safeSegments(parts: string[]) {
  return (
    Array.isArray(parts) &&
    parts.length > 0 &&
    parts.length <= 32 &&
    parts.every(
      (part) =>
        typeof part === 'string' &&
        part.length > 0 &&
        part.length <= 255 &&
        !part.startsWith('.') &&
        !/[\\/<>:"|?*\x00-\x1f]|[. ]$/.test(part) &&
        !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part),
    ) &&
    !['library', 'appdata', 'applications', 'bin'].includes(fold(parts[0]))
  );
}

export function projectPaths(home: string, sources: string[]) {
  return sources.flatMap((source) => {
    const relative = path.relative(home, source).split(path.sep);
    return path.isAbsolute(source) && path.resolve(source) === source && safeSegments(relative)
      ? [{ source, relative }]
      : [];
  });
}

export function automaticTarget(home: string, source: string, relative: string[] | undefined) {
  if (
    !relative ||
    !safeSegments(relative) ||
    !source.replaceAll('\\', '/').endsWith('/' + relative.join('/'))
  )
    return;
  return path.join(home, ...relative);
}

export function checkDistinctTargets(targets: string[]) {
  const paths = targets.map((dir) => fold(path.resolve(dir)) + path.sep);
  if (paths.some((dir, i) => paths.some((other, j) => i !== j && dir.startsWith(other))))
    throw new Error('MIGRATION_OVERLAPPING_DIRECTORIES');
}

export async function checkProjectParent(
  parent: string,
  pins: Map<string, string>,
  check: () => void,
  create: boolean,
) {
  const dirs: string[] = [];
  for (let dir = parent; path.dirname(dir) !== dir; dir = path.dirname(dir)) dirs.unshift(dir);
  for (const dir of dirs) {
    check();
    const read = () =>
      fs.lstat(dir, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        return null;
      });
    let st = await read();
    if (!st && create && !pins.get(dir)) {
      check();
      await fs.mkdir(dir, { mode: 0o700 }).catch((e: NodeJS.ErrnoException) => {
        if (e.code !== 'EEXIST') throw e;
      });
      st = await read();
    }
    const identity = st ? st.dev + ':' + st.ino : '';
    if ((st && !st.isDirectory()) || (pins.get(dir) && pins.get(dir) !== identity) || (create && !st))
      throw new Error('MIGRATION_DIRECTORY_CHANGED');
    pins.set(dir, identity);
  }
}

export interface ProjectSelection {
  source: string;
  worktrees: string[];
}

export async function sendProjectBatch(
  sources: string[],
  ports: {
    known: string[];
    home: string;
    check(): void;
    roots(source: string): Promise<string[]>;
    approve(projects: ProjectSelection[]): Promise<boolean>;
    send(roots: string[]): Promise<NonNullable<ProjectOffer['file']>>;
  },
) {
  const approved = new Map<string, string[]>();
  const identities = new Map<string, string>();
  const identity = async (dir: string) => {
    const stat = await fs.lstat(dir, { bigint: true });
    if (!stat.isDirectory()) denied();
    return stat.dev + ':' + stat.ino;
  };
  const offers: ProjectOffer[] = [];
  for (const source of sources) {
    ports.check();
    if (
      !ports.known.includes(source) ||
      source === ports.home ||
      !path.isAbsolute(source) ||
      path.dirname(source) === source ||
      /[\x00-\x1f]/.test(source)
    )
      denied();
    try {
      const roots = await ports.roots(source);
      if (roots[0] !== source || roots.length > 128) denied();
      if (roots.some((dir) => identities.has(dir))) throw new Error('MIGRATION_OVERLAPPING_DIRECTORIES');
      const found = new Map<string, string>();
      for (const dir of roots) {
        if (dir === ports.home || /[\x00-\x1f]/.test(dir)) denied();
        found.set(dir, await identity(dir));
      }
      for (const [dir, id] of found) identities.set(dir, id);
      approved.set(source, roots);
    } catch (e) {
      ports.check();
      offers.push({ source, error: migrationErrorCode(e) });
    }
  }
  if (!approved.size) return offers;
  ports.check();
  const selection = [...approved.values()].map(([source, ...worktrees]) => ({ source, worktrees }));
  if (identities.size > 128 || !(await ports.approve(selection))) denied();
  ports.check();
  for (const [source, roots] of approved) {
    try {
      for (const dir of roots) if ((await identity(dir)) !== identities.get(dir)) denied();
      ports.check();
      const file = await ports.send(roots);
      ports.check();
      offers.push({ source, file });
    } catch (e) {
      ports.check();
      offers.push({ source, error: migrationErrorCode(e) });
    }
  }
  return offers;
}

type PeerInbox = ReturnType<
  typeof import('../device-link/peerAttachmentStoreCore.js').createPeerAttachmentStore
>;
export interface ProjectInbox {
  take: PeerInbox['takePeerAttachment'];
  discard: PeerInbox['discardPeerAttachment'];
}
export interface ProjectPullPorts {
  store: PeerInbox['handlePeerAttachment'];
  access(device: string): string;
  path(device: string): 'relay' | 'direct' | null;
}

export function receiveProjectFile(inbox: ProjectInbox, device: string, check: () => void) {
  return async (file: MigrationFile, target: string) => {
    check();
    await assertDiskCapacity([{ path: path.dirname(target), bytes: file.size * 2 }]);
    await receiveParts(file, target, async (part, destination) => {
      const ref = parsePeerAttachmentRef(part.ref);
      if (!ref || ref.size !== part.size || ref.sha256 !== part.sha256)
        throw new Error('MIGRATION_INVALID_FILE');
      check();
      await inbox.take(device, ref, destination, check);
      check();
    });
  };
}

export function projectFiles(bundle: Awaited<ReturnType<typeof readProjectOffer>>) {
  return [
    ...bundle.trees.flatMap((tree) => [tree.archive, tree.repository]),
    bundle.history?.file,
    ...bundle.groups.map((group) => group.file),
  ];
}

export async function releaseProjectFiles(
  inbox: ProjectInbox,
  device: string,
  bundle: Awaited<ReturnType<typeof readProjectOffer>>,
  current: () => boolean,
) {
  await releaseProjectPayloads(inbox, device, projectFiles(bundle), current);
}

export async function releaseProjectPayloads(
  inbox: ProjectInbox,
  device: string,
  files: Iterable<MigrationFile | undefined>,
  current: () => boolean,
) {
  for (const file of files) {
    if (!file) continue;
    for (const part of 'parts' in file ? file.parts : [file]) {
      if (!current()) return;
      const ref = parsePeerAttachmentRef(part.ref);
      if (ref) await inbox.discard(device, ref).catch(() => undefined);
    }
  }
}
