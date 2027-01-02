import { promises as fs, lstatSync, mkdirSync, readFileSync, opendirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createBotSkillFrontmatterReader, isFrontmatterBlock } from './botSkillFrontmatter.js';
import { invalidateBotSkillRuntime } from './botSkillRuntimeCache.js';
import { recordBotSkillTouch } from './botSkillMigrationState.js';
import { applySkillFolderFiles, listSkillFolderFiles, type BotSkillFile, type LocalBotSkillFile } from './botSkillFiles.js';
import { trackManualTeammateWrite, trackManualTeammateWriteSync } from './memoryTidyWriteActivityCore.js';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
export { unescapeFrontmatterValue } from './botSkillFrontmatter.js';

export interface BotSkillRecord {
  slug: string;
  name: string;
  description: string;
  updatedAt: string;
  body: string;
  dirPath: string;
  filePath: string;
  enabled?: boolean;
}

export type BotSkillSummary = Omit<BotSkillRecord, 'body'> & {
  frontmatterBytes: number;
  bodyStartLine: number;
  requiresDiscovery?: boolean;
};

export const BOT_SKILL_MAX_NAME_CHARS = 64;
export const BOT_SKILL_MAX_DESCRIPTION_CHARS = 280;
export const BOT_SKILL_MAX_BODY_BYTES = 64 * 1024;

export interface BotSkillWriteInput {
  name: string;
  description: string;
  body: string;
  slug?: string;
  now?: number;
  expectedUpdatedAt?: string | null;
}

export type BotSkillErrorCode =
  | 'INVALID_ARGS'
  | 'SKILL_NAME_UNUSABLE'
  | 'SKILL_BODY_TOO_LARGE'
  | 'SKILL_LIMIT_REACHED'
  | 'READ_FAILED'
  | 'NOT_FOUND'
  | 'OWNER_SCOPE_CHANGED';

export class BotSkillStoreError extends Error {
  constructor(
    readonly errorCode: BotSkillErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BotSkillStoreError';
  }
}

function botDirName(botId: string): string {
  const trimmed = botId.trim();
  if (!trimmed) throw new BotSkillStoreError('INVALID_ARGS', 'botId required');
  const safe = teammateFolderName(trimmed);
  if (!safe)
    throw new BotSkillStoreError('INVALID_ARGS', 'botId is not usable as a directory name');
  return safe;
}

export function botSkillRootDir(userDataDir: string, botId: string): string {
  return path.join(userDataDir, 'bots', botDirName(botId));
}

const projectSkillDirs = new Map<string, string>();

export function setBotProjectSkillsDir(userDataDir: string, botId: string, enabled: boolean): void {
  const root = botSkillRootDir(userDataDir, botId);
  const next = enabled ? path.join(root, 'workspace', '.agents', 'skills') : undefined;
  if (projectSkillDirs.get(root) === next) return;
  const previous = projectSkillDirs.get(root);
  if (next) projectSkillDirs.set(root, next);
  else projectSkillDirs.delete(root);
  invalidateBotSkillCaches(root);
  if (previous) invalidateBotSkillRuntime(path.dirname(previous));
}

function invalidateBotSkillCaches(root: string): void {
  invalidateBotSkillRuntime(root);
  const project = projectSkillDirs.get(root);
  if (project) invalidateBotSkillRuntime(path.dirname(project));
}

export function botSkillsDir(userDataDir: string, botId: string): string {
  const root = botSkillRootDir(userDataDir, botId);
  return projectSkillDirs.get(root) ?? path.join(root, 'skills');
}

export function normalizeBotSkillSlug(value: string): string | null {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, BOT_SKILL_MAX_NAME_CHARS);
  return /^[a-z0-9][a-z0-9-]*$/.test(slug) ? slug : null;
}

function resolveSkillDir(userDataDir: string, botId: string, slug: string, enabled = true): string {
  const root = path.resolve(enabled ? botSkillsDir(userDataDir, botId) : path.join(botSkillRootDir(userDataDir, botId), 'disabled-skills'));
  const resolved = path.resolve(root, slug);
  const relative = path.relative(root, resolved);
  if (
    !relative ||
    relative.startsWith('..') ||
    path.isAbsolute(relative) ||
    relative.includes(path.sep)
  ) {
    throw new BotSkillStoreError('INVALID_ARGS', `unsafe skill slug: ${slug}`);
  }
  return resolved;
}

function escapeFrontmatterValue(value: string): string {
  return `"${value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/[\r\n]+/g, ' ')}"`;
}

export function renderBotSkillFile(input: {
  slug: string;
  name: string;
  description: string;
  updatedAt: string;
  body: string;
}): string {
  const frontmatter = [
    '---',
    `name: ${escapeFrontmatterValue(input.slug)}`,
    `description: ${escapeFrontmatterValue(input.description)}`,
    'metadata:',
    `  displayName: ${escapeFrontmatterValue(input.name)}`,
    `  updatedAt: ${escapeFrontmatterValue(input.updatedAt)}`,
    '---',
  ].join('\n');
  return `${frontmatter}\n\n${input.body.trim()}\n`;
}

