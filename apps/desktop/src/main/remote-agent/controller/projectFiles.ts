import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { RemoteAgentKind } from '@cindy/device-link';

import { isSkillDisabled } from '@cindy/maker-core';

import { codexHomeDir as resolveCodexHomeDir } from '../../../shared/codexHome.js';

import { isShareCredentialPath } from '../credentials';
import { listManagedSkillFiles, managedSkillDigest } from '../managedSkillDigest';
import {
  ANCESTOR_INSTRUCTION_FILES,
  ANCESTOR_MARKER_NAMES,
  MAX_ANCESTOR_LEVELS,
  PROJECT_INSTRUCTION_DIRECTORIES as DIRECTORIES,
  PROJECT_INSTRUCTION_FILES as TOP_LEVEL_FILES,
  PROJECT_SETTINGS_FILES as SETTINGS_FILES,
  MAX_MANAGED_SKILL_BYTES,
  MAX_MANAGED_SKILL_FILES,
  MAX_MANAGED_SKILLS,
  REMOTE_AGENT_SYNC_FILE_BYTES,
  REMOTE_AGENT_SYNC_TOTAL_BYTES,
  isSafeProjectFilePath,
  managedSkillDir,
  managedSkillPluginLayout,
  type RemoteAgentWireManagedSkill,
  type RemoteAgentWireAncestorFile,
  type RemoteAgentWireAncestorMarkers,
  type RemoteAgentWireFile,
  type RemoteAgentWireImportFile,
  type RemoteAgentWirePersonal,
} from '../wire';
const MAX_FILES = 512;
const MAX_FILE_BYTES = REMOTE_AGENT_SYNC_FILE_BYTES;
const MAX_TOTAL_BYTES = REMOTE_AGENT_SYNC_TOTAL_BYTES;
const MAX_DEPTH = 6;
const MAX_CANDIDATES = 8 * MAX_FILES;
const MAX_IMPORT_HOPS = 5;

export interface CollectOptions {
  skipCredentials?: boolean;
}

interface Budget {
  files: number;
  bytes: number;
  skipCredentials: boolean;
  maxFiles: number;
  maxBytes: number;
}

function newBudget(options: CollectOptions = {}, maxFiles = MAX_FILES, maxBytes = MAX_TOTAL_BYTES): Budget {
  return { files: 0, bytes: 0, skipCredentials: options.skipCredentials === true, maxFiles, maxBytes };
}


async function readLimited(file: string, budget: Budget, sanitized = false): Promise<Buffer | null> {
  if (budget.files >= budget.maxFiles) return null;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES || budget.bytes + stat.size > budget.maxBytes) return null;
    if (budget.skipCredentials && !sanitized
      && (isShareCredentialPath(file) || isShareCredentialPath(await fs.realpath(file)))) return null;
    const data = await fs.readFile(file);
    budget.files += 1;
    budget.bytes += data.length;
    return data;
  } catch {
    return null;
  }
}

function isTooBroad(realDir: string, home?: string): boolean {
  if (path.dirname(realDir) === realDir) return true;
  for (const candidate of home ? [os.homedir(), home] : [os.homedir()]) {
    const resolved = path.resolve(candidate);
    const relative = path.relative(realDir, resolved);
    if (relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))) return true;
  }
  return false;
}

async function directSkillEntryFile(dir: string): Promise<string | null> {
  for (const name of ['SKILL.md', 'skill.md']) {
    const candidate = path.join(dir, name);
    try {
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
    }
  }
  return null;
}

interface ScanRoot {
  local: string;
  wire: string;
  skills: boolean;
}

interface Candidate {
  path: string;
  local: string;
  entry: boolean;
}

function isEntry(skills: boolean, within: string): boolean {
  const parts = within.split('/');
  const last = parts[parts.length - 1];
  if (!skills) return /\.md$/i.test(last);
  return (parts.length >= 2 && /^skill\.md$/i.test(last))
    || (parts.length >= 3 && parts[parts.length - 2] === 'agents' && last === 'openai.yaml')
    || (parts.length === 1 && /\.md$/i.test(last));
}

function scanRoot(local: string, wire: string): ScanRoot {
  return { local, wire, skills: /(^|\/)skills$/.test(wire) };
}

