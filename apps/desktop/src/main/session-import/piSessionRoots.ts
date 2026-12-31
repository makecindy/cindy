import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function piSessionRoots(
  homeDir: string = os.homedir(),
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string[] {
  const roots = new Set<string>();
  if (env.PI_CODING_AGENT_SESSION_DIR) roots.add(path.resolve(env.PI_CODING_AGENT_SESSION_DIR));
  const agentDir = path.join(homeDir, '.pi', 'agent');
  roots.add(path.join(agentDir, 'sessions'));
  try {
    const settings = JSON.parse(readFileSync(path.join(agentDir, 'settings.json'), 'utf-8')) as { sessionDir?: unknown } | null;
    if (typeof settings?.sessionDir === 'string' && settings.sessionDir) {
      const tilde = platform === 'win32' ? /^~(?=$|[/\\])/ : /^~(?=$|\/)/;
      roots.add(path.resolve(agentDir, settings.sessionDir.replace(tilde, () => homeDir)));
    }
  } catch { }
  return [...roots];
}
