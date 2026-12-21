import fs from 'node:fs';
import path from 'node:path';
import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import {
  commitVolatileAppSession,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
} from '../../../desktop/src/main/appSessionState.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { MaintenanceCount } from '../maintenance-drain.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createHostWriteAdmission, createProfileHoldNotifier } from '../agent/profile-hold.js';
import { readOrCreateApiToken } from '../api-token.mjs';
import { assembleHostMaintenanceRuntime, bootHostMaintenanceRuntime } from '../assembly/host-maintenance-runtime.js';
import { assembleHostMaintenanceDrain } from '../assembly/maintenance-drain.js';
import { wireWorkspaceMaintenance } from '../assembly/wiring/workspace-maintenance.js';
import { workspaceMaintenancePickersAssembly } from '../assembly/workspace-maintenance-pickers.js';
import { workspaceMaintenanceWritesAssembly } from '../assembly/workspace-maintenance-writes.js';
import { publishHostEndpoint } from '../control.mjs';
import { createEventHub } from '../events.mjs';
import { createHostConfirmations } from '../host-confirmations.js';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { createPlatformClientBridge } from '../platform/client-bridge.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';

type ActivityCategory = 'terminal' | 'ghost' | 'slot' | 'remote';
type ActivityState = 'busy' | 'unknown';

const profileDir = fs.realpathSync(process.env.CINDY_HOST_DATA_DIR!);
const appDataDir = process.env.CINDY_HOST_APP_DATA_DIR ?? path.join(profileDir, 'app-data');
const ownerId = process.env.CINDY_HOST_OWNER?.trim() || LOCAL_PROFILE_DATA_OWNER_ID;
const activityFile = process.env.CINDY_TEST_MAINT_ACTIVITY_FILE ?? '';
const layout = hostRuntimeLayout();

const maintenanceBootstrap = await bootHostMaintenanceRuntime();
const instanceId = maintenanceBootstrap.instanceId;

fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(appDataDir, { recursive: true, mode: 0o700 });
configureUserDataDir(profileDir);
configureAppDataDir(appDataDir);

const occupancy = await admitHostProfile(
  profileDir,
  layout.drizzleDir,
  {
    target: profileDir,
    importSource: process.env.CINDY_TEST_MAINT_IMPORT_SOURCE || undefined,
    assertCurrent() {},
    async verifyRetirement(root) {
      return {
        profile: root,
        inventory: 'complete',
        writerPids: [],
        telegram: 'unused',
        discord: 'unused',
        feishu: 'unused',
      };
    },
  },
  () => false,
);
const lease = occupancy.admission;
if (!lease) throw new Error('Admission lease unavailable');

commitVolatileAppSession(ownerId === LOCAL_PROFILE_DATA_OWNER_ID ? 'local' : 'cloud', ownerId, true);

let shuttingDown = false;
let ownerReady = false;
let removeEndpoint: (() => void) | undefined;
let closeDb: (() => Promise<void>) | undefined;
let serverRef: ReturnType<typeof createHostServer> | undefined;

const profileHolds = createProfileHoldNotifier();
const writeAdmission = createHostWriteAdmission(() => null, () => isAppSessionBoundaryPending());
const eventHub = createEventHub();

function readActivity(category: ActivityCategory): ActivityState | undefined {
  if (!activityFile || !fs.existsSync(activityFile)) return undefined;
  const parsed = JSON.parse(fs.readFileSync(activityFile, 'utf8')) as Partial<Record<ActivityCategory, ActivityState>>;
  return parsed[category];
}

function activityCount(category: ActivityCategory): MaintenanceCount {
  const state = readActivity(category);
  if (state === 'busy') return 1;
  if (state === 'unknown') return null;
  return 0;
}

const readOwnerStamp = () => getActiveDataOwnerPushStamp();
const idle = () => 0;
const { maintenance: drain, lifecycle: drainLifecycle } = assembleHostMaintenanceDrain({
  readScope: () => ({
    ownerStamp: readOwnerStamp(),
    sessionMode: ownerId === LOCAL_PROFILE_DATA_OWNER_ID ? 'local' : 'cloud',
    boundaryPending: isAppSessionBoundaryPending(),
    profileHeld: false,
    runtimeReady: ownerReady,
    startupSettled: ownerReady,
    shuttingDown,
  }),
  windowTerminal: () => ({ maintenanceActiveCount: idle }),
  baseSources: {
    turn: idle,
    'queue-write': idle,
    interaction: idle,
    scheduler: idle,
    background: idle,
    pi: idle,
    collaboration: idle,
  },
  confirmations: { orca: idle, files: idle, plugins: idle },
  wakeQueues: () => {},
});

const hostMaintenanceRuntime = assembleHostMaintenanceRuntime({
  bootstrap: maintenanceBootstrap,
  profileDir,
  drain,
  readOwnerStamp,
  isCurrentOwner: () => ownerReady && !shuttingDown && !isAppSessionBoundaryPending(),
  stopThisInstance: () => {
    void stop();
  },
});

const confirmations = createHostConfirmations({
  current: () => ownerReady && !shuttingDown,
  onRegistered: () => {},
});

const platformClient = createPlatformClientBridge({
  assertCurrent: () => {
    if (shuttingDown) throw new Error('Host stopping');
  },
  ownerId,
  profileDir,
});

const taskWriteAdmission = {
  readOwnerStamp,
  isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
  profileHoldGeneration: () => 0,
  assertWritable: () => writeAdmission.assertWritable(),
};

