import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

export class CredentialBackendUnavailableError extends Error {
  code = 'CREDENTIAL_STORE_UNAVAILABLE';

  constructor(message, missingTool = false) {
    super(message);
    this.name = 'CredentialBackendUnavailableError';
    this.missingTool = missingTool;
  }
}

export const DEFAULT_LINUX_KEYRING_APPLICATION = 'Cindy';

export async function readLinuxKeyringSecret(application = DEFAULT_LINUX_KEYRING_APPLICATION) {
  try {
    const { stdout } = await run('secret-tool', [
      'lookup',
      'application',
      application,
      'xdg:schema',
      'chrome_libsecret_os_crypt_password_v2',
    ]);
    const keyringValue = stdout.trim();
    if (!keyringValue) throw new Error('empty keyring value');
    return keyringValue;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CredentialBackendUnavailableError(
      `Secret Service is not available for application "${application}" (${detail}); ` +
        'unlock the login keyring and retry',
      error?.code === 'ENOENT',
    );
  }
}
