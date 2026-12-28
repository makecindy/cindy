import fs from 'node:fs';
import path from 'node:path';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../appSessionState.js';
import { readChunkedSecret, writeChunkedSecret } from './chunkedSecretFile.js';
import { resolveOwnerScopedSecretStorageKey } from './providerSecretOwnerKey.js';
import { readStreamedSecret, writeStreamedSecret } from './streamedSecretFile.js';

const KEY = /^bot_environment_[a-f0-9]{64}$/;
const DIGEST = /^[a-f0-9]{64}$/;

export interface CompanionSecretPorts {
  dir(): string;
  isAvailable(): boolean;
  readonly cipher: { encrypt(value: string): Buffer; decrypt(value: Buffer): string };
}

function isTemporaryFile(name: string, scoped: string): boolean {
  return name.startsWith(`${scoped}.enc.`) && /^[a-f0-9-]{36}\.tmp$/.test(name.slice(scoped.length + 5));
}

export function createCompanionSecretIo(ports: CompanionSecretPorts) {
  const file = (scoped: string) => path.join(ports.dir(), `${scoped}.enc`);
  const resources = (scoped: string) => path.join(ports.dir(), `${scoped}.resources`);

  function scope(key: string, assertCurrent: () => void = () => {}, requireEncryption = true) {
    if (!KEY.test(key)) throw new Error('Invalid companion secret key');
    const scoped = resolveOwnerScopedSecretStorageKey(key);
    const generation = getActiveAppSession().generation;
    const assertOwner = () => {
      assertCurrent();
      if (!scoped || isAppSessionBoundaryPending() || resolveOwnerScopedSecretStorageKey(key) !== scoped || getActiveAppSession().generation !== generation)
        throw new Error('Companion credential owner changed');
      if (requireEncryption && !ports.isAvailable()) throw new Error('Companion credential storage unavailable');
    };
    assertOwner();
    return { scoped: scoped!, assertOwner };
  }

  return {
    isAvailable: () => ports.isAvailable(),
    has(key: string): boolean {
      if (!KEY.test(key)) throw new Error('Invalid companion secret key');
      const scoped = resolveOwnerScopedSecretStorageKey(key);
      if (!scoped) throw new Error('Companion credential storage unavailable');
      try { return fs.readdirSync(ports.dir()).some(name => name === `${scoped}.enc` || name === `${scoped}.resources` || isTemporaryFile(name, scoped)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
    },
    async read(key: string, assertCurrent?: () => void): Promise<string | null> {
      const { scoped, assertOwner } = scope(key, assertCurrent);
      return readChunkedSecret(file(scoped), scoped, ports.cipher, assertOwner);
    },
    async write(key: string, value: string, assertCurrent?: () => void): Promise<boolean> {
      const { scoped, assertOwner } = scope(key, assertCurrent);
      await writeChunkedSecret(file(scoped), scoped, value, ports.cipher, assertOwner);
      return true;
    },
    async writeResource(key: string, id: string, chunks: AsyncIterable<string>, assertCurrent: () => void): Promise<string> {
      if (!DIGEST.test(id)) throw new Error('Invalid companion resource id');
      const { scoped, assertOwner } = scope(key, assertCurrent);
      return writeStreamedSecret(path.join(resources(scoped), `${id}.enc`), `${scoped}:${id}`, chunks, ports.cipher, assertOwner);
    },
    async *readResource(key: string, id: string, digest: string, assertCurrent: () => void): AsyncGenerator<string> {
      if (!DIGEST.test(id) || !DIGEST.test(digest)) throw new Error('Invalid companion resource id');
      const { scoped, assertOwner } = scope(key, assertCurrent);
      yield* readStreamedSecret(path.join(resources(scoped), `${id}.enc`), `${scoped}:${id}`, digest, ports.cipher, assertOwner);
    },
    async removeResourceFiles(key: string, assertCurrent: () => void): Promise<void> {
      const { scoped, assertOwner } = scope(key, assertCurrent, false);
      assertOwner();
      await fs.promises.rm(resources(scoped), { recursive: true, force: true });
      assertOwner();
    },
    remove(key: string): boolean {
      if (!KEY.test(key)) return false;
      const scoped = resolveOwnerScopedSecretStorageKey(key);
      if (!scoped) return false;
      try {
        for (const name of fs.readdirSync(ports.dir())) if (isTemporaryFile(name, scoped)) fs.unlinkSync(path.join(ports.dir(), name));
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false; }
      try { fs.unlinkSync(file(scoped)); return true; }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
    },
  };
}