const wired = wireWorkspaceMaintenance({
  admission: lease,
  profileDir,
  maintenanceBridge: hostMaintenanceRuntime.bridge,
  targetedConfirmations: confirmations,
  captureDocument: (ctx) => confirmations.captureDocument(ctx, readOwnerStamp, lease),
  hostWriteRefusal: writeAdmission.reason,
  profileHolds,
  taskWriteAdmission,
});

const entries = [
  ...HOST_IPC_FAMILIES['workspace-maintenance-pickers'],
  ...HOST_IPC_FAMILIES['workspace-maintenance-writes'],
];

const bindings = {
  ...workspaceMaintenancePickersAssembly.bind({
    workspaceMaintenancePickers: wired.workspaceMaintenancePickers,
  } as Parameters<typeof workspaceMaintenancePickersAssembly.bind>[0]),
  ...workspaceMaintenanceWritesAssembly.bind({
    workspaceMaintenanceWrites: wired.workspaceMaintenanceWrites,
  } as Parameters<typeof workspaceMaintenanceWritesAssembly.bind>[0]),
};

const ipcRoute = createHostIpcRoute({
  instanceId,
  entries,
  bindings,
  readOwnerStamp,
  assertWritable: () => writeAdmission.assertWritable(),
  isOwnerBoundaryPending: () => isAppSessionBoundaryPending(),
});

const apiToken = readOrCreateApiToken(profileDir);
const server = createHostServer({
  token: apiToken,
  instanceId,
  events: eventHub,
  ipcRoute,
  nativeWindowPublicKey: hostMaintenanceRuntime.windowPublicKey,
  platformClient: () => platformClient,
  connectController: (caller: string, send: (event: { type: 'plugin_push'; channel: string; payload: unknown }) => boolean) => {
    const disconnect = confirmations.connect(caller, send);
    const registerDocument = disconnect.registerDocument;
    return Object.assign(disconnect, {
      registerDocument: (doc: string, deliver: (event: { type: 'plugin_push'; channel: string; payload: unknown }) => boolean) =>
        registerDocument(doc, readOwnerStamp(), deliver),
    });
  },
  readOwnerStamp,
  readSessionOwnerStamp: readOwnerStamp,
  isOwnerReady: () => ownerReady,
  ...hostMaintenanceRuntime.serverHooks(),
  probe: () => ({
    status: 'ok',
    service: 'cindy-host',
    pid: process.pid,
    instanceId,
    clientProtocol: 1,
    runtime: {
      state: ownerReady ? 'ready' : 'uninitialized',
      owner: ownerId,
      storage: ownerReady ? 'ready' : 'unopened',
    },
  }),
  requestStop: () => {
    void stop();
  },
});
serverRef = server;

const releaseActivityHolders: Array<() => void> = [];

async function stop(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  ownerReady = false;
  for (const release of releaseActivityHolders.splice(0)) release();
  drainLifecycle.dispose();
  hostMaintenanceRuntime.dispose();
  platformClient.close();
  confirmations.close();
  try {
    await serverRef?.stopAccepting();
  } finally {
    removeEndpoint?.();
    removeEndpoint = undefined;
    try {
      await closeDb?.();
    } finally {
      commitVolatileAppSession('signed-out', null, true);
      occupancy.release();
    }
  }
  process.exit(0);
}

process.once('SIGINT', () => { void stop(); });
process.once('SIGTERM', () => { void stop(); });

await new Promise<void>((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    server.off('error', reject);
    resolve();
  });
});

const addr = server.address();
if (!addr || typeof addr === 'string') throw new Error('Server listen address unavailable');
const baseUrl = `http://127.0.0.1:${addr.port}`;
removeEndpoint = publishHostEndpoint(profileDir, baseUrl, instanceId);

const opened = await openOwnerDatabase({
  admission: lease,
  userDataDir: profileDir,
  ownerId,
  isPackaged: false,
  drizzleDir: layout.drizzleDir,
  sqliteVecExtPath: layout.sqliteVecPath,
  ...hostMaintenanceRuntime.openDatabasePorts(ownerId),
});
const client = createDbClientForHandle({
  db: opened.db,
  drizzle: opened.drizzle,
  dispose: async () => {
    if (opened.db.open) opened.db.close();
  },
});
setCurrentDbClient(client, ownerId);
closeDb = async () => {
  clearCurrentDbClient(client);
  await client.dispose();
};

const ownerStamp = readOwnerStamp();
releaseActivityHolders.push(
  drainLifecycle.registerHostTerminal({ maintenanceActiveCount: () => activityCount('terminal') }, ownerStamp),
  drainLifecycle.registerPluginRuntime(
    {
      maintenanceActivity: () => ({
        ownerStamp: readOwnerStamp(),
        ghost: 0,
        slot: activityCount('slot'),
        settled: true,
      }),
    },
    ownerStamp,
  ),
  drainLifecycle.registerPluginGateway({ maintenanceActiveCount: () => activityCount('ghost') }, ownerStamp),
  drainLifecycle.registerDeviceLink(
    {
      maintenanceActivity: () => ({
        ownerStamp: readOwnerStamp(),
        count: activityCount('remote'),
        settled: true,
      }),
    },
    ownerStamp,
  ),
);
ownerReady = true;
process.stdout.write(`cindy-host listening on ${baseUrl}\n`);
