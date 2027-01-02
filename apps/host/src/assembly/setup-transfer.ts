import type { createHostProviderConfig } from '../agent/provider-config.js';
import type { SetupHostExecutionSources } from './setup-host-execution.js';
import { hostSetupTransferPlugins, type SetupTransferPluginServices } from './setup-transfer-plugins.js';
import { hostSetupTransferSecrets, type SetupTransferSecretServices } from './setup-transfer-secrets.js';
import { hostSetupTransferSsh, type SetupTransferSshServices } from './setup-transfer-ssh.js';

export type SetupTransferServices = Partial<SetupTransferSecretServices> & SetupTransferSshServices & SetupTransferPluginServices;

function secretServices(s: SetupTransferServices): s is SetupTransferServices & SetupTransferSecretServices {
  return Boolean(s.hostProviderSettings && s.hostProviderGroups && s.hostProviderBindings && s.profileWritableListeners
    && s.inputQueue && s.taskWriteAdmission);
}

export function hostSetupTransfer(s: SetupTransferServices,
  config: () => ReturnType<typeof createHostProviderConfig> | null): NonNullable<SetupHostExecutionSources['transfer']> {
  return (_source, admission) => {
    if (!secretServices(s)) return null;
    try {
      const ssh = hostSetupTransferSsh(s, admission);
      const secrets = ssh && hostSetupTransferSecrets(s, config(), admission);
      const plugins = secrets && hostSetupTransferPlugins(s, admission);
      return ssh && secrets && plugins ? { plugins, ssh, secrets } : null;
    } catch {
      return null;
    }
  };
}
