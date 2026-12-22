import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { Settings } from '@anthropic-ai/claude-agent-sdk';

export const CLAUDE_INLINE_SETTINGS_ARGV_BUDGET = 24_000;

export type ClaudeFlagSettingsDelivery =
  | { kind: 'inline'; settings: Settings }
  | { kind: 'file'; settingsPath: string; dispose: () => Promise<void> };

export function claudeInlineSettingsArgvLength(settings: Settings): number {
  return '--settings'.length + 1 + JSON.stringify(settings).length;
}

export async function materializeClaudeFlagSettings(
  settings: Settings,
  reuse?: Extract<ClaudeFlagSettingsDelivery, { kind: 'file' }>,
): Promise<ClaudeFlagSettingsDelivery> {
  if (claudeInlineSettingsArgvLength(settings) <= CLAUDE_INLINE_SETTINGS_ARGV_BUDGET) {
    return { kind: 'inline', settings };
  }
  if (reuse) {
    await fs.writeFile(reuse.settingsPath, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
    return reuse;
  }
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-claude-settings-'));
  const settingsPath = path.join(dir, 'settings.json');
  try {
    await fs.writeFile(settingsPath, JSON.stringify(settings), { encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return {
    kind: 'file',
    settingsPath,
    dispose: () => fs.rm(dir, { recursive: true, force: true }),
  };
}
