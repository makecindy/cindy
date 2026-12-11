import { createHash } from 'node:crypto';
import path from 'node:path';
import type { DiscordFinalTextStorage } from '@cindy/im';
import { atomicWriteFileSync, readAtomicFileSync } from '../../utils/atomicWriteFile';

interface DiscordFinalTextStoragePorts {
  root: string;
  connectionKey: string;
  secretPrefix: string;
  assertCurrent(): void;
  secretRevision(name: string): string;
  authorizationStamp(lane: string): string;
}

export function createDiscordFinalTextStorage(ports: DiscordFinalTextStoragePorts): DiscordFinalTextStorage {
  const key = createHash('sha256').update(ports.connectionKey).digest('hex');
  const file = path.join(ports.root, `${key}.json`);
  const { assertCurrent, secretPrefix } = ports;
  const credentialStamp = () => {
    assertCurrent();
    return `${ports.secretRevision(`${secretPrefix}discord-bot-token`)}:${ports.secretRevision(`${secretPrefix}discord-owner-user-id`)}`;
  };
  return {
    key: file,
    assertCurrent,
    credentialStamp,
    read: () => { assertCurrent(); return readAtomicFileSync(file); },
    write: contents => { assertCurrent(); atomicWriteFileSync(file, contents); },
    authorizationStamp: lane => `${credentialStamp()}:${ports.authorizationStamp(lane)}`,
  };
}
