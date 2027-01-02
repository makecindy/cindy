import { createHash } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, type IpcMainInvokeEvent, type WebContents } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { beginAppSessionBoundary, commitVolatileAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { markAppContentWindow } from '../../windowFocusClassifier.js';
import { disposeLocalAgentHost, installLocalAgentHost, localAgentServiceStamp } from '../../local-agent/service.js';
import { formatLocalAgentConnectionCode } from '../../../shared/localAgent.js';
import { createLocalAgentLiveReads, type LocalAgentReadCaller } from '../localAgentLiveReads.js';

vi.mock('../../maker-host/createDesktopProviderService.js', () => ({}));
vi.mock('../../local-agent/runtime.js', () => ({}));
vi.mock('../../local-agent/remoteCatalog.js', () => ({}));
vi.mock('../../provider-group/store.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }) }));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../../shared/brandRegion.js', () => ({ CURRENT_CINDY_REGION: 'cn' }));

const originalRoot = getUserDataDir();
const build = app as unknown as { isPackaged?: boolean };
const originalPackaged = build.isPackaged;
const cleanups: Array<() => void> = [];
const grant = { id: 'one', name: 'Notes', clientId: 'org.example.notes', createVisibleSessions: true };

afterEach(async () => {
  try {
    await disposeLocalAgentHost();
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    if (originalPackaged === undefined) delete build.isPackaged;
    else build.isPackaged = originalPackaged;
    configureUserDataDir(originalRoot);
    for (const cleanup of cleanups.splice(0).reverse()) cleanup();
  }
});

function directorySnapshot(root: string) {
  return fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(name => {
    const entry = fs.lstatSync(path.join(root, name), { bigint: true });
    return [name, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs];
  });
}

async function fixture(splitDelivery = true) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'local-agent-reads-'));
  cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
  const host = { held: false, cutover: true };
  async function verify(profile: string) { expect(profile).toBe(root); }
  const gate = await acquireHostAdmission(root, {
    verifyRetirement: verify, fenceDatabases: verify,
    assertWritable() { if (!host.cutover) throw new AdmissionError('HANDOVER_UNVERIFIED'); },
  }, true);
  cleanups.push(() => gate.release());
  const inner = gate.admission;
  if (!inner) throw new Error('Expected real admission');
  const lease = {
    profile: inner.profile,
    ...(splitDelivery ? { assertDeliveryCurrent: inner.assertCurrent } : {}),
    assertCurrent() {
      inner.assertCurrent();
      if (host.held) throw new AdmissionError('WRITER_STILL_RUNNING');
    },
  };
  configureUserDataDir(root);
  const profile = vi.spyOn(app, 'getPath').mockReturnValue(root);
  build.isPackaged = false;
  const owner = 'original';
  const { generation } = commitVolatileAppSession('cloud', owner);
  const url = 'http://localhost:5173';
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', url);
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  const windows = new Map<WebContents, BrowserWindow>();
  vi.spyOn(BrowserWindow, 'fromWebContents').mockImplementation(sender => windows.get(sender) ?? null);
  const listening = vi.spyOn(net.Server.prototype, 'listen');
  function window(id: number, developerWindow: boolean) {
    const frame = { url, parent: null };
    const contents = { id, mainFrame: frame, isDestroyed: () => false };
    const sender = contents as unknown as WebContents;
    const win = { webContents: sender, isDestroyed: () => false } as BrowserWindow;
    windows.set(sender, win);
    markAppContentWindow(win);
    const event = { sender, senderFrame: frame } as unknown as IpcMainInvokeEvent;
    const live = { sender, document: {}, owner, ownerGeneration: generation, lease, developerWindow, ...localAgentServiceStamp() };
    const checks: Array<() => boolean> = [];
    const controller = new AbortController();
    let authorized = true;
    const caller: LocalAgentReadCaller = {
      event, original: { ...live }, signal: controller.signal,
      assertCallerAuthorized() { if (!authorized) throw new Error('Permission revoked'); },
      registerReplyCheck(check) { checks.push(check); },
    };
    return { contents, live, caller, controller, checks, revoke() { authorized = false; } };
  }
  const dev = window(10, true), ordinary = window(11, false);
  const reads = createLocalAgentLiveReads(id => id === 10 ? dev.live : id === 11 ? ordinary.live : null);
  const code = (caller = dev.caller) => reads['local-agent:developer-connection'](caller);
  const list = (caller = ordinary.caller) => reads['local-agent:connections'](caller);
  const grants = ownerScopedUserDataPath('local-agent', 'grants.json');
  function start(invalid = false) {
    fs.mkdirSync(path.dirname(grants), { recursive: true });
    const stored = {
      id: grant.id, client: { id: grant.clientId, name: grant.name }, createVisibleSessions: true,
      scope: createHash('sha256').update('cloud:' + owner).digest('hex'), hash: '0'.repeat(64),
    };
    fs.writeFileSync(grants, invalid ? 'invalid' : JSON.stringify({
      version: 2, grants: [stored, { ...stored, id: 'two', scope: 'another-owner' }],
    }));
    installLocalAgentHost({} as Maker);
    for (const window of [dev, ordinary]) {
      Object.assign(window.live, localAgentServiceStamp());
      Object.assign(window.caller.original, window.live);
    }
  }
  async function ready() {
    start();
    expect(await list()).toEqual([grant]);
    ordinary.checks.length = 0;
  }
  return { root, host, gate, profile, grants, listening, dev, ordinary, code, list, start, ready };
}

