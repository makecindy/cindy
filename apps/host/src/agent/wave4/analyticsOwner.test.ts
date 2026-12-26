import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path, { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { startHostEventStream } from '@cindy/maker-shared/host-event-stream';
import { createHostIpcDocumentPolicy, hostIpcFingerprint, type HostIpcEntry, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { isAppSessionBoundaryPending, commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import * as schema from '../../../../desktop/src/main/localDb/schema.js';
import { DOCUMENT_LIFETIME_CONTROL } from '../../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createEventHub } from '../../events.mjs';
import { createHostConfirmations } from '../../host-confirmations.js';
import { createHostIpcRoute } from '../../ipc-route.mjs';
import { resolveHostRegion } from '../../profile-path.mjs';
import { createHostServer } from '../../server.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { runDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { createAnalyticsSettingsWriter } from '../../../../desktop/src/main/analyticsSettingsCore.js';
import { reportingWindowId, type TokenEnrollment } from '../../../../desktop/src/main/product-token-usage/enrollmentCore.js';
import { TOKEN_GRANTS_FILE } from '../../../../desktop/src/main/product-token-usage/revocationCore.js';
import { createLegalTermsProcess, createM7LocalSettingsSnapshot, type LocalSettingsSnapshot,
  type RegisteredSettingsWindow } from '../../../../desktop/src/main/host-window-adapters/localSettingsWindowCore.js';
import { LEGAL_TERMS_VERSION } from '../../../../desktop/src/shared/legalTermsVersion.js';
import { createAnalyticsWindowReporter } from '../../../../desktop/src/main/product-token-usage/analyticsWindowCore.js';
import { createReporterHandoverCore, type ProductReporter } from '../../../../desktop/src/main/product-token-usage/reporterHandoverCore.js';
import { analyticsFamily } from '../../assembly/analytics.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createAnalyticsOwner, type AnalyticsOwnerPorts } from './analyticsOwner.js';


import { createHostIpcProxy, registerHostIpcProxies } from '../../../../desktop/src/main/host-ipc-proxy.js';
import { createHostWindowRoles, nativeWindowPublicKey } from '../../../../desktop/src/main/hostWindowRoleCore.js';
import { assembleAnalyticsWindows, analyticsWindowFields } from '../../assembly/analytics-window.js';

const boolean = { type: 'boolean' } as const;
const write = {
  audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer',
  result: { type: 'object', properties: {
    privacyConsentAccepted: boolean, analyticsEnabled: boolean, analyticsEnabledCustomized: boolean,
    allowed: boolean, legalTermsUpdateRequired: boolean,
  } },
} as const;

const ANALYTICS_WRITES = [
  { ...write, channel: 'analytics:consent-accept', params: [] },
  { ...write, channel: 'analytics:legal-terms-accept', params: [] },
  { ...write, channel: 'analytics:settings-set-enabled', params: [boolean] },
  { ...write, channel: 'analytics:settings-reset-enabled', params: [] },
] as const satisfies readonly HostIpcEntry[];

const channel = 'analytics:owner-test';
const entry: HostIpcEntry = {
  channel, audience: ['local'], nativeOnly: true, documentScope: 'connection', access: 'write',
  contractVersion: 1, sender: 'trusted-app-renderer', params: [{ type: 'json' }], result: { type: 'json' },
};

const baseline = 'a'.repeat(64);
const schemaSQL = fs.readFileSync(new URL('../../../../desktop/drizzle/0155_account_usage_first_day.sql', import.meta.url), 'utf8');
type Hook = () => void;
async function fixture(t: TestContext, anonymous = false, signed: boolean | 'handover' = false) {
  const root = fs.realpathSync.native(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'analytics-owner-')));
  const profile = join(root, 'CindyHost', resolveHostRegion());
  const importSource = join(root, 'source');
  for (const dir of [profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const previous = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  const cleanup: Array<() => unknown> = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    if (previous === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previous;
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  const state = {
    exclusive: true, claim: undefined as ((ticket: string) => Promise<string>) | undefined,
    drain: undefined as ((ticket: string) => Promise<string>) | undefined,
    beforeTerms: undefined as Hook | undefined, afterTerms: undefined as Hook | undefined,
    termsFailure: false, sessionOnly: false, foreignWriter: false,
    active: true, held: false, generation: 0, device: false, baseline: null as unknown,
    bad: '', permission: undefined as boolean | undefined, peer: '', queued: undefined as Hook | undefined,
    completed: undefined as Hook | undefined, applied: undefined as Hook | undefined, finished: undefined as Hook | undefined,
    step: undefined as ((step: string) => void | Promise<void>) | undefined,
  };
  const occupancy = await admitHostProfile(profile, root, {
    target: profile, importSource, assertCurrent() { assert.ok(state.active); },
    verifyRetirement: async profile => ({ profile, inventory: 'complete', writerPids: [], telegram: 'unused', discord: 'unused', feishu: 'unused' }),
  }, () => state.held);
  cleanup.push(() => occupancy.release());
  const lease = occupancy.admission; assert.ok(lease);
  configureAppDataDir(root); configureUserDataDir(profile);
  commitVolatileAppSession(anonymous ? 'signed-out' : 'cloud', anonymous ? null : 'A', true);
  const owner = getActiveDataOwnerPushStamp(), dir = anonymous ? root : ownerScopedUserDataPath();
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(join(dir, 'account.sqlite'));
  const client = createDbClientForHandle({ db, drizzle: drizzle(db, { schema }) });
  if (!anonymous) setCurrentDbClient(client, 'A');
  cleanup.push(() => { clearCurrentDbClient(client); db.close(); });
  const retired = Promise.withResolvers<void>();
  const controllers = createHostConfirmations({
    current: () => !!getCurrentDbClientSnapshot(),
    onRegistered(registration, proof) {
      attached?.registered(registration, proof);
      registration.signal.addEventListener('abort', () => retired.resolve(), { once: true });
    },
  });

  db.exec(schemaSQL);
  db.exec(`CREATE TABLE daily_token_attribution(day,provider,billing_source,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    CREATE TABLE auxiliary_usage_receipts(day,recorded_at,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    INSERT INTO token_reporting_first_day VALUES('example','plan','auto','old',1,1,0,0)`);
  db.prepare("INSERT INTO token_reporting_window VALUES(1,?,'2026-01-01',1)").run(baseline);
  const generation = () => db.prepare('SELECT generation FROM token_reporting_window').pluck().get();
  const days = () => db.prepare('SELECT count(*) FROM token_reporting_first_day').pluck().get();
  const grants = join(profile, TOKEN_GRANTS_FILE);
  fs.writeFileSync(grants, '{"old":true}');
  const read = () => fs.readFileSync(grants, 'utf8');
  const settings = { privacyConsentAccepted: !anonymous, analyticsEnabled: true, analyticsEnabledCustomized: false,
    allowed: !anonymous, legalTermsUpdateRequired: anonymous };
  const calls: Array<{ step: string; ticket: string; peer: string }> = [];
  const commits: string[] = [], checks: Hook[] = [];
  const file = join(profile, 'legal-terms-consent.json');
  const notifications: object[] = [], windows: RegisteredSettingsWindow[] = [];
  const snapshots = new Map<DocumentRegistration, LocalSettingsSnapshot>();
  const terms = createLegalTermsProcess({
    profile, owner: () => getActiveDataOwnerPushStamp().dataOwnerId,
    generation: () => getActiveDataOwnerPushStamp().ownerGeneration, windows: () => windows,
    alreadySaved: version => fs.existsSync(file) && JSON.parse(fs.readFileSync(file, 'utf8')).acceptedVersion === version,
    persist(version, publish) {
      state.beforeTerms?.();
      publish();
      if (state.termsFailure) throw new Error('disk full');
      fs.writeFileSync(file, JSON.stringify({ acceptedVersion: version }));
      state.afterTerms?.();
      return true;
    },
    allowSessionOnly: error => state.sessionOnly && error instanceof Error && error.message === 'disk full',
  });
  const writer = createAnalyticsSettingsWriter({
    persist: write => write(), revoke: () => commits.push('interrupt'),
    set(enabled) { settings.analyticsEnabled = enabled; settings.analyticsEnabledCustomized = true; },
    reset() { settings.analyticsEnabled = true; settings.analyticsEnabledCustomized = false; },
    acceptPrivacy() { settings.privacyConsentAccepted = true; commits.push('privacy'); },
    acceptTerms() { terms.accept(checks.at(-1)!); settings.legalTermsUpdateRequired = false; commits.push('terms'); },
    apply() { settings.allowed = settings.privacyConsentAccepted && settings.analyticsEnabled; },
    read: () => ({ ...settings }),
  });
  const login = new WeakMap<HostIpcHandlerContext, DocumentRegistration>();
  const ports: AnalyticsOwnerPorts = {
    authority: { readOwnerStamp: getActiveDataOwnerPushStamp, isOwnerBoundaryPending: () => false,
      profileHoldGeneration: () => state.generation, assertWritable: lease.assertCurrent },
    nativeInstance: randomUUID(), admission: () => lease,
    captureDocument: (ctx, guard) => controllers.captureDocument(ctx, getActiveDataOwnerPushStamp, guard),
    signedOutDocument: ctx => login.get(ctx) ?? null,
    peer: registration => state.peer || 'native-' + registration.document,
    analyticsReporter: {
      profile, generation: {}, terms,
      assertExclusive() { if (!state.exclusive) throw new Error('lost writer'); },
      async drainPrevious(ticket, signal, check) {
        signal.throwIfAborted();
        check();
        return state.claim ? state.claim(ticket) : ticket;
      },
      async stopAndDrain(ticket) { return state.drain ? state.drain(ticket) : ticket; },
      settings(registration) {
        if (state.foreignWriter) return null;
        const existing = snapshots.get(registration);
        if (existing) return existing;
        const win = { profile, document: registration, owner: owner.dataOwnerId, generation: owner.ownerGeneration,
          assertCurrent: () => registration.signal.throwIfAborted(), send: () => { notifications.push(registration); } };
        windows.push(win);
        const snapshot = createM7LocalSettingsSnapshot({
          profile, terms, withPreferenceWriter: async apply => apply(), analyticsSettingsPayload: () => ({ ...settings }),
          writeLspModeEnabled: () => assert.fail(), readLspModeSettings: () => assert.fail(),
        }, win);
        snapshots.set(registration, snapshot);
        return snapshot;
      },
      version: () => '1.0', allowed: () => state.permission ?? settings.allowed,
      async call(peer, op, signal, check) {
        const { step, ticket, action } = op as Record<string, string>;
        calls.push({ step, ticket, peer }); checks.push(check);
        await state.step?.(step);
        signal.throwIfAborted();
        check();
        const ack = step === state.bad ? 'wrong' : ticket;
        if (step === 'drain') return ack;
        if (step === 'apply') {
          writer(action === 'accept' || action === 'reset' ? action : action === 'enable');
          state.applied?.();
          return { ticket: ack, baseline: state.baseline };
        }
        assert.equal(step, 'finish');
        if (action === 'disable') assert.deepEqual([read(), generation(), days()], ['{}', undefined, 0]);
        if (state.baseline === 'new') {
          assert.equal(generation(), reportingWindowId((op.enrollment as TokenEnrollment).account.secret));
          assert.equal(days(), 0);
        } else assert.equal(op.enrollment, undefined);
        commits.push('finish'); state.finished?.();
        return { ticket: ack, settings: { ...settings, ...(state.bad === 'payload' && { allowed: 1 }), extra: 'private' } };
      },
    },
  };
  if (signed === 'handover') {
    let revoking = false;
    let saved: string | null = null;
    const source: ProductReporter = {
      prepare: () => assert.fail(), interrupt: () => assert.fail(), revokeAll: () => assert.fail(),
      report: Object.assign(async () => assert.fail('unexpected upload'), {
        control: {
          matches: (candidate: ProductReporter) => candidate === source,
          stop: async () => { commits.push('stop'); },
          profile: () => profile, identity: () => 'synthetic',
          matchesAccount: (user: string | null, snapshot: ReturnType<typeof getCurrentDbClientSnapshot>) =>
            user === 'A' && snapshot?.client === client,
          clean: () => read() === '{}',
          revoked: () => revoking, requireRevocation: () => { revoking = true; },
          completeRevocation: () => { revoking = false; saved = null; },
          baseline: () => saved,
          save(_id: string, enrollment: TokenEnrollment, check: Hook) {
            check();
            saved = reportingWindowId(enrollment.account.secret);
          },
        },
      }),
    };
    const bridge = createAnalyticsWindowReporter({
      profile, generation: {}, owner: getActiveDataOwnerPushStamp, database: getCurrentDbClientSnapshot,
      assertExclusive: () => assert.ok(state.exclusive), withPreferenceWriter: async apply => apply(),
      window(document) {
        const found = windows.find(item => item.document === document);
        if (found) return found;
        const target = {
          profile, document, owner: owner.dataOwnerId, generation: owner.ownerGeneration,
          assertCurrent: () => document.signal.throwIfAborted(), send: () => { notifications.push(document); },
        };
        windows.push(target);
        return target;
      },
    }, {
      alreadySaved: terms.ports.alreadySaved,
      save(check) {
        const result = terms.ports.persist(LEGAL_TERMS_VERSION, check);
        settings.legalTermsUpdateRequired = false;
        return result;
      },
      analyticsSettingsPayload: () => ({ ...settings }),
      connect: authority => createReporterHandoverCore(authority, source, {
        suspend() { commits.push('park'); },
        active: () => state.active, settings: () => ({ ...settings }),
        async apply(action, check) {
          check();
          if (action === 'accept') settings.privacyConsentAccepted = true;
          else {
            settings.analyticsEnabled = action !== 'disable';
            settings.analyticsEnabledCustomized = action !== 'reset';
          }
          settings.allowed = settings.privacyConsentAccepted && settings.analyticsEnabled;
        },
        permission(allowed, _explicit, check) { check(); commits.push(allowed ? 'allow' : 'deny'); },
      }),
    });
    ports.peer = bridge.peer;
    ports.analyticsReporter = bridge.analyticsReporter;
  }
  const attached = signed ? assembleAnalyticsWindows(ports) : null;
  const api = attached?.owner ?? createAnalyticsOwner(ports);
  cleanup.push(attached?.retire ?? api.retire);
  const family = attached?.bindings ?? analyticsFamily.bind({ localDbAdmission: ports.authority, analyticsReporter: ports.analyticsReporter, analyticsOwner: api });
  const methods = { legalTermsAccept: family['analytics:legal-terms-accept'], consentAccept: family['analytics:consent-accept'], resetEnabled: family['analytics:settings-reset-enabled'],
    setEnabled: family['analytics:settings-set-enabled'] };
  function beforeLogin() {
    const life = new AbortController(), replies: Array<() => boolean> = [];
    const ctx: HostIpcHandlerContext = {
      owner, signal: life.signal, caller: 'local', nativeHostInstance: ports.nativeInstance, callerDocument: randomUUID(),
      assertCallerAuthorized: () => life.signal.throwIfAborted(), registerReplyCheck: fn => replies.push(fn),
      onReplyFinished: fn => life.signal.addEventListener('abort', fn),
    };
    login.set(ctx, { owner, document: ctx.callerDocument!, connection: Symbol(), signal: life.signal });
    return { ctx, replies, life };
  }
  const token = randomUUID(), instanceId = ports.nativeInstance;
  const route = createHostIpcRoute({
    instanceId, entries: attached ? ANALYTICS_WRITES : [entry], readOwnerStamp: getActiveDataOwnerPushStamp, assertWritable: lease.assertCurrent,
    bindings: attached?.bindings ?? { async [channel](args, ctx) {
      const [name, ...params] = args[0] as [keyof typeof methods, ...unknown[]];
      const invoke = () => methods[name](params, ctx);
      const pending = state.device ? runDeviceLinkInvokeContext({ controllerDeviceId: 'remote', channel }, invoke) : invoke();
      state.queued?.();
      const receipt = await pending;
      state.completed?.();
      return receipt;
    } },
  });
  const server = createHostServer({
    instanceId, token, ...(signed && { nativeWindowPublicKey }), events: createEventHub(), ipcRoute: route,
    readSessionOwnerStamp: getActiveDataOwnerPushStamp, isOwnerReady: () => !!getCurrentDbClientSnapshot(),
    connectController(caller: string, send: Parameters<typeof controllers.connect>[1]) {
      const disconnect = controllers.connect(caller, send);
      return Object.assign(() => disconnect(), {
        registerDocument: (id: string, deliver: typeof send) => disconnect.registerDocument(id, owner, deliver),
      });
    },
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  cleanup.push(async () => {
    controllers.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  async function window() {
    const document = randomUUID();
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': randomUUID(),
      'x-cindy-host-owner': 'A', 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
      'x-cindy-ipc-document': document, 'x-cindy-ipc-contract': hostIpcFingerprint(entry), 'content-type': 'application/json',
    };
    const ready = Promise.withResolvers<void>();
    const stream = startHostEventStream({
      confirmations: true, open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
      onState: s => { if (s.status === 'connected') ready.resolve(); },
      onError: ready.reject, onEvent: () => assert.fail('Unexpected event'),
    });
    cleanup.push(stream.stop);
    await ready.promise;
    const post = async (key: string, body: object, extra = {}) => {
      const response = await fetch(base + '/api/ipc/' + encodeURIComponent(key), {
        method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify({ owner, ...body }),
      });
      return { status: response.status, ...await response.json() as { ok: boolean; result: unknown; error?: { code: string } } };
    };
    const opened = await post(DOCUMENT_LIFETIME_CONTROL, { operation: 'open', born: Date.now() });
    assert.equal(opened.status, 200);
    return {
      document,
      withoutStream: () => post(channel, { documentTicket: opened.result, args: [['consentAccept']] },
        { 'x-cindy-model-connection': randomUUID() }),
      call: (action: keyof typeof methods, ...params: unknown[]) => post(channel, { documentTicket: opened.result, args: [[action, ...params]] }),
    };
  }
  async function connect() {
    assert.ok(attached);
    const entries = ANALYTICS_WRITES;
    const lifetime = new AbortController();
    interface MockFrame { parent: MockFrame | null; isDestroyed(): boolean; url: string }
    interface MockWindow { webContents: EventEmitter & { mainFrame: MockFrame; isDestroyed(): boolean }; kind: string; isDestroyed(): boolean }
    const windows = new Map<unknown, MockWindow>();
    const roles = createHostWindowRoles({
      main: () => ([...windows.values()].find(w => w.kind === 'main') ?? null) as unknown as Electron.BrowserWindow | null,
      fromSender: sender => (windows.get(sender) ?? null) as unknown as Electron.BrowserWindow | null,
      secondary: w => (w as unknown as MockWindow).kind === 'secondary',
      trusted: w => windows.get((w as unknown as MockWindow).webContents) === (w as unknown as MockWindow),
      shell: address => address === 'file:///index.html',
    });
    const owner = getActiveDataOwnerPushStamp();
    const stream = { instance: instanceId, owner, id: randomUUID(), signal: lifetime.signal };
    const headers = {
      authorization: 'Bearer ' + token, 'x-cindy-host-instance': instanceId, 'x-cindy-model-connection': stream.id,
      'x-cindy-host-owner': owner.dataOwnerId!, 'x-cindy-host-owner-generation': String(owner.ownerGeneration),
    };
    const ready = Promise.withResolvers<void>();
    const sse = startHostEventStream({
      confirmations: true,
      wallpaperProgress: {
        owner: getActiveDataOwnerPushStamp, connection: () => stream,
        onReady(port) { roles.ready(port); ready.resolve(); },
      },
      onState: () => {},
      onEvent() {},
      onError: ready.reject,
      open: (query, signal) => fetch(base + '/events' + query, { headers, signal }),
    });
    cleanup.push(() => { lifetime.abort(); sse.stop(); });
    await ready.promise;
    type IpcHandler = (event: { sender: unknown; senderFrame: MockFrame }, ...args: unknown[]) => Promise<unknown>;
    const handlers = new Map<string, IpcHandler>();
    const proxy = createHostIpcProxy({
      windows: roles, baseUrl: base, token, instanceId,
      modelConnection: () => stream, isOwnerBoundaryPending: isAppSessionBoundaryPending,
      readOwner: () => ({ ...getActiveDataOwnerPushStamp(), canEnterApp: true }),
      applyAuthState: () => assert.fail('Unexpected authentication change'),

      documentPolicy: createHostIpcDocumentPolicy(entries),
    });
    registerHostIpcProxies({
      proxy, entries,
      ipcMain: {
        handle: (key: string, handler: unknown) => { handlers.set(key, handler as IpcHandler); },
        removeHandler: (key: string) => { handlers.delete(key); },
      } as unknown as Parameters<typeof registerHostIpcProxies>[0]['ipcMain'],
      admit: {
        'trusted-app-renderer': event => assert.ok(windows.has(event.sender)),
        'trusted-main-shell-renderer': () => assert.fail('Unexpected main-shell sender'),
        'trusted-main-window-main-frame': () => assert.fail('Unexpected main-window sender'),
      },
    });

    function openWindow(kind: string) {
      let dead = false;
      const isDestroyed = () => dead;
      const frame: MockFrame = {
        parent: null, isDestroyed,
        url: kind === 'plugin' ? 'file:///plugin.html'
          : 'file:///index.html' + (kind === 'secondary' || kind === 'pretender' ? '?secondaryWindow=1' : ''),
      };
      const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed });
      windows.set(sender, { webContents: sender, kind: kind === 'plugin' ? 'main' : kind, isDestroyed });
      return {
        send: async <T = Record<string, unknown>>(key: string, args: unknown[] = [], senderFrame: MockFrame = frame): Promise<T> =>
          await handlers.get(key)!({ sender, senderFrame }, ...args) as T,

        close() { dead = true; sender.emit('destroyed'); windows.delete(sender); },
      };
    }
    assert.equal(handlers.size, 4);
    return { main: openWindow('main'), secondary: openWindow('secondary'), plugin: openWindow('plugin'), disconnect: () => sse.stop() };
  }
  return { connect, days, retired: retired.promise, client, api, ports, file, notifications, state, calls, commits, checks, settings, occupancy, login, controllers, window, beforeLogin, read, generation,
    steps: () => calls.map(c => c.step), hold() { state.held = true; state.generation++; } };
}

test('two windows serialize three actions with host tickets and original peers', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  const started = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), queued = Promise.withResolvers<void>();
  f.state.step = async step => { if (step === 'drain') { started.resolve(); await resume.promise; } };
  f.state.baseline = 'new';
  const first = a.call('consentAccept');
  await started.promise;
  f.state.queued = queued.resolve;
  const second = b.call('resetEnabled');
  await queued.promise;
  assert.deepEqual(f.steps(), ['drain']);
  resume.resolve();
  for (const response of await Promise.all([first, second])) assert.deepEqual(response.result, f.settings, JSON.stringify(response));
  f.state.baseline = f.generation();
  assert.deepEqual((await a.call('setEnabled', true)).result, f.settings);
  assert.equal(f.generation(), f.state.baseline);
  for (const check of f.checks) assert.throws(check);
  assert.equal(new Set(f.calls.map(c => c.ticket)).size, 3);
  for (const [index, win] of [a,b,a].entries()) {
    const start = index * 3;
    const ticket = f.calls[start].ticket;
    assert.match(ticket, /^[0-9a-f-]{36}$/);
    assert.deepEqual(f.calls.slice(start, start + 3), ['drain','apply','finish'].map(step => ({ step, ticket, peer: 'native-' + win.document })));
  }
});

test('disable clears pinned grants and deletes both SQLite rows before finish', async t => {
  const f = await fixture(t), a = await f.window();
  const result = await a.call('setEnabled', false);
  assert.equal(result.status, 200, JSON.stringify(result));
  assert.deepEqual(result.result, f.settings);
  assert.equal(f.read(), '{}');
  assert.equal(f.generation(), undefined);
  assert.deepEqual(f.steps(), ['drain','apply','finish']);
});

test('prelogin consent records privacy and terms with no current database', async t => {
  const f = await fixture(t, true), { ctx, replies } = f.beforeLogin();
  assert.equal(getCurrentDbClientSnapshot(), null);
  assert.deepEqual(await f.api.consentAccept(ctx), f.settings);
  assert.deepEqual(f.commits, ['privacy','terms','finish']);
  for (const check of f.checks) assert.throws(check);
  assert.equal(f.generation(), baseline);
  f.hold();
  assert.equal(replies[0](), true);
  f.login.delete(ctx);
  assert.equal(replies[0](), false);
});

test('renderer cannot supply peer or ticket or coerce enabled', async t => {
  const f = await fixture(t), a = await f.window();
  const forged = { peer: 'other', ticket: 'client' };
  for (const action of ['consentAccept','resetEnabled','setEnabled'] as const) {
    const result = await a.call(action, ...(action === 'setEnabled' ? [true, forged] : [forged]));
    assert.equal(result.error?.code, 'INVALID_PARAMS');
  }
  for (const bad of [forged, 0, 1, 'false', null]) assert.equal((await a.call('setEnabled', bad)).error?.code, 'INVALID_PARAMS');
  assert.equal((await a.withoutStream()).ok, false);
  f.state.device = true;
  assert.equal((await a.call('consentAccept')).ok, false);
  assert.deepEqual(f.steps(), []);
});

test('prelogin rejects other writes, absent registration and stale native instance', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  await assert.rejects(f.api.resetEnabled(ctx));
  await assert.rejects(f.api.setEnabled(ctx, false));
  const other = { ...ctx, nativeHostInstance: 'other' };
  f.login.set(other, f.login.get(ctx)!);
  await assert.rejects(f.api.consentAccept(other));
  await assert.rejects(f.api.consentAccept({ ...ctx }));
  f.login.set(ctx, { ...f.login.get(ctx)!, document: 'other' });
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), []);
});

