import fs from 'node:fs/promises';
import path from 'node:path';
import yaml from 'js-yaml';
import { planCodexHooks } from './codexHookPlan.js';

import {
  appendHookEvents, extractCodexEvents, hasMissingHookScripts, isPlainObject,
  missingHookEvents, readCodexTomlHooks, readHookJson, unwrapNestedClaudeHooks,
} from './hookConfig.js';

import type {
  AgentKind,
  DetectResult,
  MigrationDirection,
  MigrationItem,
} from './types.js';

export interface DetectInput {
  workingDir: string;
  agentKind: AgentKind;
}

export async function isMissingOrEmptyTextFile(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return false;
    const raw = await fs.readFile(p, 'utf8');
    return raw.trim().length === 0;
  } catch (err) {
    const e = err as NodeJS.ErrnoException;
    if (e && e.code === 'ENOENT') return true;
    return false;
  }
}

export async function isNonEmptyTextFile(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    if (!st.isFile()) return false;
    const raw = await fs.readFile(p, 'utf8');
    return raw.trim().length > 0;
  } catch {
    return false;
  }
}

async function isDir(p: string): Promise<boolean> {
  try {
    const st = await fs.stat(p);
    return st.isDirectory();
  } catch {
    return false;
  }
}

async function listFilesByExt(p: string, ext: string): Promise<string[]> {
  try {
    const ents = await fs.readdir(p, { withFileTypes: true });
    return ents.filter((e) => e.isFile() && e.name.toLowerCase().endsWith(ext)).map((e) => e.name);
  } catch {
    return [];
  }
}

async function isConvertibleClaudeAgentFile(p: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(p, 'utf8');
    const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
    if (!match) return false;
    const parsed = yaml.load(match[1]);
    const name =
      parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { name?: unknown }).name
        : undefined;
    return typeof name === 'string' && name.trim().length > 0;
  } catch {
    return false;
  }
}

export async function detect(input: DetectInput): Promise<DetectResult> {
  const wd = input.workingDir;
  if (!wd) return { items: [] };

  const items: MigrationItem[] = [];
  const direction: MigrationDirection = input.agentKind === 'claude-code' ? 'to-claude' : 'to-codex';

  await detectAgentsMd(wd, direction, items);

  await detectAgents(wd, direction, items);

  await detectHooks(wd, direction, items);

  await detectMcp(wd, direction, items);

  return { items };
}

