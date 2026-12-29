import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { normalizePeerInboxLocalState, type PeerInboxLocalState } from './peerInboxCore.js';

export const PEER_INBOX_LOCAL_STATE_FILE = 'peer-inbox.json';

export async function readPeerInboxLocalState(file: string): Promise<PeerInboxLocalState> {
  try {
    return normalizePeerInboxLocalState(JSON.parse(await fs.readFile(file, 'utf8')));
  } catch {
    return normalizePeerInboxLocalState(null);
  }
}

export async function writePeerInboxLocalState(file: string, state: PeerInboxLocalState, assertCurrent: () => void): Promise<void> {
  assertCurrent();
  await fs.mkdir(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    assertCurrent();
    await fs.rename(temporary, file);
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}