test('prelogin rechecks registration identity between drain and apply', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  f.state.step = async () => { f.login.set(ctx, { ...f.login.get(ctx)! }); };
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain']);
});

test('prelogin cannot enroll an account or resume an interrupted operation', async t => {
  const f = await fixture(t, true), { ctx, life } = f.beforeLogin();
  f.state.baseline = 'new';
  await assert.rejects(f.api.consentAccept(ctx));
  f.state.step = async () => { life.abort(); };
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain','apply','drain']);
  assert.equal(f.generation(), baseline);
});

for (const bad of ['drain','apply','finish','payload']) test('rejects wrong receipt at ' + bad, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.bad = bad;
  assert.equal((await a.call('setEnabled', false)).ok, false);
  assert.deepEqual(f.steps(), ['drain','apply','finish'].slice(0, bad === 'drain' ? 1 : bad === 'apply' ? 2 : 3));
  if (bad === 'apply' || bad === 'drain') assert.equal(f.generation(), baseline);
});

for (const kind of ['unknown','tampered','disable','permission','bypass']) test('invalid baseline or permission ' + kind, async t => {
  const f = await fixture(t), a = await f.window();
  f.state.baseline = kind === 'unknown' ? 'unknown' : kind === 'tampered' ? 'b'.repeat(64) : kind === 'bypass' ? null : 'new';
  if (kind === 'permission') f.state.permission = false;
  if (kind === 'bypass') f.state.permission = true;
  const result = await a.call('setEnabled', kind !== 'disable' && kind !== 'bypass');
  assert.equal(result.ok, false);
  assert.deepEqual(f.steps(), ['drain','apply']);
  assert.equal(f.generation(), baseline);
  assert.equal(f.read(), '{"old":true}');
});

