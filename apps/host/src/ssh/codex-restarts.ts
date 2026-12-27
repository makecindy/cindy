import { createHash } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import path from 'node:path';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { shellQuoteSh } from '../../../desktop/src/main/remote-ssh/remoteSshAgentTransportCore.js';
import { captureCodexAuthFile } from '../../../desktop/src/main/remote-ssh/sshLocalFileCore.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { codexHomeDir } from '../../../desktop/src/shared/codexHome.js';
import { pathRevision } from './pool.js';

const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const fileFor = (profile: string, id: string) => path.join(profile, 'ssh-codex-restarts', digest(id));

export function forgetCodexRestart(profile: string, id: string) {
  const file = fileFor(profile, id);
  for (const name of [file + '.bak', file]) {
    try { unlinkSync(name); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
}

const inspect = `
f="$HOME/.xdt-server/v1/codex-home/auth.json"
if [ ! -f "$f" ]; then echo missing; exit 0; fi
if command -v sha256sum >/dev/null; then sha256sum < "$f"
else shasum -a 256 < "$f"; fi
`;

export function createCodexRestarts(profile: string, home: string, owner: () => string | null) {
  function localLoginRevision() {
    const managed = path.join(profile, 'codex-home', 'auth.json');
    const system = path.join(codexHomeDir(process.env, home), 'auth.json');
    for (const candidate of [managed, system]) {
      const file = captureCodexAuthFile(candidate, system);
      if (!file || file.size === 0n) continue;
      const revision = pathRevision(candidate);
      file.check();
      return revision;
    }
    return null;
  }
  function scope(host: RemoteHost, identity: string) {
    const account = owner();
    if (!account) throw new Error('SSH account unavailable');
    return digest(account, host.id, host.config.managedByCindy, identity, localLoginRevision());
  }
  const read = (id: string) => readAtomicFileSync(fileFor(profile, id), { repair: false });
  return {
    read,
    save(host: RemoteHost, identity: string, version: string, check: () => void) {
      check();
      const key = scope(host, identity);
      atomicWriteFileSync(fileFor(profile, host.id), key + ':' + digest(key, version), { durable: true, beforeWrite: check });
    },
    async verify(host: RemoteHost, record: string, io: Pick<RemoteHost, 'exec'>, check: (() => void) & { identity: string }) {
      check();
      const key = scope(host, check.identity);
      if (!record.startsWith(key + ':')) return null;
      const result = await io.exec(`bash -c ${shellQuoteSh(inspect)}`, {
        label: 'codex-login-version', timeoutMs: 10_000, maxOutputBytes: 256,
      });
      check();
      const version = result.stdout.trim().split(/\s+/)[0];
      if (result.exitCode !== 0 || result.signal || result.truncated || !version ||
          (version !== 'missing' && !/^[0-9a-f]{64}$/.test(version))) throw new Error('Codex login version unavailable');
      if (version === 'missing' || record !== key + ':' + digest(key, version)) return null;
      return () => {
        check();
        if (scope(host, check.identity) !== key || read(host.id) !== record) throw new Error('Codex login changed');
      };
    },
    clear(id: string, record: string, check: () => void) {
      check();
      if (read(id) === record) forgetCodexRestart(profile, id);
    },
  };
}
