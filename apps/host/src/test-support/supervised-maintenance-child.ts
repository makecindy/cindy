import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import {
  cancelWorkspaceMove,
  recoverWorkspaceMovesAtStartup,
  requestWorkspaceMove,
  workspaceMoveStatus,
} from '../../../desktop/src/main/workspace-migration/service.js';
import { assembleHostMaintenanceRuntime, bootHostMaintenanceRuntime } from '../assembly/host-maintenance-runtime.js';
import { publishHostEndpoint } from '../control.mjs';
import { createEventHub } from '../events.mjs';
import { createMaintenanceDrain } from '../maintenance-drain.js';
import { createHostServer } from '../server.mjs';
import { assembleHostStop } from '../assembly/host-stop.js';

const profileDir = fs.realpathSync(process.env.CINDY_HOST_DATA_DIR!);
const ownerId = process.env.CINDY_HOST_OWNER?.trim() || 'local-v1';
const ownerGeneration = 1;
const markerDir = process.env.CINDY_TEST_SUPERVISED_CHILD_DIR ?? '';
const token = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
const ownerRoot = ownerScopedPath(profileDir, ownerId);
const bootstrap = await bootHostMaintenanceRuntime();
const instanceId = bootstrap.instanceId;
if (bootstrap.supervised) {
  const session = bootstrap.supervised;
  const prepareRestart = session.prepareRestart.bind(session);
  Object.assign(bootstrap, {
    supervised: {
      ...session,
      async prepareRestart(receiptId: string) {
        const prepared = await prepareRestart(receiptId);
        if (markerDir) {
          fs.appendFileSync(path.join(markerDir, `${instanceId}.tickets.jsonl`), JSON.stringify({ receiptId, ticket: prepared.ticket }) + '\n');
        }
        return prepared;
      },
    },
  });
}
const idle = () => 0;
let busy = 0;
let stopping = false;
let timeScale = 1;
let realBase = Date.now();
let virtualBase = realBase;
const drainNow = () => virtualBase + (Date.now() - realBase) * timeScale;
const drain = createMaintenanceDrain(
  {
    turn: idle,
    'queue-write': idle,
    interaction: idle,
    scheduler: idle,
    terminal: () => busy,
    background: idle,
    pi: idle,
    collaboration: idle,
    ghost: idle,
    slot: idle,
    remote: idle,
  },
  () => {},
  {
    now: drainNow,
    schedule: (callback: () => void, ms: number) => setTimeout(callback, Math.max(1, Math.ceil(ms / timeScale))),
    clear: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
  },
);
const readOwnerStamp = () => ({ dataOwnerId: ownerId, ownerGeneration });
const runtime = assembleHostMaintenanceRuntime({
  bootstrap,
  profileDir,
  drain,
  readOwnerStamp,
  isCurrentOwner: () => !stopping,
  stopThisInstance: () => stop(),
});

