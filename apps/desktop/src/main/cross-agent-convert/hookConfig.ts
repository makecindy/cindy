import fs from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';

import type { MigrationDirection } from './types.js';

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function extractCodexEvents(root: Record<string, unknown>): Record<string, unknown> {
  if (isPlainObject(root.hooks)) return root.hooks;
  return Object.fromEntries(
    Object.entries(root).filter(([key]) => key !== 'hooks' && key !== 'description'),
  );
}

export function unwrapNestedClaudeHooks(hooks: Record<string, unknown>): Record<string, unknown> {
  if (!isPlainObject(hooks.hooks)) return hooks;
  const { hooks: nested, ...events } = hooks;
  return { ...nested, ...events };
}

export async function readHookJson(file: string): Promise<Record<string, unknown>> {
  try {
    const raw = await fs.readFile(file, 'utf8');
    const parsed: unknown = raw.trim() ? JSON.parse(raw) : {};
    if (!isPlainObject(parsed)) throw new Error(`Invalid hooks object: ${path.basename(file)}`);
    return parsed;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

export async function readCodexTomlHooks(codexDir: string, requireValidEvents = false): Promise<Record<string, unknown>> {
  try {
    const parsed = parseToml(await fs.readFile(path.join(codexDir, 'config.toml'), 'utf8'));
    if (parsed.hooks === undefined) return {};
    if (!isPlainObject(parsed.hooks)) {
      if (requireValidEvents) throw new Error('Invalid hooks table in config.toml');
      return {};
    }
    const events: Record<string, unknown> = Object.create(null);
    for (const [name, groups] of Object.entries(parsed.hooks)) {
      if (Array.isArray(groups) && groups.every(group => isPlainObject(group) && Array.isArray(group.hooks))) {
        events[name] = groups;
      } else if (requireValidEvents && /^[A-Z]/.test(name)) {
        throw new Error('Invalid hook event in config.toml: ' + name);
      }
    }
    return events;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw err;
  }
}

function rewriteHookEntry(entry: unknown, direction: MigrationDirection): unknown {
  if (typeof entry === 'string') {
    return direction === 'to-codex'
      ? entry.replace(/\.claude\/hooks\//g, '.codex/hooks/')
      : entry.replace(/\.codex\/hooks\//g, '.claude/hooks/');
  }
  if (Array.isArray(entry)) return entry.map((value) => rewriteHookEntry(value, direction));
  if (isPlainObject(entry)) {
    return Object.fromEntries(
      Object.entries(entry).map(([key, value]) => [key, rewriteHookEntry(value, direction)]),
    );
  }
  return entry;
}

export function missingHookEvents(
  source: Record<string, unknown>,
  targets: Record<string, unknown>[],
  direction?: MigrationDirection,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(source)
      .filter(([event]) => !targets.some((target) => Object.hasOwn(target, event)))
      .map(([event, entry]) => [event, direction ? rewriteHookEntry(entry, direction) : entry]),
  );
}

export function appendHookEvents(
  target: Record<string, unknown>,
  additions: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...target };
  for (const [event, value] of Object.entries(additions)) {
    if (!Object.hasOwn(result, event)) result[event] = value;
  }
  return result;
}

export async function hasMissingHookScripts(source: string, target: string): Promise<boolean> {
  let entries;
  try {
    entries = await fs.readdir(source, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      await fs.access(path.join(target, entry.name));
    } catch {
      return true;
    }
  }
  return false;
}