export function patchCustomBotSkillSource(source: string,
  edit: { name: string; description: string; body: string; updatedAt: string }): string | null {
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(source.replace(/\r\n/g, '\n'));
  if (!match) return null;
  const lines = match[1].split('\n');
  let section = '';
  const custom = lines.some((line) => {
    if (!line.trim()) return false;
    const key = line.slice(0, line.indexOf(':')).trim();
    if (!/^\s/.test(line)) { section = key; return !['name', 'description', 'metadata'].includes(key); }
    return section !== 'metadata' || !['displayName', 'updatedAt'].includes(key);
  });
  if (!custom) return null;
  const unsupported = () => new BotSkillStoreError('INVALID_ARGS', 'This skill keeps a multi-line description or metadata; edit it in its SKILL.md');
  const at = lines.findIndex((line) => line.startsWith('description:'));
  const current = at < 0 ? '' : lines[at].slice('description:'.length);
  if (at >= 0 && (isFrontmatterBlock(current) || /^\s/.test(lines[at + 1] ?? ''))) {
    if (parseBotSkillFile(source).description !== edit.description) throw unsupported();
  } else {
    const description = `description: ${escapeFrontmatterValue(edit.description)}`;
    if (at >= 0) lines[at] = description; else lines.splice(1, 0, description);
  }
  let meta = lines.findIndex((line) => line.startsWith('metadata:'));
  if (meta < 0) { lines.push('metadata:'); meta = lines.length - 1; }
  else if (lines[meta].slice('metadata:'.length).trim()) throw unsupported();
  let end = meta + 1;
  while (end < lines.length && /^\s/.test(lines[end])) end++;
  for (const [key, value] of [['displayName', edit.name], ['updatedAt', edit.updatedAt]] as const) {
    const line = `  ${key}: ${escapeFrontmatterValue(value)}`;
    const existing = lines.slice(meta + 1, end).findIndex((child) => child.trim().startsWith(`${key}:`));
    if (existing >= 0) {
      const index = meta + 1 + existing;
      if (isFrontmatterBlock(lines[index].slice(lines[index].indexOf(':') + 1))) throw unsupported();
      lines[index] = line;
    } else {
      lines.splice(end, 0, line);
      end++;
    }
  }
  const patched = `---\n${lines.join('\n')}\n---\n\n${edit.body.trim()}\n`;
  if (Buffer.byteLength(parseBotSkillFile(patched).body, 'utf8') > BOT_SKILL_MAX_BODY_BYTES)
    throw new BotSkillStoreError('SKILL_BODY_TOO_LARGE', 'Skill body too large');
  return patched;
}

export function parseBotSkillFile(source: string): {
  name: string;
  description: string;
  updatedAt: string;
  body: string;
} {
  const normalized = source.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) return { name: '', description: '', updatedAt: '', body: normalized.trim() };
  const metadata = createBotSkillFrontmatterReader();
  for (const line of match[1].split('\n')) metadata.line(line);
  const fields = metadata.finish();
  return {
    name: fields.get('displayName') ?? fields.get('name') ?? '',
    description: fields.get('description') ?? '',
    updatedAt: fields.get('updatedAt') ?? '',
    body: normalized.slice(match[0].length).trim(),
  };
}

export async function readCompatibleBotSkillSource(filePath: string, slug: string, persist = true): Promise<string> {
  const source = await fs.readFile(filePath, 'utf8');
  const normalized = source.replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?/.exec(normalized);
  if (!match) return source;
  const lines = match[1].split('\n');
  const keys = lines.map((line) => line.slice(0, line.indexOf(':')).trim());
  if (
    lines.some((line) => /^\s/.test(line) || line.indexOf(':') <= 0 || isFrontmatterBlock(line.slice(line.indexOf(':') + 1))) ||
    keys.length !== 3 ||
    !['name', 'description', 'updatedAt'].every((key) => keys.includes(key))
  ) {
    return source;
  }
  const parsed = parseBotSkillFile(source);
  const migrated = renderBotSkillFile({
    slug,
    name: parsed.name || slug,
    description: parsed.description,
    updatedAt: parsed.updatedAt,
    body: parsed.body,
  });
  if (persist) {
    const skillsDir = path.dirname(path.dirname(filePath));
    const agentsDir = path.dirname(skillsDir);
    const workspace = path.basename(skillsDir) === 'skills' && path.basename(agentsDir) === '.agents'
      ? path.dirname(agentsDir)
      : null;
    await trackManualTeammateWrite({ workspace }, async () => {
      await fs.writeFile(filePath, migrated, 'utf8');
      invalidateBotSkillCaches(path.dirname(path.dirname(path.dirname(filePath))));
    });
  }
  return migrated;
}

function renderPluginManifest(botId: string): string {
  return `${JSON.stringify(
    {
      name: `cindy-bot-${botDirName(botId)}`,
      description: 'Skills this Cindy Bot learned for itself.',
      version: '1.0.0',
    },
    null,
    2,
  )}\n`;
}

async function ensureLayout(userDataDir: string, botId: string): Promise<void> {
  const root = botSkillRootDir(userDataDir, botId);
  await fs.mkdir(path.join(root, 'skills'), { recursive: true });
  await fs.mkdir(path.join(root, '.claude-plugin'), { recursive: true });
  await fs.writeFile(
    path.join(root, '.claude-plugin', 'plugin.json'),
    renderPluginManifest(botId),
    'utf8',
  );
}

export interface BotSkillAccess {
  projectMode: boolean;
  workspace?: string;
  assertWritable?: () => void;
}

