import { inspectAdoptedSession } from '../auth/unreadable-login-recovery.ts';
import { createCredentialStore } from './store.mjs';

/**
 * @param {import('../auth/unreadable-login-recovery.ts').RecoverableAuthStore} store
 * @param {string} [userDataDir]
 * @param {import('../auth/unreadable-login-recovery.ts').RecoveryLogger} [log]
 * @returns {{authenticated: boolean, realm: 'cn' | 'global' | null}}
 */
export function projectAdoptedSession(store, userDataDir, log) {
  return inspectAdoptedSession(store, userDataDir, log);
}

/**
 * @param {{userDataDir: string, keyringApplication?: string, log?: import('../auth/unreadable-login-recovery.ts').RecoveryLogger}} options
 * @returns {Promise<{authenticated: boolean, realm: 'cn' | 'global' | null}>}
 */
export async function readAdoptedSessionState(options) {
  return projectAdoptedSession(await createCredentialStore(options), options.userDataDir, options.log);
}