async function rejected(request: Promise<unknown>) {
  expect(await request.then(() => 'delivered', () => 'denied')).toBe('denied');
}

it('does not start a stopped service or write to a cold profile', async () => {
  const { root, code, list, listening } = await fixture();
  const before = directorySnapshot(root);
  expect(await list()).toEqual([]);
  expect((await code()).state).toBe('stopped');
  expect(listening).not.toHaveBeenCalled();
  expect(directorySnapshot(root)).toEqual(before);
});

it('shares the starting server and reads its live grants without reloading or rewriting files', async () => {
  const { root, code, list, start, grants, listening, dev, ordinary } = await fixture();
  start();
  const waiting = list();
  expect((await code()).state).toBe('starting');
  expect(await waiting).toEqual([grant]);
  const discovery = path.join(root, 'local-agent', 'discovery.json');
  const expected = formatLocalAgentConnectionCode(JSON.parse(fs.readFileSync(discovery, 'utf8')));
  fs.writeFileSync(grants, JSON.stringify({ version: 2, grants: [] }));
  const before = directorySnapshot(root);
  const ready = await code();
  expect(ready.state === 'ready' && ready.code === expected).toBe(true);
  expect(await list()).toEqual([grant]);
  expect(await list(dev.caller)).toEqual([grant]);
  await rejected(code(ordinary.caller));
  expect(listening).toHaveBeenCalledTimes(1);
  expect(directorySnapshot(root)).toEqual(before);
});

it('preserves a startup failure without retrying or repairing the grant store on a read', async () => {
  const { code, list, start, grants, listening } = await fixture();
  start(true);
  await rejected(list());
  expect((await code()).state).toBe('failed');
  expect(fs.readFileSync(grants, 'utf8')).toBe('invalid');
  expect(listening).not.toHaveBeenCalled();
});

it('keeps the original document while the grant list waits for startup', async () => {
  const { list, start, ordinary, listening } = await fixture();
  start();
  const waiting = list();
  ordinary.live.document = {};
  await rejected(waiting);
  expect(ordinary.checks[0]()).toBe(false);
  expect(listening).toHaveBeenCalledTimes(1);
});

it('refuses the installed build and an unauthorized or foreign window without disclosing a code', async () => {
  const { ready, code, list, dev, ordinary, listening } = await fixture();
  await ready();
  build.isPackaged = true;
  await rejected(code());
  expect(await list()).toEqual([grant]);
  build.isPackaged = false;
  await rejected(code({ ...dev.caller, event: ordinary.caller.event }));
  await rejected(code({ ...ordinary.caller, original: { ...ordinary.live, developerWindow: true } }));
  dev.revoke();
  await rejected(code());
  expect(listening).toHaveBeenCalledTimes(1);
});

it('rejects child frames and documents outside the trusted renderer', async () => {
  const { ready, code, dev } = await fixture();
  await ready();
  const event = { ...dev.caller.event, senderFrame: { ...dev.contents.mainFrame } } as IpcMainInvokeEvent;
  await rejected(code({ ...dev.caller, event }));
  dev.contents.mainFrame.url = 'https://other.invalid/';
  await rejected(code());
  expect(dev.checks).toHaveLength(0);
});

it('does not adopt a successor owner or return a code during a session boundary', async () => {
  const { code, list, dev, ordinary, ready, listening } = await fixture();
  await ready();
  const end = beginAppSessionBoundary();
  try {
    await rejected(code());
    await rejected(list());
    expect(dev.checks).toHaveLength(0);
    expect(ordinary.checks).toHaveLength(0);
  } finally { end(); }
  const { generation } = commitVolatileAppSession('cloud', 'other');
  await rejected(code());
  const next = { ...dev.live, owner: 'other', ownerGeneration: generation };
  Object.assign(dev.live, next);
  const caller = { ...dev.caller, original: next };
  expect((await code(caller)).state).toBe('owner-unavailable');
  expect(await list(caller)).toEqual([]);
  expect(listening).toHaveBeenCalledTimes(1);
});

