import { hostKeyId, type HostConfig } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost } from '@cindy/device-link';
import { normalizeAddInput } from '../../../../desktop/src/main/remote-ssh/sshDirectoryActionsCore.js';
import path from 'node:path';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { generateSetupSshKey } from '../../../../desktop/src/main/setup-migration/setupSshKey.js';

export interface SetupSshHostPorts {
  hydrate(): Promise<void>;
  hosts(): readonly { config: Pick<HostConfig, 'id' | 'hostname' | 'port' | 'user' | 'identityFile' | 'managedByCindy'> }[];
  trust: {
    get(key: string): Promise<string | null>;
    pin(key: string, fingerprint: string, expected: string | null, isCurrent?: () => boolean): Promise<boolean>;
  };
  mutate(change: 'add' | 'remove', raw: Record<string, unknown>, check: () => void): Promise<unknown>;
  connect(id: string): Promise<unknown>;
  disconnect(id: string): Promise<void>;
  generateKey(check: () => void): Promise<{ privateKeyPath: string; publicKey: string }>;
}

export type SetupSshAddOutcome =
  | { outcome: 'done' }
  | { outcome: 'failed'; code: string; addedUnverified?: true };

function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(code)) return code;
  const message = error instanceof Error ? error.message : String(error);
  return /^\[([A-Z][A-Z0-9_]{1,63})\]/.exec(message)?.[1] ?? 'SSH_AUTHORIZE_FAILED';
}

export function createSetupSshHostWriter(ports: SetupSshHostPorts, check: () => void) {
  return {
    async sshHostIds() {
      check();
      await ports.hydrate();
      check();
      return new Set(ports.hosts().map(host => host.config.id));
    },
    async generateSshKey() {
      check();
      const key = await ports.generateKey(check);
      check();
      return { privateKeyPath: key.privateKeyPath, publicKey: key.publicKey };
    },
    async addSshHost(host: SetupSnapshotSshHost, identityFile: string): Promise<SetupSshAddOutcome> {
      let expected: ReturnType<typeof normalizeAddInput>;
      try {
        check();
        expected = normalizeAddInput({ id: host.id, hostname: host.hostname, port: host.port, user: host.user,
          authMethod: 'key', identityFile });
      } catch (error) {
        return { outcome: 'failed', code: failureCode(error) };
      }
      const current = () => ports.hosts().find(item => item.config.id === host.id)?.config;
      const matches = (config: ReturnType<typeof current>) => Boolean(config?.managedByCindy &&
        config.hostname === expected.hostname && config.port === (expected.port ?? 22) && config.user === expected.user &&
        config.identityFile === expected.identityFile);
      const standing = async () => {
        await ports.hydrate();
        const config = current();
        return !config ? 'absent' : matches(config) ? 'ours' : 'other';
      };
      const owned = () => {
        check();
        const config = current();
        if (config && !matches(config)) throwIpcError('PRECONDITION_FAILED', 'The SSH host changed before it could be removed');
      };
      const rollback = async (code: string): Promise<SetupSshAddOutcome> => {
        try {
          check();
          await ports.disconnect(host.id).catch(() => {});
          check();
          const found = await standing();
          if (found === 'absent') return { outcome: 'failed', code };
          if (found === 'other') return { outcome: 'failed', code, addedUnverified: true };
          owned();
          await ports.mutate('remove', { id: host.id }, owned);
          return { outcome: 'failed', code };
        } catch {
          return { outcome: 'failed', code, addedUnverified: true };
        }
      };
      let existed = true;
      try {
        check();
        await ports.hydrate();
        existed = Boolean(current());
        check();
        const trustId = hostKeyId(host.hostname, host.port);
        if (host.hostKey && await ports.trust.get(trustId) === null) {
          check();
          await ports.trust.pin(trustId, host.hostKey, null, () => {
            check();
            return true;
          });
        }
        check();
        await ports.mutate('add', {
          id: host.id, displayName: host.displayName, hostname: host.hostname, port: host.port,
          user: host.user, authMethod: 'key', identityFile,
        }, check);
      } catch (error) {
        const code = failureCode(error);
        if (existed || code === 'ALREADY_EXISTS') return { outcome: 'failed', code };
        let found: Awaited<ReturnType<typeof standing>>;
        try {
          found = await standing();
        } catch {
          return { outcome: 'failed', code, addedUnverified: true };
        }
        if (found === 'ours') return rollback(code);
        return found === 'other' ? { outcome: 'failed', code, addedUnverified: true } : { outcome: 'failed', code };
      }
      if (!host.hostKey) return { outcome: 'failed', code: 'SSH_HOST_KEY_UNVERIFIED', addedUnverified: true };
      try {
        check();
        await ports.connect(host.id);
        return { outcome: 'done' };
      } catch (error) {
        return rollback(failureCode(error));
      } finally {
        await ports.disconnect(host.id).catch(() => {});
      }
    },
  };
}

export function setupSshKeyGenerator(homeDir: string, generate = generateSetupSshKey) {
  const directory = path.join(homeDir, '.ssh');
  return (check: () => void) => generate(check, directory);
}