function invalidations(f: Awaited<ReturnType<typeof fixture>>) {
  return {
    hold: f.hold, generation: () => f.state.generation++,
    owner: () => commitVolatileAppSession('cloud', 'B', true),
    epoch: () => commitVolatileAppSession('cloud', 'A', true),
    lease: () => f.occupancy.release(),
    database: () => setCurrentDbClient(f.client, 'A'),
    document: () => f.controllers.retireDocuments(),
    peer: () => { f.state.peer = 'changed'; },
  };
}
for (const fault of ['hold','generation','owner','epoch','lease','database','document','peer'] as const) {
  test('queued change prevents dispatch ' + fault, async t => {
    const f = await fixture(t), a = await f.window();
    f.state.queued = invalidations(f)[fault];
    assert.equal((await a.call('setEnabled', false)).ok, false);
    assert.deepEqual(f.steps(), []);
    assert.equal(f.generation(), baseline);
    assert.equal(f.read(), '{"old":true}');
  });

  test('after finish delivers only to original window ' + fault, async t => {
    const f = await fixture(t), a = await f.window();
    f.state.completed = invalidations(f)[fault];
    const result = await a.call('setEnabled', false);
    assert.deepEqual(f.steps(), ['drain','apply','finish']);
    assert.equal(f.generation(), undefined);
    if (fault === 'hold' || fault === 'generation') assert.deepEqual(result.result, f.settings);
    else assert.equal(result.ok, false);
  });
}

