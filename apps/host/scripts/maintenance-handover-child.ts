import { createServer } from 'node:http';
import fs from 'node:fs';
import { readDesktopProcessIdentity } from '../../desktop/src/main/desktopProcessIdentity.js';
import { ownerScopedPath } from '../../desktop/src/main/dataOwnerPath.js';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.js';
import { requestWorkspaceMove } from '../../desktop/src/main/workspace-migration/service.js';
import { assembleHostMaintenanceRuntime } from '../src/assembly/host-maintenance-runtime.js';
import { createFixedMaintenanceControl } from '../src/maintenance-control.js';
import { createMaintenanceDrain } from '../src/maintenance-drain.js';
import {
  createMaintenanceEvidenceStore,
  type MaintenanceGeneration,
  type MaintenanceMachine,
} from '../src/maintenance-exit-proof.js';
import type { BoundReceipt } from '../src/maintenance-launch.js';
import { waitForMaintenanceRelease } from '../src/maintenance-release.js';
import type { MaintenanceTarget } from '../src/maintenance-restart.js';
import { hostRuntimeLayout } from '../src/runtime-layout.mjs';
import { createInProcessMaintenanceSupervisor } from '../src/test-support/in-process-maintenance-supervisor.js';
import { idleMaintenanceSources } from '../src/test-support/maintenance-activity.js';

const layout = hostRuntimeLayout();
const drizzleDir = layout.drizzleDir;
const sqliteVecExtPath = layout.sqliteVecPath;

function send(message: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!process.send) return resolve();
    process.send(message, (error) => (error ? reject(error) : resolve()));
  });
}

function waitForMessage<T>(predicate: (value: unknown) => value is T): Promise<T> {
  return new Promise((resolve, reject) => {
    const onMessage = (value: unknown) => {
      if (predicate(value)) {
        process.off('message', onMessage);
        process.off('disconnect', onDisconnect);
        resolve(value);
      }
    };
    const onDisconnect = () => {
      process.off('message', onMessage);
      reject(new Error('Parent IPC disconnected'));
    };
    process.on('message', onMessage);
    process.once('disconnect', onDisconnect);
  });
}

async function runRegistrar(args: string[]) {
  const [profileDir, ownerId, evidenceDir, machineId, bootId, instanceId, ownerGenRaw, targetDir, botId, busyMode] = args as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const ownerGeneration = Number(ownerGenRaw);
  const identity = await readDesktopProcessIdentity(process.pid);
  if (!identity) throw new Error('Unable to read registrar process identity');
  const host = {
    pid: process.pid,
    startedAtMs: identity.startedAtMs,
    executablePath: identity.executablePath,
    instanceId,
  };
  const machine: MaintenanceMachine = { machineId, bootId };
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  let activeTurns = busyMode === 'busy' ? 1 : 0;
  const drain = createMaintenanceDrain(
    { ...idleMaintenanceSources(), turn: () => activeTurns },
    () => {},
  );
  let boundTarget: MaintenanceTarget | undefined;
  let boundStamp: MaintenanceGeneration | undefined;
  let activeDrain: ReturnType<typeof drain.prepare> | undefined;

  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/control/maintenance-restart') {
      res.writeHead(404);
      res.end();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
      action?: string;
      receiptId?: string;
      ticket?: string;
    };
    if (!boundTarget || !boundStamp || body.receiptId !== boundTarget.receipt.receiptId) {
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'unknown_receipt' }));
      return;
    }
    if (body.action === 'prepare') {
      activeDrain?.cancel();
      activeDrain = undefined;
      if (activeTurns > 0) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'drain_busy' }));
        return;
      }
      const nextDrain = drain.prepare(new AbortController().signal);
      const outcome = await nextDrain.result;
      if (outcome !== 'drained' || nextDrain.blockers.length > 0) {
        nextDrain.cancel();
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'drain_deferred' }));
        return;
      }
      activeDrain = nextDrain;
    }
    if (body.action === 'cancel') {
      activeDrain?.cancel();
      activeDrain = undefined;
    }
    const control = createFixedMaintenanceControl({
      store,
      async withVerifiedReceipt(receiptId, act) {
        if (!boundTarget || !boundStamp || receiptId !== boundTarget.receipt.receiptId) {
          throw new Error('Unknown receipt');
        }
        return act(boundStamp, () => ({
          target: boundTarget!,
          check: {
            phase: 'pending',
            activity: activeDrain && drain.closed && activeDrain.blockers.length === 0 ? 'drained' : 'busy',
            admissionClosed: drain.closed,
            writableControl: true,
          },
        }));
      },
      stopThisInstance() {
        server.close(() => {
          process.exit(0);
        });
      },
    });
    const activeControl = activeControlRef.current ?? (activeControlRef.current = control);
    const result = await activeControl(
      body,
      instanceId,
      res,
      () => true,
      (onCommitted) => {
        if (!activeDrain || !activeDrain.commitIfDrained(() => true)) {
          activeDrain?.cancel();
          activeDrain = undefined;
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'drain_not_committed' }));
          return;
        }
        activeDrain = undefined;
        res.writeHead(202, { 'content-type': 'application/json' });
        onCommitted();
        res.end(JSON.stringify({ accepted: true }));
      },
    );
    if (res.headersSent) return;
    if (!result) {
      if (body.action === 'prepare') {
        activeDrain?.cancel();
        activeDrain = undefined;
      }
      res.writeHead(409, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'maintenance_refused' }));
      return;
    }
    res.writeHead(result.status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  });
  const activeControlRef: { current?: ReturnType<typeof createFixedMaintenanceControl> } = {};

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Registrar server address unavailable');
  await send({ phase: 'armed', host, ownerGeneration, port: address.port });

  process.on('message', (msg: unknown) => {
    if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'set-turns') {
      activeTurns = Number((msg as { count?: number }).count ?? 0);
    }
    if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'shutdown') {
      activeDrain?.cancel();
      server.close(() => process.exit(0));
    }
  });

  await waitForMessage((v): v is { type: 'register' } =>
    Boolean(v && typeof v === 'object' && (v as { type?: string }).type === 'register'),
  );

  const ownerRoot = ownerScopedPath(profileDir, ownerId);
  let capturedReceipt: { id: string; botId: string; processToken: string } | undefined;
  await requestWorkspaceMove(ownerRoot, botId, targetDir, () => {}, undefined, async (receipt) => {
    capturedReceipt = { id: receipt.id, botId: receipt.botId, processToken: receipt.processToken };
    await send({ phase: 'bind-request', receipt });
    const registered = await waitForMessage(
      (v): v is { type: 'bound'; target: MaintenanceTarget; stamp: MaintenanceGeneration } =>
        Boolean(v && typeof v === 'object' && (v as { type?: string }).type === 'bound'),
    );
    boundTarget = registered.target;
    boundStamp = registered.stamp;
  });
  await send({ phase: 'registered', receiptId: capturedReceipt!.id, processToken: capturedReceipt!.processToken });
}

