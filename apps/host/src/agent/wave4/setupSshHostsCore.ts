import { hostKeyId, type HostConfig } from '@cindy/maker-remote-ssh';
import type { SetupSnapshotSshHost } from '@cindy/device-link';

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
  generateKey(): Promise<{ privateKeyPath: string; publicKey: string }>;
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
      const key = await ports.generateKey();
      check();
      return { privateKeyPath: key.privateKeyPath, publicKey: key.publicKey };
    },
    async addSshHost(host: SetupSnapshotSshHost, identityFile: string): Promise<SetupSshAddOutcome> {
      const present = async () => {
        await ports.hydrate();
        return ports.hosts().some(item => item.config.id === host.id);
      };
      const ours = async () => {
        await ports.hydrate();
        const config = ports.hosts().find(item => item.config.id === host.id)?.config;
        return Boolean(config?.managedByCindy && config.hostname === host.hostname && config.port === host.port &&
          config.user === host.user && config.identityFile === identityFile);
      };
      const rollback = async (code: string): Promise<SetupSshAddOutcome> => {
        try {
          check();
          await ports.disconnect(host.id).catch(() => {});
          check();
          if (!await ours()) return { outcome: 'failed', code };
          check();
          await ports.mutate('remove', { id: host.id }, check);
          return { outcome: 'failed', code };
        } catch {
          return { outcome: 'failed', code, addedUnverified: true };
        }
      };
      let existed = true;
      try {
        check();
        existed = await present();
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
        let added: boolean;
        try {
          added = await ours();
        } catch {
          return { outcome: 'failed', code, addedUnverified: true };
        }
        return added ? rollback(code) : { outcome: 'failed', code };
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