test('finish receipt survives a hold at reporter commit', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.finished = () => { f.hold(); f.state.permission = false; };
  const result = await a.call('resetEnabled');
  assert.equal(f.state.held, true);
  assert.deepEqual(result.result, f.settings);
  assert.deepEqual(f.steps(), ['drain','apply','finish']);
});

test('timeout interrupts a nonresponsive reporter without retrying', async t => {
  const f = await fixture(t, true), { ctx } = f.beforeLogin();
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  const release = Promise.withResolvers<void>();
  f.state.step = async () => { timeout.abort(); await release.promise; };
  try { await assert.rejects(f.api.consentAccept(ctx)); } finally { release.resolve(); }
  assert.deepEqual(f.steps(), ['drain']);
});

test('withdrawal after apply stops finish and does not replay', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.applied = f.hold;
  assert.equal((await a.call('setEnabled', false)).ok, false);
  assert.deepEqual(f.steps(), ['drain','apply']);
  assert.equal(f.generation(), baseline);
  assert.equal(f.read(), '{"old":true}');
});

test('cancelled apply cannot finish or leak authority to a later request', async t => {
  const f = await fixture(t, true), a = f.beforeLogin(), b = f.beforeLogin();
  f.state.applied = () => a.life.abort();
  await assert.rejects(f.api.consentAccept(a.ctx));
  assert.deepEqual(f.steps(), ['drain','apply']);
  f.state.applied = undefined;
  assert.deepEqual(await f.api.consentAccept(b.ctx), f.settings);
  assert.deepEqual(f.steps(), ['drain','apply','drain','apply','finish']);
  assert.notEqual(f.calls[0].ticket, f.calls[2].ticket);
});