async function scan(
  root: ScanRoot,
  within: string,
  depth: number,
  out: Candidate[],
  ancestors: ReadonlySet<string> = new Set(),
  broadHome?: string,
): Promise<void> {
  if (depth > MAX_DEPTH || out.length >= MAX_CANDIDATES) return;
  const dir = within ? path.join(root.local, ...within.split('/')) : root.local;
  let realDir: string;
  let entries: import('node:fs').Dirent[];
  try {
    realDir = await fs.realpath(dir);
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  if (ancestors.has(realDir) || isTooBroad(realDir, broadHome)) return;
  const inside = new Set(ancestors).add(realDir);
  for (const entry of entries) {
    if (out.length >= MAX_CANDIDATES) return;
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const child = within ? `${within}/${entry.name}` : entry.name;
    const local = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    let isFile = entry.isFile();
    if (entry.isSymbolicLink()) {
      try {
        const target = await fs.stat(local);
        isDir = target.isDirectory();
        isFile = target.isFile();
      } catch {
        continue;
      }
    }
    if (isDir) await scan(root, child, depth + 1, out, inside, broadHome);
    else if (isFile) {
      const wirePath = `${root.wire}/${child}`;
      if (isSafeProjectFilePath(wirePath)) out.push({ path: wirePath, local, entry: isEntry(root.skills, child) });
    }
  }
}

function skillEntryDir(wirePath: string): string | null {
  const match = /^(\.(?:agents|codex|claude)\/skills\/.+)\/skill\.md$/i.exec(wirePath);
  return match ? match[1] : null;
}

function skillPolicyDir(wirePath: string): string | null {
  const match = /^(\.(?:agents|codex|claude)\/skills\/.+)\/agents\/openai\.yaml$/i.exec(wirePath);
  return match ? match[1] : null;
}

async function readAtomicGroup(
  items: readonly Array<{ path: string; local: string }>[number][],
  budget: Budget,
): Promise<RemoteAgentWireFile[] | null> {
  if (budget.files + items.length > budget.maxFiles) return null;
  let totalBytes = 0;
  const buffers: Buffer[] = [];
  for (const item of items) {
    try {
      const stat = await fs.stat(item.local);
      if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
      if (budget.skipCredentials && (isShareCredentialPath(item.local) || isShareCredentialPath(await fs.realpath(item.local)))) {
        return null;
      }
      const data = await fs.readFile(item.local);
      if (data.length > MAX_FILE_BYTES) return null;
      totalBytes += data.length;
      if (budget.bytes + totalBytes > budget.maxBytes) return null;
      buffers.push(data);
    } catch {
      return null;
    }
  }
  budget.files += items.length;
  budget.bytes += totalBytes;
  return items.map((item, index) => ({ path: item.path, data: buffers[index].toString('base64') }));
}

async function readCandidates(candidates: readonly Candidate[], budget: Budget, out: RemoteAgentWireFile[]): Promise<void> {
  const policiesByDir = new Map<string, Candidate>();
  for (const candidate of candidates) {
    const dir = skillPolicyDir(candidate.path);
    if (dir) policiesByDir.set(dir, candidate);
  }
  const handledPolicies = new Set<string>();
  const rejectedSkillDirs = new Set<string>();

  for (const candidate of candidates) {
    if (!candidate.entry) continue;
    const policyDir = skillPolicyDir(candidate.path);
    if (policyDir) continue;
    const skillDir = skillEntryDir(candidate.path);
    if (skillDir) {
      const candidatePolicy = policiesByDir.get(skillDir);
      if (candidatePolicy) {
        handledPolicies.add(skillDir);
        const group = await readAtomicGroup([
          { path: candidate.path, local: candidate.local },
          { path: candidatePolicy.path, local: candidatePolicy.local },
        ], budget);
        if (group) out.push(...group);
        else rejectedSkillDirs.add(skillDir);
        continue;
      }
      let policyFilteredOut = false;
      try {
        await fs.lstat(path.join(path.dirname(candidate.local), 'agents', 'openai.yaml'));
        policyFilteredOut = true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ENOTDIR') policyFilteredOut = true;
      }
      if (policyFilteredOut) {
        rejectedSkillDirs.add(skillDir);
        continue;
      }
      const data = await readLimited(candidate.local, budget);
      if (data) out.push({ path: candidate.path, data: data.toString('base64') });
      else rejectedSkillDirs.add(skillDir);
      continue;
    }
    const data = await readLimited(candidate.local, budget);
    if (data) out.push({ path: candidate.path, data: data.toString('base64') });
  }

  for (const candidate of candidates) {
    if (candidate.entry) {
      const policyDir = skillPolicyDir(candidate.path);
      if (!policyDir || handledPolicies.has(policyDir) || rejectedSkillDirs.has(policyDir)) continue;
    } else if (rejectedSkillDirs.size) {
      let skipped = false;
      for (const dir of rejectedSkillDirs) {
        if (candidate.path.startsWith(`${dir}/`)) { skipped = true; break; }
      }
      if (skipped) continue;
    }
    const data = await readLimited(candidate.local, budget);
    if (data) out.push({ path: candidate.path, data: data.toString('base64') });
  }
}

function sanitizeClaudeSettings(raw: Buffer): Buffer | null {
  try {
    const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
    const permissions = parsed.permissions;
    if (!permissions || typeof permissions !== 'object') return null;
    return Buffer.from(JSON.stringify({ permissions }, null, 2));
  } catch {
    return null;
  }
}

export async function collectProjectInstructionFiles(
  workingDir: string,
  options: CollectOptions = {},
): Promise<RemoteAgentWireFile[]> {
  const budget = newBudget(options);
  const out: RemoteAgentWireFile[] = [];
  for (const name of TOP_LEVEL_FILES) {
    const data = await readLimited(path.join(workingDir, ...name.split('/')), budget);
    if (data) out.push({ path: name, data: data.toString('base64') });
  }
  for (const name of SETTINGS_FILES) {
    const data = await readLimited(path.join(workingDir, ...name.split('/')), budget, true);
    const sanitized = data ? sanitizeClaudeSettings(data) : null;
    if (sanitized) out.push({ path: name, data: sanitized.toString('base64') });
  }
  const candidates: Candidate[] = [];
  for (const dir of DIRECTORIES) await scan(scanRoot(path.join(workingDir, ...dir.split('/')), dir), '', 0, candidates);
  await readCandidates(candidates, budget, out);
  return out;
}

export async function collectAncestorInstructionFiles(
  workingDir: string,
  options: CollectOptions = {},
): Promise<RemoteAgentWireAncestorFile[]> {
  const budget = newBudget(options);
  const out: RemoteAgentWireAncestorFile[] = [];
  let dir = path.resolve(workingDir);
  for (let up = 1; up <= MAX_ANCESTOR_LEVELS; up += 1) {
    const parent = path.dirname(dir);
    if (parent === dir || path.dirname(parent) === parent) break;
    dir = parent;
    for (const name of ANCESTOR_INSTRUCTION_FILES) {
      const data = await readLimited(path.join(dir, name), budget);
      if (data) out.push({ up, name, data: data.toString('base64') });
    }
  }
  return out;
}

export async function collectAncestorMarkers(workingDir: string): Promise<RemoteAgentWireAncestorMarkers> {
  const levels: RemoteAgentWireAncestorMarkers['levels'] = [];
  let dir = path.resolve(workingDir);
  for (let up = 1; up <= MAX_ANCESTOR_LEVELS; up += 1) {
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
    const present = await Promise.all(ANCESTOR_MARKER_NAMES.map(async (name) => {
      try {
        await fs.lstat(path.join(dir, name));
        return name;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return code === 'ENOENT' || code === 'ENOTDIR' ? null : name;
      }
    }));
    levels.push({ up, present: present.filter((name) => name !== null) });
  }
  return { names: [...ANCESTOR_MARKER_NAMES], levels };
}

export function claudeConfigDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
}

