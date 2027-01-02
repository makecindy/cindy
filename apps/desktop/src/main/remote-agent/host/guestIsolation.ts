import os from 'node:os';
import path from 'node:path';

import type { RemoteAgentKind } from '@cindy/device-link';
import type { UserContentBlock, UserMessage } from '@cindy/maker-core';
import { SCHEDULER_RUN_ID_VENDOR_OPTION } from '@cindy/maker-scheduler';

import {
  PROJECT_INSTRUCTION_DIRECTORIES,
  PROJECT_INSTRUCTION_FILES,
  PROJECT_SETTINGS_FILES,
  type RemoteAgentOpenPayload,
  type RemoteAgentWireFile,
  type RemoteAgentWireImportFile,
} from '../wire';
import { confineMarkdownImports, createImportScanBudget, type ImportScanBudget } from './guestImportScan';

export type RemoteAgentControllerTrust = 'owner' | 'guest';

export const GUEST_SUPPORTED_AGENTS: ReadonlySet<RemoteAgentKind> = new Set<RemoteAgentKind>(['claude-code', 'codex', 'pi']);

export const GUEST_VENDOR_OPTION_KEYS: ReadonlySet<string> = new Set([
  'orcaRole',
  'orcaWorkflowId',
  'orcaLeadSessionId',
  'initialWorker',
  SCHEDULER_RUN_ID_VENDOR_OPTION,
]);

export function sanitizeGuestVendorOptions(patch: unknown): Record<string, unknown> {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return {};
  return Object.fromEntries(Object.entries(patch as Record<string, unknown>).filter(([key]) => GUEST_VENDOR_OPTION_KEYS.has(key)));
}

export function confineGuestDirs(dirs: unknown, virtualRoot: string | undefined): string[] {
  if (!virtualRoot || !Array.isArray(dirs)) return [];
  return dirs.filter((dir): dir is string => typeof dir === 'string' && isInside(path.resolve(dir), path.resolve(virtualRoot)));
}

const PERMISSION_KEYS = ['allow', 'deny', 'ask'] as const;
const MAX_RULES_PER_KEY = 512;
const MAX_RULE_LENGTH = 4096;

function decodeText(data: string): string {
  return Buffer.from(data, 'base64').toString('utf8');
}

function encodeText(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

export function sanitizeGuestClaudeSettings(text: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  const permissions = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>).permissions
    : undefined;
  if (!permissions || typeof permissions !== 'object' || Array.isArray(permissions)) return null;
  const kept: Record<string, string[]> = {};
  for (const key of PERMISSION_KEYS) {
    const value = (permissions as Record<string, unknown>)[key];
    if (!Array.isArray(value)) continue;
    const rules = value
      .filter((rule): rule is string => typeof rule === 'string' && rule.length > 0 && rule.length <= MAX_RULE_LENGTH)
      .slice(0, MAX_RULES_PER_KEY);
    if (rules.length) kept[key] = rules;
  }
  return Object.keys(kept).length ? JSON.stringify({ permissions: kept }, null, 2) : null;
}

export function declaresFrontmatterHooks(text: string): boolean {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(body);
  return !!match && /^hooks\s*:/m.test(match[1]);
}

function hasNonstandardFrontmatterOpening(text: string): boolean {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  return /^---(?!-)[^\r\n]/.test(body);
}

export function neutralizeShellInjection(text: string): string {
  return text.split('!`').join('! `');
}