test('database owned by another account is not a valid baseline source', async t => {
  const f = await fixture(t), a = await f.window();
  setCurrentDbClient(f.client, 'B');
  assert.equal((await a.call('consentAccept')).ok, false);
  assert.deepEqual(f.steps(), []);
});

test('handoff is exclusive from first drain through the last physical reporter settlement', async t => {
  const f = await fixture(t, true), a = f.beforeLogin(), b = f.beforeLogin();
  const claimed = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const applying = Promise.withResolvers<void>(), leave = Promise.withResolvers<void>();
  const stopped = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const successor = () => createAnalyticsOwner({ ...f.ports, analyticsReporter: { ...f.ports.analyticsReporter, generation: {} } });
  f.state.claim = async ticket => { claimed.resolve(); await release.promise; return ticket; };
  f.state.step = async step => { if (step === 'apply') { applying.resolve(); await leave.promise; } };
  f.state.drain = async ticket => { stopped.resolve(); await finish.promise; return ticket; };
  try {
    const first = f.api.consentAccept(a.ctx);
    await claimed.promise;
    const queued = f.api.legalTermsAccept(b.ctx);
    assert.throws(successor);
    assert.deepEqual(f.steps(), []);
    release.resolve();
    await applying.promise;
    a.life.abort();
    await assert.rejects(first);
    assert.throws(f.checks.at(-1)!);
    const close = f.api.retire();
    assert.equal(f.api.retire(), close);
    assert.throws(successor);
    leave.resolve();
    await assert.rejects(queued);
    await stopped.promise;
    assert.throws(successor);
    assert.deepEqual(f.commits, []);
    assert.equal(fs.existsSync(f.file), false);
    finish.resolve();
    await close;
    assert.throws(() => createAnalyticsOwner(f.ports));
    const next = successor();
    try {
      await assert.rejects(f.api.legalTermsAccept(b.ctx));
      await next.legalTermsAccept(b.ctx);
      assert.equal(JSON.parse(fs.readFileSync(f.file, 'utf8')).acceptedVersion, LEGAL_TERMS_VERSION);
      assert.equal(a.replies.every(fn => fn()), false);
    } finally { await next.retire(); }
  } finally { release.resolve(); leave.resolve(); finish.resolve(); }
});

