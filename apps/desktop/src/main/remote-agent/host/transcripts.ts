import fsp from 'node:fs/promises';
import path from 'node:path';

import { piSubagentRunRoot, stopAndRemovePiSubagentRuns } from '@cindy/maker-core/pi-subagent-runs';

import { claudeConfigDir } from '../controller/projectFiles';

export async function purgeClaudeHostedTranscripts(
  hostSessionIds: readonly string[],
  configDir: string = claudeConfigDir(),
): Promise<void> {
  const ids = hostSessionIds.filter(Boolean);
  if (!ids.length) return;
  const projectsDir = path.join(configDir, 'projects');
  let entries: string[];
  try {
    entries = await fsp.readdir(projectsDir);
  } catch {
    return;
  }
  await Promise.all(entries
    .filter((name) => ids.some((id) => name.includes(id)))
    .map((name) => fsp.rm(path.join(projectsDir, name), { recursive: true, force: true })));
}

const CLAUDE_SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function purgeClaudeHostedSessionArtifacts(
  nativeIds: readonly string[],
  configDir: string = claudeConfigDir(),
): Promise<void> {
  const ids = [...new Set(nativeIds.filter((id) => CLAUDE_SESSION_ID.test(id)).map((id) => id.toLowerCase()))];
  if (!ids.length) return;
  const removals: Array<Promise<void>> = [];
  for (const id of ids) {
    removals.push(fsp.rm(path.join(configDir, 'file-history', id), { recursive: true, force: true }));
    removals.push(fsp.rm(path.join(configDir, 'session-env', id), { recursive: true, force: true }));
    removals.push(fsp.rm(path.join(configDir, 'debug', `${id}.txt`), { force: true }));
  }
  const todos = await fsp.readdir(path.join(configDir, 'todos')).catch(() => [] as string[]);
  for (const name of todos) {
    const lower = name.toLowerCase();
    if (ids.some((id) => lower === `${id}.json` || lower.startsWith(`${id}-`))) {
      removals.push(fsp.rm(path.join(configDir, 'todos', name), { force: true }));
    }
  }
  await Promise.all(removals);
}

export async function purgePiHostedSubagentRuns(
  hostSessionIds: readonly string[],
  agentHome: string,
  removeRuns: (root: string) => Promise<boolean> = stopAndRemovePiSubagentRuns,
): Promise<void> {
  const failed: string[] = [];
  for (const id of new Set(hostSessionIds.filter(Boolean))) {
    let root: string;
    try {
      root = piSubagentRunRoot(agentHome, id);
    } catch {
      continue;
    }
    if (!(await fsp.stat(root).then(() => true, () => false))) continue;
    if (!(await removeRuns(root))) failed.push(id);
  }
  if (failed.length) throw new Error(`Pi subagent runs could not be stopped for ${failed.length} task(s)`);
}