export function codexHomeDir(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  return resolveCodexHomeDir(env, home);
}

const PERSONAL_CLAUDE_DIRECTORIES = ['skills', 'agents', 'commands', 'rules'] as const;

function isManagedSkillEntry(name: string): boolean {
  return name.startsWith('.') || name.startsWith('xdt-') || name.startsWith('cindy-');
}

function permissionRules(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

export interface CollectedPersonalConfig {
  personal: RemoteAgentWirePersonal;
  roots: Array<{ relative: string; local: string; managed?: true }>;
}

export interface LocalManagedSkill {
  command: string;
  dir: string;
}

export interface CollectPersonalOptions extends CollectOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  disabledSkillPaths?: readonly string[];
  managedSkills?: readonly LocalManagedSkill[];
  agentDigests?: Readonly<Record<string, string>>;
}

async function addManagedSkill(
  skill: LocalManagedSkill,
  relative: string,
  budget: Budget,
  out: RemoteAgentWireFile[],
): Promise<boolean> {
  const list = await listManagedSkillFiles(skill.dir);
  if (!list?.some((file) => file.relative === 'SKILL.md')) return false;
  let bytes = 0;
  for (const file of list) {
    if (file.size > MAX_FILE_BYTES) return false;
    bytes += file.size;
  }
  if (budget.files + list.length > budget.maxFiles || budget.bytes + bytes > budget.maxBytes) return false;
  const read: RemoteAgentWireFile[] = [];
  try {
    for (const file of list) {
      if (budget.skipCredentials && (isShareCredentialPath(file.local) || isShareCredentialPath(await fs.realpath(file.local)))) return false;
      read.push({ path: `${relative}/${file.relative}`, data: (await fs.readFile(file.local)).toString('base64') });
    }
  } catch {
    return false;
  }
  budget.files += read.length;
  budget.bytes += bytes;
  out.push(...read);
  return true;
}