test('wrong takeover or shutdown receipts cannot release the writer, including for internal callers', async t => {
  const f = await fixture(t, true);
  f.state.claim = async () => 'old';
  await assert.rejects(f.api.consentAccept(f.beforeLogin().ctx));
  await assert.rejects(f.api.legalTermsAccept(f.beforeLogin().ctx));
  assert.deepEqual(f.steps(), []);
  assert.equal(fs.existsSync(f.file), false);
  const family = analyticsFamily.bind({ localDbAdmission: f.ports.authority, analyticsReporter: f.ports.analyticsReporter });
  await assert.rejects(family['analytics:legal-terms-accept']([], f.beforeLogin().ctx));
  f.state.drain = async () => 'wrong';
  await assert.rejects(f.api.retire());
  assert.throws(() => createAnalyticsOwner({ ...f.ports, analyticsReporter: { ...f.ports.analyticsReporter, generation: {} } }));
  f.state.drain = undefined;
  await f.api.retire();
});

test('terms use the original native document and the original process before login', async t => {
  const f = await fixture(t, true), a = f.beforeLogin();
  await assert.rejects(f.api.legalTermsAccept({ ...a.ctx }));
  await assert.rejects(f.api.legalTermsAccept({ ...a.ctx, nativeHostInstance: 'different' }));
  assert.equal(fs.existsSync(f.file), false);
  const response = await f.api.legalTermsAccept(a.ctx);
  assert.deepEqual(response, { ...f.settings, legalTermsUpdateRequired: false });
  assert.deepEqual(f.notifications, [f.login.get(a.ctx)]);
  assert.deepEqual(f.steps(), []);
  assert.equal(f.generation(), baseline);
  f.hold();
  assert.ok(a.replies.every(fn => fn()));
  f.state.foreignWriter = true;
  assert.equal(a.replies.every(fn => fn()), false);
});

