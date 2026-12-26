import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it, expect } from 'vitest';
import { addManagedHost, readSshConfig, MANAGED_CONFIG_MARKER } from '../sshConfig.js';

it('persists OpenSSH authentication and leaves advanced SSH configuration to the system client', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-openssh-config-'));
  try {
    const managed = path.join(directory, 'cindy.conf');
    await fs.writeFile(managed, `${MANAGED_CONFIG_MARKER}\n`);
    await addManagedHost({ id: 'dev', hostname: 'host.example', port: 22, user: 'user',
      authMethod: 'openssh', source: 'manual', managedByCindy: true }, managed);
    const main = path.join(directory, 'config');
    await fs.writeFile(main, `Include ${managed}\nHost *\n  ProxyJump gateway.example\n  GSSAPIAuthentication yes\n`);
    const hosts = await readSshConfig(main, { managedConfigPath: managed });
    expect(hosts).toHaveLength(1);
    expect(hosts[0]).toMatchObject({ id: 'dev', authMethod: 'openssh', managedByCindy: true,
      sshAuthentication: { marker: 'openssh' } });
    expect(hosts[0]!.sshAuthentication?.unsupportedReason).toBeUndefined();
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
});