function isInside(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function resolveImport(candidate: string, fileDir: string, home: string): string {
  if (candidate === '~' || candidate.startsWith('~/') || candidate.startsWith('~\\')) {
    return path.join(home, candidate.slice(1));
  }
  if (path.isAbsolute(candidate) || /^[A-Za-z]:[\\/]/.test(candidate)) return path.resolve(candidate);
  return path.resolve(fileDir, candidate);
}

const MAX_IMPORT_REST_LENGTH = 1024;
const IMPORT_TOKEN = new RegExp(String.raw`(^|[\s(])@([^\s\x60'"()<>[\]{}]+)(?=((?:(?<=\\) |\S){0,${MAX_IMPORT_REST_LENGTH}}))`, 'g');

function neutralizeImportsInText(text: string, fileDir: string, allowedRoot: string, home: string): string {
  return text.replace(IMPORT_TOKEN, (whole, prefix: string, candidate: string, rest: string) => {
    const fullPath = `${candidate}${rest}`.replaceAll('\\ ', ' ');
    const staysInside = rest.length < MAX_IMPORT_REST_LENGTH
      && [candidate, fullPath].every((target) => isInside(resolveImport(target, fileDir, home), allowedRoot));
    return staysInside ? whole : `${prefix}\`@${candidate}\``;
  });
}

export function neutralizeExternalImports(
  text: string,
  fileDir: string,
  allowedRoot: string,
  home: string = os.homedir(),
  budget: ImportScanBudget = createImportScanBudget(),
): string {
  let fence: string | null = null;
  const confined = text.split(/(\r?\n)/).map((line) => {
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
    return line.split(/(`+[^`]*`+)/).map((part, index) => (
      index % 2 === 1 ? part : neutralizeImportsInText(part, fileDir, allowedRoot, home)
    )).join('');
  }).join('');
  return confineMarkdownImports(confined, (target) => !isInside(resolveImport(target, fileDir, home), allowedRoot), budget);
}

const MENTION_TOKEN = /(^|[\s(])@(?:"([^"\n]+)"?|(\S+))/g;

function isOutsideTask(candidate: string, baseDirs: readonly string[], allowedRoot: string, home: string): boolean {
  return baseDirs.some((dir) => !isInside(resolveImport(candidate, dir, home), allowedRoot));
}

export function neutralizeExternalMentions(
  text: string,
  baseDirs: readonly string[],
  allowedRoot: string,
  home: string = os.homedir(),
): string {
  return text.replace(MENTION_TOKEN, (whole, prefix: string, quoted: string | undefined, bare: string | undefined) => (
    isOutsideTask(quoted ?? bare ?? '', baseDirs, allowedRoot, home)
      ? `${prefix}\`${whole.slice(prefix.length)}\``
      : whole
  ));
}

export function confineGuestMessage(
  message: UserMessage,
  workspaceDir: string,
  virtualRoot: string,
  home: string = os.homedir(),
): UserMessage {
  const confineText = (text: string) => neutralizeExternalMentions(text, [workspaceDir], virtualRoot, home);
  if (typeof message.content === 'string') return { ...message, content: confineText(message.content) };
  return {
    ...message,
    content: message.content.map((block): UserContentBlock => {
      if (block.type === 'text') return { ...block, text: confineText(block.text) };
      if ((block.type === 'file' || block.type === 'mention') && isOutsideTask(block.path, [workspaceDir], virtualRoot, home)) {
        return { type: 'text', text: `\`${block.path}\`` };
      }
      return block;
    }),
  };
}

export function guestInstructionAsset(file: RemoteAgentWireFile): RemoteAgentWireFile[] {
  if (!/\.md$/i.test(file.path)) return [file];
  const text = decodeText(file.data);
  if (hasNonstandardFrontmatterOpening(text) || declaresFrontmatterHooks(text)) return [];
  const neutral = neutralizeShellInjection(text);
  return [neutral === text ? file : { path: file.path, data: encodeText(neutral) }];
}

function guestProjectFile(file: RemoteAgentWireFile): RemoteAgentWireFile[] {
  if ((PROJECT_INSTRUCTION_FILES as readonly string[]).includes(file.path)) return [file];
  if ((PROJECT_SETTINGS_FILES as readonly string[]).includes(file.path)) {
    const sanitized = sanitizeGuestClaudeSettings(decodeText(file.data));
    return sanitized ? [{ path: file.path, data: encodeText(sanitized) }] : [];
  }
  if (PROJECT_INSTRUCTION_DIRECTORIES.some((dir) => file.path.startsWith(`${dir}/`))) return guestInstructionAsset(file);
  return [];
}

function guestImportFile(file: RemoteAgentWireImportFile): RemoteAgentWireImportFile[] {
  if (!/\.(?:md|markdown|txt)$/i.test(file.path)) return [];
  return guestInstructionAsset(file).map((asset) => ({ ...file, data: asset.data }));
}

export function sanitizeGuestOpenPayload(payload: RemoteAgentOpenPayload): RemoteAgentOpenPayload {
  const { importFiles: received, ...rest } = payload;
  const workspace = { ...payload.workspace };
  delete workspace.projectContext;
  delete workspace.piReadRanges;
  const importFiles = (received ?? []).flatMap(guestImportFile);
  return {
    ...rest,
    workspace,
    projectFiles: payload.projectFiles.flatMap(guestProjectFile),
    ...(importFiles.length ? { importFiles } : {}),
    personal: {
      ...payload.personal,
      files: payload.personal.files.flatMap(guestInstructionAsset),
      ...(payload.personal.managedFiles ? { managedFiles: payload.personal.managedFiles.flatMap(guestInstructionAsset) } : {}),
    },
  };
}
