import { existsSync } from 'node:fs';
import path from 'node:path';

import type { PreRunHookMissingPlugin } from '@cindy/maker-scheduler';

import { parsePluginStoragePart } from '../../shared/pluginIdentity.js';

export interface PluginSkillDirReference {
  storagePart: string;
  skillDir: string;
}

export function findPluginSkillDirInCommand(
  command: string,
  skillsRoot: string,
): PluginSkillDirReference | null {
  const root = path.resolve(skillsRoot);
  const prefixes = [...new Set([`${root}${path.sep}`, `${root.split(path.sep).join('/')}/`])];
  for (const prefix of prefixes) {
    let from = 0;
    while (from < command.length) {
      const at = command.indexOf(prefix, from);
      if (at < 0) break;
      from = at + prefix.length;
      const linkName = /^[^/\\'"\s]+/.exec(command.slice(from))?.[0];
      const sep = linkName?.lastIndexOf('--') ?? -1;
      if (!linkName || sep <= 0) continue;
      return { storagePart: linkName.slice(0, sep), skillDir: path.join(root, linkName) };
    }
  }
  return null;
}

export interface ScheduleHookPluginDiagnosisDeps {
  skillsRoot: string;
  findInstalled(ghostId: string, namespace: string | null): { name: string; enabled: boolean } | null;
  lookupMarket(ghostId: string, namespace: string | null): Promise<{ pluginId?: string; name?: string } | null>;
}

export async function diagnoseScheduleHookPlugin(
  command: string,
  deps: ScheduleHookPluginDiagnosisDeps,
): Promise<PreRunHookMissingPlugin | undefined> {
  const ref = findPluginSkillDirInCommand(command, deps.skillsRoot);
  if (!ref || existsSync(ref.skillDir)) return undefined;
  const identity = parsePluginStoragePart(ref.storagePart);
  if (!identity) return undefined;
  const { ghostId, namespace } = identity;
  const installed = deps.findInstalled(ghostId, namespace);
  if (installed?.enabled) return undefined;
  const market = await deps.lookupMarket(ghostId, namespace).catch(() => null);
  const name = installed?.name || market?.name;
  return {
    ghostId,
    ...(namespace ? { namespace } : {}),
    ...(market?.pluginId ? { pluginId: market.pluginId } : {}),
    ...(name ? { name } : {}),
    ...(installed ? { installed: true } : {}),
  };
}
