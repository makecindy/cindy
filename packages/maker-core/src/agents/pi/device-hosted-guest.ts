import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { PiNativeProvidersResult } from '../base-agent.js';
import { isInsideDeviceHostedRoot } from '../shared/device-hosted.js';
import { PI_GLOBAL_CONTEXT_FILE_NAMES } from './global-context.js';
import type { PiProjectResourceCliPaths } from './project-resource-cli.js';

export const PI_DEVICE_HOSTED_GUEST_FLAGS = ['--no-skills', '--no-prompt-templates', '--no-context-files'] as const;

export function piGuestUsesGateway(providerId: string): boolean {
  return providerId === 'xd';
}

const ENV_REFERENCE = /\$([A-Za-z_][A-Za-z0-9_]*)/g;

function referencedEnvNames(provider: PiNativeProvidersResult['providers'][number]): string[] {
  const names = provider.apiKeyEnvVar ? [provider.apiKeyEnvVar] : [];
  for (const match of JSON.stringify(provider).matchAll(ENV_REFERENCE)) names.push(match[1]!);
  return names;
}

export function restrictPiGuestNativeProviders<T extends PiNativeProvidersResult | null | undefined>(
  result: T,
  providerId: string,
  modelIds?: readonly string[],
): T {
  if (!result) return result;
  const allowed = modelIds ? new Set(modelIds) : null;
  const shared = piGuestUsesGateway(providerId) ? [] : result.providers.filter(
    (provider) => (provider.sourceProviderId ?? provider.id) === providerId,
  ).map(provider => {
    if (!allowed) return provider;
    const models = provider.models.filter(model => allowed.has(model.id)
      || allowed.has(`${providerId === 'openai' ? 'chatgpt' : providerId}/${model.id}`)
      || Object.entries(provider.modelIdAliases ?? {}).some(([alias, target]) => target === model.id && allowed.has(alias)));
    const kept = new Set(models.map(model => model.id));
    return { ...provider, models, modelIdAliases: Object.fromEntries(Object.entries(provider.modelIdAliases ?? {})
      .filter(([, target]) => kept.has(target))) };
  });
  const keptKeys = new Set(shared.flatMap(referencedEnvNames));
  return {
    ...result,
    providers: shared,
    env: Object.fromEntries(Object.entries(result.env).filter(([key]) => keptKeys.has(key))),
  };
}

export function restrictPiGuestProjectResources(
  resources: PiProjectResourceCliPaths,
  guestRoot: string,
): PiProjectResourceCliPaths {
  const inside = (target: string) => isInsideDeviceHostedRoot(target, guestRoot);
  return Object.freeze({
    skills: Object.freeze(resources.skills.filter(inside)),
    promptTemplates: Object.freeze(resources.promptTemplates.filter(inside)),
    extensions: Object.freeze([]),
  });
}

export interface PiGuestContextFile {
  path: string;
  content: string;
}

export async function collectPiGuestContextFiles(workingDir: string, guestRoot: string): Promise<PiGuestContextFile[]> {
  const cwd = path.resolve(workingDir);
  const root = path.resolve(guestRoot);
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    if (!isInsideDeviceHostedRoot(dir, root)) break;
    dirs.unshift(dir);
    if (isInsideDeviceHostedRoot(root, dir) || path.dirname(dir) === dir) break;
  }
  if (dirs.length === 0) dirs.push(cwd);
  const files: PiGuestContextFile[] = [];
  for (const dir of dirs) {
    for (const name of PI_GLOBAL_CONTEXT_FILE_NAMES) {
      const filePath = path.join(dir, name);
      try {
        if (!(await fs.stat(filePath)).isFile()) continue;
        const content = await fs.readFile(filePath, 'utf8');
        files.push({ path: filePath, content: content.charCodeAt(0) === 0xfeff ? content.slice(1) : content });
        break;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') continue;
        throw error;
      }
    }
  }
  return files;
}

export const CINDY_GUEST_CONTEXT_EXTENSION_FILENAME = 'cindy-guest-context.ts';
export const CINDY_GUEST_CONTEXT_DATA_FILENAME = 'cindy-guest-context.json';

export const CINDY_GUEST_CONTEXT_EXTENSION_SOURCE = String.raw`/**
 * cindy-guest-context: project instructions of a shared-user task, restricted to its session directory.
 * Pi runs with --no-context-files so files above the session directory (this computer's user) never load.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

type GuestContextFile = { path: string; content: string };

function loadGuestContextFiles(): GuestContextFile[] {
  const home = process.env.PI_CODING_AGENT_DIR;
  if (!home) return [];
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'internal-extensions', '${CINDY_GUEST_CONTEXT_DATA_FILENAME}'), 'utf8'));
    const files = Array.isArray(parsed && parsed.files) ? parsed.files : [];
    return files.filter((file: any) => file && typeof file.path === 'string' && typeof file.content === 'string')
      .map((file: any) => ({ path: file.path, content: file.content }));
  } catch {
    return [];
  }
}

export default function cindyGuestContext(pi: any) {
  const files = loadGuestContextFiles();
  if (files.length === 0) return;
  pi.on('before_agent_start', (event: any) => {
    const options = event && event.systemPromptOptions;
    if (!options || typeof options !== 'object') return;
    const current = Array.isArray(options.contextFiles) ? options.contextFiles : [];
    const seen = new Set(current.map((file: any) => file && file.path));
    const missing = files.filter((file) => !seen.has(file.path)).map((file) => ({ path: file.path, content: file.content }));
    if (missing.length > 0) options.contextFiles = [...missing, ...current];
  });
}
`;