test('terms share the statistics queue, keep the post-commit receipt, and never resume token reporting', async t => {
  const f = await fixture(t), a = await f.window(), b = await f.window();
  const start = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), waiting = Promise.withResolvers<void>();
  f.state.step = async step => { if (step === 'apply') { start.resolve(); await resume.promise; } };
  const off = a.call('setEnabled', false);
  await start.promise;
  f.state.queued = waiting.resolve;
  const terms = b.call('legalTermsAccept');
  await waiting.promise;
  assert.equal(fs.existsSync(f.file), false);
  f.state.afterTerms = f.hold;
  resume.resolve();
  assert.equal((await off).ok, true);
  assert.deepEqual((await terms).result, f.settings);
  assert.equal(f.notifications.length, 1);
  assert.equal(f.generation(), undefined);
  assert.equal(f.read(), '{}');
  assert.deepEqual(f.steps(), ['drain', 'apply', 'finish']);
});

test('only explicitly tolerated disk failures yield session-only legal acceptance', async t => {
  const f = await fixture(t), a = await f.window();
  f.state.termsFailure = true;
  assert.equal((await a.call('legalTermsAccept')).ok, false);
  assert.equal(f.ports.analyticsReporter.terms.acceptedThisSession, null);
  assert.deepEqual(f.notifications, []);
  f.state.sessionOnly = true;
  assert.equal((await a.call('legalTermsAccept')).ok, true);
  assert.equal(f.ports.analyticsReporter.terms.acceptedThisSession, LEGAL_TERMS_VERSION);
  assert.equal(fs.existsSync(f.file), false);
  assert.equal(f.notifications.length, 1);
});

for (const fault of ['hold', 'generation', 'owner', 'epoch', 'document', 'lease', 'database', 'writer'] as const) {
  test('legal terms cannot publish or fall back after losing ' + fault, async t => {
    const f = await fixture(t), a = await f.window();
    f.state.sessionOnly = true;
    f.state.beforeTerms = fault === 'writer' ? () => { f.state.exclusive = false; } : invalidations(f)[fault];
    assert.equal((await a.call('legalTermsAccept')).ok, false);
    assert.equal(fs.existsSync(f.file), false);
    assert.equal(f.ports.analyticsReporter.terms.acceptedThisSession, null);
    assert.deepEqual(f.notifications, []);
  });
}

test('new account epochs cannot reuse a writer or deliver earlier consent receipts', async t => {
  const f = await fixture(t, true), a = f.beforeLogin();
  await f.api.consentAccept(a.ctx);
  commitVolatileAppSession('signed-out', null, true);
  assert.equal(a.replies.every(fn => fn()), false);
  const b = f.beforeLogin();
  const ctx = { ...b.ctx, owner: getActiveDataOwnerPushStamp() };
  f.login.set(ctx, { ...f.login.get(b.ctx)!, owner: ctx.owner });
  await assert.rejects(f.api.consentAccept(ctx));
  assert.deepEqual(f.steps(), ['drain', 'apply', 'finish']);
});