function settingsSkillRoot(userDataDir: string, botId: string, enabled: boolean, access?: BotSkillAccess) {
  const home = botSkillRootDir(userDataDir, botId);
  return enabled
    ? access ? access.projectMode ? path.join(access.workspace ?? path.join(home, 'workspace'), '.agents', 'skills')
      : path.join(home, 'skills') : botSkillsDir(userDataDir, botId)
    : path.join(home, 'disabled-skills');
}

function settingsSkillAnchor(userDataDir: string, enabled: boolean, access?: BotSkillAccess): string {
  return (enabled && access?.projectMode && access.workspace) || userDataDir;
}

export function assertBotSkillDirectory(anchor: string, directory: string): void {
  const relative = path.relative(anchor, directory);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new BotSkillStoreError('INVALID_ARGS', 'Invalid skill location');
  }
  let current = anchor;
  for (const segment of relative.split(path.sep)) {
    current = path.join(current, segment);
    try {
      if (!lstatSync(current).isDirectory()) throw new BotSkillStoreError('INVALID_ARGS', 'Skill location is not a directory');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function settingsSkillDir(userDataDir: string, botId: string, slug: string, enabled: boolean, access?: BotSkillAccess) {
  if (!access) return resolveSkillDir(userDataDir, botId, slug, enabled);
  if (!slug || slug.startsWith('.') || /[/\\:\0]/.test(slug) || (process.platform === 'win32' && /[. ]$/.test(slug))) {
    throw new BotSkillStoreError('INVALID_ARGS', 'Invalid skill slug');
  }
  const result = path.join(settingsSkillRoot(userDataDir, botId, enabled, access), slug);
  assertBotSkillDirectory(settingsSkillAnchor(userDataDir, enabled, access), result);
  return result;
}

async function readSkillFilePath(skillDir: string, unlinked = false, strict = false): Promise<string | null> {
  for (const candidate of ['SKILL.md', 'skill.md']) {
    const filePath = path.join(skillDir, candidate);
    try {
      if ((await (unlinked ? fs.lstat(filePath) : fs.stat(filePath))).isFile()) return filePath;
    } catch (error) {
      if (strict && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}

export async function listBotSkills(
  userDataDir: string,
  botId: string,
  includeDisabled = true,
  enabled = true,
  access?: BotSkillAccess,
  unreadable?: Set<string>,
): Promise<BotSkillSummary[]> {
  const dir = settingsSkillRoot(userDataDir, botId, enabled, access);
  if (access) assertBotSkillDirectory(settingsSkillAnchor(userDataDir, enabled, access), dir);
  const out = await listBotSkillsInDirectory(dir, enabled, access !== undefined, undefined, unreadable);
  if (includeDisabled && enabled) out.push(...await listBotSkills(userDataDir, botId, false, false, access, unreadable));
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export async function listBotSkillsInDirectory(dir: string, enabled: boolean, readOnly: boolean,
  includeSlug?: (slug: string) => boolean,
  unreadable?: Set<string>,
): Promise<BotSkillSummary[]> {
  let entries: string[];
  try {
    entries = (await fs.readdir(dir, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch (error) {
    if (unreadable && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new BotSkillStoreError('READ_FAILED', 'Could not list personal skills');
    }
    return [];
  }
  const out: BotSkillSummary[] = [];
  for (const slug of entries.sort()) {
    if (includeSlug && !includeSlug(slug)) continue;
    const skillDir = path.join(dir, slug);
    let filePath: string | null;
    let parsed: ReturnType<typeof parseBotSkillFile>;
    let frontmatterBytes: number;
    let bodyStartLine: number;
    try {
      filePath = await readSkillFilePath(skillDir, readOnly, unreadable !== undefined);
      if (!filePath) continue;
      const source = await readCompatibleBotSkillSource(filePath, slug, !readOnly);
      parsed = parseBotSkillFile(source);
      const header = /^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/.exec(source)?.[0] ?? '';
      frontmatterBytes = Buffer.byteLength(header || source);
      bodyStartLine = header ? header.split('\n').length : 1;
    } catch {
      unreadable?.add(slug);
      continue;
    }
    out.push({
      slug,
      name: parsed.name || slug,
      description: parsed.description,
      updatedAt: parsed.updatedAt,
      dirPath: skillDir,
      filePath,
      frontmatterBytes,
      bodyStartLine,
      ...(enabled ? {} : { enabled: false }),
    });
  }
  return out;
}

export async function readBotSkill(
  userDataDir: string,
  botId: string,
  slug: string,
  access?: BotSkillAccess,
): Promise<BotSkillRecord | null> {
  let skillDir = settingsSkillDir(userDataDir, botId, slug, true, access);
  let filePath = await readSkillFilePath(skillDir, access !== undefined);
  let enabled = true;
  if (!filePath) {
    enabled = false;
    skillDir = settingsSkillDir(userDataDir, botId, slug, false, access);
    filePath = await readSkillFilePath(skillDir, access !== undefined);
  }
  if (!filePath) return null;
  const parsed = parseBotSkillFile(await readCompatibleBotSkillSource(filePath, slug, access === undefined));
  return {
    slug,
    name: parsed.name || slug,
    description: parsed.description,
    updatedAt: parsed.updatedAt,
    body: parsed.body,
    dirPath: skillDir,
    filePath,
    ...(enabled ? {} : { enabled: false }),
  };
}

function writeSettingsSkill(userDataDir: string, botId: string, skillDir: string, source: string, anchor: string, assertWritable: () => void) {
  assertBotSkillDirectory(anchor, skillDir);
  const manifestDir = path.join(botSkillRootDir(userDataDir, botId), '.claude-plugin');
  assertBotSkillDirectory(userDataDir, manifestDir);
  assertWritable();
  mkdirSync(manifestDir, { recursive: true });
  try { writeFileSync(path.join(manifestDir, 'plugin.json'), renderPluginManifest(botId), { flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  mkdirSync(skillDir, { recursive: true });
  const temporary = path.join(skillDir, `.skill-${randomUUID()}.tmp`);
  writeFileSync(temporary, source, { flag: 'wx' });
  try {
    recordBotSkillTouch(path.dirname(skillDir), path.basename(skillDir));
    renameSync(temporary, path.join(skillDir, 'SKILL.md'));
  }
  finally { rmSync(temporary, { force: true }); }
  invalidateBotSkillCaches(botSkillRootDir(userDataDir, botId));
}

export async function saveBotSkillSettings(userDataDir: string, botId: string, input: BotSkillWriteInput & { slug: string },
  access: BotSkillAccess & { assertWritable: () => void },
  patch: (source: string, updatedAt: string) => string | null,
): Promise<void> {
  await withBotSkillWrite(botSkillRootDir(userDataDir, botId), async () => {
    access.assertWritable();
    const current = await readBotSkill(userDataDir, botId, input.slug, access);
    access.assertWritable();
    if (!current && normalizeBotSkillSlug(input.slug) !== input.slug) {
      throw new BotSkillStoreError('INVALID_ARGS', 'Invalid new skill slug');
    }
    if (input.expectedUpdatedAt !== undefined && current?.updatedAt !== input.expectedUpdatedAt) {
      throw new BotSkillStoreError('INVALID_ARGS', 'Skill changed during review');
    }
    const skillDir = settingsSkillDir(userDataDir, botId, input.slug, current?.enabled !== false, access);
    const updatedAt = new Date(Math.max(Date.now(), (Date.parse(current?.updatedAt ?? '') || 0) + 1)).toISOString();
    const patched = current
      ? patch(await readCompatibleBotSkillSource(current.filePath, input.slug, false), updatedAt)
      : null;
    trackManualTeammateWriteSync({ botId, workspace: access.workspace }, () => {
      writeSettingsSkill(userDataDir, botId, skillDir,
        patched ?? renderBotSkillFile({ ...normalizeBotSkillWriteInput(input, current?.slug), updatedAt }),
        settingsSkillAnchor(userDataDir, current?.enabled !== false, access), access.assertWritable);
    });
  });
}

function normalizeBotSkillWriteInput(input: BotSkillWriteInput, existingSlug?: string): {
  name: string;
  description: string;
  body: string;
  slug: string;
  updatedAt: string;
} {
  const name = input.name.trim();
  const description = input.description.trim();
  const body = input.body.trim();
  if (!name || !description || !body) {
    throw new BotSkillStoreError('INVALID_ARGS', 'name / description / body are all required');
  }
  if (name.length > BOT_SKILL_MAX_NAME_CHARS) {
    throw new BotSkillStoreError(
      'INVALID_ARGS',
      `name is at most ${BOT_SKILL_MAX_NAME_CHARS} characters`,
    );
  }
  if (description.length > BOT_SKILL_MAX_DESCRIPTION_CHARS) {
    throw new BotSkillStoreError(
      'INVALID_ARGS',
      `description is at most ${BOT_SKILL_MAX_DESCRIPTION_CHARS} characters`,
    );
  }
  if (Buffer.byteLength(body, 'utf8') > BOT_SKILL_MAX_BODY_BYTES) {
    throw new BotSkillStoreError(
      'SKILL_BODY_TOO_LARGE',
      `body is at most ${BOT_SKILL_MAX_BODY_BYTES} bytes`,
    );
  }
  const slug = existingSlug ?? normalizeBotSkillSlug(input.slug?.trim() || name);
  if (!slug) {
    throw new BotSkillStoreError(
      'SKILL_NAME_UNUSABLE',
      'name could not be turned into a directory-safe slug; pass an explicit ASCII slug',
    );
  }
  return {
    name,
    description,
    body,
    slug,
    updatedAt: new Date(input.now ?? Date.now()).toISOString(),
  };
}

export async function seedBotSkillIfMissing(
  userDataDir: string,
  botId: string,
  input: BotSkillWriteInput,
  assertWritable?: () => void,
): Promise<{ record: BotSkillRecord; created: boolean }> {
  assertWritable?.();
  const normalized = normalizeBotSkillWriteInput(input);
  const existing = await readBotSkill(userDataDir, botId, normalized.slug);
  if (existing) return { record: existing, created: false };

  assertWritable?.();
  await ensureLayout(userDataDir, botId);
  assertWritable?.();
  const skillDir = resolveSkillDir(userDataDir, botId, normalized.slug);
  await fs.mkdir(skillDir, { recursive: true });
  assertWritable?.();
  const filePath = path.join(skillDir, 'SKILL.md');
  try {
    await trackManualTeammateWrite({ botId }, async () => {
      await fs.writeFile(filePath, renderBotSkillFile(normalized), { encoding: 'utf8', flag: 'wx' });
      invalidateBotSkillCaches(botSkillRootDir(userDataDir, botId));
    });
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code !== 'EEXIST') throw cause;
    const raced = await readBotSkill(userDataDir, botId, normalized.slug);
    if (!raced) throw cause;
    return { record: raced, created: false };
  }
  return {
    record: {
      slug: normalized.slug,
      name: normalized.name,
      description: normalized.description,
      updatedAt: normalized.updatedAt,
      body: normalized.body,
      dirPath: skillDir,
      filePath,
    },
    created: true,
  };
}

const skillWrites = new Map<string, Promise<unknown>>();
export async function withBotSkillWrite<T>(root: string, action: () => Promise<T>): Promise<T> {
  const pending = (skillWrites.get(root) ?? Promise.resolve()).catch(() => {}).then(action);
  skillWrites.set(root, pending);
  try { return await pending; }
  finally { if (skillWrites.get(root) === pending) skillWrites.delete(root); }
}

export async function saveBotSkill(
  userDataDir: string, botId: string, input: BotSkillWriteInput,
): Promise<{ record: BotSkillRecord; created: boolean }> {
  return withBotSkillWrite(botSkillRootDir(userDataDir, botId), () => writeBotSkill(userDataDir, botId, input));
}
async function strictSkillFilePath(skillDir: string): Promise<string | null> {
  for (const candidate of ['SKILL.md', 'skill.md']) {
    const filePath = path.join(skillDir, candidate);
    try {
      if ((await fs.stat(filePath)).isFile()) return filePath;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
    }
  }
  return null;
}

export async function readBotSkillSource(userDataDir: string, botId: string, slug: string): Promise<string | null> {
  const filePath = await strictSkillFilePath(resolveSkillDir(userDataDir, botId, slug))
    ?? await strictSkillFilePath(resolveSkillDir(userDataDir, botId, slug, false));
  return filePath ? readCompatibleBotSkillSource(filePath, slug) : null;
}

export async function listBotSkillSources(userDataDir: string, botId: string): Promise<Array<{ slug: string; source: string; enabled: boolean }>> {
  const out: Array<{ slug: string; source: string; enabled: boolean }> = [];
  for (const enabled of [true, false]) {
    const dir = enabled ? botSkillsDir(userDataDir, botId) : path.join(botSkillRootDir(userDataDir, botId), 'disabled-skills');
    const entries = await fs.readdir(dir, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error?.code === 'ENOENT') return [];
      throw error;
    });
    for (const entry of entries.filter(item => item.isDirectory() && !item.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
      const filePath = await strictSkillFilePath(path.join(dir, entry.name));
      if (!filePath) continue;
      out.push({ slug: entry.name, source: await readCompatibleBotSkillSource(filePath, entry.name), enabled });
    }
  }
  return out;
}

const WINDOWS_RESERVED_SKILL_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export interface SkillRestorePlan {
  conflicts: Set<string>;
  skipTombstones: Set<string>;
  skipSkillFileTombstones: Set<string>;
}

export function isRestorableSkillName(slug: string): boolean {
  if (normalizeBotSkillSlug(slug) === slug) return true;
  return slug.length <= BOT_SKILL_MAX_NAME_CHARS && /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(slug)
    && !WINDOWS_RESERVED_SKILL_NAME.test(slug);
}

export function isRemovableSkillName(slug: string): boolean {
  return !!slug && slug !== '.' && slug !== '..' && !/[/\\\0]/.test(slug);
}

export async function inspectSkillRestoreNames(
  userDataDir: string,
  botId: string,
  liveNames: readonly string[],
  tombstoneNames: readonly string[] = [],
  platform: NodeJS.Platform = process.platform,
  skillFileTombstoneNames: readonly string[] = tombstoneNames,
): Promise<SkillRestorePlan> {
  const conflicts = new Set<string>();
  const skipTombstones = new Set<string>();
  const skipSkillFileTombstones = new Set<string>();
  if (platform !== 'win32' && platform !== 'darwin') {
    return { conflicts, skipTombstones, skipSkillFileTombstones };
  }
  const liveByLower = new Map<string, Set<string>>();
  for (const name of liveNames) {
    const lower = name.toLowerCase();
    const bucket = liveByLower.get(lower) ?? new Set<string>();
    bucket.add(name);
    liveByLower.set(lower, bucket);
  }
  for (const bucket of liveByLower.values()) {
    if (bucket.size > 1) {
      for (const name of bucket) conflicts.add(name);
    }
  }
  const localByLower = new Map<string, Set<string>>();
  if (liveByLower.size || tombstoneNames.length || skillFileTombstoneNames.length) {
    for (const dir of [botSkillsDir(userDataDir, botId), path.join(botSkillRootDir(userDataDir, botId), 'disabled-skills')]) {
      const entries = await fs.readdir(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      for (const name of entries) {
        const lower = name.toLowerCase();
        const bucket = localByLower.get(lower) ?? new Set<string>();
        bucket.add(name);
        localByLower.set(lower, bucket);
      }
    }
  }
  const unusableOnWindows = (name: string) => platform === 'win32' && /[. ]$|:/.test(name);
  const deletedLocalNames = new Set(tombstoneNames);
  for (const name of liveNames) {
    const local = localByLower.get(name.toLowerCase());
    if (local && [...local].some(existing => existing !== name && !deletedLocalNames.has(existing))) {
      conflicts.add(name);
    }
  }
  for (const name of tombstoneNames) {
    const lower = name.toLowerCase();
    const live = liveByLower.get(lower);
    const local = localByLower.get(lower);
    const hasExactLocal = Boolean(local?.has(name));
    const hasOtherLive = Boolean(live && [...live].some(other => other !== name));
    const hasOtherLocal = Boolean(local && [...local].some(other => other !== name));
    const cloudConflicted = Boolean(live && live.size > 1);
    if (unusableOnWindows(name) || (!hasExactLocal && (hasOtherLive || hasOtherLocal)) || (hasExactLocal && cloudConflicted)) {
      skipTombstones.add(name);
    }
  }
  for (const name of skillFileTombstoneNames) {
    const lower = name.toLowerCase();
    const live = liveByLower.get(lower);
    const local = localByLower.get(lower);
    if (
      unusableOnWindows(name)
      || (live && [...live].some(other => other !== name))
      || (local && !local.has(name) && [...local].some(other => other !== name))
    ) {
      skipSkillFileTombstones.add(name);
    }
  }
  return { conflicts, skipTombstones, skipSkillFileTombstones };
}

export async function saveBotSkillSource(userDataDir: string, botId: string, slug: string, source: string,
  options: { enabled?: boolean; expectedUpdatedAt?: string; restore?: boolean } = {}): Promise<void> {
  if (options.restore ? !isRestorableSkillName(slug) : normalizeBotSkillSlug(slug) !== slug) {
    throw new BotSkillStoreError('INVALID_ARGS', 'Invalid skill slug');
  }
  const key = botSkillRootDir(userDataDir, botId);
  const pending = (skillWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const previous = await readBotSkill(userDataDir, botId, slug);
    if (options.expectedUpdatedAt !== undefined && (previous?.updatedAt ?? null) !== options.expectedUpdatedAt)
      throw new BotSkillStoreError('INVALID_ARGS', 'Skill changed during review');
    await trackManualTeammateWrite({ botId }, async () => {
      await ensureLayout(userDataDir, botId);
      const enabled = options.enabled ?? previous?.enabled !== false;
      const skillDir = resolveSkillDir(userDataDir, botId, slug, enabled);
      if (previous && (previous.enabled !== false) !== enabled) {
        await fs.mkdir(path.dirname(skillDir), { recursive: true });
        await fs.rename(resolveSkillDir(userDataDir, botId, slug, !enabled), skillDir);
      }
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, 'SKILL.md'), source, 'utf8');
      invalidateBotSkillCaches(key);
    });
  });
  skillWrites.set(key, pending);
  try { await pending; }
  finally { if (skillWrites.get(key) === pending) skillWrites.delete(key); }
}

export async function listBotSkillFiles(userDataDir: string, botId: string, slug: string, enabled: boolean): Promise<LocalBotSkillFile[]> {
  return listSkillFolderFiles(resolveSkillDir(userDataDir, botId, slug, enabled));
}

export async function readBotSkillFiles(userDataDir: string, botId: string, slug: string): Promise<LocalBotSkillFile[]> {
  const skill = await readBotSkill(userDataDir, botId, slug);
  return skill ? listBotSkillFiles(userDataDir, botId, slug, skill.enabled !== false) : [];
}

export async function applyBotSkillFiles(userDataDir: string, botId: string, slug: string, files: BotSkillFile[],
  fetch: (file: BotSkillFile) => Promise<string | null>, options: { removeOthers: boolean; keep?: string[] }): Promise<string[]> {
  const key = botSkillRootDir(userDataDir, botId);
  const pending = (skillWrites.get(key) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const previous = await readBotSkill(userDataDir, botId, slug);
    if (!previous) return [];
    const missing = await trackManualTeammateWrite({ botId }, async () => {
      const result = await applySkillFolderFiles(resolveSkillDir(userDataDir, botId, slug, previous.enabled !== false), files, fetch, options);
      invalidateBotSkillCaches(key);
      return result;
    });
    return missing;
  });
  skillWrites.set(key, pending);
  try { return await pending; }
  finally { if (skillWrites.get(key) === pending) skillWrites.delete(key); }
}

export async function setBotSkillEnabled(userDataDir: string, botId: string, slug: string, enabled: boolean, access?: BotSkillAccess): Promise<void> {
  if (!access && normalizeBotSkillSlug(slug) !== slug) throw new BotSkillStoreError('INVALID_ARGS', 'Invalid skill slug');
  const key = botSkillRootDir(userDataDir, botId);
  await withBotSkillWrite(key, async () => {
    access?.assertWritable?.();
    const previous = await readBotSkill(userDataDir, botId, slug, access);
    if (!previous) throw new BotSkillStoreError('NOT_FOUND', 'Skill does not exist');
    if ((previous.enabled !== false) === enabled) return;
    const skillDir = settingsSkillDir(userDataDir, botId, slug, enabled, access);
    const source = settingsSkillDir(userDataDir, botId, slug, !enabled, access);
    await trackManualTeammateWrite({ botId, workspace: access?.workspace }, async () => {
      if (access?.assertWritable) {
        access.assertWritable();
        mkdirSync(path.dirname(skillDir), { recursive: true });
        recordBotSkillTouch(path.dirname(skillDir), slug);
        renameSync(source, skillDir);
      } else {
        await fs.mkdir(path.dirname(skillDir), { recursive: true });
        await fs.rename(source, skillDir);
      }
      invalidateBotSkillCaches(key);
    });
  });
}

async function writeBotSkill(
  userDataDir: string,
  botId: string,
  input: BotSkillWriteInput,
): Promise<{ record: BotSkillRecord; created: boolean }> {
  const { name, description, body, slug, updatedAt } = normalizeBotSkillWriteInput(input);
  const previous = await readBotSkill(userDataDir, botId, slug);
  if (input.expectedUpdatedAt !== undefined && (previous?.updatedAt ?? null) !== input.expectedUpdatedAt)
    throw new BotSkillStoreError('INVALID_ARGS', 'Skill changed during review');
  const created = !previous;
  const skillDir = resolveSkillDir(userDataDir, botId, slug, previous?.enabled !== false);
  const filePath = path.join(skillDir, 'SKILL.md');
  await trackManualTeammateWrite({ botId }, async () => {
    await ensureLayout(userDataDir, botId);
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      filePath,
      renderBotSkillFile({ slug, name, description, updatedAt, body }),
      'utf8',
    );
    invalidateBotSkillCaches(botSkillRootDir(userDataDir, botId));
  });
  return {
    record: { slug, name, description, updatedAt, body, dirPath: skillDir, filePath, ...(previous?.enabled === false ? { enabled: false } : {}) },
    created,
  };
}

export function validateBotSkillFiles(slug: string,
  files: readonly { name: string; bytes: Buffer; executable: boolean; interpreterLink?: string }[]): void {
  if (!normalizeBotSkillSlug(slug) || normalizeBotSkillSlug(slug) !== slug)
    throw new BotSkillStoreError('INVALID_ARGS', 'Invalid imported skill');
  const entrypoint = files.find(file => file.name === 'SKILL.md');
  if (!entrypoint || !entrypoint.bytes.length)
    throw new BotSkillStoreError('SKILL_BODY_TOO_LARGE', 'Invalid skill entrypoint');
  for (const file of files) {
    if (file.name.includes('\\') || file.name.split('/').some(part => !part || part === '.' || part === '..') || path.isAbsolute(file.name))
      throw new BotSkillStoreError('INVALID_ARGS', 'Invalid skill resource');
    if (file.interpreterLink && (!/^(?:\.venv|venv)\/(?:bin|Scripts)\/python(?:[23](?:\.\d+)?)?(?:\.exe)?$/.test(file.name) || !path.isAbsolute(file.interpreterLink)))
      throw new BotSkillStoreError('INVALID_ARGS', 'Invalid imported interpreter');
  }
}

type ImportStandard = { standard: string; layer(source: string): string };

function publishOverStarter(home: string, initial: string, target: string, staged: string, standard: string): boolean {
  const pristine = (dir: string) => {
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) return false;
    const folder = opendirSync(dir);
    try {
      const first = folder.readSync();
      if (first?.name !== 'SKILL.md' || !first.isFile() || folder.readSync()) return false;
    } finally { folder.closeSync(); }
    const file = path.join(dir, 'SKILL.md');
    return lstatSync(file).size === Buffer.byteLength(standard) && readFileSync(file, 'utf8') === standard;
  };
  const root = realpathSync(home);
  for (const dir of new Set([path.dirname(initial), path.dirname(target), path.dirname(staged)])) {
    if (realpathSync(dir) !== path.join(root, path.relative(home, dir))) throw new Error('Invalid imported skill location');
  }
  if (!pristine(initial) || (initial !== target && lstatSync(target, { throwIfNoEntry: false }))) return false;
  const backup = `${staged}-starter`;
  renameSync(initial, backup);
  try {
    if (!pristine(backup)) throw new Error('Imported skill was edited');
    renameSync(staged, target);
  } catch (error) {
    renameSync(backup, initial);
    throw error;
  }
  unlinkSync(path.join(backup, 'SKILL.md'));
  rmdirSync(backup);
  return true;
}

export async function importBotSkillFiles(userDataDir: string, botId: string, slug: string,
  files: readonly { name: string; bytes: Buffer; executable: boolean; interpreterLink?: string }[], assertOwner: () => void, enabled = true, standard?: ImportStandard): Promise<void> {
  validateBotSkillFiles(slug, files);
  await importBotSkillDirectory(userDataDir, botId, slug, async temporary => {
    for (const file of files) {
      const output = path.join(temporary, ...file.name.split('/'));
      await fs.mkdir(path.dirname(output), { recursive: true, mode: 0o700 });
      assertOwner();
      if (file.interpreterLink) await fs.symlink(file.interpreterLink, output, 'file');
      else await fs.writeFile(output, file.bytes, { flag: 'wx', mode: file.executable ? 0o700 : 0o600 });
    }
  }, assertOwner, enabled, standard);
}

export async function importBotSkillDirectory(userDataDir: string, botId: string, slug: string,
  populate: (temporary: string) => Promise<void>, assertOwner: () => void, enabled = true, standard?: ImportStandard): Promise<void> {
  if (!normalizeBotSkillSlug(slug) || normalizeBotSkillSlug(slug) !== slug) throw new BotSkillStoreError('INVALID_ARGS', 'Invalid imported skill');
  await ensureLayout(userDataDir, botId);
  assertOwner();
  const projectStandard = projectSkillDirs.has(botSkillRootDir(userDataDir, botId)) ? standard : undefined;
  try {
    await fs.lstat(resolveSkillDir(userDataDir, botId, slug, !enabled));
    if (!projectStandard || enabled) throw new BotSkillStoreError('INVALID_ARGS', 'Imported skill conflicts with an existing skill');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const target = resolveSkillDir(userDataDir, botId, slug, enabled);
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temporary = path.join(botSkillRootDir(userDataDir, botId), `.import-skill-${randomUUID()}`);
  await fs.mkdir(temporary, { mode: 0o700 });
  try {
    await populate(temporary);
    const manifest = await fs.lstat(path.join(temporary, 'SKILL.md'));
    if (!manifest.isFile() || !manifest.size) throw new BotSkillStoreError('INVALID_ARGS', 'Invalid imported skill entrypoint');
    if (projectStandard) {
      if (manifest.size > 2 * BOT_SKILL_MAX_BODY_BYTES) throw new BotSkillStoreError('SKILL_BODY_TOO_LARGE', 'Skill body too large');
      const entry = path.join(temporary, 'SKILL.md');
      const source = await fs.readFile(entry, 'utf8');
      await fs.writeFile(entry, projectStandard.layer(source));
      assertOwner();
      if (trackManualTeammateWriteSync({ botId }, () => publishOverStarter(userDataDir, resolveSkillDir(userDataDir, botId, slug, true), target, temporary, projectStandard.standard))) {
        invalidateBotSkillCaches(botSkillRootDir(userDataDir, botId));
        return;
      }
      if (!enabled && await fs.lstat(resolveSkillDir(userDataDir, botId, slug, true)).catch(e => {
        if (e.code === 'ENOENT') return null;
        throw e;
      })) throw new BotSkillStoreError('INVALID_ARGS', 'Imported skill conflicts with an existing skill');
    }
    assertOwner();
    try {
      await trackManualTeammateWrite({ botId }, async () => {
        await fs.rename(temporary, target);
        invalidateBotSkillCaches(botSkillRootDir(userDataDir, botId));
      });
    }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      if (!(await fs.lstat(target)).isDirectory()) throw new BotSkillStoreError('INVALID_ARGS', 'Invalid imported skill folder');
      await compareImportedSkillDirectory(temporary, target, assertOwner);
    }
    assertOwner();
  } finally { await fs.rm(temporary, { recursive: true, force: true }); }
}

async function compareImportedSkillDirectory(source: string, target: string, assertOwner: () => void): Promise<void> {
  const changed = () => new BotSkillStoreError('INVALID_ARGS', 'Imported skill was edited');
  for await (const entry of await fs.opendir(source)) {
    assertOwner();
    const left = path.join(source, entry.name), right = path.join(target, entry.name);
    const a = await fs.lstat(left), b = await fs.lstat(right);
    if (a.isSymbolicLink()) {
      if (!b.isSymbolicLink() || await fs.readlink(left) !== await fs.readlink(right)) throw new BotSkillStoreError('INVALID_ARGS', 'Imported interpreter was edited');
    } else if (a.isDirectory()) {
      if (!b.isDirectory()) throw changed();
      await compareImportedSkillDirectory(left, right, assertOwner);
    } else {
      if (!a.isFile() || !b.isFile() || a.size !== b.size || process.platform !== 'win32' && (a.mode & 0o111) !== (b.mode & 0o111)) throw changed();
      const x = await fs.open(left, 'r');
      try {
        const y = await fs.open(right, 'r');
        try {
          const bx = Buffer.alloc(64 * 1024), by = Buffer.alloc(bx.length);
          for (let offset = 0; offset < a.size;) {
            assertOwner();
            const count = Math.min(bx.length, a.size - offset);
            const rx = await x.read(bx, 0, count, offset), ry = await y.read(by, 0, count, offset);
            if (rx.bytesRead !== count || ry.bytesRead !== count || !bx.subarray(0, count).equals(by.subarray(0, count))) throw changed();
            offset += count;
          }
          const after = await y.stat();
          if (after.size !== b.size || after.mtimeMs !== b.mtimeMs || after.ctimeMs !== b.ctimeMs) throw changed();
        } finally { await y.close(); }
      } finally { await x.close(); }
    }
  }
}

export async function deleteBotSkill(
  userDataDir: string,
  botId: string,
  slug: string,
  access?: BotSkillAccess,
  assertWritable = access?.assertWritable ?? (() => {}),
): Promise<boolean> {
  const root = botSkillRootDir(userDataDir, botId);
  return withBotSkillWrite(root, async () => {
    assertWritable();
    const slots = [true, false].map(enabled => settingsSkillDir(userDataDir, botId, slug, enabled, access));
    const existing = slots.find(dir => lstatSync(dir, { throwIfNoEntry: false })?.isDirectory());
    if (!existing) {
      if (!access) return false;
      if (normalizeBotSkillSlug(slug) !== slug) throw new BotSkillStoreError('NOT_FOUND', 'Skill does not exist');
    }
    assertWritable();
    trackManualTeammateWriteSync({ botId, workspace: access?.workspace }, () => {
      recordBotSkillTouch(path.dirname(existing ?? slots[0]), slug, existing);
      invalidateBotSkillCaches(root);
    });
    return !!existing;
  });
}
