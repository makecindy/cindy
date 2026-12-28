import { realpathSync } from 'node:fs';
import path from 'node:path';

import { editRuleFolder, isFileEditToolName } from '@cindy/maker-shared/permission-suggestion-scope';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function pathApiFor(value: string): typeof path.posix | null {
  if (/^[A-Za-z]:[\\/]/.test(value)) return path.win32;
  return /^\/(?!\/)/.test(value) ? path.posix : null;
}

export function claudeEditFolderRule(dir: string): string | null {
  const api = pathApiFor(dir);
  if (!api) return null;
  const normalized = api.normalize(dir);
  const rootLength = api === path.win32 ? 3 : 1;
  const segments = normalized.slice(rootLength).split(api.sep).filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((segment) => segment !== segment.trim() || /[?\r\n]/.test(segment))) return null;
  if (api === path.win32) segments.unshift(normalized[0].toLowerCase());
  return `//${segments.map((segment) => segment.replace(/[\\*[\]]/g, '\\$&')).join('/')}/**`;
}

function isInside(root: string, target: string): boolean {
  const api = pathApiFor(root);
  if (!api || pathApiFor(target) !== api) return false;
  const relative = api.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${api.sep}`) && !api.isAbsolute(relative));
}

function withRealPath(dir: string, onFailure?: (code: string) => void): string[] {
  try {
    return [...new Set([dir, realpathSync(dir)])];
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? 'UNKNOWN';
    if (code !== 'ENOENT' && code !== 'ENOTDIR') onFailure?.(code);
    return [dir];
  }
}

function suggestedDirectories(update: unknown): string[] {
  if (!isRecord(update) || update.type !== 'addDirectories' || !Array.isArray(update.directories)) return [];
  return update.directories.filter((dir): dir is string => typeof dir === 'string');
}

export function scopeClaudeSessionPermissionSuggestions(params: {
  toolName: string;
  input: unknown;
  suggestions: readonly unknown[] | null | undefined;
  workingDir: string;
  writableDirs: readonly string[];
  resolveRealPaths?: boolean;
  onRealPathFailure?: (code: string) => void;
}): readonly unknown[] | null | undefined {
  const { toolName, suggestions, workingDir } = params;
  if (!Array.isArray(suggestions)) return suggestions;
  const failures = new Set<string>();
  const reportFailure = (code: string) => {
    if (failures.has(code)) return;
    failures.add(code);
    params.onRealPathFailure?.(code);
  };
  const spellings = (dir: string) => (params.resolveRealPaths ? withRealPath(dir, reportFailure) : [dir]);
  const isType = (update: unknown, type: string) => isRecord(update) && update.type === type;

  if (!isFileEditToolName(toolName)) {
    return suggestions.flatMap((update) => {
      if (isType(update, 'setMode')) return [];
      if (!isType(update, 'addDirectories')) return [update];
      const outside = suggestedDirectories(update)
        .filter((dir) => !spellings(workingDir).some((root) => isInside(root, dir)));
      return outside.length > 0 ? [{ ...(update as Record<string, unknown>), directories: outside }] : [];
    });
  }

  const rest = suggestions.filter((update) => !isType(update, 'setMode') && !isType(update, 'addDirectories'));
  if (rest.length === suggestions.length) return suggestions;
  let folders = suggestions.flatMap(suggestedDirectories);
  if (folders.length === 0) {
    const input = isRecord(params.input) ? params.input : {};
    const rawTarget = input.file_path ?? input.notebook_path;
    const api = pathApiFor(workingDir);
    if (typeof rawTarget !== 'string' || !rawTarget || !api) return rest;
    const target = api.resolve(workingDir, rawTarget);
    const root = [workingDir, ...params.writableDirs]
      .find((dir) => spellings(dir).some((spelling) => isInside(spelling, target)));
    folders = spellings(root ?? api.dirname(target));
  }
  const rules = [...new Set(folders)].map(claudeEditFolderRule);
  if (rules.some((rule) => rule === null)) return rest;
  return [...rest, {
    type: 'addRules',
    behavior: 'allow',
    destination: 'session',
    rules: rules.map((ruleContent) => ({ toolName: 'Edit', ruleContent })),
  }];
}

export function claudeSessionEditFolders(updates: readonly unknown[]): string[] {
  if (!Array.isArray(updates)) return [];
  const folders = new Set<string>();
  for (const update of updates) {
    if (
      !isRecord(update) || update.type !== 'addRules' || update.behavior !== 'allow'
      || update.destination !== 'session' || !Array.isArray(update.rules)
    ) continue;
    for (const rule of update.rules) {
      if (!isRecord(rule) || rule.toolName !== 'Edit') continue;
      const folder = editRuleFolder(rule.ruleContent);
      if (folder) folders.add(folder);
    }
  }
  return [...folders];
}

export function claudeEditGranted(toolName: string, folders: readonly string[], input: unknown): boolean {
  return isFileEditToolName(toolName) && claudeEditInputInFolders(folders, input);
}

export function claudeEditInputInFolders(folders: readonly string[], input: unknown): boolean {
  if (folders.length === 0 || !isRecord(input)) return false;
  const rawTarget = input.file_path ?? input.notebook_path;
  if (typeof rawTarget !== 'string' || !rawTarget) return false;
  const api = pathApiFor(rawTarget);
  if (!api) return false;
  const target = api.resolve(rawTarget);
  const targets = [target, ...withRealPath(target)];
  return folders.some((folder) => pathApiFor(folder) === api && targets.some((candidate) => isInside(folder, candidate)));
}