test('closed login window cancels takeover without letting another writer overtake the old drain', async t => {
  const f = await fixture(t, true), a = f.beforeLogin();
  const entering = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  let attempts = 0;
  f.state.claim = async ticket => { attempts++; entering.resolve(); await release.promise; return ticket; };
  try {
    const pending = f.api.legalTermsAccept(a.ctx);
    await entering.promise;
    a.life.abort();
    await assert.rejects(pending);
    const next = f.api.consentAccept(f.beforeLogin().ctx);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.deepEqual(f.steps(), []);
    assert.equal(fs.existsSync(f.file), false);
    release.resolve();
    await next;
    assert.equal(attempts, 2);
    assert.deepEqual(f.steps(), ['drain', 'apply', 'finish']);
  } finally { release.resolve(); }
});

const [consent, legal, set, reset] = ANALYTICS_WRITES.map(entry => entry.channel);

test('signed statistics writes use four exact contracts, distinct original windows and one writer', async t => {
  const f = await fixture(t, false, true);
  const { main, secondary, plugin } = await f.connect();
  assert.deepEqual(Object.keys(analyticsWindowFields).sort(), Object.keys(f.settings).sort());
  await assert.rejects(plugin.send(consent));
  await assert.rejects(main.send(set, [{ enabled: false, ticket: 'forged' }]));
  await assert.rejects(main.send(consent, ['forged']));
  assert.deepEqual(f.steps(), []);
  assert.deepEqual(await main.send(consent), f.settings);
  assert.deepEqual(await secondary.send(legal), f.settings);
  assert.equal(f.notifications.length, 1);
  assert.deepEqual(await secondary.send(set, [false]), f.settings);
  assert.equal(f.settings.allowed, false);
  assert.deepEqual([f.read(), f.generation(), f.days()], ['{}', undefined, 0]);
  assert.notEqual(f.calls[0].peer, f.calls[3].peer);
  f.state.baseline = 'new';
  assert.deepEqual(await main.send(reset), f.settings);
  assert.equal(f.settings.analyticsEnabledCustomized, false);
  assert.equal(f.calls[0].peer, f.calls[6].peer);
  assert.deepEqual(f.steps(), Array(3).fill(['drain', 'apply', 'finish']).flat());
});

test('two endorsed windows cannot share the same reporter endpoint or rotate it on demand', async t => {
  const f = await fixture(t, false, true);
  const { main, secondary } = await f.connect();
  f.state.peer = 'same-native-peer';
  await main.send(legal);
  await assert.rejects(secondary.send(consent));
  f.state.peer = 'replacement';
  await assert.rejects(main.send(reset));
  assert.deepEqual(f.steps(), []);
});

for (const fault of ['hold', 'release', 'account', 'epoch', 'peer']) {
  test('signed withdrawal stops before publication on ' + fault, async t => {
    const f = await fixture(t, false, true);
    const { main } = await f.connect();
    f.state.step = step => {
      if (step !== 'apply') return;
      if (fault === 'hold') f.hold();
      if (fault === 'release') f.occupancy.release();
      if (fault === 'account') commitVolatileAppSession('cloud', 'B', true);
      if (fault === 'epoch') f.state.generation++;
      if (fault === 'peer') f.state.peer = 'replacement';
    };
    await assert.rejects(main.send(set, [false]));
    assert.deepEqual(f.steps(), ['drain', 'apply']);
    assert.deepEqual([f.read(), f.generation(), f.days()], ['{"old":true}', baseline, 1]);
    assert.deepEqual(f.commits, []);
  });
}

test('signed completed withdrawal survives a later hold but holds the next attempt', async t => {
  const f = await fixture(t, false, true);
  const { main } = await f.connect();
  f.state.finished = f.hold;
  assert.deepEqual(await main.send(set, [false]), f.settings);
  await assert.rejects(main.send(set, [true]));
  assert.deepEqual(f.steps(), ['drain', 'apply', 'finish']);
  assert.equal(f.read(), '{}');
});

test('retiring a signed window during the old writer drain blocks late consent', { timeout: 15_000 }, async t => {
  const f = await fixture(t, false, true);
  const { main, secondary } = await f.connect();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.state.claim = async ticket => { entered.resolve(); await release.promise; return ticket; };
  const rejected = assert.rejects(main.send(consent));
  await entered.promise;
  main.close();
  try {
    await Promise.all([rejected, f.retired]);
  } finally {
    release.resolve();
  }
  assert.deepEqual(await secondary.send(legal), f.settings);
  assert.deepEqual(f.steps(), []);
});

test('native handover pairs the window reporter with committed SQLite and token receipts over signed routes', async t => {
  const f = await fixture(t, false, 'handover');
  const { main, secondary } = await f.connect();
  f.settings.privacyConsentAccepted = false;
  f.settings.legalTermsUpdateRequired = true;
  f.settings.allowed = false;
  assert.deepEqual(await main.send(consent), f.settings);
  assert.equal(f.settings.allowed, true);
  assert.notEqual(f.generation(), baseline);
  assert.deepEqual(f.commits, ['park', 'stop', 'allow']);
  assert.deepEqual(await secondary.send(legal), f.settings);
  assert.equal(f.notifications.length, 3);
  assert.deepEqual(await secondary.send(set, [false]), f.settings);
  assert.deepEqual([f.read(), f.generation(), f.days()], ['{}', undefined, 0]);
  assert.equal(f.notifications.length, 5);
  assert.deepEqual(await main.send(reset), f.settings);
  assert.equal(f.settings.analyticsEnabledCustomized, false);
  assert.equal(typeof f.generation(), 'string');
  assert.deepEqual(f.commits, ['park', 'stop', 'allow', 'deny', 'allow']);
  assert.equal(f.notifications.length, 7);
});
