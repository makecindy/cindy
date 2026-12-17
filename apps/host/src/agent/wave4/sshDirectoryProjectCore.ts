import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { and, eq, isNull, ne, or } from 'drizzle-orm';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureSshActionTarget } from '../../ssh/explicit-action.js';
import { captureSessionRequest, type SessionRequestScope } from './helpAskRuntime.js';
import {
  createSshDirectoryLeaseCore, SSH_DIRECTORY_LEASE_CHANNELS,
  type SshDirectoryLeaseChannel, type SshDirectoryLeasePorts,
} from './sshDirectoryLeaseCore.js';

type Registration = SessionRequestScope['registration'];
type Database = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;
type Selection = {
  id: string;
  root: string;
  ticket: string;
  channel: SshDirectoryLeaseChannel;
  generation: number;
  expires: number;
  phase: 'offered' | 'selecting' | 'active';
  assertCurrent(): void;
};

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original SSH project selection required');
}

function safeLabel(value: string) {
  return value && value.trim() === value && value.length <= 4096 &&
    !/[\p{C}\p{Zl}\p{Zp}]/u.test(value) && Buffer.from(value).toString() === value;
}

function captureExistingProject(db: Database, id: string, root: string) {
  if (!safeLabel(root) || !root.startsWith('/') || root.endsWith('/') ||
      posix.normalize(root) !== root || isTeammateProjectPath(root)) deny();
  const table = db.client.drizzle;
  const eligible = and(
    eq(sessions.remoteHostId, id), eq(sessions.workingDir, root),
    or(isNull(sessions.projectDir), eq(sessions.projectDir, root)),
    eq(sessions.workspaceKind, 'project'), eq(sessions.source, 'desktop'),
    isNull(sessions.hiddenAt), isNull(sessions.agentDeviceId), ne(sessions.status, 'deleted'),
    or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
  );
  const row = table.select({ id: sessions.id, created: sessions.createdAt, project: sessions.projectDir })
    .from(sessions).where(eligible).limit(1).get();
  if (!row) deny();
  const check = table.select({ id: sessions.id }).from(sessions).where(and(
    eligible, eq(sessions.id, row.id), eq(sessions.createdAt, row.created),
    row.project === null ? isNull(sessions.projectDir) : eq(sessions.projectDir, row.project),
  )).prepare();
  return () => {
    if (getCurrentDbClientSnapshot() !== db || !check.get()) deny();
  };
}

export function createSshDirectoryProjectCore(ports: Omit<SshDirectoryLeasePorts, 'selectRoot'>) {
  const selections = new WeakMap<Registration, Selection>();
  const core = createSshDirectoryLeaseCore({
    ...ports,
    async selectRoot(registration, id, signal) {
      const slot = selections.get(registration);
      if (!slot || slot.phase !== 'selecting' || slot.id !== id || signal.aborted) deny();
      slot.assertCurrent();
      return { purpose: 'ssh-directory', registration, id, root: slot.root, assertCurrent: slot.assertCurrent };
    },
  });

  return async (channel: SshDirectoryLeaseChannel, ctx: HostIpcHandlerContext, scope: SessionRequestScope,
    payload: unknown, proof: unknown) => {
    const input = requireObject(payload);
    const window = requireObject(proof);
    const id = requireString(input.id, 'id');
    const path = requireString(input.path, 'path');
    if (!SSH_DIRECTORY_LEASE_CHANNELS.includes(channel) || Object.keys(input).length !== 2 ||
        !safeLabel(id) || !safeLabel(path) || !path.startsWith('/') || posix.normalize(path) !== path) deny();
    const { registration } = scope;
    const pool = ports.pool();
    const lease = ports.admission();
    const lifetime = getHostDocumentLifetime(ctx);
    const generation = ports.holdGeneration();
    if (!pool || !lease || !ctx.onReplyFinished || lifetime.aborted) deny();
    const request = captureSessionRequest(ports, ctx, scope, () => {
      if (pool !== ports.pool() || lifetime.aborted || lifetime !== getHostDocumentLifetime(ctx)) deny();
      pool.assertReplyIdentity();
    });
    const prior = selections.get(registration);
    if (window.phase === 'offer') {
      if (channel !== SSH_DIRECTORY_LEASE_CHANNELS[0] || Object.keys(window).length !== 1 ||
          prior?.phase === 'selecting') deny();
      const project = captureExistingProject(request.db, id, path);
      const host = pool.get(id);
      if (!host || host.getStatus() !== 'ready') deny();
      const { user, hostname, port } = host.config;
      if (!safeLabel(user) || !safeLabel(hostname) || !Number.isInteger(port) || port < 1 || port > 65535) deny();
      const preference = await pool.capturePreferenceTarget(id);
      const target = await captureSshActionTarget(pool, host);
      request.write();
      if (selections.get(registration) !== prior) deny();
      const slot: Selection = {
        id, root: path, channel, ticket: randomUUID(), phase: 'offered', generation,
        expires: performance.now() + 60_000,
        assertCurrent() {
          if (selections.get(registration) !== slot || lifetime.aborted || registration.signal.aborted ||
              pool !== ports.pool() || lease !== ports.admission() || host.getStatus() !== 'ready' ||
              host.config.hostname !== hostname || host.config.user !== user || host.config.port !== port ||
              (slot.phase !== 'active' && (performance.now() >= slot.expires || generation !== ports.holdGeneration()))) deny();
          project();
          preference();
          target.assertTarget();
        },
      };
      selections.set(registration, slot);
      slot.assertCurrent();
      ctx.registerReplyCheck!(() => {
        try { request.write(); slot.assertCurrent(); return slot.phase === 'offered'; } catch { return false; }
      });
      return { selection: { id, root: path, user, hostname, port, ticket: slot.ticket } };
    }

    if (!prior || Object.keys(window).length !== 2 || prior.id !== id || prior.ticket !== window.ticket ||
        prior.generation !== generation) deny();
    prior.assertCurrent();
    if (window.phase === 'cancel') {
      if (prior.phase !== 'offered' || prior.channel !== channel || prior.root !== path) deny();
      selections.delete(registration);
      return { cancelled: true };
    }
    if (window.phase === 'accept') {
      if (prior.phase !== 'offered' || prior.channel !== channel || prior.root !== path) deny();
      prior.phase = 'selecting';
      try {
        await core.selectDirectoryRoot(ctx, scope, id);
        request.write();
        prior.assertCurrent();
        prior.phase = 'active';
      } catch (error) {
        selections.delete(registration);
        throw error;
      }
    } else if (window.phase !== 'use' || prior.phase !== 'active') deny();
    if (channel === SSH_DIRECTORY_LEASE_CHANNELS[2] && path === prior.root) deny();
    const operation = core.bindDirectoryOperation(channel, ctx, scope);
    if (!operation) deny();
    const result = await operation({ id, path });
    request.deliver();
    prior.assertCurrent();
    return result;
  };
}