let recovery: { ok: true } | { ok: false; error: string } | null = null;
if (bootstrap.supervised && bootstrap.supervised.boundReceipts.length > 0) {
  try {
    await recoverWorkspaceMovesAtStartup(ownerRoot, true, undefined, runtime.openDatabasePorts(ownerId).checkMaintenance);
    recovery = { ok: true };
  } catch (error) {
    recovery = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

const server = createHostServer({
  token,
  instanceId,
  events: createEventHub(),
  probe: () => ({ status: 'ok', service: 'cindy-host', clientProtocol: 1, instanceId, pid: process.pid }),
  readOwnerStamp,
  claimStop: assembleHostStop(() => { void stop(); }, process).claimStop,
  ...runtime.serverHooks(),
});
await listen(server);
const baseUrl = `http://127.0.0.1:${port(server)}`;

const controlToken = randomBytes(24).toString('hex');
type ControlAction = (body: Record<string, unknown>) => Promise<unknown>;
const actions = {
  async schedule(body) {
    let receiptId: string | null = null;
    const status = await requestWorkspaceMove(ownerRoot, String(body.botId), String(body.target), () => {}, undefined,
      async receipt => {
        await runtime.bridge.registerWorkspaceReceipt(ownerId, ownerGeneration, receipt);
        receiptId = receipt.id;
      });
    return { receiptId, phase: status.phase };
  },
  async cancel(body) {
    const status = await cancelWorkspaceMove(ownerRoot, String(body.botId), () => {});
    return { phase: status.phase };
  },
  async status(body) {
    const status = await workspaceMoveStatus(ownerRoot, String(body.botId));
    return { phase: status.phase, target: status.target ?? null, currentTarget: status.currentTarget ?? null };
  },
  async busy(body) {
    busy = Number(body.count) || 0;
    virtualBase = drainNow();
    realBase = Date.now();
    timeScale = Number(body.timeScale) || 1;
    return { busy, timeScale };
  },
  async restart(body) {
    await runtime.bridge.prepareSupervisedRestart(String(body.receiptId));
    runtime.bridge.flushPendingCommit();
    return { committed: true };
  },
  async prepare(body) {
    await runtime.bridge.prepareSupervisedRestart(String(body.receiptId));
    return { prepared: runtime.bridge.hasPendingCommit() };
  },
  async commit() {
    runtime.bridge.flushPendingCommit();
    return { flushed: true };
  },
  async accepting() {
    try {
      drain.captureAdmission();
      return { closed: drain.closed, accepting: true };
    } catch {
      return { closed: drain.closed, accepting: false };
    }
  },
  async replayCommit(body) {
    await bootstrap.supervised!.commitRestart(String(body.receiptId), String(body.ticket));
    return { accepted: true };
  },
} satisfies Record<string, ControlAction>;
const control = http.createServer((req, res) => {
  const reply = (status: number, payload: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  };
  if (req.method !== 'POST' || req.headers.authorization !== `Bearer ${controlToken}`) {
    reply(403, { error: 'forbidden' });
    return;
  }
  const handle = (action: ControlAction) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : {};
      action(body).then(
        result => reply(200, result),
        (error: unknown) => reply(409, { error: error instanceof Error ? error.message : String(error) }),
      );
    });
  };
  switch (req.url) {
    case '/test/schedule': return handle(actions.schedule);
    case '/test/cancel': return handle(actions.cancel);
    case '/test/status': return handle(actions.status);
    case '/test/busy': return handle(actions.busy);
    case '/test/restart': return handle(actions.restart);
    case '/test/prepare': return handle(actions.prepare);
    case '/test/commit': return handle(actions.commit);
    case '/test/accepting': return handle(actions.accepting);
    case '/test/replayCommit': return handle(actions.replayCommit);
    default: reply(404, { error: 'not_found' });
  }
});
await listen(control);

if (markerDir) {
  fs.writeFileSync(path.join(markerDir, `${instanceId}.json`), JSON.stringify({
    pid: process.pid,
    instanceId,
    supervised: runtime.bridge.isSupervised(),
    observerId: bootstrap.supervised?.observerId ?? null,
    maintenanceControl: typeof runtime.bridge.maintenanceControl === 'function',
    boundReceipts: bootstrap.supervised?.boundReceipts.map(item => item.target.receipt.receiptId) ?? [],
    recovery,
    controlUrl: `http://127.0.0.1:${port(control)}`,
    controlToken,
  }));
}
const removeEndpoint = publishHostEndpoint(profileDir, baseUrl, instanceId, process.pid);

function listen(target: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    target.once('error', reject);
    target.listen(0, '127.0.0.1', () => {
      target.off('error', reject);
      resolve();
    });
  });
}

function port(target: http.Server): number {
  const address = target.address();
  if (!address || typeof address === 'string') throw new Error('Supervised child failed to bind');
  return address.port;
}

function stop(): void {
  if (stopping) return;
  stopping = true;
  removeEndpoint();
  runtime.dispose();
  control.close();
  server.stopAccepting();
  setImmediate(() => process.exit(0));
}