async function isMissingPath(target: string): Promise<boolean> {
  try {
    await fs.lstat(target);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

async function detectAgentsMd(wd: string, direction: MigrationDirection, items: MigrationItem[]): Promise<void> {
  const claudeMd = path.join(wd, 'CLAUDE.md');
  const agentsMd = path.join(wd, 'AGENTS.md');
  if (direction === 'to-codex') {
    if ((await isNonEmptyTextFile(claudeMd)) && (await isMissingPath(agentsMd))) {
      items.push({
        id: 'agents-md:0',
        kind: 'agents-md',
        direction,
        label: 'CLAUDE.md → AGENTS.md',
        source: claudeMd,
        target: agentsMd,
      });
    }
  }
}

async function detectAgents(wd: string, direction: MigrationDirection, items: MigrationItem[]): Promise<void> {
  const claudeAgents = path.join(wd, '.claude', 'agents');
  const codexAgents = path.join(wd, '.codex', 'agents');

  if (direction === 'to-claude') {
    if (!(await isDir(codexAgents))) return;
    const sourceFiles = await listFilesByExt(codexAgents, '.toml');
    if (sourceFiles.length === 0) return;
    const targetExisting = new Set((await listFilesByExt(claudeAgents, '.md')).map((n) => n.replace(/\.md$/i, '')));
    const baseNames = sourceFiles.map((f) => f.replace(/\.toml$/i, ''));
    const missing = baseNames.filter((n) => !targetExisting.has(n));
    if (missing.length === 0) return;
    items.push({
      id: 'agents:0',
      kind: 'agents',
      direction,
      label: `agents (${missing.length} 个新增)`,
      source: codexAgents,
      target: claudeAgents,
      subItems: missing.map((name) => ({
        name,
        sourcePath: path.join(codexAgents, `${name}.toml`),
        targetPath: path.join(claudeAgents, `${name}.md`),
      })),
    });
  } else {
    if (!(await isDir(claudeAgents))) return;
    const sourceFiles = await listFilesByExt(claudeAgents, '.md');
    if (sourceFiles.length === 0) return;
    const convertibleSourceFiles: string[] = [];
    for (const file of sourceFiles) {
      if (await isConvertibleClaudeAgentFile(path.join(claudeAgents, file))) {
        convertibleSourceFiles.push(file);
      }
    }
    if (convertibleSourceFiles.length === 0) return;
    const targetExisting = new Set(
      (await listFilesByExt(codexAgents, '.toml')).map((n) => n.replace(/\.toml$/i, '')),
    );
    const baseNames = convertibleSourceFiles.map((f) => f.replace(/\.md$/i, ''));
    const missing = baseNames.filter((n) => !targetExisting.has(n));
    if (missing.length === 0) return;
    items.push({
      id: 'agents:0',
      kind: 'agents',
      direction,
      label: `agents (${missing.length} 个新增)`,
      source: claudeAgents,
      target: codexAgents,
      subItems: missing.map((name) => ({
        name,
        sourcePath: path.join(claudeAgents, `${name}.md`),
        targetPath: path.join(codexAgents, `${name}.toml`),
      })),
    });
  }
}

async function detectHooks(wd: string, direction: MigrationDirection, items: MigrationItem[]): Promise<void> {
  const claudeHooksDir = path.join(wd, '.claude', 'hooks');
  const claudeSettings = path.join(wd, '.claude', 'settings.json');
  const codexDir = path.join(wd, '.codex');
  const codexHooksDir = path.join(codexDir, 'hooks');
  const codexHooksJson = path.join(codexDir, 'hooks.json');
  if (direction === 'to-codex') {
    const plan = await planCodexHooks(wd).catch(() => undefined);
    if (plan) items.push({
      id: plan.id, kind: 'hooks', direction, label: 'Claude hooks → Codex hooks',
      source: claudeHooksDir, target: codexHooksJson, subItems: plan.subItems,
    });
    return;
  }
  const [claudeRoot, codexRoot, tomlEvents] = await Promise.all([
    readHookJson(claudeSettings).catch(() => ({} as Record<string, unknown>)),
    readHookJson(codexHooksJson).catch(() => ({} as Record<string, unknown>)),
    readCodexTomlHooks(codexDir).catch(() => ({} as Record<string, unknown>)),
  ]);
  const rawClaudeHooks = isPlainObject(claudeRoot.hooks) ? claudeRoot.hooks : {};
  const claudeEvents = unwrapNestedClaudeHooks(rawClaudeHooks);
  const jsonEvents = extractCodexEvents(codexRoot);
  const codexEvents = appendHookEvents(jsonEvents, missingHookEvents(tomlEvents, [jsonEvents]));
  const missingScripts = await hasMissingHookScripts(codexHooksDir, claudeHooksDir);
  if (!missingScripts && (!Object.keys(codexEvents).length ||
    (claudeEvents === rawClaudeHooks && !Object.keys(missingHookEvents(codexEvents, [claudeEvents])).length))) return;
  items.push({
    id: 'hooks:0', kind: 'hooks', direction, label: 'Codex hooks → Claude hooks',
    source: codexHooksJson, target: claudeSettings,
  });
}

async function detectMcp(wd: string, direction: MigrationDirection, items: MigrationItem[]): Promise<void> {
  const mcpJson = path.join(wd, '.mcp.json');
  const codexConfigToml = path.join(wd, '.codex', 'config.toml');

  if (direction === 'to-claude') {
    if (!(await fileHasTomlSection(codexConfigToml, 'mcp_servers'))) return;
    if (await fileHasJsonKey(mcpJson, 'mcpServers')) return;
    items.push({
      id: 'mcp:0',
      kind: 'mcp',
      direction,
      label: '.codex/config.toml → .mcp.json',
      source: codexConfigToml,
      target: mcpJson,
    });
  } else {
    if (!(await fileHasJsonKey(mcpJson, 'mcpServers'))) return;
    if (await fileHasTomlSection(codexConfigToml, 'mcp_servers')) return;
    items.push({
      id: 'mcp:0',
      kind: 'mcp',
      direction,
      label: '.mcp.json → .codex/config.toml',
      source: mcpJson,
      target: codexConfigToml,
    });
  }
}

async function fileHasJsonKey(p: string, key: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(p, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && key in parsed;
  } catch {
    return false;
  }
}

async function fileHasTomlSection(p: string, sectionName: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(p, 'utf8');
    const re = new RegExp(`^\\s*\\[${sectionName}(\\.|\\])`, 'm');
    return re.test(raw);
  } catch {
    return false;
  }
}
