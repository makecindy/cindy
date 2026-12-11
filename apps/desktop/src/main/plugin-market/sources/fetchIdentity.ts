import fs from 'node:fs';
import path from 'node:path';

import {
  PLUGIN_MARKET_SOURCE_ID_PATTERN,
  PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN,
  pluginMarketFetchAddress,
  pluginMarketRepositoryFromUrl,
} from '../../../shared/pluginMarket.js';
import { isDirectory, readPrivateFile, writePrivateFileAtomic } from './privateFile.js';
import { SOURCE_ID_KEY_ID_PATTERN, type MarketSourceIdOf } from './sourceId.js';

const FETCH_IDENTITY_FILE = 'cindy-fetch-identity.json';
const FETCH_IDENTITY_VERSION = 3;

function recordPath(repoDir: string): string {
  return path.join(repoDir, '.git', FETCH_IDENTITY_FILE);
}

export function fetchedSourceId(
  resolved: string | null,
  sourceKey: string,
  sourceIdOf: MarketSourceIdOf | undefined,
): string | null {
  const address = pluginMarketFetchAddress(resolved);
  return address ? sourceIdOf?.({ kind: 'git', sourceKey, address }) ?? null : null;
}

export async function writeFetchIdentity(
  repoDir: string,
  facts: { resolved: string | null; revision: string; sourceKey: string; sourceIdOf?: MarketSourceIdOf },
): Promise<void> {
  const file = recordPath(repoDir);
  const repository = pluginMarketRepositoryFromUrl(facts.resolved);
  const sourceId = fetchedSourceId(facts.resolved, facts.sourceKey, facts.sourceIdOf);
  const keyId = sourceId ? facts.sourceIdOf?.keyId() ?? null : null;
  if ((repository || (sourceId && keyId)) && await isDirectory(path.dirname(file))) {
    await writePrivateFileAtomic(
      file,
      `${JSON.stringify({
        version: FETCH_IDENTITY_VERSION,
        revision: facts.revision,
        repository,
        sourceId: keyId ? sourceId : null,
        keyId,
      })}\n`,
      { createDir: false },
    );
    return;
  }
  await fs.promises.rm(file, { force: true });
}

export async function readFetchIdentity(
  repoDir: string, expectedRevision?: string,
): Promise<{ repository: string | null; sourceId: string | null; keyId: string | null } | null> {
  const read = await readPrivateFile(recordPath(repoDir));
  if (typeof read === 'string') return null;
  try {
    const value = JSON.parse(read.text) as Record<string, unknown>;
    if (!value || typeof value !== 'object' || value.version !== FETCH_IDENTITY_VERSION) return null;
    if (typeof value.revision !== 'string' || !value.revision || (expectedRevision && value.revision !== expectedRevision)) return null;
    const repository = typeof value.repository === 'string' && value.repository.length <= 256 &&
      PLUGIN_MARKET_SOURCE_REPOSITORY_PATTERN.test(value.repository) ? value.repository : null;
    const keyId = typeof value.keyId === 'string' && SOURCE_ID_KEY_ID_PATTERN.test(value.keyId) ? value.keyId : null;
    const sourceId = keyId && typeof value.sourceId === 'string' && PLUGIN_MARKET_SOURCE_ID_PATTERN.test(value.sourceId)
      ? value.sourceId : null;
    return repository || sourceId ? { repository, sourceId, keyId: sourceId ? keyId : null } : null;
  } catch {
    return null;
  }
}
