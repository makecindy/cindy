import type { BotProfileFolderContent, BotProfileFolderSeed } from './botProfileFolder.js';

export interface BotProfileSnapshot {
  identitySource: string;
  config: Record<string, unknown>;
  currentVersion: number;
}

export interface BotProfileFolderSyncDeps {
  readSnapshot: (botId: string) => Promise<BotProfileSnapshot | null>;
  readFolder: (botId: string) => Promise<BotProfileFolderContent>;
  seedFolder: (botId: string, seed: BotProfileFolderSeed) => Promise<void>;
  deriveVersion: (input: {
    botId: string;
    identitySource: string;
    config: Record<string, unknown>;
    expectedCurrentVersion: number;
  }) => Promise<void>;
}

export type BotProfileFolderSyncOutcome =
  | 'missing'
  | 'seeded'
  | 'derived'
  | 'unchanged';

export function botProfileFolderMatchesSnapshot(
  folder: BotProfileFolderContent,
  snapshot: BotProfileSnapshot,
): boolean {
  if (folder.identitySource !== snapshot.identitySource) return false;
  const { userContextSource: snapshotUserContext } = snapshot.config;
  const expectedUserContext =
    typeof snapshotUserContext === 'string' ? snapshotUserContext : '';
  if (folder.userContextSource !== expectedUserContext) return false;
  return true;
}

export async function syncBotProfileFromFolder(
  botId: string,
  deps: BotProfileFolderSyncDeps,
): Promise<BotProfileFolderSyncOutcome> {
  const snapshot = await deps.readSnapshot(botId);
  if (!snapshot) return 'missing';

  const folder = await deps.readFolder(botId);
  if (!folder.identitySource.trim()) {
    await deps.seedFolder(botId, {
      identitySource: snapshot.identitySource,
      userContextSource:
        typeof snapshot.config.userContextSource === 'string'
          ? snapshot.config.userContextSource
          : '',
      config: stripUserContext(snapshot.config),
    });
    const seeded = await deps.readFolder(botId);
    if (!seeded.identitySource.trim() || botProfileFolderMatchesSnapshot(seeded, snapshot)) {
      return 'seeded';
    }
    await deriveFromFolder(botId, seeded, snapshot, deps);
    return 'derived';
  }

  if (botProfileFolderMatchesSnapshot(folder, snapshot)) return 'unchanged';

  await deriveFromFolder(botId, folder, snapshot, deps);
  return 'derived';
}

async function deriveFromFolder(
  botId: string,
  folder: BotProfileFolderContent,
  snapshot: BotProfileSnapshot,
  deps: BotProfileFolderSyncDeps,
): Promise<void> {
  await deps.deriveVersion({
    botId,
    identitySource: folder.identitySource,
    config: { ...snapshot.config, userContextSource: folder.userContextSource },
    expectedCurrentVersion: snapshot.currentVersion,
  });
}

function stripUserContext(config: Record<string, unknown>): Record<string, unknown> {
  const { userContextSource: _ignored, ...rest } = config;
  return rest;
}
