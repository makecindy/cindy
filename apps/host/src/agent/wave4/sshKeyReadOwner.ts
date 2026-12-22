import os from 'node:os';
import path from 'node:path';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { buildInstallCommand, listLocalSshKeys } from '../../../../desktop/src/main/remote-ssh/ssh-keys.js';
import { captureSshAgentSession, createSshKeyOperations } from '../../../../desktop/src/main/remote-ssh/sshKeyOperationsCore.js';
import { captureKeyDirectory, changedSshSelection, comparableSshPath } from '../../../../desktop/src/main/remote-ssh/sshLocalFileCore.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import { captureSessionRequest, type SessionRequestPorts, type SessionRequestScope } from './helpAskRuntime.js';

type Pool = ReturnType<typeof createHostSshPool>;
interface KeyReadPorts extends SessionRequestPorts {
  homeDir: string;
  accountInfo?(): Pick<os.UserInfo<string>, 'homedir' | 'uid' | 'username'>;
  pool(): Pool | null;
}

const list = 'maker:remote-ssh:list-local-keys';
const read = 'maker:remote-ssh:read-pubkey';
const display = 'maker:remote-ssh:build-install-cmd';

function accountIdentity(ports: KeyReadPorts) {
  const { homedir, uid, username } = ports.accountInfo?.() ?? os.userInfo();
  if (!path.isAbsolute(homedir) || comparableSshPath(homedir) !== comparableSshPath(ports.homeDir))
    changedSshSelection();
  return JSON.stringify([homedir, uid, username]);
}

function createSelection(ports: KeyReadPorts, registration: DocumentRegistration, pool: Pool) {
  const lease = ports.admission();
  const db = getCurrentDbClientSnapshot();
  const account = accountIdentity(ports);
  const home = captureKeyDirectory(ports.homeDir);
  const current = () => {
    registration.signal.throwIfAborted();
    if (getCurrentDbClientSnapshot() !== db || !lease || ports.admission() !== lease || ports.pool() !== pool || accountIdentity(ports) !== account)
      changedSshSelection();
    pool.assertReplyIdentity();
    home();
  };
  const socket = () => process.env.SSH_AUTH_SOCK;
  const original = socket();
  const session = original ? captureSshAgentSession(socket) : null;
  let probeStarted = false;
  let verified = false;
  let revoked = false;
  const checkAgent = () => {
    if (revoked || original !== socket()) changedSshSelection();
    if (probeStarted) session!();
  };
  const keys = createSshKeyOperations({
    directory: path.join(ports.homeDir, '.ssh'),
    captureAgent: () => checkAgent,
    async list(options) {
      if (!options) changedSshSelection();
      const result = await listLocalSshKeys({ ...options, agentCurrent() {
        if (!session) changedSshSelection();
        try {
          session();
          if (probeStarted) verified = true;
          probeStarted = true;
        } catch (error) {
          revoked = true;
          throw error;
        }
      } });
      checkAgent();
      return result;
    },
    generate: changedSshSelection,
    load: changedSshSelection,
  });
  return { current, keys, checkAgent, beforeProbe: () => !probeStarted, agentAvailable: () => verified };
}

export function createSshKeyReadOwner(ports: KeyReadPorts) {
  const selections = new WeakMap<DocumentRegistration, ReturnType<typeof createSelection>>();
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (operation !== list && operation !== read && operation !== display) return null;
    const pool = ports.pool();
    if (!pool) throwIpcError('PRECONDITION_FAILED', 'SSH service unavailable');
    const registration = scope.registration;
    const request = captureSessionRequest(ports, ctx, scope, () => {
      if (ports.pool() !== pool || scope.registration !== registration) changedSshSelection();
      pool.assertReplyIdentity();
    });
    let used = false;
    return async (payload?: unknown) => {
      if (used) changedSshSelection();
      used = true;
      request.write();
      const selection = operation === list ? createSelection(ports, registration, pool) : selections.get(registration);
      if (!selection) changedSshSelection();
      if (operation === list) selections.set(registration, selection);
      const current = () => {
        request.deliver();
        if (selections.get(registration) !== selection) changedSshSelection();
        selection.current();
      };
      const receipt = (check: () => void) => {
        check();
        ctx.registerReplyCheck!(() => {
          try { check(); return true; } catch { return false; }
        });
      };
      const { keys } = selection;
      if (operation === list) {
        const result = await keys.list(registration, () => {
          current();
          if (selection.beforeProbe()) request.write();
        }, selection.current);
        receipt(() => {
          current();
          selection.checkAgent();
          for (const key of result.keys) keys.checkPublic(registration, key.pubkeyPath, current);
        });
        return { ...result, agentAvailable: selection.agentAvailable() };
      }

      const args = requireObject(payload);
      const file = requireString(args.pubkeyPath, 'pubkeyPath');
      const selected = () => keys.checkPublic(registration, file, current);
      if (operation === read) {
        const content = await keys.read(registration, file, current);
        receipt(selected);
        return { content };
      }
      const id = requireString(args.id, 'id');
      const pubkeyPath = selected();
      const host = pool.get(id);
      if (!host) throwIpcError('SSH_HOST_NOT_FOUND', 'Unknown SSH host');
      const config = host.config;
      const { user, hostname, port } = config;
      const includes = await pool.capturePreferenceTarget(id);
      selected();
      const disk = await pool.captureActionTarget(config);
      receipt(() => {
        selected();
        includes();
        disk();
        if (pool.get(id) !== host || host.config.user !== user || host.config.hostname !== hostname || host.config.port !== port)
          changedSshSelection();
      });
      return { command: buildInstallCommand(user, hostname, port, pubkeyPath), platform: process.platform };
    };
  };
}
