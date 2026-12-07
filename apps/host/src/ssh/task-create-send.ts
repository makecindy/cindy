import { posix } from 'node:path';
import { and, eq, isNull, or } from 'drizzle-orm';
import type { RemoteHost } from '@cindy/maker-remote-ssh';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createUserSession } from '../../../desktop/src/main/localDb/ipc/createUserSession.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { assertSshCodexModel } from '../../../desktop/src/main/remote-ssh/codex-model-list.js';
import { shellQuote } from '../../../desktop/src/main/maker-host/remote-agent-file-ops.js';
import { captureSshActionTarget } from './explicit-action.js';
import type { createHostSshRuntime } from './runtime.js';
import { enqueueScope, type SshTaskSelection as Selection } from './task-dispatch.js';

type Db = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>['client']['drizzle'];
type Runtime = ReturnType<typeof createHostSshRuntime>;
type Task = Pick<typeof sessions.$inferSelect,
  'id' | 'status' | 'source' | 'agentKind' | 'remoteHostId' | 'agentDeviceId' | 'orcaRole' | 'orcaRemoteLead'
  | 'workingDir' | 'projectDir' | 'workspaceKind' | 'model' | 'providerId'>;
function selection(input: Record<string, unknown>): Selection {
  if (input.agentKind !== 'codex') throw createIpcError('UNSUPPORTED_CAPABILITY', 'Only Codex supports Host SSH tasks');
  const { remoteHostId, workingDir, model, providerId } = input;
  if (typeof remoteHostId !== 'string' || !remoteHostId || remoteHostId !== remoteHostId.trim() || remoteHostId.length > 256
      || typeof workingDir !== 'string' || workingDir.length > 4096 || !posix.isAbsolute(workingDir)
      || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(workingDir) || posix.normalize(workingDir) !== workingDir
      || typeof model !== 'string' || !model.trim() || model.length > 256) {
    throw createIpcError('INVALID_PARAMS', 'An SSH alias, an absolute remote directory and a Codex model are required');
  }
  if (providerId != null && providerId !== 'openai') {
    throw createIpcError('REMOTE_CODEX_SOURCE_UNSUPPORTED', 'SSH Codex uses the remote native connection');
  }
  return { remoteHostId, workingDir, model, providerId: providerId ?? null };
}

const CREATE_FIELDS = new Set([
  'id', 'title', 'workingDir', 'model', 'effort', 'permissionMode', 'fastMode', 'planModeEnabled',
  'agentKind', 'providerId', 'provisional', 'workspaceKind', 'projectDir', 'extraDirs', 'writableDirs', 'remoteHostId',
]);

const directoryError = () => createIpcError('PERMISSION_DENIED', 'Choose a saved project on this SSH host');

function assertSavedProject(db: Db, { remoteHostId, workingDir }: Selection) {
  // Desktop's saved SSH projects come from active task directories. The legacy
  // rows can omit projectDir. A row with a different projectDir is a different
  // execution checkout and cannot grant either directory through its grouping.
  const saved = db.select({ id: sessions.id }).from(sessions).where(and(
    eq(sessions.remoteHostId, remoteHostId),
    eq(sessions.workingDir, workingDir),
    or(isNull(sessions.projectDir), eq(sessions.projectDir, workingDir)),
    eq(sessions.workspaceKind, 'project'),
    eq(sessions.status, 'active'),
    eq(sessions.source, 'desktop'),
    isNull(sessions.hiddenAt),
    isNull(sessions.agentDeviceId),
    isNull(sessions.orcaRole),
    isNull(sessions.orcaRemoteLead),
  )).limit(1).get();
  if (!saved) {
    throw directoryError();
  }
}

async function verifyDirectory(host: RemoteHost, directory: string, check: () => void) {
  const script = 'cd -P -- "$1" && printf "%s\\n" "$PWD"';
  const result = await host.exec(`bash -c ${shellQuote(script)} _ ${shellQuote(directory)}`, {
    timeoutMs: 10_000, maxOutputBytes: 8192, label: 'host-ssh-task-project', beforeDispatch: check,
  });
  check();
  if (result.exitCode !== 0 || result.truncated || result.stdout !== directory + '\n') throw directoryError();
}

function readSshTask(db: Db, id: string) {
  return db.select().from(sessions).where(eq(sessions.id, id)).get();
}

function assertOrdinaryTask(row: Task, isProvisional: (id: string) => boolean) {
  if (row.status !== 'active' || row.source !== 'desktop' || row.agentDeviceId || row.orcaRole || row.orcaRemoteLead
      || row.workspaceKind !== 'project' || row.projectDir !== row.workingDir || isProvisional(row.id)) {
    throw createIpcError('UNSUPPORTED_CAPABILITY', 'Only active, ordinary SSH project tasks can accept input');
  }
}

function assertPlainInput(item: Record<string, unknown>) {
  for (const field of ['files', 'attachments', 'mentions', 'sessionRefs', 'agentReferences', 'sessionRefDevices']) {
    if (item[field] != null && (!Array.isArray(item[field]) || item[field].length)) {
      throw createIpcError('UNSUPPORTED_CAPABILITY', 'SSH task input currently supports text only');
    }
  }
  if (typeof item.text !== 'string' || !item.text.trim() || typeof item.clientId !== 'string'
      || !item.clientId.trim() || item.clientId.length > 256) {
    throw createIpcError('INVALID_PARAMS', 'SSH task input requires text and a client id');
  }
}

