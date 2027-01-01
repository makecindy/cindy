import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { RemoteAgentEngineKind, RemoteAgentKind } from '@cindy/device-link';

import { isSkillDisabled } from '@cindy/maker-core';

import { codexHomeDir as resolveCodexHomeDir } from '../../../shared/codexHome.js';

import { isShareCredentialPath } from '../credentials';
import { importTokens, replaceImportTokens } from '../instructionImports';
import { isIgnoredSkillScanEntry, listManagedSkillFiles, managedSkillDigest } from '../managedSkillDigest';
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
  kind?: RemoteAgentEngineKind;
  skipCredentials?: boolean;
  disabledSkillPaths?: readonly string[];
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

function isTooBroad(realDir: string): boolean {
  if (path.dirname(realDir) === realDir) return true;
  const home = path.resolve(os.homedir());
  const relative = path.relative(realDir, home);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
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

function isInsideReal(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

async function hasSkillEntryFile(dir: string): Promise<boolean> {
  for (const name of ['SKILL.md', 'skill.md']) {
    try {
      if ((await fs.stat(path.join(dir, name))).isFile()) return true;
    } catch {
    }
  }
  return false;
}

async function hasGitMarker(dir: string): Promise<boolean> {
  try {
    const marker = await fs.stat(path.join(dir, '.git'));
    return marker.isDirectory() || marker.isFile();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

async function repoAncestorSkillDirs(workingDir: string): Promise<{ gitRootReal: string; dirs: string[] } | null> {
  let start: string;
  try {
    start = await fs.realpath(path.resolve(workingDir));
  } catch {
    return null;
  }
  const ancestors: string[] = [];
  let current = start;
  while (true) {
    if (await hasGitMarker(current)) {
      return ancestors.length > 0 ? { gitRootReal: current, dirs: ancestors } : null;
    }
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
    ancestors.push(current);
  }
}


const PROJECT_DIRECTORIES_BY_KIND: Record<RemoteAgentEngineKind, readonly string[]> = {
  'claude-code': ['.claude/skills', '.claude/agents', '.claude/commands', '.claude/rules'],
  codex: ['.agents/skills', '.codex/skills'],
  pi: ['.agents/skills', '.pi/skills', '.pi/prompts'],
  acp: ['.agents/skills', '.pi/skills', '.claude/skills', '.codex/skills'],
};

function isSkillMetadataFile(parts: readonly string[]): boolean {
  return (parts.length === 3 && parts[1] === 'agents' && parts[2] === 'openai.yaml')
    || (parts.length === 4 && parts[2] === 'agents' && parts[3] === 'openai.yaml');
}

function isEntry(skills: boolean, within: string): boolean {
  const parts = within.split('/');
  if (!skills) return /\.md$/i.test(parts[parts.length - 1]);
  return (parts.length === 2 && /^skill\.md$/i.test(parts[1]))
    || (parts.length === 3 && /^skill\.md$/i.test(parts[2]))
    || (parts.length === 1 && /\.md$/i.test(parts[0]))
    || isSkillMetadataFile(parts);
}

function scanRoot(local: string, wire: string): ScanRoot {
  return { local, wire, skills: /(^|\/)skills$/.test(wire) };
}

interface ScanOptions {
  disabledSkillPaths?: readonly string[];
  containWithinReal?: string;
}

async function scan(
  root: ScanRoot,
  within: string,
  depth: number,
  out: Candidate[],
  ancestors: ReadonlySet<string> = new Set(),
  options: ScanOptions = {},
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
  if (ancestors.has(realDir) || isTooBroad(realDir)) return;
  if (options.containWithinReal && !isInsideReal(realDir, options.containWithinReal)) return;
  const directSkill = root.skills && depth === 1 ? await hasSkillEntryFile(dir) : false;
  const inside = new Set(ancestors).add(realDir);
  for (const entry of entries) {
    if (out.length >= MAX_CANDIDATES) return;
    if (isIgnoredSkillScanEntry(entry.name)) continue;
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
    if (root.skills && options.disabledSkillPaths?.length) {
      if (isDir && isSkillDisabled(local, options.disabledSkillPaths)) continue;
      if (isFile && depth === 0 && /\.md$/i.test(entry.name) && isSkillDisabled(local, options.disabledSkillPaths)) continue;
    }
    if (isDir) {
      if (root.skills) {
        if (depth >= 3) continue;
        if (depth === 1 && directSkill && entry.name !== 'agents') continue;
        if (depth === 2 && entry.name !== 'agents') continue;
      }
      await scan(root, child, depth + 1, out, inside, options);
    } else if (isFile) {
      if (!isEntry(root.skills, child)) continue;
      if (options.containWithinReal) {
        try {
          if (!isInsideReal(await fs.realpath(local), options.containWithinReal)) continue;
        } catch {
          continue;
        }
      }
      const wirePath = `${root.wire}/${child}`;
      if (isSafeProjectFilePath(wirePath)) out.push({ path: wirePath, local, entry: true });
    }
  }
}

async function readCandidates(candidates: readonly Candidate[], budget: Budget, out: RemoteAgentWireFile[]): Promise<void> {
  const ordered = [...candidates].sort((a, b) =>
    Number(a.path.endsWith('/agents/openai.yaml')) - Number(b.path.endsWith('/agents/openai.yaml')));
  for (const candidate of ordered) {
    if (!candidate.entry) continue;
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
  if (options.kind === undefined || options.kind === 'claude-code') {
    for (const name of SETTINGS_FILES) {
      const data = await readLimited(path.join(workingDir, ...name.split('/')), budget, true);
      const sanitized = data ? sanitizeClaudeSettings(data) : null;
      if (sanitized) out.push({ path: name, data: sanitized.toString('base64') });
    }
  }
  const candidates: Candidate[] = [];
  const scanOptions: ScanOptions = options.disabledSkillPaths?.length
    ? { disabledSkillPaths: options.disabledSkillPaths }
    : {};
  const directories = options.kind ? PROJECT_DIRECTORIES_BY_KIND[options.kind] : DIRECTORIES;
  const seenSkillRootReals = new Set<string>();
  for (const dir of directories) {
    const root = scanRoot(path.join(workingDir, ...dir.split('/')), dir);
    if (options.kind && root.skills) {
      let realRoot: string;
      try {
        realRoot = await fs.realpath(root.local);
      } catch {
        continue;
      }
      if (seenSkillRootReals.has(realRoot)) continue;
      seenSkillRootReals.add(realRoot);
    }
    await scan(root, '', 0, candidates, new Set(), scanOptions);
  }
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
  workingDir?: string;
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
  const budget = newBudget(options);
  const personal: RemoteAgentWirePersonal = { files: [] };
  const occupiedPaths = projectFiles.map(file => file.path);
  if (kind === 'codex' && options.workingDir && occupiedPaths.some(file => file.startsWith('.agents/skills/'))) {
    const [agents, codex] = await Promise.all(['.agents', '.codex'].map(dir =>
      fs.realpath(path.join(options.workingDir!, dir, 'skills')).catch(() => undefined)));
    if (agents && agents === codex) {
      for (const file of projectFiles) {
        if (file.path.startsWith('.agents/skills/')) occupiedPaths.push('.codex' + file.path.slice('.agents'.length));
      }
    }
  }
  const projectEntries = new Set(occupiedPaths.map(file => file.split('/').slice(0, 3).join('/')));
  const seenDirectSkills = new Set<string>();
  const seenSubEntries = new Set<string>();
  for (const file of occupiedPaths) {
    const parts = file.split('/');
    if (parts.length < 3 || parts[1] !== 'skills') continue;
    if ((parts.length === 3 && /\.md$/i.test(parts[2])) || (parts.length === 4 && /^skill\.md$/i.test(parts[3]))) {
      seenDirectSkills.add(parts.slice(0, 3).join('/'));
    } else if (parts.length >= 4) {
      seenSubEntries.add(parts.slice(0, 4).join('/'));
    }
  }
  const lazyAliases = new Set<string>();
  const seenTopEntries = new Set<string>(projectEntries);
  const candidates: Candidate[] = [];
  const entries: Array<{ relative: string; local: string }> = [];
  const addSource = async (root: ScanRoot, skipManaged: boolean, containWithinReal?: string) => {
    let items: import('node:fs').Dirent[];
    try {
      if (containWithinReal && !isInsideReal(await fs.realpath(root.local), containWithinReal)) return;
      items = await fs.readdir(root.local, { withFileTypes: true });
    } catch {
      return;
    }
    const scanOptions: ScanOptions = {
      ...(options.disabledSkillPaths?.length ? { disabledSkillPaths: options.disabledSkillPaths } : {}),
      ...(containWithinReal ? { containWithinReal } : {}),
    };
    for (const item of items) {
      if (isIgnoredSkillScanEntry(item.name)) continue;
      if (root.skills && item.name.startsWith('.')) continue;
      if (skipManaged && isManagedSkillEntry(item.name)) continue;
      const relative = `${root.wire}/${item.name}`;
      if (!isSafeProjectFilePath(relative)) continue;
      const local = path.join(root.local, item.name);
      let stat: import('node:fs').Stats;
      try {
        stat = await fs.stat(local);
      } catch {
        continue;
      }
      if (containWithinReal) {
        try {
          if (!isInsideReal(await fs.realpath(local), containWithinReal)) continue;
        } catch {
          continue;
        }
      }
      if (seenTopEntries.has(relative)) {
        if (!root.skills || seenDirectSkills.has(relative) || !stat.isDirectory() || item.isSymbolicLink()) continue;
        if (await hasSkillEntryFile(local)) continue;
        let nestedItems: import('node:fs').Dirent[];
        try {
          nestedItems = await fs.readdir(local, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const nested of nestedItems) {
          if (isIgnoredSkillScanEntry(nested.name)) continue;
          if (root.skills && nested.name.startsWith('.')) continue;
          if (skipManaged && isManagedSkillEntry(nested.name)) continue;
          const nestedRelative = `${relative}/${nested.name}`;
          if (seenSubEntries.has(nestedRelative) || !isSafeProjectFilePath(nestedRelative)) continue;
          const nestedLocal = path.join(local, nested.name);
          let nestedStat: import('node:fs').Stats;
          try {
            nestedStat = await fs.stat(nestedLocal);
          } catch {
            continue;
          }
          if (containWithinReal) {
            try {
              const real = await fs.realpath(nestedLocal);
              if (!isInsideReal(real, containWithinReal)) continue;
              if (budget.skipCredentials && (isShareCredentialPath(nestedLocal) || isShareCredentialPath(real))) continue;
            } catch {
              continue;
            }
          }
          if (options.disabledSkillPaths?.length && isSkillDisabled(nestedLocal, options.disabledSkillPaths)) continue;
          if (nestedStat.isDirectory()) {
            await scan(root, `${item.name}/${nested.name}`, 2, candidates, new Set(), scanOptions);
          } else if (nestedStat.isFile()) {
            if (isEntry(root.skills, `${item.name}/${nested.name}`)) {
              candidates.push({ path: nestedRelative, local: nestedLocal, entry: true });
            } else if (containWithinReal && lazyAliases.size < MAX_FILES) {
              lazyAliases.add(nestedRelative);
            } else {
              continue;
            }
          } else {
            continue;
          }
          seenSubEntries.add(nestedRelative);
          entries.push({ relative: nestedRelative, local: nestedLocal });
        }
        continue;
      }
      if (root.skills && options.disabledSkillPaths?.length
        && isSkillDisabled(local, options.disabledSkillPaths)) continue;
      const beforeCount = candidates.length;
      if (stat.isDirectory()) await scan(root, item.name, 1, candidates, new Set(), scanOptions);
      else if (stat.isFile()) {
        if (!isEntry(root.skills, item.name)) continue;
        candidates.push({ path: relative, local, entry: true });
      } else continue;
      seenTopEntries.add(relative);
      if (root.skills) {
        if (!stat.isDirectory() || await hasSkillEntryFile(local)) {
          seenDirectSkills.add(relative);
        } else {
          for (let index = beforeCount; index < candidates.length; index += 1) {
            const parts = candidates[index]!.path.split('/');
            if (parts.length >= 4) seenSubEntries.add(parts.slice(0, 4).join('/'));
          }
        }
      }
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
    if (options.workingDir) {
      const ancestorSkills = await repoAncestorSkillDirs(options.workingDir);
      if (ancestorSkills) {
        for (const ancestorDir of ancestorSkills.dirs) {
          await addSource(scanRoot(path.join(ancestorDir, '.agents', 'skills'), '.agents/skills'), false, ancestorSkills.gitRootReal);
        }
      }
    }
    await addSource(scanRoot(path.join(home, '.agents', 'skills'), '.agents/skills'), true);
  }
  await readCandidates(candidates, budget, personal.files);
  const synced = new Set(personal.files.map((file) => file.path));
  const roots: CollectedPersonalConfig['roots'] = entries.filter(({ relative }) => lazyAliases.has(relative) || synced.has(relative)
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

function toPosix(value: string): string {
  return value.split(path.sep).join('/');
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
    const baseDir = importer.base === 'workspace' ? workingDir : configDir;
    const placementRoot = path.posix.join('/', toPosix(path.resolve(baseDir)));
    const placedDir = path.posix.join(placementRoot, importer.placedDir);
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
      const rewritten = path.posix.relative(placedDir, path.posix.join(placementRoot, placed)) || '.';
      const original = resolved.consumed.replace(/\\/g, '/');
      const sameRelative = !path.isAbsolute(resolved.consumed) && !resolved.consumed.startsWith('~')
        && path.posix.normalize(original) === path.posix.normalize(rewritten);
      if (!sameRelative) replacements.set(token, token === resolved.consumed ? rewritten : rewritten + token.slice(resolved.consumed.length));
    }
    if (replacements.size) importer.update(replaceImportTokens(importer.text, replacements));
  }
  return out;
}
