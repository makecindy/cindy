import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export function createMcpAppRevisionKeyStore(ports: {
  filePath(): string;
  available(): boolean;
  encrypt(value: string): string;
  decrypt(ciphertext: string): string;
  onRecovered(source: 'backup' | 'regenerated'): void;
}) {
let mcpAppRevisionKeyCache: { path: string; key: string } | undefined;
function readStored(filepath: string): { key: string | undefined } | undefined {
  let ciphertext: string;
  try {
    ciphertext = fs.readFileSync(filepath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const key = ports.decrypt(ciphertext);
    return { key: /^[a-f0-9]{64}$/.test(key) ? key : undefined };
  } catch {
    return { key: undefined };
  }
}
function seal(): { key: string; ciphertext: string } {
  const key = randomBytes(32).toString('hex');
  const ciphertext = ports.encrypt(key);
  if (ports.decrypt(ciphertext) !== key) throw new Error('vault round trip failed');
  return { key, ciphertext };
}
function persist(filepath: string, sealed: { key: string; ciphertext: string }): string | undefined {
  fs.mkdirSync(path.dirname(filepath), { recursive: true });
  try {
    fs.writeFileSync(filepath, sealed.ciphertext, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return sealed.key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return readStored(filepath)?.key;
  }
}
function recover(filepath: string): string | undefined {
  const backup = `${filepath}.unreadable`;
  const saved = readStored(backup)?.key;
  if (saved) {
    fs.renameSync(backup, filepath);
    ports.onRecovered('backup');
    return saved;
  }
  const sealed = seal();
  fs.renameSync(filepath, backup);
  const key = persist(filepath, sealed);
  ports.onRecovered('regenerated');
  return key;
}
function get(): string {
  try {
    const filepath = ports.filePath();
    if (mcpAppRevisionKeyCache?.path === filepath) return mcpAppRevisionKeyCache.key;
    if (!ports.available()) throw new Error('vault unavailable');
    const stored = readStored(filepath);
    const key = stored ? stored.key ?? recover(filepath) : persist(filepath, seal());
    if (!key) throw new Error('invalid revision key');
    mcpAppRevisionKeyCache = { path: filepath, key };
    return key;
  } catch {
    throw new Error('MCP_APP_REVISION_KEY_UNAVAILABLE');
  }
}

return { get, clear() { mcpAppRevisionKeyCache = undefined; } };
}
