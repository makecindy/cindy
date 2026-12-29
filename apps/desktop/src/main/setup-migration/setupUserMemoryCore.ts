import fs from 'node:fs';
import path from 'node:path';
import {
  MemoryStorage, parseFilename, USER_MEMORY_SCOPE_KEY, type MakerMemoryManager, type MemoryRecord,
} from '@cindy/maker-core';
import { parseSetupMemoryEntries, SETUP_TRANSFER_LIMITS, type SetupMemoryEntry } from '@cindy/device-link';

function invalid(): never {
  throw Object.assign(new Error('SETUP_MEMORY_FAILED'), { code: 'SETUP_MEMORY_FAILED' });
}

function accountDirectory(root: string) {
  const directory = path.join(root, 'user-memory');
  const info = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  if (info && !info.isDirectory()) invalid();
  return directory;
}

function entries(directory: string) {
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => {
    const parsed = parseFilename(name);
    return parsed && parsed.type !== 'digest';
  }).sort();
}

export function hasSetupUserMemory(root: string): boolean {
  try {
    return entries(accountDirectory(root)).length > 0;
  } catch {
    return false;
  }
}

function stamp(file: string) {
  const item = fs.lstatSync(file, { bigint: true });
  if (!item.isFile() || item.nlink !== 1n || item.size > 32_768n) invalid();
  return [item.dev, item.ino, item.size, item.ctimeNs].join(':');
}

export async function collectSetupUserMemory(root: string, assertCurrent: () => void) {
  const directory = accountDirectory(root);
  const storage = new MemoryStorage(directory);
  const names = entries(directory);
  if (!names.length || names.length > SETUP_TRANSFER_LIMITS.userMemory) invalid();
  const versions = names.map(name => stamp(path.join(directory, name)));
  const records = [];
  for (const filename of names) {
    assertCurrent();
    const { slug, frontmatter, body } = await storage.read(filename);
    const { type, title, description } = frontmatter;
    if (parseFilename(filename)?.type !== type) invalid();
    records.push({ name: slug, type, title, description, body });
  }
  assertCurrent();
  const current = entries(accountDirectory(root));
  if (current.length !== names.length ||
      current.some((name, i) => name !== names[i] || stamp(path.join(directory, name)) !== versions[i])) invalid();
  return parseSetupMemoryEntries(records);
}

function sameContent(local: MemoryRecord, entry: SetupMemoryEntry): boolean {
  const { type, title, description } = local.frontmatter;
  return type === entry.type && title === entry.title && description === entry.description && local.body === entry.body;
}

export async function importSetupUserMemory(
  manager: MakerMemoryManager | undefined,
  root: string,
  incoming: SetupMemoryEntry[],
  check: () => Promise<void>,
): Promise<'done' | 'skipped' | 'conflict'> {
  if (!manager) invalid();
  const batch = parseSetupMemoryEntries(incoming);
  await check();
  accountDirectory(root);
  const store = await manager.getStore(USER_MEMORY_SCOPE_KEY, { skipDisabledCheck: true });
  const identity = fs.lstatSync(accountDirectory(root), { bigint: true });
  const assertDirectory = () => {
    const current = fs.lstatSync(accountDirectory(root), { bigint: true });
    if (current.dev !== identity.dev || current.ino !== identity.ino) invalid();
  };
  let written = false;
  let conflict = false;
  for (const entry of batch) {
    await check();
    const filename = await store.resolveFilename(entry.type, entry.name);
    const file = path.join(accountDirectory(root), filename);
    if (fs.lstatSync(file, { bigint: true, throwIfNoEntry: false })) {
      stamp(file);
      if (!sameContent(await store.read(filename), entry)) conflict = true;
      continue;
    }
    await check();
    const result = await store.createMissing(entry, assertDirectory);
    if (result.filename !== filename || !sameContent(await store.read(filename), entry)) invalid();
    written = true;
  }
  await check();
  return conflict ? 'conflict' : written ? 'done' : 'skipped';
}
