import { resolveMemoryScopeKey, type MakerMemoryManager, type MemoryRecord } from '@cindy/maker-core';

function matches(a: MemoryRecord, b: MemoryRecord) {
  return (
    a.body === b.body &&
    a.frontmatter.type === b.frontmatter.type &&
    a.frontmatter.title === b.frontmatter.title &&
    a.frontmatter.description === b.frontmatter.description
  );
}

export async function restoreProjectMemory(
  from: string,
  to: string,
  source: MakerMemoryManager,
  target: MakerMemoryManager,
  check: () => void,
) {
  const result = {
    added: [] as string[],
    identical: [] as string[],
    conflicts: [] as string[],
    targetOnly: [] as string[],
    unsupported: [] as string[],
    sourceChanged: false,
  };
  const origin = await resolveMemoryScopeKey(from);
  const destination = await resolveMemoryScopeKey(to);
  check();
  if (origin !== from || destination !== to) throw new Error('MIGRATION_PROJECT_SCOPE_MISMATCH');
  const reader = await source.getStore(origin, { createIfMissing: false, skipDisabledCheck: true });
  const entries = (await reader?.list({ strict: true })) ?? [];
  const core = await reader?.readCoreMemory();
  if (core) result.unsupported.push(core.filename);
  check();
  const writer = await target.getStore(destination, { skipDisabledCheck: true });
  const local = new Map((await writer.list({ strict: true })).map((entry) => [entry.filename, entry]));
  for (const entry of entries) {
    check();
    const { type, title, description } = entry.frontmatter;
    if (entry.freeform || type === 'digest') {
      result.unsupported.push(entry.filename);
      continue;
    }
    const filename = await writer.resolveFilename(type, entry.slug);
    const previous = local.get(filename);
    if (previous) {
      (matches(previous, entry) ? result.identical : result.conflicts).push(filename);
      local.delete(filename);
      continue;
    }
    check();
    const saved = await writer.createMissing(
      { name: entry.slug, type, title, description, body: entry.body },
      check,
    );
    if (saved.filename !== filename || !matches(await writer.read(filename), entry)) {
      throw new Error('MIGRATION_MEMORY_VERIFY_FAILED');
    }
    result.added.push(filename);
  }
  result.targetOnly = [...local.keys()];
  const current = (await reader?.list({ strict: true })) ?? [];
  result.sourceChanged =
    entries.length !== current.length ||
    entries.some((entry, i) => current[i].filename !== entry.filename || !matches(entry, current[i]));
  return result;
}