export function createHostSshTaskPort(ports: {
  runtime: () => Runtime | null;
  profileDir: string;
  enqueue: (id: string, item: Record<string, unknown>, options: unknown) => Promise<unknown>;
  isProvisional: (id: string) => boolean;
  publishCreated: (row: Awaited<ReturnType<typeof createUserSession>>) => void;
}) {
  const capture = () => {
    const runtime = ports.runtime();
    const owner = getCurrentDbClientSnapshot();
    if (!runtime || !owner) throw createIpcError('PRECONDITION_FAILED', 'Host SSH runtime is not ready');
    const admitted = runtime.pool.captureAdmission();
    const assertOwner = () => {
      if (getCurrentDbClientSnapshot() !== owner) throw createIpcError('OWNER_CHANGED', 'Active account changed');
    };
    const check = () => {
      assertOwner();
      admitted();
      if (ports.runtime() !== runtime) throw createIpcError('OWNER_CHANGED', 'Active account changed');
    };
    return { runtime, db: owner.client.drizzle, check, assertOwner };
  };

  async function authorize(target: Selection, scope: ReturnType<typeof capture>, check: () => void) {
    const { runtime, db } = scope;
    check();
    assertSavedProject(db, target);
    const host = runtime.pool.get(target.remoteHostId);
    if (!host || host.getStatus() !== 'ready') {
      throw createIpcError('SSH_NOT_CONNECTED', 'Connect to the saved SSH host first');
    }
    const stamp = await captureSshActionTarget(runtime.pool, host);
    const assertCurrent = () => {
      scope.check();
      stamp.assertTarget();
      assertSavedProject(db, target);
    };
    const duringRequest = () => { check(); assertCurrent(); };
    duringRequest();
    await verifyDirectory(host, target.workingDir, duringRequest);
    assertSshCodexModel(await runtime.codex.listReadyProviders(host, duringRequest), target.model, target.providerId);
    duringRequest();
    return assertCurrent;
  }

  return {
    async create(input: Record<string, unknown>, assertRequest: () => void) {
      if (Object.keys(input).some(key => !CREATE_FIELDS.has(key))) {
        throw createIpcError('INVALID_PARAMS', 'Unsupported SSH task field');
      }
      if ((input.provisional != null && input.provisional !== false) || (input.workspaceKind != null && input.workspaceKind !== 'project')
          || (input.projectDir != null && input.projectDir !== input.workingDir)
          || [input.extraDirs, input.writableDirs].some(dirs => dirs != null && (!Array.isArray(dirs) || dirs.length))) {
        throw directoryError();
      }
      const target = selection(input);
      const scope = capture();
      const assertTarget = await authorize(target, scope, assertRequest);
      const assertCurrent = () => { assertRequest(); scope.assertOwner(); };
      const row = await createUserSession({
        id: input.id, title: input.title, workspaceKind: 'project', projectDir: target.workingDir,
        agentKind: 'codex', effort: input.effort, permissionMode: input.permissionMode,
        planModeEnabled: input.planModeEnabled, fastMode: input.fastMode, ...target,
      }, {
        senderId: 0, userDataDir: ports.profileDir, assertCurrent, assertBeforeInsert: assertTarget,
        notifyPluginSessionCreated() {},
      });
      assertCurrent();
      ports.publishCreated(row);
      return row;
    },

    async enqueue(id: string, item: Record<string, unknown>, options: unknown, assertRequest: () => void) {
      const owner = getCurrentDbClientSnapshot();
      const row = owner && readSshTask(owner.client.drizzle, id);
      if (!row?.remoteHostId) return ports.enqueue(id, item, options);
      const scope = capture();
      assertRequest();
      assertOrdinaryTask(row, ports.isProvisional);
      assertPlainInput(item);
      if (row.extraDirs && row.extraDirs !== '[]' || row.writableDirs && row.writableDirs !== '[]') throw directoryError();
      const target = selection(row);
      const checkRow = () => {
        const persisted = readSshTask(scope.db, id);
        if (!persisted || persisted.remoteHostId !== target.remoteHostId || persisted.agentKind !== 'codex'
            || persisted.workingDir !== target.workingDir || persisted.model !== target.model
            || persisted.providerId !== target.providerId) {
          throw createIpcError('PRECONDITION_FAILED', 'The stored SSH task route changed');
        }
        assertOrdinaryTask(persisted, ports.isProvisional);
        if (persisted.extraDirs !== row.extraDirs || persisted.writableDirs !== row.writableDirs) throw directoryError();
      };
      const initiating = () => { assertRequest(); checkRow(); };
      const assertTarget = await authorize(target, scope, initiating);
      const authority = { ...target, id, assertCurrent() { scope.check(); checkRow(); assertTarget(); } };
      return enqueueScope.run({ id, clientId: item.clientId as string, authority, assertBeforeAcceptance: assertRequest },
        () => ports.enqueue(id, { clientId: item.clientId, text: item.text }, options));
    },
  };
}