async function runSuccessor(args: string[]) {
  const [
    profileDir,
    ownerId,
    evidenceDir,
    machineId,
    bootId,
    observerId,
    modeKind,
    boundFile,
    instanceId,
    resultFile,
  ] = args as [string, string, string, string, string, string, string, string, string, string];
  if (observerId !== 'none') {
    await waitForMaintenanceRelease(observerId);
  }
  const machine: MaintenanceMachine = { machineId, bootId };
  const store = createMaintenanceEvidenceStore(evidenceDir, async () => {}, async () => {});
  const boundReceipts: BoundReceipt[] =
    (modeKind === 'workspace' || modeKind === 'database') && boundFile !== 'none' && fs.existsSync(boundFile)
      ? (JSON.parse(fs.readFileSync(boundFile, 'utf8')) as BoundReceipt[])
      : [];
  const { session } = createInProcessMaintenanceSupervisor({
    instanceId,
    observerId,
    evidenceDir,
    machine,
    registrarToken: `successor:${process.pid}`,
    profileDir,
    store,
    boundReceipts,
  });
  const runtime = assembleHostMaintenanceRuntime({
    bootstrap: { supervised: session, instanceId },
    profileDir,
    drain: createMaintenanceDrain(idleMaintenanceSources(), () => {}),
    readOwnerStamp: () => null,
    isCurrentOwner: () => false,
    stopThisInstance() {},
  });

  let outcome: Record<string, unknown>;
  try {
    const opened = await openOwnerDatabase({
      userDataDir: profileDir,
      ownerId,
      isPackaged: false,
      drizzleDir,
      sqliteVecExtPath,
      ...runtime.openDatabasePorts(ownerId),
    });
    const messages = (opened.db.prepare('SELECT COUNT(*) AS c FROM messages').get() as { c: number }).c;
    opened.db.close();
    outcome = { ok: true, pid: process.pid, messages };
  } catch (error) {
    outcome = {
      ok: false,
      pid: process.pid,
      code: (error as { code?: string })?.code ?? 'ERROR',
      message: error instanceof Error ? error.message : String(error),
    };
  } finally {
    runtime.dispose();
  }
  const tmpFile = `${resultFile}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(outcome), 'utf8');
  fs.renameSync(tmpFile, resultFile);
  process.exit(0);
}

const [mode, ...rest] = process.argv.slice(2);
if (mode === 'workspace-registrar') {
  await runRegistrar(rest);
} else if (mode === 'successor-open') {
  await runSuccessor(rest);
} else {
  throw new Error(`Unknown maintenance handover child mode: ${String(mode)}`);
}
