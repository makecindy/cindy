import os from 'node:os';
import path from 'node:path';
import { RegistryError, type SkillScope } from './types.js';

export function deriveScope(installPath: string): SkillScope {
  const norm = path.normalize(installPath);
  const globalBases = [
    path.join(os.homedir(), '.agents', 'skills'),
    path.join(os.homedir(), '.claude', 'skills'),
    path.join(os.homedir(), '.codex', 'skills'),
  ];
  for (const base of globalBases) {
    if (norm.startsWith(base + path.sep) || norm === base) {
      return 'global';
    }
  }
  return 'project';
}

export function deriveProjectWorkingDir(installPath: string): string | null {
  const scope = deriveScope(installPath);
  if (scope === 'global') return null;

  const norm = path.normalize(installPath);
  return path.dirname(path.dirname(path.dirname(norm)));
}

export function sanitizeSkillName(name: string): string {
  if (!/^[a-z0-9-]{1,200}$/.test(name)) {
    throw new RegistryError(
      'REGISTRY_INVALID_NAME',
      `skill name "${name}" 不符合 ^[a-z0-9-]{1,200}$ 格式`,
    );
  }
  return name;
}