export async function collectPersonalConfig(
  kind: RemoteAgentKind,
  projectFiles: readonly RemoteAgentWireFile[],
  options: CollectPersonalOptions = {},
): Promise<CollectedPersonalConfig> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const broadHome = await fs.realpath(home).catch(() => path.resolve(home));
  const budget = newBudget(options);
  const personal: RemoteAgentWirePersonal = { files: [] };
  const projectEntries = new Set(projectFiles.map((file) => file.path.split('/').slice(0, 3).join('/')));
  const projectFilePathsLower = projectFiles.map((file) => file.path.toLowerCase());
  const projectSkillDirsLower = new Set<string>();
  for (const filePath of projectFilePathsLower) {
    const match = /^(\.(?:agents|codex|claude)\/skills\/.+)\/skill\.md$/i.exec(filePath);
    if (match) projectSkillDirsLower.add(match[1]);
  }
  const hasProjectSkillCollision = (relative: string): boolean => {
    const lower = relative.toLowerCase();
    if (projectFilePathsLower.some((filePath) => filePath === lower || filePath.startsWith(`${lower}/`))) return true;
    for (const dir of projectSkillDirsLower) {
      if (lower.startsWith(`${dir}/`)) return true;
    }
    return false;
  };
  const candidates: Candidate[] = [];
  const entries: Array<{ relative: string; local: string }> = [];
  const addSkillDir = async (
    root: ScanRoot,
    within: string,
    localDir: string,
    depth: number,
    ancestors: ReadonlySet<string>,
  ): Promise<void> => {
    if (depth > MAX_DEPTH || candidates.length >= MAX_CANDIDATES) return;
    let realDir: string;
    try {
      realDir = await fs.realpath(localDir);
    } catch {
      return;
    }
    if (ancestors.has(realDir) || isTooBroad(realDir, broadHome)) return;
    const relative = `${root.wire}/${within}`;
    const directSkill = await directSkillEntryFile(localDir);
    if (directSkill) {
      if (hasProjectSkillCollision(relative)) return;
      if (options.disabledSkillPaths?.length && isSkillDisabled(directSkill, options.disabledSkillPaths)) return;
      await scan(root, within, depth, candidates, ancestors, broadHome);
      entries.push({ relative, local: localDir });
      return;
    }
    const inside = new Set(ancestors).add(realDir);
    let children: import('node:fs').Dirent[];
    try {
      children = await fs.readdir(localDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const child of children) {
      if (candidates.length >= MAX_CANDIDATES) return;
      if (child.name === '.git' || child.name === 'node_modules' || child.name.startsWith('.')) continue;
      const childWithin = `${within}/${child.name}`;
      const childRelative = `${root.wire}/${childWithin}`;
      if (!isSafeProjectFilePath(childRelative)) continue;
      const childLocal = path.join(localDir, child.name);
      let childStat: import('node:fs').Stats;
      try {
        childStat = await fs.stat(childLocal);
      } catch {
        continue;
      }
      if (childStat.isDirectory()) await addSkillDir(root, childWithin, childLocal, depth + 1, inside);
    }
  };
  const addSource = async (root: ScanRoot, skipManaged: boolean) => {
    let items: import('node:fs').Dirent[];
    try {
      items = await fs.readdir(root.local, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (skipManaged && isManagedSkillEntry(item.name)) continue;
      if (item.name === '.git' || item.name === 'node_modules') continue;
      const relative = `${root.wire}/${item.name}`;
      if (!isSafeProjectFilePath(relative)) continue;
      const local = path.join(root.local, item.name);
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(local);
      } catch {
        continue;
      }
      if (root.skills) {
        if (stat.isDirectory()) {
          await addSkillDir(root, item.name, local, 1, new Set());
        } else if (stat.isFile()) {
          if (hasProjectSkillCollision(relative)) continue;
          if (options.disabledSkillPaths?.length && isSkillDisabled(local, options.disabledSkillPaths)) continue;
          candidates.push({ path: relative, local, entry: isEntry(true, item.name) });
          entries.push({ relative, local });
        }
        continue;
      }
      if (projectEntries.has(relative)) continue;
      if (stat.isDirectory()) await scan(root, item.name, 1, candidates, new Set(), broadHome);
      else if (stat.isFile()) candidates.push({ path: relative, local, entry: isEntry(false, item.name) });
      else continue;
      entries.push({ relative, local });
    }
  };

  if (kind === 'claude-code') {
    const configDir = claudeConfigDir(env, home);
    const memory = await readLimited(path.join(configDir, 'CLAUDE.md'), budget);
    if (memory) personal.memory = memory.toString('utf8');
    for (const dir of PERSONAL_CLAUDE_DIRECTORIES) await addSource(scanRoot(path.join(configDir, dir), `.claude/${dir}`), false);
    try {
      const settings = JSON.parse(await fs.readFile(path.join(configDir, 'settings.json'), 'utf8')) as {
        permissions?: Record<string, unknown>;
      };
      const allow = permissionRules(settings.permissions?.allow);
      const deny = permissionRules(settings.permissions?.deny);
      const ask = permissionRules(settings.permissions?.ask);
      if (allow.length || deny.length || ask.length) personal.permissions = { allow, deny, ask };
    } catch {
    }
  } else if (kind === 'codex') {
    const codexHome = codexHomeDir(env, home);
    for (const name of ['AGENTS.override.md', 'AGENTS.md']) {
      const data = await readLimited(path.join(codexHome, name), budget);
      if (data && data.toString('utf8').trim()) {
        personal.instructions = data.toString('utf8');
        break;
      }
    }
    await addSource(scanRoot(path.join(home, '.agents', 'skills'), '.agents/skills'), true);
    await addSource(scanRoot(path.join(codexHome, 'skills'), '.codex/skills'), true);
  } else if (kind === 'pi') {
    await addSource(scanRoot(path.join(home, '.agents', 'skills'), '.agents/skills'), true);
  }
  await readCandidates(candidates, budget, personal.files);
  const synced = new Set(personal.files.map((file) => file.path));
  const roots: CollectedPersonalConfig['roots'] = entries.filter(({ relative }) => synced.has(relative)
    || personal.files.some((file) => file.path.startsWith(`${relative}/`)));
  if (options.managedSkills) {
    personal.managedSkills = [];
    const agentDigests = options.agentDigests;
    const managedBudget = agentDigests ? newBudget(options, MAX_MANAGED_SKILL_FILES, MAX_MANAGED_SKILL_BYTES) : budget;
    const managedFiles: RemoteAgentWireFile[] = agentDigests ? [] : personal.files;
    const taken = new Set(roots.map(({ relative }) => relative));
    for (const skill of options.managedSkills) {
      if (personal.managedSkills.length >= MAX_MANAGED_SKILLS) break;
      let relative = managedSkillDir(kind, skill.command);
      if (relative && (taken.has(relative) || projectEntries.has(relative))) relative = managedSkillDir(kind, skill.command, true);
      if (!relative || taken.has(relative) || projectEntries.has(relative)) continue;
      let entry: RemoteAgentWireManagedSkill;
      const digest = agentDigests ? await managedSkillDigest(skill.dir) : null;
      if (digest && agentDigests?.[skill.command] === digest) {
        entry = { command: skill.command, dir: relative, digest, reuse: true };
      } else if (await addManagedSkill(skill, relative, managedBudget, managedFiles)) {
        entry = { command: skill.command, dir: relative, ...(digest ? { digest } : {}) };
      } else {
        continue;
      }
      taken.add(relative);
      personal.managedSkills.push(entry);
      roots.push({ relative, local: skill.dir, managed: true });
      const plugin = kind === 'claude-code' ? managedSkillPluginLayout(skill.command) : null;
      if (plugin) roots.push({ relative: plugin.dir, local: skill.dir, managed: true });
    }
    if (agentDigests && managedFiles.length) personal.managedFiles = managedFiles;
  }
  return { personal, roots };
}