it('delivers completed reads through hold while refusing new admission', async () => {
  const { ready, code, list, dev, ordinary, host } = await fixture();
  await ready();
  const pending = Promise.allSettled([code(), list()]);
  host.held = true;
  const [developer, connections] = await pending;
  expect(developer.status === 'fulfilled' && developer.value.state).toBe('ready');
  expect(connections.status === 'fulfilled' && connections.value).toEqual([grant]);
  expect(dev.checks[0]()).toBe(true);
  expect(ordinary.checks[0]()).toBe(true);
  await rejected(code());
  await rejected(list());
});

it('fails closed when the original profile disappears without returning a filesystem path', async () => {
  const { root, profile, code, ready } = await fixture();
  await ready();
  const request = code();
  profile.mockReturnValue(path.join(root, 'missing'));
  const error = await request.then(() => '', reason => String(reason));
  expect(error).toContain('PERMISSION_DENIED');
  expect(error).not.toContain(root);
});

it('refuses a reissued request with a stale local account generation', async () => {
  const { dev, code, ready } = await fixture();
  await ready();
  commitVolatileAppSession('cloud', 'original', true);
  await rejected(code());
  expect(dev.checks).toHaveLength(0);
});

it('keeps the strict fallback for a lease without separate delivery authority', async () => {
  const { ready, host, code, dev } = await fixture(false);
  await ready();
  const result = code();
  host.held = true;
  await rejected(result);
  expect(dev.checks[0]()).toBe(false);
});

const retirements = [
  'release', 'ledger', 'cutover', 'lease', 'owner', 'generation', 'session', 'boundary', 'profile',
  'document', 'frame', 'window', 'permission', 'developer', 'build', 'abort', 'service', 'instance',
] as const;

it.each(retirements)('blocks a ready code before delivery on %s', async change => {
  const { ready, code, root, dev, gate, host, profile, listening } = await fixture();
  await ready();
  const result = code();
  const { live, contents } = dev;
  host.held = true;
  switch (change) {
    case 'release': gate.release(); break;
    case 'ledger': {
      const ledger = path.join(root, WRITER_ADMISSION_LEDGER_FILE);
      if (process.platform === 'win32') fs.linkSync(ledger, ledger + '.alias');
      else {
        fs.renameSync(ledger, ledger + '.original');
        fs.writeFileSync(ledger, 'replacement', { flag: 'wx' });
      }
      break;
    }
    case 'cutover': host.cutover = false; break;
    case 'lease': live.lease = { ...live.lease }; break;
    case 'owner': live.owner = 'other'; break;
    case 'generation': live.ownerGeneration++; break;
    case 'session': commitVolatileAppSession('cloud', 'other'); break;
    case 'boundary': beginAppSessionBoundary()(); break;
    case 'profile': profile.mockReturnValue(path.dirname(root)); break;
    case 'document': live.document = {}; break;
    case 'frame': contents.mainFrame = { ...contents.mainFrame }; break;
    case 'window': contents.isDestroyed = () => true; break;
    case 'permission': dev.revoke(); break;
    case 'developer': live.developerWindow = false; break;
    case 'build': build.isPackaged = true; break;
    case 'abort': dev.controller.abort(); break;
    case 'service': live.serviceGeneration++; break;
    case 'instance': live.serviceInstance = crypto.randomUUID(); break;
  }
  await rejected(result);
  expect(dev.checks[0]()).toBe(false);
  expect(listening).toHaveBeenCalledTimes(1);
});

it('revalidates both replies when transport dispatch follows a successful read', async () => {
  const { ready, code, list, dev, ordinary, host, gate } = await fixture();
  await ready();
  expect((await code()).state).toBe('ready');
  expect(await list()).toEqual([grant]);
  host.held = true;
  expect(dev.checks[0]()).toBe(true);
  expect(ordinary.checks[0]()).toBe(true);
  gate.release();
  expect(dev.checks[0]()).toBe(false);
  expect(ordinary.checks[0]()).toBe(false);
});

it('rejects the old read lease after actual disposal even if the original window remains registered', async () => {
  const { ready, list, code, dev, ordinary } = await fixture();
  await ready();
  await list();
  await code();
  await disposeLocalAgentHost();
  expect(dev.checks[0]()).toBe(false);
  expect(ordinary.checks[0]()).toBe(false);
  await rejected(list());
  await rejected(code());
});
