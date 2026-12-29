import os from 'node:os';
import path from 'node:path';
import { codexHomeDir } from '../../../../desktop/src/shared/codexHome.js';
import { comparableSshPath } from '../../../../desktop/src/main/remote-ssh/sshLocalFileCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { Wave4Scope } from './runtimeOwners.js';
import { createSshCodexStatus, SSH_CODEX_SYNC_CHANNEL } from './sshCodexStatus.js';
import { createSshKeyReadOwner } from './sshKeyReadOwner.js';

export const sshReads = {
  list: 'maker:remote-ssh:list-local-keys',
  read: 'maker:remote-ssh:read-pubkey',
  display: 'maker:remote-ssh:build-install-cmd',
  status: 'maker:remote-ssh:check-codex-auth',
} as const;

export const sshCodexSync = SSH_CODEX_SYNC_CHANNEL;
export type SshReadChannel = (typeof sshReads)[keyof typeof sshReads] | typeof sshCodexSync;
type Ports = Omit<Parameters<typeof createSshCodexStatus>[0], 'homeDir' | 'accountInfo'>;

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The original SSH read scope is unavailable');
}

function documentReads(ports: Ports) {
  const homeDir = os.homedir();
  const { uid, username } = os.userInfo();
  const accountInfo = () => {
    const account = os.userInfo();
    if (account.uid !== uid || account.username !== username || os.homedir() !== homeDir ||
        comparableSshPath(account.homedir) !== comparableSshPath(homeDir)) unavailable();
    return account;
  };
  const keys = createSshKeyReadOwner({ ...ports, homeDir, accountInfo });
  const status = createSshCodexStatus({
    ...ports, homeDir,
    accountInfo: () => ({
      homedir: accountInfo().homedir,
      cliAuthPath: path.join(codexHomeDir(process.env, homeDir), 'auth.json'),
    }),
  });
  return { keys, status, accountInfo };
}

export function createSshReadCore(ports: Ports) {
  const documents = new WeakMap<Wave4Scope['document'], ReturnType<typeof documentReads>>();
  return async (channel: SshReadChannel, request: HostIpcHandlerContext, scope: Wave4Scope, input: unknown) => {
    const { registration, document } = scope;
    if (request.caller !== 'local' || !request.nativeHostInstance || !request.assertCallerAuthorized ||
        !request.registerReplyCheck || !registration.connection || registration !== document.identity ||
        request.callerDocument !== registration.document) unavailable();
    request.assertCallerAuthorized();
    scope.assertBeforeCommit();
    const source = documents.get(document) ?? documentReads(ports);
    source.accountInfo();
    documents.set(document, source);
    const run = channel === sshReads.status || channel === sshCodexSync
      ? source.status(channel, request, scope)
      : source.keys(channel, request, scope);
    if (!run) unavailable();
    const result = await run(input);
    scope.assertCurrent();
    return result;
  };
}