const IMPORT_TOKEN = /(^|[\s(])@([^\s`'"()<>[\]{}]+)/g;

function mapOutsideCode(text: string, map: (part: string) => string): string {
  let fence: string | null = null;
  return text.split(/(\r?\n)/).map((line) => {
    if (line === '\n' || line === '\r\n') return line;
    const marker = /^\s*(```|~~~)/.exec(line)?.[1];
    if (fence) {
      if (marker === fence) fence = null;
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    return line.split(/(`+[^`]*`+)/).map((part, index) => (index % 2 === 1 ? part : map(part))).join('');
  }).join('');
}

function importTokens(text: string): string[] {
  const tokens: string[] = [];
  mapOutsideCode(text, (part) => {
    for (const match of part.matchAll(IMPORT_TOKEN)) tokens.push(match[2]);
    return part;
  });
  return tokens;
}

function replaceImportTokens(text: string, replacements: ReadonlyMap<string, string>): string {
  if (!replacements.size) return text;
  return mapOutsideCode(text, (part) => part.replace(IMPORT_TOKEN, (whole, prefix: string, token: string) => {
    const next = replacements.get(token);
    return next === undefined ? whole : `${prefix}@${next}`;
  }));
}

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
}

function relativeBetween(fromDir: string, to: string): string {
  const anchor = `/${Array.from({ length: 64 }, () => 'a').join('/')}`;
  const relative = path.posix.relative(path.posix.join(anchor, fromDir), path.posix.join(anchor, to));
  return relative || '.';
}

type ImportBase = RemoteAgentWireImportFile['base'];

interface Importer {
  text: string;
  localDir: string;
  base: ImportBase;
  placedDir: string;
  hops: number;
  update(text: string): void;
}

export interface InstructionImportInput {
  workingDir: string;
  projectFiles: RemoteAgentWireFile[];
  ancestorFiles: RemoteAgentWireAncestorFile[];
  personal: RemoteAgentWirePersonal;
}

export async function collectInstructionImports(
  input: InstructionImportInput,
  options: CollectOptions & { env?: NodeJS.ProcessEnv; home?: string } = {},
): Promise<RemoteAgentWireImportFile[]> {
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const configDir = claudeConfigDir(env, home);
  const workingDir = path.resolve(input.workingDir);
  const budget = newBudget(options);
  const out: RemoteAgentWireImportFile[] = [];
  const seen = new Set<string>();
  const queue: Importer[] = [];
  const projectByPath = new Map(input.projectFiles.map((file) => [file.path, file]));
  const isClaudeInstruction = (file: string) =>
    file === 'CLAUDE.md' || file === 'CLAUDE.local.md' || file === '.claude/CLAUDE.md'
    || (file.startsWith('.claude/rules/') && /\.md$/i.test(file));
  const fileImporter = (file: RemoteAgentWireFile, localDir: string, hops: number): Importer => ({
    text: Buffer.from(file.data, 'base64').toString('utf8'),
    localDir,
    base: 'workspace',
    placedDir: path.posix.dirname(file.path) === '.' ? '' : path.posix.dirname(file.path),
    hops,
    update: (text) => {
      file.data = Buffer.from(text, 'utf8').toString('base64');
    },
  });

  for (const file of input.projectFiles) {
    if (!isClaudeInstruction(file.path)) continue;
    seen.add(`workspace:${file.path}`);
    queue.push(fileImporter(file, path.dirname(path.join(workingDir, ...file.path.split('/'))), 0));
  }
  for (const file of input.ancestorFiles) {
    if (file.name !== 'CLAUDE.md' && file.name !== 'CLAUDE.local.md') continue;
    let dir = workingDir;
    for (let level = 0; level < file.up; level += 1) dir = path.dirname(dir);
    queue.push({
      text: Buffer.from(file.data, 'base64').toString('utf8'),
      localDir: dir,
      base: 'workspace',
      placedDir: Array.from({ length: file.up }, () => '..').join('/'),
      hops: 0,
      update: (text) => {
        file.data = Buffer.from(text, 'utf8').toString('base64');
      },
    });
  }
  for (const file of input.personal.files) {
    if (!file.path.startsWith('.claude/rules/') || !/\.md$/i.test(file.path)) continue;
    const local = path.join(configDir, ...file.path.split('/').slice(1));
    queue.push(fileImporter(file, path.dirname(local), 0));
  }
  if (input.personal.memory) {
    const personal = input.personal;
    queue.push({
      text: personal.memory!,
      localDir: configDir,
      base: 'session',
      placedDir: '',
      hops: 0,
      update: (text) => {
        personal.memory = text;
      },
    });
  }

  const placementOf = (base: ImportBase, target: string): string | null => {
    const from = base === 'workspace' ? workingDir : configDir;
    const relative = path.relative(from, target);
    if (!relative || path.isAbsolute(relative)) return null;
    const posix = toPosix(relative);
    if (base === 'session' && (posix.startsWith('..') || posix === 'CLAUDE.md' || posix.split('/')[0] === 'fs')) return null;
    return posix;
  };

  const resolveToken = async (token: string, localDir: string): Promise<{ target: string; consumed: string } | null> => {
    const trimmed = token.replace(/[.,;:!?]+$/, '');
    for (const candidate of trimmed && trimmed !== token ? [token, trimmed] : [token]) {
      const target = candidate === '~' || /^~[\\/]/.test(candidate)
        ? path.join(home, candidate.slice(2))
        : path.isAbsolute(candidate) ? path.resolve(candidate) : path.resolve(localDir, candidate);
      try {
        if ((await fs.stat(target)).isFile()) return { target, consumed: candidate };
      } catch {
      }
    }
    return null;
  };

  while (queue.length) {
    const importer = queue.shift()!;
    if (importer.hops >= MAX_IMPORT_HOPS) continue;
    const replacements = new Map<string, string>();
    for (const token of new Set(importTokens(importer.text))) {
      const resolved = await resolveToken(token, importer.localDir);
      if (!resolved) continue;
      const placed = placementOf(importer.base, resolved.target);
      if (placed === null) continue;
      const key = `${importer.base}:${placed}`;
      const existing = importer.base === 'workspace' ? projectByPath.get(placed) : undefined;
      if (!seen.has(key)) {
        seen.add(key);
        const md = /\.md$/i.test(placed);
        if (existing) {
          if (md) queue.push(fileImporter(existing, path.dirname(resolved.target), importer.hops + 1));
        } else {
          const data = await readLimited(resolved.target, budget);
          if (!data) continue;
          const file: RemoteAgentWireImportFile = { base: importer.base, path: placed, data: data.toString('base64') };
          out.push(file);
          if (md) {
            queue.push({
              text: data.toString('utf8'),
              localDir: path.dirname(resolved.target),
              base: importer.base,
              placedDir: path.posix.dirname(placed) === '.' ? '' : path.posix.dirname(placed),
              hops: importer.hops + 1,
              update: (text) => {
                file.data = Buffer.from(text, 'utf8').toString('base64');
              },
            });
          }
        }
      }
      const rewritten = relativeBetween(importer.placedDir, placed);
      const original = resolved.consumed.replace(/\\/g, '/');
      const sameRelative = !path.isAbsolute(resolved.consumed) && !resolved.consumed.startsWith('~')
        && path.posix.normalize(original) === path.posix.normalize(rewritten);
      if (!sameRelative) replacements.set(token, token === resolved.consumed ? rewritten : rewritten + token.slice(resolved.consumed.length));
    }
    if (replacements.size) importer.update(replaceImportTokens(importer.text, replacements));
  }
  return out;
}
