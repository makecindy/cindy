import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import { createHash } from 'node:crypto';
import path from 'node:path';
import test from 'node:test';
import ts from 'typescript';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createMediaTransfer, AttachmentIntegrityError, DirectMediaRouteState } from '../../desktop/src/main/device-link/mediaTransfer.js';
import { createDeviceLinkApi } from '../../desktop/src/main/device-link/deviceLinkApi.js';
import { createServerApiClient } from '../../desktop/src/main/serverApiClient.js';

const srcDir = path.dirname(fileURLToPath(import.meta.url));

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return /\.(?:[cm]?ts|tsx|jsx?|mjs)$/.test(entry.name) ? [full] : [];
  });
}

test('host sources never import or execute the Electron package entry', () => {
  const offenders = [];
  for (const file of sourceFiles(srcDir)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!/['"`]electron(?:\/|['"`])/.test(text)) continue;
    const tree = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const resolvesPath = node => ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && node.expression.name.text === 'resolve';
    function visit(node) {
      const declaration = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
      let spec;
      if (declaration) spec = node.moduleSpecifier;
      else if (ts.isExternalModuleReference(node)) spec = node.expression;
      else if (ts.isCallExpression(node) && (!ts.isPropertyAccessExpression(node.expression)
          || /^(?:require|_load)$/.test(node.expression.name.text))) {
        spec = node.arguments[0];
        if (spec && resolvesPath(spec)) spec = spec.arguments[0];
      }
      if (spec && ts.isStringLiteralLike(spec) && (/^electron(?:\/(?:index(?:\.js)?)?)?$/.test(spec.text)
          || declaration && spec.text.startsWith('electron/'))) {
        const line = tree.getLineAndCharacterOfPosition(spec.getStart(tree)).line + 1;
        offenders.push(`${path.relative(srcDir, file)}:${line} -> ${spec.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
  }
  assert.deepEqual(offenders, [], `host must not depend on Electron:\n${offenders.join('\n')}`);
});

test('shared worktree metadata loads under Node and uses the configured Host profile', async () => {
  const { configureUserDataDir, configureAppDataDir } = await import('../../desktop/src/main/userDataPath.ts');
  const profile = path.join(os.tmpdir(), 'cindy-metadata-profile');
  configureUserDataDir(profile);
  configureAppDataDir(path.join(os.tmpdir(), 'cindy-metadata-app-data'));
  const { recycleJournalRoot } = await import('../../desktop/src/main/worktree/recycleJournal.ts');
  const { acquireWorktreeRuntimeLease } = await import('../../desktop/src/main/worktree/runtimeLeases.ts');
  await import('../../desktop/src/main/worktree/piSubagentReferences.ts');
  assert.equal(recycleJournalRoot(), path.join(profile, 'worktree-recycle'));
  assert.equal(await acquireWorktreeRuntimeLease('fixture-task', path.join(os.tmpdir(), 'cindy-unmanaged-project')), null);
});
test('Node media transfer publishes only integrity-checked attachment bytes', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-media-transfer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, 'attachment.txt');
  const bytes = Buffer.from('verified attachment');
  let received = bytes;
  const transfer = createMediaTransfer({
    fetch: async () => new Response(received),
    uploadFetch: async () => { throw new Error('unexpected upload'); },
    deviceLinkApiFetch: async () => ({ getUrl: 'https://media.invalid/fixture' }),
    officialDeviceLinkApiFetch: async () => { throw new Error('unexpected shared-task route'); },
    requireAppCapability: () => {},
    mediaRouteForUpload: () => new DirectMediaRouteState(() => Date.now()),
  });
  const expected = { size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
  await transfer.downloadToFile('fixture-key', target, expected);
  assert.deepEqual(fs.readFileSync(target), bytes);
  received = Buffer.alloc(bytes.length, 0);
  await assert.rejects(transfer.downloadToFile('fixture-key', target, expected),
    (error) => error instanceof AttachmentIntegrityError && error.reason === 'sha256');
  assert.deepEqual(fs.readFileSync(target), bytes);
  assert.deepEqual(fs.readdirSync(dir), ['attachment.txt']);
});

test('Node device API isolates relay credentials and rechecks prepared routes', async () => {
  const requests = [];
  let accountReads = 0;
  let status = 401;
  let relay = { relayId: 'fixture', baseUrl: 'https://relay.invalid', deviceId: 'fixture-device',
    credential: 'test-relay-credential', scopeKey: 'fixture-owner', ownerPublicKey: 'fixture-key' };
  const serverApiFetch = createServerApiClient({
    fetch: async (url, init) => {
      requests.push({ url, authorization: init.headers.Authorization });
      return new Response(JSON.stringify(status === 401 ? { error: 'UNAUTHORIZED' } : { ok: true }), { status });
    },
    auth: {
      getAccessToken: () => { accountReads++; return 'test-account-token'; },
      refresh: async () => { throw new Error('relay must not refresh the account'); },
      invalidateSession: async () => { throw new Error('relay must not sign out the account'); },
    },
    locale: () => 'en',
    log: { debug() {}, warn() {}, error() {} },
  });
  const api = createDeviceLinkApi({
    getClientEndpoint: () => 'https://official.invalid', serverApiFetch,
    activeSelfHostedRelay: () => relay,
    readCurrentDeviceDirectory: async () => { throw new Error('unexpected directory request'); },
    legacyDeviceView: () => { throw new Error('unexpected directory projection'); },
    managementScopeKey: () => 'test-owner',
    prepareAgentNetRuntime: async () => { throw new Error('unexpected encrypted mutation'); },
    prepareOwnerScope: async () => { throw new Error('unexpected encrypted mutation'); },
    prepareRelayConfig: async () => { relay = null; return { readRelaySecrets: () => null }; },
  });
  await assert.rejects(api.deviceLinkApiFetch('/api/device-link/media/presign-get'), { statusCode: 401 });
  assert.deepEqual(requests, [{ url: 'https://relay.invalid/api/device-link/media/presign-get', authorization: 'CindyRelay test-relay-credential' }]);
  assert.equal(accountReads, 0);
  status = 200;
  assert.deepEqual(await api.officialDeviceLinkApiFetch('/api/device-link/media/presign-get'), { ok: true });
  assert.deepEqual(requests[1], { url: 'https://official.invalid/api/device-link/media/presign-get', authorization: 'Bearer test-account-token' });
  await assert.rejects(api.deviceLinkApiFetch('/api/device-link/devices/peer', { method: 'DELETE' }), /DEVICE_LINK_SCOPE_CHANGED/);
  assert.equal(requests.length, 2);
});

const skipDirectoryChmod = process.platform === 'win32' && 'Windows chmod(0) does not deny directory access';

function removeTemporaryTree(root) {
  const makeWritable = (dir) => {
    try { fs.chmodSync(dir, 0o700); } catch { }
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) if (entry.isDirectory()) makeWritable(path.join(dir, entry.name));
  };
  makeWritable(root);
  fs.rmSync(root, { recursive: true, force: true });
}

async function skillBoundaryProfile(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-skill-boundary-')));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  const home = path.join(root, 'home');
  const profile = path.join(root, 'profile');
  fs.mkdirSync(home);
  fs.mkdirSync(profile);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const appData = path.join(root, 'app-data');
  fs.mkdirSync(appData);
  const { configureUserDataDir, getUserDataDir, configureAppDataDir, getAppDataDir } = await import('../../desktop/src/main/userDataPath.ts');
  let previousProfile = null;
  let previousAppData = null;
  try { previousProfile = getUserDataDir(); } catch { }
  try { previousAppData = getAppDataDir(); } catch { }
  configureUserDataDir(profile);
  configureAppDataDir(appData);
  const boundary = await import('../../desktop/src/main/authBoundaryQuarantine.ts');
  const observer = await import('./agent/skill-projection-boundary.ts');
  t.after(() => {
    boundary.__testing.setStrictLockWaitMs(null);
    if (previousProfile) configureUserDataDir(previousProfile);
    if (previousAppData) configureAppDataDir(previousAppData);
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    try { removeTemporaryTree(root); }
    catch (error) { t.diagnostic(`temporary profile not removed: ${root} (${error?.code ?? error})`); }
  });
  for (const file of [boundary.__testing.filePath(), boundary.__testing.lockPath(), boundary.__testing.sharedSkillRootsLockPath()]) {
    assert.ok(file.startsWith(root + path.sep), `boundary path escapes the temporary profile: ${file}`);
  }
  const commitOwner = (nextOwnerId, previousOwnerId = null) => boundary.withGhostSkillProjectionOwnerCommit({
    previousOwnerId, nextOwnerId, prepareTransition: async () => {}, commit: () => undefined,
  });
  return { root, home, profile, appData, boundary, observer, commitOwner };
}

test('skill projection boundary loads in the Host, uses its profile and joins the stable owner', async (t) => {
  const { profile, boundary, observer, commitOwner } = await skillBoundaryProfile(t);
  assert.equal(boundary.__testing.filePath(), path.join(profile, 'ghost-skill-projection-boundary.json'));
  await commitOwner('owner-a');
  const warnings = [];
  const observe = observer.createSkillProjectionBoundaryObserver({ warn: (message, fields) => warnings.push({ message, fields }) });
  assert.equal(observe('owner-a'), 'stable');
  assert.equal(await boundary.withSharedGlobalSkillProjectionMutation('owner-a', async () => 'projected'), 'projected');
  assert.deepEqual(warnings, []);
});

test('skill projection boundary reports each unstable category without owner ids and refuses the mutation', async (t) => {
  const { boundary, observer, commitOwner } = await skillBoundaryProfile(t);
  const stateFile = boundary.__testing.filePath();
  const quarantineFile = boundary.__testing.quarantinePath();
  const record = (fields) => JSON.stringify({ version: 1, transitionId: 'fixture-transition', updatedAt: 1, ...fields });
  const cases = [
    { name: 'other owner', status: 'other-owner', error: /not stable for the active owner/,
      arrange: () => commitOwner('owner-b') },
    { name: 'pending', status: 'pending', error: /not stable for the active owner/,
      arrange: () => fs.writeFileSync(stateFile, record({ phase: 'pending', previousOwnerId: 'owner-b', nextOwnerId: 'owner-a' })) },
    { name: 'durably quarantined', status: 'quarantined', error: /quarantined after an uncertain owner commit/,
      arrange: async () => {
        await commitOwner('owner-a');
        fs.writeFileSync(quarantineFile, record({ phase: 'quarantined', previousOwnerId: 'owner-b', nextOwnerId: 'owner-a' }));
      } },
    { name: 'missing', status: 'missing-or-invalid', error: /not stable for the active owner/, arrange: () => {} },
    { name: 'malformed', status: 'missing-or-invalid', error: /not stable for the active owner/,
      arrange: () => fs.writeFileSync(stateFile, '{"version":1,"phase":"stable"') },
  ];
  for (const entry of cases) {
    fs.rmSync(stateFile, { force: true });
    fs.rmSync(quarantineFile, { force: true });
    await entry.arrange();
    const warnings = [];
    const observe = observer.createSkillProjectionBoundaryObserver({ warn: (message, fields) => warnings.push({ message, fields }) });
    assert.equal(observe('owner-a'), entry.status, entry.name);
    observe('owner-a');
    assert.deepEqual(warnings, [{ message: 'skill projection boundary is not stable for this Host owner', fields: { boundary: entry.status } }], entry.name);
    assert.doesNotMatch(JSON.stringify(warnings), /owner-[ab]|profile/, entry.name);
    let ran = false;
    await assert.rejects(boundary.withSharedGlobalSkillProjectionMutation('owner-a', async () => { ran = true; }), entry.error, entry.name);
    assert.equal(ran, false, entry.name);
  }
});

test('skill projection boundary fails closed while another process holds the owner lock', async (t) => {
  const { boundary, commitOwner } = await skillBoundaryProfile(t);
  await commitOwner('owner-a');
  boundary.__testing.setStrictLockWaitMs(20);
  const lockModule = pathToFileURL(path.join(srcDir, '../../desktop/src/main/device-link/crossProcessLock.ts')).href;
  const holder = spawn(process.execPath, ['--import', 'tsx', '--import', './src/loaders/register-raw.mjs', '--input-type=module', '-e', `
    const { withSecurityBoundaryLock } = await import(${JSON.stringify(lockModule)});
    await withSecurityBoundaryLock(process.argv[1], { label: 'host-test-holder', waitMs: 0 }, async (status) => {
      process.stdout.write(status.held ? 'HELD\\n' : 'NOT-HELD\\n');
      await new Promise((resolve) => process.stdin.once('end', resolve).resume());
    });
  `, boundary.__testing.lockPath()], { cwd: path.join(srcDir, '..'), stdio: ['pipe', 'pipe', 'inherit'] });
  const exited = new Promise((resolve) => holder.once('exit', resolve));
  t.after(() => { if (holder.exitCode === null) process.kill(holder.pid); });
  const first = await new Promise((resolve, reject) => {
    holder.stdout.once('data', (chunk) => resolve(String(chunk).trim()));
    holder.once('exit', (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  assert.equal(first, 'HELD');
  let ran = false;
  await assert.rejects(boundary.withSharedGlobalSkillProjectionMutation('owner-a', async () => { ran = true; }), /boundary lock is busy or unavailable/);
  assert.equal(ran, false);
  holder.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(await boundary.withSharedGlobalSkillProjectionMutation('owner-a', async () => 'after release'), 'after release');
});

function snapshotTree(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name);
      const stat = fs.lstatSync(full);
      out.push(`${path.relative(dir, full).split(path.sep).join('/')}:${entry.isSymbolicLink() ? 'l' : entry.isDirectory() ? 'd' : 'f'}:${stat.isFile() ? `${stat.size}:${stat.mtimeMs}` : ''}`);
      if (entry.isDirectory()) walk(full);
    }
  };
  walk(dir);
  return out;
}

async function plantOwnerSkillLinks(profile, home, ownerId) {
  const { ownerScopedPath } = await import('../../desktop/src/main/dataOwnerPath.ts');
  const { ghostSkillPluginRoot } = await import('../../desktop/src/main/cindy-brain/skillSlot.ts');
  const root = ownerScopedPath(profile, ownerId, 'cindy-brain');
  const source = path.join(root, 'fixture-ghost', 'skills', 'fixture-skill');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: fixture-skill\ndescription: fixture\n---\n');
  const shared = path.join(home, '.claude', 'skills', 'fixture-ghost--fixture-skill');
  const privateDir = path.join(ghostSkillPluginRoot(root), 'skills');
  fs.mkdirSync(path.dirname(shared), { recursive: true });
  fs.mkdirSync(privateDir, { recursive: true });
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(source, shared, linkType);
  fs.symlinkSync(source, path.join(privateDir, 'fixture-ghost--fixture-skill'), linkType);
  return { shared, privateLink: path.join(privateDir, 'fixture-ghost--fixture-skill') };
}

const linkExists = (file) => { try { fs.lstatSync(file); return true; } catch { return false; } };

test('25b: serve refuses to publish the projection owner and writes no state', async (t) => {
  const { boundary } = await skillBoundaryProfile(t);
  const owner = await import('./agent/skill-projection-owner.ts');
  owner.refuseSkillProjectionOwnerCommit();
  t.after(() => owner.allowSkillProjectionOwnerCommit());
  const prepareTransition = async () => { throw new Error('the teardown must not run'); };
  await assert.rejects(boundary.withGhostSkillProjectionOwnerCommit({ previousOwnerId: null, nextOwnerId: 'owner-a', prepareTransition, commit: () => undefined }),
    /This process cannot publish the Ghost projection owner/);
  assert.equal(fs.existsSync(boundary.__testing.filePath()), false);
  assert.equal(fs.existsSync(boundary.__testing.quarantinePath()), false);
});

async function fakeLoginAuth({ region = 'global', discoveryStatus = 404, social = ['google'], phone = false } = {}) {
  const { createServer } = await import('node:http');
  const hits = [];
  let member = 'member-a';
  let kind = 'personal';
  const server = createServer((request, response) => {
    hits.push(request.url);
    const json = (value) => response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value));
    const membership = { id: member, passportId: `passport-${member}`, kind, role: 'owner', displayName: 'Fixture', email: null, orgId: null, orgName: null };
    if (request.url === '/api/auth/providers') return json({ region, attribution: 'email', email: true, phone, social });
    if (request.url === '/api/auth/phone/request-code') return json({ status: 'sent' });
    if (request.url === '/api/auth/sso/discovery') {
      if (discoveryStatus === 404) {
        return response.writeHead(404, { 'content-type': 'application/json' })
          .end(JSON.stringify({ error: { code: 'ORG_SSO_NOT_FOUND', message: 'Not found' } }));
      }
      if (discoveryStatus !== 200) return response.writeHead(discoveryStatus).end('{}');
      return json({ region, orgName: 'Fixture Org',
        connections: [{ protocol: 'oidc', connectionId: `sso-${region}`, connectionName: 'SSO' }] });
    }
    if (request.url === '/api/auth/token' || request.url === '/api/auth/phone/verify-code') return json({ status: 'ok', accessToken: 'fixture-access', refreshToken: `fixture-refresh-${member}`, membership });
    if (request.url === '/api/auth/logout') return json({ status: 'ok' });
    return response.writeHead(404).end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const close = () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve); });
  return { hits, port, close, setMember: (id) => { member = id; }, setKind: (value) => { kind = value; },
    setDiscoveryStatus: value => { discoveryStatus = value; } };
}

function loginCallback(line, params = {}) {
  const link = /visit:\n(\S+)/.exec(line)?.[1];
  if (!link) return null;
  const authorize = new URL(link);
  const callback = new URL(authorize.searchParams.get('redirect_uri'));
  for (const [key, value] of Object.entries({ code: 'fixture-code', state: authorize.searchParams.get('client_state'), ...params })) {
    callback.searchParams.set(key, value);
  }
  return callback.href;
}

function approveInBrowser(line) {
  const callback = loginCallback(line);
  if (callback) void fetch(callback, { redirect: 'manual' });
}

async function loginEnvironment(t, root, profile, port) {
  const endpointDir = path.join(root, 'endpoints');
  fs.mkdirSync(endpointDir, { recursive: true });
  for (const [region, file] of [['cn', 'endpoint.json'], ['global', 'endpoint.global.json']]) {
    const base = `https://127.0.0.1:${typeof port === 'number' ? port : port[region]}`;
    fs.writeFileSync(path.join(endpointDir, file), JSON.stringify({
      authApiBaseUrl: base,
    }));
  }
  const saved = { CINDY_HOST_DATA_DIR: process.env.CINDY_HOST_DATA_DIR, CINDY_HOST_ENDPOINT_DIR: process.env.CINDY_HOST_ENDPOINT_DIR,
    CINDY_HOST_APP_DATA_DIR: process.env.CINDY_HOST_APP_DATA_DIR };
  process.env.CINDY_HOST_DATA_DIR = profile;
  process.env.CINDY_HOST_ENDPOINT_DIR = endpointDir;
  process.env.CINDY_HOST_APP_DATA_DIR = path.join(root, 'app-data');
  t.after(() => { for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const records = new Map();
  const store = { read: (key) => records.get(key) ?? null, write: (key, value) => records.set(key, value), remove: (key) => records.delete(key) };
  const { runLoginCommand } = await import('./login-cli.mjs');
  const { CindyAuthClient } = await import('@cindy/auth-client');
  const diagnostics = [];
  const login = (deps = {}, stdout = () => {}, argv = [], { browser = approveInBrowser, ...terminal } = {}) => runLoginCommand(['--no-open', ...argv], { stdout: line => { stdout(line); browser(line); }, stderr: line => diagnostics.push(line), ...terminal, deps: {
    store, readStatus: async () => ({ running: false }), scanDesktops: async () => [],
    createAuthClient: (options) => new CindyAuthClient({ ...options, fetch: (input, init) => fetch(String(input).replace(/^https:/, 'http:'), init) }),
    ...deps } });
  return { login, records, diagnostics };
}

async function seedCloudCredentials(profile, codecKey, owner = 'member-a', { vaultRefreshToken } = {}) {
  const { createCredentialStore } = await import('./credentials/store.mjs');
  const { macCodec } = await import('./credentials/desktop-key.ts');
  const { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { serializeHostSession } = await import('./auth/device-identity.mjs');
  const { applyLoginCredentialsToVault, emptyAuthAccountVault } = await import('../../desktop/src/main/authAccountVaultCore.ts');
  const store = await createCredentialStore({ userDataDir: profile, codec: macCodec(codecKey) });
  const membership = { id: owner, passportId: `passport-${owner}`, kind: 'personal', role: 'owner', displayName: 'Fixture', email: null, orgId: null, orgName: null };
  const pair = { accessToken: 'old-access', refreshToken: `old-refresh-${owner}`, membership };
  const vaultPair = { ...pair, refreshToken: vaultRefreshToken ?? pair.refreshToken };
  const vault = emptyAuthAccountVault();
  applyLoginCredentialsToVault(vault, { pair: vaultPair, realm: 'global', passportId: membership.passportId, accountRefreshToken: vaultPair.refreshToken, memberships: [membership] });
  store.write(AUTH_SESSION_KEY, serializeHostSession('global', pair.refreshToken, 'device-old'));
  store.write(AUTH_ACCOUNT_VAULT_KEY, JSON.stringify({ ...vault, version: 1 }));
  return store;
}

async function seedCloudToLocalTransition(profile, owner = 'member-a') {
  const { createHostLocalMode } = await import('./auth/local-mode.ts');
  const { createOwnerBoundaryStop } = await import('./agent/owner-boundary.ts');
  const session = path.join(profile, 'app-session.json');
  const intent = path.join(profile, '.host-local-mode-transition.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud', preserved: 42 }));
  const lease = { profile: fs.realpathSync.native(profile), assertCurrent() {} };
  let active = { mode: 'cloud', owner, generation: 1, dbEpoch: 1 };
  const core = createHostLocalMode({
    profile, admission: () => lease, snapshot: () => ({ ...active }),
    boundary: createOwnerBoundaryStop({ beginStop() {} }),
    beginHostOwnerHandoff: async () => () => {},
    drain: async () => {}, closeRuntime: async () => { throw new Error('simulated interruption after intent write'); },
    prepare: async () => {}, verifyCloudOwner: async () => {}, retireCloudSession: async () => {},
    confirmNewLocalProfile: () => true,
    publish(target) { active = { ...target, generation: active.generation + 1, dbEpoch: active.dbEpoch + 1 }; },
    state: () => active,
  });
  await assert.rejects(core.enterLocal(() => {}), /simulated interruption/);
  assert.equal(fs.existsSync(intent), true);
  assert.equal(JSON.parse(fs.readFileSync(session, 'utf8')).activeMode, 'cloud');
  return { intent, session };
}

async function recoverCloudTransition(profile, codecKey, resolveAccountUser = async expectedOwner => ({ id: expectedOwner })) {
  const { createHostLocalMode, verifyPersistedCloudOwner } = await import('./auth/local-mode.ts');
  const { createOwnerBoundaryStop } = await import('./agent/owner-boundary.ts');
  const { createCredentialStore } = await import('./credentials/store.mjs');
  const { macCodec } = await import('./credentials/desktop-key.ts');
  const lease = { profile: fs.realpathSync.native(profile), assertCurrent() {} };
  let state = { mode: 'cloud', owner: 'member-a', generation: 1, dbEpoch: 1 };
  const core = createHostLocalMode({
    profile, admission: () => lease, snapshot: () => ({ ...state }),
    boundary: createOwnerBoundaryStop({ beginStop() {} }),
    beginHostOwnerHandoff: async () => () => {},
    drain: async () => {}, closeRuntime: async () => {}, prepare: async () => {},
    verifyCloudOwner: async (owner) => {
      await verifyPersistedCloudOwner(owner, {
        readStore: () => createCredentialStore({ userDataDir: profile, codec: macCodec(codecKey) }),
        resolveAccountUser,
      });
    },
    retireCloudSession: async () => {}, confirmNewLocalProfile: () => true,
    publish(target) { state = { ...target, generation: state.generation + 1, dbEpoch: state.dbEpoch + 1 }; },
    state: () => state,
  });
  return core.recover();
}

function ciphertextBytes(profile) {
  return ['cindy_auth_session_v1', 'cindy_auth_accounts_v1']
    .map(key => fs.readFileSync(path.join(profile, 'safe-storage', `${key}.enc`), 'utf8'));
}

function phoneTerminal(answers, lines) {
  const stdin = new PassThrough();
  const stdoutStream = new PassThrough();
  stdin.isTTY = stdoutStream.isTTY = true;
  stdoutStream.on('data', chunk => {
    lines.push(chunk.toString());
    if (/Select a method|Phone number|Verification URL|SMS code/.test(chunk.toString())) {
      const answer = answers.shift();
      queueMicrotask(() => stdin.write(answer === undefined ? '\x03' : answer + '\r'));
    }
  });
  return { stdin, stdoutStream };
}

test('phone CLI login saves a reusable session without browser authorization or echo', async t => {
  const { root, profile, observer } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { parseAuthSessionRecord } = await import('@cindy/auth-client');
  const lines = [];
  const result = await login({}, line => lines.push(line), ['--method=phone'],
    phoneTerminal(['13800138000', '012345'], lines));
  assert.equal(result.method, 'phone');
  assert.deepEqual(auth.hits, ['/api/auth/providers', '/api/auth/phone/request-code', '/api/auth/phone/verify-code']);
  assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
  assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY)).refreshToken, 'fixture-refresh-member-a');
  const { projectAdoptedSession } = await import('./credentials/session.mjs');
  assert.deepEqual(projectAdoptedSession({ read: key => records.get(key) }), { authenticated: true, realm: result.realm });
  const saved = new Map(records);
  auth.setMember('member-b');
  await assert.rejects(login({ readStatus: async () => ({ running: true, runtime: { owner: 'member-a' } }) },
    undefined, [], phoneTerminal(['13800138000', '012345'], lines)), /running another account/);
  assert.equal(auth.hits.at(-1), '/api/auth/logout');
  assert.deepEqual(records, saved);
  assert.doesNotMatch([...lines, ...diagnostics].join(''), /13800138000|012345|fixture-access|fixture-refresh/);
});

test('CLI login after local mode starts the account next time and a later logout starts signed out', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { hasLocalModeTransition } = await import('./auth/local-mode.ts');
  const { resolveHostStartupOwner } = await import('./auth/startup-owner.ts');
  const { projectAdoptedSession } = await import('./credentials/session.mjs');
  const signIn = () => login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  const session = path.join(profile, 'app-session.json');
  const intent = path.join(profile, '.host-local-mode-transition.json');
  const mode = () => JSON.parse(fs.readFileSync(session, 'utf8')).activeMode;
  fs.writeFileSync(session, '{"activeMode":"local"}');

  fs.writeFileSync(intent, '{}');
  assert.equal(hasLocalModeTransition(profile), true);
  await assert.rejects(signIn(), /has not finished/);
  assert.deepEqual([mode(), records.size], ['local', 0]);
  fs.unlinkSync(intent);

  await signIn();
  assert.equal(mode(), 'cloud');
  const restart = () => resolveHostStartupOwner({
    userDataDir: profile, localAdmission: { profile: fs.realpathSync.native(profile), assertCurrent() {} },
    readAdoptedSessionState: async () => projectAdoptedSession({ read: key => records.get(key) ?? null }),
    setAccountRealm() {}, resolveAccountUser: async () => ({ id: 'member-a' }), scanDesktops: async () => [],
    reconcileOwner: async () => ({ reconciled: true }),
  });
  assert.deepEqual([(await restart()).mode, (await restart()).ownerId], ['session', 'member-a']);
  records.clear();
  assert.equal((await restart()).mode, 'signed-out');

  fs.writeFileSync(session, '{"activeMode":');
  await signIn();
  assert.equal(fs.readFileSync(session, 'utf8'), '{"activeMode":');
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

async function hostLocalSwitch(profile, beforePrepared = async () => {}) {
  const { createHostLocalMode } = await import('./auth/local-mode.ts');
  const { createOwnerBoundaryStop } = await import('./agent/owner-boundary.ts');
  const { ownerDatabasePath } = await import('../../desktop/src/main/localDb/modelDefaultsProfile.ts');
  const { DatabaseSync } = await import('node:sqlite');
  let active = { mode: 'signed-out', owner: null, generation: 1, dbEpoch: 1 };
  const lease = { profile: fs.realpathSync.native(profile), assertCurrent() {} };
  const core = createHostLocalMode({
    profile: lease.profile, admission: () => lease, snapshot: () => active,
    boundary: createOwnerBoundaryStop({ beginStop() {} }),
    beginHostOwnerHandoff: async () => () => {},
    drain: async () => {}, closeRuntime: async () => {},
    prepare: async (target, physical) => {
      await beforePrepared();
      const file = ownerDatabasePath(physical, target.owner);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const db = new DatabaseSync(file);
      try { db.exec('CREATE TABLE history(value TEXT)'); } finally { db.close(); }
    },
    verifyCloudOwner() {}, retireCloudSession: async () => {}, confirmNewLocalProfile: () => true,
    publish(target) { active = { ...target, generation: active.generation + 1, dbEpoch: active.dbEpoch + 1 }; },
    state: () => active,
  });
  return { enter: () => core.enterLocal(() => {}), status: async () => ({ running: true, runtime: { owner: active.owner } }) };
}

for (const moment of ['before the sign-in is committed', 'while the sign-in is being committed', 'and is still switching to after the sign-in is committed', 'after the sign-in has finished']) {
  test(`CLI login keeps the local space a running Host switched to ${moment}`, async t => {
    const { root, profile } = await skillBoundaryProfile(t);
    const auth = await fakeLoginAuth({ social: [], phone: true });
    t.after(auth.close);
    const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
    const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
    const { AUTH_ACCOUNT_VAULT_LOCK_FILE } = await import('../../desktop/src/main/authRefreshCommit.ts');
    const { withCrossProcessLock } = await import('../../desktop/src/main/device-link/crossProcessLock.ts');
    const stillSwitching = moment === 'and is still switching to after the sign-in is committed';
    const preparing = Promise.withResolvers();
    const signedIn = Promise.withResolvers();
    const host = await hostLocalSwitch(profile, async () => {
      preparing.resolve();
      if (stillSwitching) await signedIn.promise;
    });
    let reads = 0;
    let switched = Promise.resolve();
    let held = Promise.resolve();
    const readStatus = async () => {
      const reply = await host.status();
      if (++reads !== 2) return reply;
      if (moment === 'before the sign-in is committed') await host.enter();
      if (moment === 'while the sign-in is being committed' || stillSwitching) {
        const locked = Promise.withResolvers();
        held = withCrossProcessLock(path.join(profile, AUTH_ACCOUNT_VAULT_LOCK_FILE), { label: 'test-hold', waitMs: 1000 }, async () => {
          locked.resolve();
          await new Promise(resolve => setImmediate(resolve));
          switched = host.enter();
          await (stillSwitching ? preparing.promise : switched);
          assert.equal(records.has(AUTH_SESSION_KEY), false);
        });
        await locked.promise;
      }
      return reply;
    };
    await login({ readStatus }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
    signedIn.resolve();
    await held;
    await switched;
    if (moment === 'after the sign-in has finished') await host.enter();
    assert.equal(records.has(AUTH_SESSION_KEY), true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(profile, 'app-session.json'), 'utf8')).activeMode, 'local');
    assert.equal(diagnostics.some(line => /stays in the local space/.test(line)), moment !== 'after the sign-in has finished');
  });
}

test('CLI login still leaves the local space when a running Host without an account started there', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const session = path.join(profile, 'app-session.json');
  fs.writeFileSync(session, '{"activeMode":"local"}');
  await login({ readStatus: async () => ({ running: true, runtime: { owner: null } }) },
    undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(JSON.parse(fs.readFileSync(session, 'utf8')).activeMode, 'cloud');
  assert.equal(diagnostics.some(line => /stays in the local space/.test(line)), false);
});

test('CLI login keeps a running Host that switched to the local space and back to the account during sign-in', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const session = path.join(profile, 'app-session.json');
  const intent = path.join(profile, '.host-local-mode-transition.json');
  let reads = 0;
  await login({ readStatus: async () => {
    if (++reads === 2) {
      fs.writeFileSync(intent, '{}');
      fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', hostMark: 'local' }));
      fs.unlinkSync(intent);
      fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud', hostMark: 'back-to-account' }));
    }
    return { running: true, runtime: { owner: null } };
  } }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(records.has(AUTH_SESSION_KEY), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(session, 'utf8')), { activeMode: 'cloud', hostMark: 'back-to-account' });
  assert.doesNotMatch(diagnostics.join('\n'), /stays in the local space|startup mode could not be updated/);
});

test('CLI login keeps a running Host write made while the startup mode is being written', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const session = path.join(profile, 'app-session.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local' }));
  const originalOpen = fs.openSync;
  let injected = false;
  fs.openSync = function (file, ...args) {
    const fd = originalOpen.call(fs, file, ...args);
    if (!injected && /app-session\.json\..*\.tmp$/.test(String(file))) {
      injected = true;
      fs.openSync = originalOpen;
      fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', hostMark: 'during-write' }));
    }
    return fd;
  };
  t.after(() => { fs.openSync = originalOpen; });
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(injected, true);
  assert.equal(records.has(AUTH_SESSION_KEY), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(session, 'utf8')), { activeMode: 'local', hostMark: 'during-write' });
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

test('CLI login keeps a local transition that starts while the startup mode is being written', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const session = path.join(profile, 'app-session.json');
  const intent = path.join(profile, '.host-local-mode-transition.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local' }));
  const originalOpen = fs.openSync;
  let injected = false;
  fs.openSync = function (file, ...args) {
    const fd = originalOpen.call(fs, file, ...args);
    if (!injected && /app-session\.json\..*\.tmp$/.test(String(file))) {
      injected = true;
      fs.openSync = originalOpen;
      fs.writeFileSync(intent, '{}');
    }
    return fd;
  };
  t.after(() => { fs.openSync = originalOpen; });
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(injected, true);
  assert.equal(records.has(AUTH_SESSION_KEY), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(session, 'utf8')), { activeMode: 'local' });
  assert.equal(fs.existsSync(intent), true);
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

for (const initialMode of ['cloud', 'signed-out']) {
  test(`CLI login keeps the saved session when the post-commit local-mode probe fails with EIO (${initialMode})`, async t => {
    const { root, profile } = await skillBoundaryProfile(t);
    const auth = await fakeLoginAuth({ social: [], phone: true });
    t.after(auth.close);
    const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
    const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
    const session = path.join(profile, 'app-session.json');
    const intent = path.join(profile, '.host-local-mode-transition.json');
    if (initialMode === 'cloud') fs.writeFileSync(session, JSON.stringify({ activeMode: 'cloud' }));
    let committed = false;
    const store = {
      read: key => records.get(key) ?? null,
      write: (key, value) => {
        if (key === AUTH_SESSION_KEY) committed = true;
        records.set(key, value);
      },
      remove: key => records.delete(key),
    };
    const originalLstat = fs.lstatSync;
    const faultPath = initialMode === 'cloud' ? intent : session;
    fs.lstatSync = function (file, ...args) {
      if (committed && path.resolve(String(file)) === path.resolve(faultPath)) {
        throw Object.assign(new Error(`fixture EIO reading ${path.basename(faultPath)}`), { code: 'EIO' });
      }
      return originalLstat.call(fs, file, ...args);
    };
    t.after(() => { fs.lstatSync = originalLstat; });
    const lines = [];
    const result = await login({ store }, line => lines.push(line), ['--method=phone'],
      phoneTerminal(['13800138000', '012345'], []));
    assert.equal(result.authenticated, true);
    assert.equal(records.has(AUTH_SESSION_KEY), true);
    assert.equal(auth.hits.includes('/api/auth/logout'), false);
    assert.equal(lines.some(line => line.startsWith('Signed in (')), true);
    assert.match(diagnostics.join('\n'), /could not check whether Cindy Host switched to the local space/);
  });
}

test('CLI login keeps the saved session when checking Host status for device registration fails with EIO', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const endpointFile = path.join(root, 'endpoints', 'endpoint.global.json');
  fs.writeFileSync(endpointFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(endpointFile, 'utf8')), deviceLinkApiBaseUrl: 'https://127.0.0.1:1' }));
  let committed = false;
  const store = {
    read: key => records.get(key) ?? null,
    write: (key, value) => {
      if (key === AUTH_SESSION_KEY) committed = true;
      records.set(key, value);
    },
    remove: key => records.delete(key),
  };
  const hostEndpoint = path.join(profile, 'host-endpoint.json');
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function (file, ...args) {
    if (committed && path.resolve(String(file)) === path.resolve(hostEndpoint)) {
      throw Object.assign(new Error('fixture EIO reading Host endpoint'), { code: 'EIO' });
    }
    return originalReadFileSync.call(fs, file, ...args);
  };
  t.after(() => { fs.readFileSync = originalReadFileSync; });
  const lines = [];
  const result = await login({ store }, line => lines.push(line), ['--method=phone'],
    phoneTerminal(['13800138000', '012345'], []));
  assert.equal(result.authenticated, true);
  assert.equal(records.has(AUTH_SESSION_KEY), true);
  assert.equal(lines.some(line => line.startsWith('Signed in (')), true);
  assert.match(diagnostics.join('\n'), /could not register with remote connections/);
});

async function unreadableRepairFixture(t, { owner = 'member-a', boundary = 'stable', credentials = 'decrypt' } = {}) {
  const { root, profile, commitOwner, boundary: boundaryApi, observer } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { createCredentialStore } = await import('./credentials/store.mjs');
  const { macCodec } = await import('./credentials/desktop-key.ts');
  const oldKey = Buffer.alloc(16, 0x5a);
  const newKey = Buffer.alloc(16, 0x6b);
  await seedCloudCredentials(profile, credentials === 'decrypt' ? oldKey : newKey, owner);
  const files = await seedCloudToLocalTransition(profile, owner);
  const removeEntry = key => {
    for (const suffix of ['.enc', '.enc.bak', '.bak']) {
      fs.rmSync(path.join(profile, 'safe-storage', `${key}${suffix}`), { force: true });
    }
  };
  if (credentials === 'files') { removeEntry(AUTH_SESSION_KEY); removeEntry(AUTH_ACCOUNT_VAULT_KEY); }
  else if (credentials === 'session') removeEntry(AUTH_SESSION_KEY);
  else if (credentials === 'vault') removeEntry(AUTH_ACCOUNT_VAULT_KEY);
  if (boundary === 'stable') await commitOwner(owner);
  else if (boundary === 'other') await commitOwner('member-b');
  else if (boundary === 'pending') {
    fs.writeFileSync(boundaryApi.__testing.filePath(), JSON.stringify({
      version: 1, transitionId: 'fixture-transition', updatedAt: 1,
      phase: 'pending', previousOwnerId: 'member-b', nextOwnerId: owner,
    }));
  }
  const store = await createCredentialStore({ userDataDir: profile, codec: macCodec(newKey) });
  if (credentials === 'decrypt') assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'decrypt-failed');
  if (credentials === 'files') {
    assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'absent');
    assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'absent');
  }
  if (credentials === 'session') {
    assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'absent');
    assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'ok');
  }
  if (credentials === 'vault') {
    assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'ok');
    assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'absent');
  }
  const signIn = (deps = {}) => login({ store, ...deps }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  return { auth, diagnostics, files, oldKey, newKey, profile, store, signIn, boundaryApi, observer };
}

test('CLI login repairs unreadable credentials for the same account and a restart returns to that account', async t => {
  const { auth, diagnostics, files, newKey, profile, signIn } = await unreadableRepairFixture(t);
  const { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { parseAuthSessionRecord } = await import('@cindy/auth-client');
  const beforeIntent = fs.readFileSync(files.intent, 'utf8');
  const beforeSession = fs.readFileSync(files.session, 'utf8');
  const result = await signIn();
  assert.equal(result.authenticated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), false);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), beforeIntent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), beforeSession);
  assert.match(diagnostics.join('\n'), /Saved account credentials were repaired\. Restart Cindy Host to return to this account/);
  const store = await (await import('./credentials/store.mjs')).createCredentialStore({ userDataDir: profile, codec: (await import('./credentials/desktop-key.ts')).macCodec(newKey) });
  assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'ok');
  assert.equal(parseAuthSessionRecord(store.read(AUTH_SESSION_KEY))?.refreshToken, 'fixture-refresh-member-a');
  const recovered = await recoverCloudTransition(profile, newKey);
  assert.equal(recovered.mode, 'cloud');
  assert.equal(recovered.owner, 'member-a');
  assert.equal(fs.existsSync(files.intent), false);
  assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
});

test('CLI login refuses a different account while a pending local switch has unreadable credentials', async t => {
  const { auth, files, profile, signIn } = await unreadableRepairFixture(t);
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { createCredentialStore } = await import('./credentials/store.mjs');
  const { macCodec } = await import('./credentials/desktop-key.ts');
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8'), ciphertexts: ciphertextBytes(profile) };
  auth.setMember('member-b');
  await assert.rejects(signIn(), /has not finished/);
  assert.equal(auth.hits.includes('/api/auth/logout'), true);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.deepEqual(ciphertextBytes(profile), before.ciphertexts);
  const store = await createCredentialStore({ userDataDir: profile, codec: macCodec(Buffer.alloc(16, 0x6b)) });
  assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'decrypt-failed');
});

test('CLI login still refuses a pending local switch when credentials are readable', async t => {
  const { root, profile, commitOwner } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const newKey = Buffer.alloc(16, 0x6b);
  const store = await seedCloudCredentials(profile, newKey, 'member-a');
  const files = await seedCloudToLocalTransition(profile, 'member-a');
  await commitOwner('member-a');
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { parseAuthSessionRecord } = await import('@cindy/auth-client');
  const { readAuthAccountVaultFromStore } = await import('../../desktop/src/main/authAccountVaultCore.ts');
  const session = parseAuthSessionRecord(store.read(AUTH_SESSION_KEY));
  const vault = readAuthAccountVaultFromStore(store);
  const active = vault.resources[vault.activeAccountKey];
  assert.equal(active.realm, session.realm);
  assert.equal(active.refreshToken, session.refreshToken);
  assert.equal(active.metadata.membershipId, 'member-a');
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8'), ciphertexts: ciphertextBytes(profile) };
  await assert.rejects(login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], [])), /has not finished/);
  assert.equal(auth.hits.includes('/api/auth/logout'), true);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.deepEqual(ciphertextBytes(profile), before.ciphertexts);
  assert.doesNotMatch(diagnostics.join('\n'), /credentials were repaired/);
});

test('CLI login repairs a pending local switch when readable credentials belong to another account', async t => {
  const { root, profile, commitOwner } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const newKey = Buffer.alloc(16, 0x6b);
  const files = await seedCloudToLocalTransition(profile, 'member-a');
  const store = await seedCloudCredentials(profile, newKey, 'member-b');
  await commitOwner('member-a');
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8'), ciphertexts: ciphertextBytes(profile) };
  await assert.rejects(recoverCloudTransition(profile, newKey, async () => { throw new Error('fixture offline'); }), /Signed-in account changed/);
  const result = await login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(result.authenticated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), false);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.match(diagnostics.join('\n'), /Saved account credentials were repaired/);
  const recovered = await recoverCloudTransition(profile, newKey, async () => { throw new Error('fixture offline'); });
  assert.equal(recovered.mode, 'cloud');
  assert.equal(recovered.owner, 'member-a');
  assert.equal(fs.existsSync(files.intent), false);
  assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
});

test('CLI login repairs a pending local switch when session and vault cannot prove the owner', async t => {
  const { root, profile, commitOwner } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const newKey = Buffer.alloc(16, 0x6b);
  const files = await seedCloudToLocalTransition(profile, 'member-a');
  const store = await seedCloudCredentials(profile, newKey, 'member-a', { vaultRefreshToken: 'different-refresh-a' });
  await commitOwner('member-a');
  const resolveAccountUser = async () => null;
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8'), ciphertexts: ciphertextBytes(profile) };
  await assert.rejects(recoverCloudTransition(profile, newKey, resolveAccountUser), /Signed-in account changed/);
  const result = await login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(result.authenticated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), false);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.match(diagnostics.join('\n'), /Saved account credentials were repaired/);
  const recovered = await recoverCloudTransition(profile, newKey, resolveAccountUser);
  assert.equal(recovered.mode, 'cloud');
  assert.equal(recovered.owner, 'member-a');
  assert.equal(fs.existsSync(files.intent), false);
  assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
});

test('CLI login repairs logged-out credentials during a pending local switch', async t => {
  const { root, profile, commitOwner } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const newKey = Buffer.alloc(16, 0x6b);
  const files = await seedCloudToLocalTransition(profile, 'member-a');
  const store = await seedCloudCredentials(profile, newKey, 'member-a');
  const { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, AUTH_ACCOUNT_VAULT_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const activeAccountKey = JSON.parse(store.read(AUTH_ACCOUNT_VAULT_KEY)).activeAccountKey;
  assert.equal(typeof activeAccountKey, 'string');
  store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, JSON.stringify({ version: 1, accountKeys: [activeAccountKey] }));
  await commitOwner('member-a');
  const resolveAccountUser = async () => { throw new Error('fixture offline'); };
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8') };
  await assert.rejects(recoverCloudTransition(profile, newKey, resolveAccountUser), /Signed-in account changed/);
  const result = await login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(result.authenticated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), false);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.match(diagnostics.join('\n'), /Saved account credentials were repaired\. Restart Cindy Host to return to this account/);
  const recovered = await recoverCloudTransition(profile, newKey, resolveAccountUser);
  assert.equal(recovered.mode, 'cloud');
  assert.equal(recovered.owner, 'member-a');
  assert.equal(fs.existsSync(files.intent), false);
  assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
});

test('CLI login repairs corrupt logout tombstones during a pending local switch', async t => {
  const { root, profile, commitOwner } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const newKey = Buffer.alloc(16, 0x6b);
  const files = await seedCloudToLocalTransition(profile, 'member-a');
  const store = await seedCloudCredentials(profile, newKey, 'member-a');
  const { AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  store.write(AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY, JSON.stringify({ version: 1, accountKeys: [] }));
  fs.writeFileSync(path.join(profile, 'safe-storage', `${AUTH_ACCOUNT_LOGOUT_TOMBSTONES_KEY}.enc`), 'not-decryptable-tombstone-fixture');
  await commitOwner('member-a');
  const before = { intent: fs.readFileSync(files.intent, 'utf8'), session: fs.readFileSync(files.session, 'utf8') };
  const result = await login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(result.authenticated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), false);
  assert.equal(fs.readFileSync(files.intent, 'utf8'), before.intent);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.match(diagnostics.join('\n'), /Saved account credentials were repaired/);
  const recovered = await recoverCloudTransition(profile, newKey, async () => null);
  assert.equal(recovered.mode, 'cloud');
  assert.equal(recovered.owner, 'member-a');
  assert.equal(fs.existsSync(files.intent), false);
  assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
});

for (const boundaryState of ['missing', 'other', 'pending']) {
  test(`CLI login repairs unreadable credentials and joins the owner when the ghost projection boundary is ${boundaryState}`, async t => {
    const { auth, diagnostics, files, newKey, profile, signIn, observer } = await unreadableRepairFixture(t, { boundary: boundaryState });
    const beforeIntent = fs.readFileSync(files.intent, 'utf8');
    const beforeSession = fs.readFileSync(files.session, 'utf8');
    const result = await signIn();
    assert.equal(result.authenticated, true);
    assert.equal(auth.hits.includes('/api/auth/logout'), false);
    assert.equal(fs.readFileSync(files.intent, 'utf8'), beforeIntent);
    assert.equal(fs.readFileSync(files.session, 'utf8'), beforeSession);
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
    assert.match(diagnostics.join('\n'), /Saved account credentials were repaired\. Restart Cindy Host to return to this account/);
    const recovered = await recoverCloudTransition(profile, newKey);
    assert.equal(recovered.mode, 'cloud');
    assert.equal(recovered.owner, 'member-a');
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
    assert.equal(fs.existsSync(files.intent), false);
    assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
  });
}

for (const absent of ['files', 'session', 'vault']) {
  test(`CLI login repairs a pending local switch when credentials are absent (${absent})`, async t => {
    const { auth, diagnostics, files, newKey, profile, signIn } = await unreadableRepairFixture(t, { credentials: absent });
    const beforeIntent = fs.readFileSync(files.intent, 'utf8');
    const beforeSession = fs.readFileSync(files.session, 'utf8');
    const result = await signIn();
    assert.equal(result.authenticated, true);
    assert.equal(auth.hits.includes('/api/auth/logout'), false);
    assert.equal(fs.readFileSync(files.intent, 'utf8'), beforeIntent);
    assert.equal(fs.readFileSync(files.session, 'utf8'), beforeSession);
    assert.match(diagnostics.join('\n'), /Saved account credentials were repaired\. Restart Cindy Host to return to this account/);
    const recovered = await recoverCloudTransition(profile, newKey);
    assert.equal(recovered.mode, 'cloud');
    assert.equal(recovered.owner, 'member-a');
    assert.equal(fs.existsSync(files.intent), false);
    assert.equal(JSON.parse(fs.readFileSync(files.session, 'utf8')).activeMode, 'cloud');
  });
}

test('CLI login rechecks the pending local switch inside the vault lock and refuses if it changed', async t => {
  const { auth, files, profile, store, signIn } = await unreadableRepairFixture(t);
  const before = { session: fs.readFileSync(files.session, 'utf8'), ciphertexts: ciphertextBytes(profile) };
  let mutated = false;
  const changingStore = {
    read: key => store.read(key), write: (...args) => store.write(...args), remove: (...args) => store.remove(...args),
    readDetailed: key => store.readDetailed(key),
    probe: () => {
      const result = store.probe();
      if (!mutated) {
        mutated = true;
        const intent = JSON.parse(fs.readFileSync(files.intent, 'utf8'));
        intent.from = { mode: 'cloud', owner: 'member-b' };
        fs.writeFileSync(files.intent, JSON.stringify(intent));
      }
      return result;
    },
  };
  await assert.rejects(signIn({ store: changingStore }), /has not finished/);
  assert.equal(mutated, true);
  assert.equal(auth.hits.includes('/api/auth/logout'), true);
  assert.equal(fs.readFileSync(files.session, 'utf8'), before.session);
  assert.deepEqual(ciphertextBytes(profile), before.ciphertexts);
});

function replaceFileAtomically(file, content) {
  const temporary = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
  fs.writeFileSync(temporary, content);
  fs.renameSync(temporary, file);
}

function watchStartupSessionRead(session, { onRead, onClose } = {}) {
  const originalReadFileSync = fs.readFileSync;
  const originalOpenSync = fs.openSync;
  const originalReadSync = fs.readSync;
  const originalCloseSync = fs.closeSync;
  const tracked = new Set();
  const isSession = file => path.resolve(String(file)) === path.resolve(session);
  fs.readFileSync = function (file, ...args) {
    const result = originalReadFileSync.call(fs, file, ...args);
    if (isSession(file)) onRead?.(result, 'readFileSync');
    return result;
  };
  fs.openSync = function (file, ...args) {
    const fd = originalOpenSync.call(fs, file, ...args);
    if (isSession(file)) tracked.add(fd);
    return fd;
  };
  fs.readSync = function (fd, ...args) {
    const result = originalReadSync.call(fs, fd, ...args);
    if (tracked.has(fd)) onRead?.(result, 'readSync');
    return result;
  };
  fs.closeSync = function (fd) {
    const wasTracked = tracked.delete(fd);
    originalCloseSync.call(fs, fd);
    if (wasTracked) onClose?.();
  };
  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    fs.readFileSync = originalReadFileSync;
    fs.openSync = originalOpenSync;
    fs.readSync = originalReadSync;
    fs.closeSync = originalCloseSync;
  };
  return { restore };
}

test('CLI login keeps a signed-out Host logout made while the startup mode is read', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const session = path.join(profile, 'app-session.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', hostMark: 'before-logout' }));
  let replaced = false;
  const replace = () => {
    if (replaced) return;
    replaced = true;
    replaceFileAtomically(session, JSON.stringify({ activeMode: 'signed-out', hostMark: 'logged-out' }));
  };
  const watcher = watchStartupSessionRead(session, { onRead: (_result, via) => { if (via === 'readFileSync') replace(); }, onClose: replace });
  t.after(watcher.restore);
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  watcher.restore();
  assert.equal(replaced, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(session, 'utf8')), { activeMode: 'signed-out', hostMark: 'logged-out' });
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

test('CLI login keeps a same-content new startup mode file made while it is read', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const session = path.join(profile, 'app-session.json');
  const content = JSON.stringify({ activeMode: 'local' });
  fs.writeFileSync(session, content);
  const beforeIno = fs.lstatSync(session, { bigint: true }).ino;
  let replaced = false;
  const replace = () => {
    if (replaced) return;
    replaced = true;
    replaceFileAtomically(session, content);
  };
  const watcher = watchStartupSessionRead(session, { onRead: (_result, via) => { if (via === 'readFileSync') replace(); }, onClose: replace });
  t.after(watcher.restore);
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  watcher.restore();
  assert.equal(replaced, true);
  assert.equal(fs.readFileSync(session, 'utf8'), content);
  assert.notEqual(fs.lstatSync(session, { bigint: true }).ino, beforeIno);
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

test('CLI login treats a startup mode file that keeps changing during the read as changed', { timeout: 10_000 }, async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const session = path.join(profile, 'app-session.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', hostMark: 'initial' }));
  let changes = 0;
  const change = () => {
    changes += 1;
    fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', hostMark: `churn-${changes}`, pad: 'x'.repeat(changes) }));
  };
  const watcher = watchStartupSessionRead(session, { onRead: change });
  t.after(watcher.restore);
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  watcher.restore();
  assert.equal(changes, 3, `expected retries to stop at the read limit, got ${changes} reads`);
  assert.equal(JSON.parse(fs.readFileSync(session, 'utf8')).activeMode, 'local');
  assert.match(diagnostics.join('\n'), /startup mode could not be updated/);
});

test('CLI login leaves a missing startup mode file absent', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const session = path.join(profile, 'app-session.json');
  assert.equal(fs.existsSync(session), false);
  await login({}, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(fs.existsSync(session), false);
  assert.doesNotMatch(diagnostics.join('\n'), /startup mode could not be updated|stays in the local space/);
});

test('CLI login recovers unreadable credentials and changes a local startup mode to cloud', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: [], phone: true });
  t.after(auth.close);
  const { login, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const { AUTH_ACCOUNT_VAULT_KEY, AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { emptyAuthAccountVault, writeAuthAccountVaultToStore, writePassportSessionToVaultCore } = await import('../../desktop/src/main/authAccountVaultCore.ts');
  const { writeResourceSessionToVault } = await import('../../desktop/src/main/authRefreshCommit.ts');
  const { serializeHostSession } = await import('./auth/device-identity.mjs');
  const { macCodec } = await import('./credentials/desktop-key.ts');
  const { createCredentialStore } = await import('./credentials/store.mjs');
  const { parseAuthSessionRecord } = await import('@cindy/auth-client');
  const oldKey = Buffer.alloc(16, 0x5a);
  const newKey = Buffer.alloc(16, 0x6b);
  const seedStore = await createCredentialStore({ userDataDir: profile, codec: macCodec(oldKey) });
  const vault = emptyAuthAccountVault();
  const oldMembership = { id: 'member-old', passportId: 'passport-member-old', kind: 'personal', role: 'owner', displayName: 'Old', email: null, orgId: null, orgName: null, orgLogoUrl: null, realm: 'global' };
  writeResourceSessionToVault(vault, { accessToken: 'old-access', refreshToken: 'old-refresh', membership: oldMembership }, 'global', oldMembership.passportId, { markActive: true, lastUsedAt: 100 });
  writePassportSessionToVaultCore(vault, { realm: 'global', passportId: oldMembership.passportId, accountRefreshToken: 'old-account-refresh', memberships: [oldMembership] });
  writeAuthAccountVaultToStore(seedStore, vault);
  seedStore.write(AUTH_SESSION_KEY, serializeHostSession('global', 'old-refresh', 'device-old'));
  const session = path.join(profile, 'app-session.json');
  fs.writeFileSync(session, JSON.stringify({ activeMode: 'local', preserved: 42 }));
  const safeStorageDir = path.join(profile, 'safe-storage');
  const staleSessionBackup = path.join(safeStorageDir, `${AUTH_SESSION_KEY}.enc.unreadable-20000101T000000Z-stale.bak`);
  const staleVaultBackup = path.join(safeStorageDir, `${AUTH_ACCOUNT_VAULT_KEY}.enc.unreadable-20000101T000000Z-stale.bak`);
  fs.writeFileSync(staleSessionBackup, 'stale-session-backup', { mode: 0o600 });
  fs.writeFileSync(staleVaultBackup, 'stale-vault-backup', { mode: 0o600 });
  const store = await createCredentialStore({ userDataDir: profile, codec: macCodec(newKey) });
  assert.equal(store.readDetailed(AUTH_SESSION_KEY).status, 'decrypt-failed');
  assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'decrypt-failed');
  await login({ store }, undefined, ['--method=phone'], phoneTerminal(['13800138000', '012345'], []));
  assert.equal(parseAuthSessionRecord(store.read(AUTH_SESSION_KEY))?.refreshToken, 'fixture-refresh-member-a');
  assert.equal(store.readDetailed(AUTH_ACCOUNT_VAULT_KEY).status, 'ok');
  assert.deepEqual(JSON.parse(fs.readFileSync(session, 'utf8')), { activeMode: 'cloud', preserved: 42 });
  const backups = key => fs.existsSync(safeStorageDir)
    ? fs.readdirSync(safeStorageDir).filter(name => name.startsWith(`${key}.enc.unreadable-`) && name.endsWith('.bak')) : [];
  assert.equal(backups(AUTH_SESSION_KEY).length, 1);
  assert.equal(backups(AUTH_ACCOUNT_VAULT_KEY).length, 1);
  assert.equal(fs.existsSync(staleSessionBackup), false);
  assert.equal(fs.existsSync(staleVaultBackup), false);
  const sessionBackup = path.join(safeStorageDir, backups(AUTH_SESSION_KEY)[0]);
  assert.equal(parseAuthSessionRecord(macCodec(oldKey).decrypt(fs.readFileSync(sessionBackup, 'utf8')))?.refreshToken, 'old-refresh');
  assert.doesNotMatch(diagnostics.join('\n'), /startup mode could not be updated|stays in the local space/);
});

test('browser CLI login finishes with the address pasted from another device and never echoes it', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  t.after(auth.close);
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, auth.port);
  const lines = [];
  const pasteTerminal = () => {
    const stdin = new PassThrough();
    const stdoutStream = new PassThrough();
    stdin.isTTY = stdoutStream.isTTY = true;
    let answers = [];
    stdoutStream.on('data', chunk => {
      lines.push(chunk.toString());
      if (/Browser address/.test(chunk.toString())) queueMicrotask(() => stdin.write(answers.shift() ?? '\x03'));
    });
    return { stdin, stdoutStream, answer: (...next) => { answers = next; } };
  };

  const pasted = pasteTerminal();
  const result = await login({}, line => lines.push(line), ['--method=google'], { ...pasted, browser: line => {
    const own = loginCallback(line);
    if (own) pasted.answer('\r', loginCallback(line, { state: 'other-state' }) + '\r', own + '\r');
  } });
  assert.equal(result.method, 'google');
  assert.ok(records.size > 0);
  assert.match(lines.join('\n'), /within 60 seconds[\s\S]*Never send it to anyone/);
  assert.equal(diagnostics.filter(line => /does not belong to this sign-in/.test(line)).length, 1);
  assert.doesNotMatch([...lines, ...diagnostics].join(''), /fixture-code|other-state/);

  const saved = new Map(records);
  await assert.rejects(login({}, line => lines.push(line), ['--method=google'], { ...pasteTerminal(), browser: () => {} }), /Sign-in cancelled/);
  assert.deepEqual(records, saved);
});

test('browser CLI login without a terminal explains how to reach this computer', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  t.after(auth.close);
  const { login } = await loginEnvironment(t, root, profile, auth.port);
  const lines = [];
  const plain = { stdin: new PassThrough(), stdoutStream: new PassThrough() };
  await login({}, line => lines.push(line), ['--method=google'], plain);
  assert.match(lines.join('\n'), /ssh -L (\d+):127\.0\.0\.1:\1 /);
  assert.doesNotMatch(lines.join('\n'), /paste it here/);
});

test('phone CLI gates SMS on a valid challenge and handles cancellation and service errors', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  t.after(auth.close);
  const { login, records } = await loginEnvironment(t, root, profile, auth.port);
  const lines = [];
  const calls = [];
  const client = {
    getProviders: async () => ({ social: ['apple', 'google'], phone: true, captcha: { requiredFor: ['phone_request_code'] } }),
    requestCode: async (...args) => calls.push(args),
    verifyCode: async () => { throw Object.assign(new Error('private 012345'), { code: 'INVALID_CODE' }); },
  };
  const run = answers => login({ createAuthClient: () => client }, line => lines.push(line), [], phoneTerminal(answers, lines));
  const url = 'https://127.0.0.1:' + auth.port + '/captcha/turnstile';
  await assert.rejects(run(['3', '13800138000']), /cancelled/i);
  await assert.rejects(run(['3', '13800138000', 'https://wrong.invalid/captcha/turnstile#cindy-captcha=ok.secret']), /challenge/i);
  assert.equal(calls.length, 0);
  await assert.rejects(run(['3', '13800138000', url + '#cindy-captcha=ok.secret%2Bvalue', '012345']), /INVALID_CODE/);
  assert.deepEqual(calls, [['phone', '13800138000', { captchaToken: 'secret+value' }]]);
  client.getProviders = async () => ({ social: ['apple', 'google'], phone: true });
  client.requestCode = async (_kind, _phone, options) => {
    if (!options.captchaToken) throw Object.assign(new Error(), { code: 'CAPTCHA_REQUIRED' });
    calls.push(options);
  };
  await assert.rejects(run(['3', '13800138000', url + '#cindy-captcha=ok.secret', '012345']), /INVALID_CODE/);
  assert.deepEqual(calls[1], { captchaToken: 'secret' });
  assert.ok(lines.join('').includes(url));
  assert.doesNotMatch(lines.join(''), /secret|012345|13800138000/);
  assert.equal(records.size, 0);
  await assert.rejects(login({}, undefined, ['--method=phone']), /unsupported login method/);
});

test('phone CLI challenge link binds the Turnstile action to phone_request_code', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  t.after(auth.close);
  const { login } = await loginEnvironment(t, root, profile, auth.port);
  const lines = [];
  const client = {
    getProviders: async () => ({ social: [], phone: true, captcha: { requiredFor: ['phone_request_code'] } }),
    requestCode: async () => {},
    verifyCode: async () => { throw Object.assign(new Error('fixture'), { code: 'INVALID_CODE' }); },
  };
  const result = `https://127.0.0.1:${auth.port}/captcha/turnstile?action=phone_request_code#cindy-captcha=ok.fixture`;
  await assert.rejects(login({ createAuthClient: () => client }, line => lines.push(line), ['--method=phone'],
    phoneTerminal(['13800138000', result, '012345'], [])), /INVALID_CODE/);
  const link = lines.join('\n').match(/https:\/\/127\.0\.0\.1:\d+\/captcha\/turnstile[^\s]*/)?.[0];
  assert.ok(link, 'the challenge link is printed');
  assert.equal(new URL(link).searchParams.get('action'), 'phone_request_code');
});

test('personal CLI login chooses in a TTY and gives a method code outside one', async (t) => {
  const { root, profile } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth({ social: ['apple', 'google'] });
  t.after(auth.close);
  const { login, records } = await loginEnvironment(t, root, profile, auth.port);
  const { reportLoginCommandFailure } = await import('./login-cli.mjs');

  const lines = [];
  const pipedInput = new PassThrough();
  const pipedOutput = new PassThrough();
  pipedInput.isTTY = false;
  pipedOutput.isTTY = false;
  const refusal = await login({}, line => lines.push(line), [], {
    stdin: pipedInput, stdoutStream: pipedOutput,
  }).then(() => null, error => error);
  assert.equal(refusal?.code, 'LOGIN_METHOD_REQUIRED');
  assert.equal(refusal?.exitCode, 2);
  assert.match(lines.join('\n'), /Continue with Apple.*--method=apple/);
  assert.match(lines.join('\n'), /Continue with Google.*--method=google/);
  assert.match(lines.join('\n'), /Complete verification in your browser/);
  const failures = [];
  assert.equal(reportLoginCommandFailure(refusal, line => failures.push(line)), 2);
  assert.match(failures[0], /\[LOGIN_METHOD_REQUIRED\].*--method=<id>/);
  assert.deepEqual(auth.hits.splice(0), ['/api/auth/providers']);
  assert.equal(records.size, 0);

  const ttyInput = new PassThrough();
  const ttyOutput = new PassThrough();
  ttyInput.isTTY = true;
  ttyOutput.isTTY = true;
  let question = '';
  let answered = false;
  ttyOutput.on('data', chunk => {
    question += chunk.toString();
    if (!answered && question.includes('Select a method [1-2]:')) {
      answered = true;
      ttyInput.write('2\n');
    }
  });
  const chosen = await login({}, line => lines.push(line), [], {
    stdin: ttyInput, stdoutStream: ttyOutput,
  });
  assert.equal(chosen.method, 'google');
  assert.match(question, /Select a method \[1-2\]:/);
  assert.ok(records.size > 0, 'only the selected login saves a session');

  const explicit = await login({}, undefined, ['--method=apple'], {
    stdin: pipedInput, stdoutStream: pipedOutput,
  });
  assert.equal(explicit.method, 'apple', 'existing non-interactive --method scripts still work');
});

test('enterprise login uses the discovered realm once and respects an explicit region', async t => {
  const { root, profile } = await skillBoundaryProfile(t);
  const cn = await fakeLoginAuth({ region: 'cn', discoveryStatus: 200 });
  t.after(cn.close);
  const global = await fakeLoginAuth({ discoveryStatus: 503 });
  t.after(global.close);
  cn.setKind('org');
  global.setKind('org');
  const { login, records, diagnostics } = await loginEnvironment(t, root, profile, { cn: cn.port, global: global.port });
  const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
  const { parseAuthSessionRecord } = await import('@cindy/auth-client');
  const org = '--org=fixture-org';
  const discover = '/api/auth/sso/discovery';
  const signIn = [discover, '/api/auth/token'];
  const profileLine = `Profile: ${profile}`;

  await t.test('warns when the other region is unavailable and stays quiet on a confirmed miss', async () => {
    const selected = await login({}, undefined, [org]);
    assert.equal(selected.realm, 'cn');
    assert.equal(selected.method, 'sso-cn');
    assert.deepEqual(cn.hits.splice(0), signIn);
    assert.deepEqual(global.hits.splice(0), [discover]);
    assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY)).realm, 'cn');
    assert.deepEqual(diagnostics.splice(0), [
      'Warning: Could not confirm the global auth region. Using cn. If this is not the correct region, rerun with --region=cn or --region=global.',
      profileLine,
    ]);

    global.setDiscoveryStatus(404);
    assert.equal((await login({}, undefined, [org])).realm, 'cn');
    assert.deepEqual(diagnostics.splice(0), [profileLine], 'a confirmed miss does not need a warning');
    assert.deepEqual(cn.hits.splice(0), signIn);
    assert.deepEqual(global.hits.splice(0), [discover]);
  });

  await t.test('explains how to retry a dual hit and respects the explicit region', async () => {
    global.setDiscoveryStatus(200);
    await assert.rejects(login({}, undefined, [org]), {
      code: 'ORG_REALM_AMBIGUOUS',
      statusCode: 409,
      message: 'Enterprise identifier exists in both auth regions. Rerun with --region=cn or --region=global.',
    });
    assert.deepEqual(cn.hits.splice(0), [discover]);
    assert.deepEqual(global.hits.splice(0), [discover]);
    assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY)).realm, 'cn', 'ambiguous discovery does not change the saved session');

    const forced = await login({}, undefined, [org, '--region=global']);
    assert.equal(forced.realm, 'global');
    assert.deepEqual(diagnostics, [profileLine], 'an explicit region does not need a warning');
    assert.deepEqual(cn.hits, []);
    assert.deepEqual(global.hits, signIn);
    assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY)).realm, 'global');
  });
});

test('25b: cindy-host login publishes the owner that serve then reads as stable, and sweeps the previous account', async (t) => {
  const { root, home, profile, observer, boundary } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  try {
    const { login, records } = await loginEnvironment(t, root, profile, auth.port);
    const { AUTH_SESSION_KEY } = await import('../../desktop/src/main/authCredentialKeys.ts');
    const { parseAuthSessionRecord } = await import('@cindy/auth-client');

    await login();
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
    assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY))?.refreshToken, 'fixture-refresh-member-a');

    const links = await plantOwnerSkillLinks(profile, home, 'member-a');
    auth.setMember('member-b');
    await login();
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-b'), 'stable');
    assert.equal(linkExists(links.shared), false);
    assert.equal(linkExists(links.privateLink), false);

    const again = await plantOwnerSkillLinks(profile, home, 'member-b');
    auth.setMember('member-c');
    await t.test('a failed sweep rolls back the switch', { skip: skipDirectoryChmod }, async () => {
      const sharedDir = path.dirname(again.shared);
      fs.chmodSync(sharedDir, 0o000);
      try {
        await assert.rejects(login(), /cleanup incomplete/);
        assert.equal(boundary.readGhostSkillProjectionBoundaryState()?.phase, 'pending');
        assert.equal(parseAuthSessionRecord(records.get(AUTH_SESSION_KEY))?.refreshToken, 'fixture-refresh-member-b');
      } finally {
        fs.chmodSync(sharedDir, 0o755);
      }
    });
    await login();
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-c'), 'stable');
    assert.equal(linkExists(again.shared), false);
  } finally {
    await auth.close();
  }
});

test('25b: login refuses while a desktop uses the profile, or the scan cannot tell, and commits nothing', async (t) => {
  const { root, profile, boundary } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  try {
    const { login, records } = await loginEnvironment(t, root, profile, auth.port);
    await assert.rejects(login({ scanDesktops: async () => [4242] }), /Quit the Cindy desktop app that is using this profile/);
    await assert.rejects(login({ scanDesktops: async () => { throw Object.assign(new Error('EACCES: registry'), { code: 'EACCES' }); } }),
      /Cannot tell whether the Cindy desktop app is using this profile \(EACCES: registry\)/);
    assert.equal(records.size, 0);
    assert.deepEqual(auth.hits, []);
    assert.equal(fs.existsSync(boundary.__testing.filePath()), false);
  } finally {
    await auth.close();
  }
});

test('25b: a running serve admits a first login and the same account, and refuses replacing its account', async (t) => {
  const { root, profile, observer } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  try {
    const { login, records } = await loginEnvironment(t, root, profile, auth.port);
    const printed = [];
    await login({ readStatus: async () => ({ running: true, runtime: { state: 'uninitialized', owner: null } }) }, (line) => printed.push(line));
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
    assert.ok(printed.some((line) => line.includes('takes effect after Cindy Host restarts')
      && line.includes('systemctl --user restart cindy-host') && line.includes('cindy-host stop')), printed.join('\n'));
    const quiet = [];
    await login({}, (line) => quiet.push(line));
    assert.equal(quiet.some((line) => line.includes('restarts')), false, 'no restart hint when serve is not running');
    await login({ readStatus: async () => ({ running: true, runtime: { state: 'ready', owner: 'member-a' } }) });
    auth.setMember('member-b');
    const before = records.get([...records.keys()][0]);
    await assert.rejects(login({ readStatus: async () => ({ running: true, runtime: { state: 'ready', owner: 'member-a' } }) }),
      /Cindy Host is running another account/);
    assert.equal(records.get([...records.keys()][0]), before);
    assert.equal(auth.hits.filter((hit) => hit === '/api/auth/logout').length, 1);
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-a'), 'stable');
    await assert.rejects(login({ readStatus: async () => ({ running: null }) }), /Cindy Host is not responding/);
  } finally {
    await auth.close();
  }
});

test('25b: serve logout sweeps the outgoing owner once, skips while a desktop holds the profile, and never refuses', async (t) => {
  const { root, home, profile, commitOwner, boundary } = await skillBoundaryProfile(t);
  const { sweepOwnerSkillProjectionsAtLogout } = await import('./agent/skill-projection-owner.ts');
  await commitOwner('owner-a');
  const links = await plantOwnerSkillLinks(profile, home, 'owner-a');
  const warnings = [];
  const sweep = (held) => sweepOwnerSkillProjectionsAtLogout({ userDataDir: profile, ownerId: 'owner-a',
    isProfileHeld: () => held, warn: (_message, fields) => warnings.push(fields.outcome) });
  await boundary.withSharedSkillRootsLock(async () => {});
  const before = snapshotTree(root);
  assert.equal(await sweep(true), 'skipped-profile-held');
  assert.deepEqual(snapshotTree(root), before);
  assert.equal(linkExists(links.shared), true);
  assert.equal(await sweep(false), 'revoked');
  assert.equal(linkExists(links.shared), false);
  assert.equal(linkExists(links.privateLink), false);
  assert.equal(await sweep(false), 'revoked');
  await commitOwner(null, 'owner-a');
  assert.equal(await sweep(false), 'skipped-not-stable');
  assert.deepEqual(warnings, ['skipped-profile-held', 'skipped-not-stable']);
});

test('25b: shared Skill preparation publishes the bundle under the stable owner, writes nothing when held, and without locks writes only the empty ~/.agents/skills root the desktop also creates before taking the lock', async (t) => {
  const { root, appData, commitOwner } = await skillBoundaryProfile(t);
  const { createHostSharedGlobalSkills } = await import('./agent/shared-global-skills.ts');
  const { configureHostOwner } = await import('./agent/claude-auth.mjs');
  const bundle = path.join(srcDir, '../../desktop/resources/system-skills');
  const lockDir = path.join(appData, 'Cindy', 'shared-skill-mutation-locks');
  configureHostOwner({ userDataDir: path.join(root, 'profile'), ownerId: 'owner-a' });
  await commitOwner('owner-a');
  let held = true;
  const skills = () => createHostSharedGlobalSkills({ isProfileHeld: () => held, bundledSystemSkillsRoot: () => bundle });
  const before = snapshotTree(root);
  await skills().ensureSharedGlobalSkills();
  assert.deepEqual(snapshotTree(root), before, 'held: nothing written');
  held = false;
  fs.mkdirSync(path.dirname(lockDir), { recursive: true });
  fs.writeFileSync(lockDir, 'occupied');
  const { withSharedSkillRootsLock } = await import('../../desktop/src/main/authBoundaryQuarantine.ts');
  await withSharedSkillRootsLock(async () => {});
  const blocked = snapshotTree(root);
  await skills().ensureSharedGlobalSkills();
  assert.deepEqual(snapshotTree(root).sort(), [...blocked, 'home/.agents:d:', 'home/.agents/skills:d:'].sort(), 'no lock directory: only the empty ~/.agents/skills root, a known behavior shared with the desktop: its prepareSharedGlobalSkillLinks creates this directory before it takes the Skill mutation lock');
  assert.deepEqual(fs.readdirSync(path.join(root, 'home', '.agents', 'skills')), []);
  fs.rmSync(lockDir);
  await skills().ensureSharedGlobalSkills();
  assert.ok(fs.existsSync(path.join(appData, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json')));
});

test('25b L1: /api/agent-skills drops a Skill the user switched off, and only lists while a desktop holds the profile', async (t) => {
  const { root, appData } = await skillBoundaryProfile(t);
  const { Maker } = await import('@cindy/maker-core');
  const { BaseAgent } = await import('../../../packages/maker-core/src/agents/base-agent.ts');
  const { setCindySkillEnabled } = await import('../../desktop/src/main/skillhub/activationPreferences.ts');
  const { createHostAgentSkillList } = await import('./agent/agent-skills.ts');
  void appData;
  const kept = path.join(root, 'skills', 'kept', 'SKILL.md');
  const off = path.join(root, 'skills', 'off', 'SKILL.md');
  for (const file of [kept, off]) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, '---\nname: x\n---\n'); }
  await setCindySkillEnabled(off, false);
  const agent = Object.create(BaseAgent.prototype);
  agent.deps = {};
  agent.listAgentSkills = async () => ({ skills: [{ name: 'kept', path: kept }, { name: 'off', path: off }] });
  const maker = { storage: { get: async () => null }, requireAgent: () => agent, getSession: () => undefined, listAgentSkills: Maker.prototype.listAgentSkills };
  let held = false;
  let refreshes = 0;
  const list = createHostAgentSkillList({ maker: () => maker, hasAgent: () => true, readStoredWorkDir: async () => ({ found: false }),
    isProfileHeld: () => held, ensureSharedGlobalSkills: async () => { refreshes += 1; } });
  assert.deepEqual((await list({ agentKind: 'claude-code' })).skills.map((skill) => skill.name), ['kept']);
  assert.equal(refreshes, 1);
  held = true;
  assert.deepEqual((await list({ agentKind: 'pi' })).skills.map((skill) => skill.name), ['kept']);
  assert.equal(refreshes, 1, 'held: listed without refreshing');
  let acpRegistered = false;
  const acpAgent = Object.create(BaseAgent.prototype);
  acpAgent.deps = {};
  acpAgent.listAgentSkills = async () => ({ skills: [{ name: 'acp-kept', path: kept }, { name: 'acp-off', path: off }] });
  const acpMaker = {
    storage: { get: async () => null },
    requireAgent: (kind) => (kind === 'acp' ? acpAgent : agent),
    getSession: () => undefined,
    listAgentSkills: Maker.prototype.listAgentSkills,
  };
  const acpList = createHostAgentSkillList({
    maker: () => acpMaker,
    hasAgent: (kind) => kind !== 'acp' || acpRegistered,
    readStoredWorkDir: async () => ({ found: false }),
    isProfileHeld: () => held,
    ensureSharedGlobalSkills: async () => { refreshes += 1; },
  });
  assert.deepEqual(await acpList({ agentKind: 'acp' }), { success: false, error: "Agent 'acp' is not registered" });
  acpRegistered = true;
  held = false;
  assert.deepEqual((await acpList({ agentKind: 'acp' })).skills.map((skill) => skill.name), ['acp-kept']);
  assert.equal(refreshes, 2, 'acp refreshes shared global skills when not held');
});

test('25b: login re-checks right before committing, protects a running serve, and ends a session it could not save', async (t) => {
  const { root, home, profile, boundary } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  try {
    const { login, records } = await loginEnvironment(t, root, profile, auth.port);
    let scans = 0;
    await assert.rejects(login({ scanDesktops: async () => (scans++ === 0 ? [] : [4242]) }), /Quit the Cindy desktop app/);
    assert.equal(records.size, 0);
    assert.equal(fs.existsSync(boundary.__testing.filePath()), false);
    assert.equal(auth.hits.filter((hit) => hit === '/api/auth/logout').length, 1, 'the unsaved session is ended');
    const links = await plantOwnerSkillLinks(profile, home, 'member-a');
    await assert.rejects(login({ readStatus: async () => ({ running: true, runtime: { state: 'ready', owner: 'member-a' } }) }),
      /Stop Cindy Host \(cindy-host stop\), run cindy-host login again/);
    assert.equal(linkExists(links.shared), true);
    assert.equal(records.size, 0);
    assert.equal(auth.hits.filter((hit) => hit === '/api/auth/logout').length, 2);
  } finally {
    await auth.close();
  }
});

test('25b: a login whose commit failed releases every lock, and the next login goes straight through', { timeout: 30_000, skip: skipDirectoryChmod }, async (t) => {
  const { root, home, profile, observer, boundary } = await skillBoundaryProfile(t);
  const auth = await fakeLoginAuth();
  try {
    const { login } = await loginEnvironment(t, root, profile, auth.port);
    const bounded = (promise, label) => {
      let timer;
      return Promise.race([promise, new Promise((_resolve, reject) => {
        // real-wait: a deadline, not a wait; it fires only when a leaked lock blocks the login and is cleared otherwise.
        timer = setTimeout(() => reject(new Error(`${label} is still waiting for a lock after 8 s`)), 8_000);
      })]).finally(() => clearTimeout(timer));
    };
    await bounded(login(), 'the first login');
    const links = await plantOwnerSkillLinks(profile, home, 'member-a');
    const sharedDir = path.dirname(links.shared);
    const started = new Set();
    const { setInterval: realSetInterval, clearInterval: realClearInterval } = globalThis;
    globalThis.setInterval = (...args) => { const handle = realSetInterval(...args); started.add(handle); return handle; };
    globalThis.clearInterval = (handle) => { started.delete(handle); return realClearInterval(handle); };
    fs.chmodSync(sharedDir, 0o000);
    try {
      auth.setMember('member-b');
      await assert.rejects(bounded(login(), 'the failing login'), /cleanup incomplete/);
    } finally {
      fs.chmodSync(sharedDir, 0o755);
      globalThis.setInterval = realSetInterval;
      globalThis.clearInterval = realClearInterval;
    }
    const leftRunning = started.size;
    for (const handle of started) realClearInterval(handle);
    assert.equal(leftRunning, 0, 'a lock heartbeat was left running after the failed commit');
    for (const lock of [path.join(profile, '.cindy-auth-accounts-v1.lock'), boundary.__testing.lockPath(), boundary.__testing.sharedSkillRootsLockPath()]) {
      assert.equal(linkExists(lock), false, `lock still held after the failed commit: ${path.relative(root, lock)}`);
    }
    const retryStarted = Date.now();
    await bounded(login(), 'the retry');
    assert.ok(Date.now() - retryStarted < 4_000, `the retry waited ${Date.now() - retryStarted} ms for a lock`);
    assert.equal(observer.readSkillProjectionBoundaryStatus('member-b'), 'stable');
    assert.equal(linkExists(links.shared), false);
  } finally {
    await auth.close();
  }
});
test('25b: draining shared Skill preparation seals new work, waits for the in-flight projection to release its locks, and reopens for the next owner', async (t) => {
  const { root, appData, profile, commitOwner, boundary } = await skillBoundaryProfile(t);
  const { createHostSharedGlobalSkills } = await import('./agent/shared-global-skills.ts');
  const { configureHostOwner } = await import('./agent/claude-auth.mjs');
  const bundle = path.join(srcDir, '../../desktop/resources/system-skills');
  const manifest = path.join(appData, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
  const projectionLock = path.join(profile, 'ghost-skill-projection-boundary.json.lock');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  await commitOwner('owner-a');
  const skills = createHostSharedGlobalSkills({ isProfileHeld: () => false, bundledSystemSkillsRoot: () => bundle });

  await skills.drain();
  const sealed = snapshotTree(root);
  await skills.ensureSharedGlobalSkills();
  assert.deepEqual(snapshotTree(root), sealed, 'sealed: no shared Skill writes are admitted');

  skills.open();
  const roots = Promise.withResolvers();
  const holding = boundary.withSharedSkillRootsLock(() => roots.promise);
  const inFlight = skills.ensureSharedGlobalSkills();
  let drained = false;
  const draining = skills.drain().then(() => { drained = true; });
  await skills.ensureSharedGlobalSkills();
  assert.equal(drained, false, 'drain returned while the admitted projection was still waiting on the shared roots lock');
  roots.resolve();
  await holding;
  await draining;
  assert.ok(fs.existsSync(manifest), 'drain resolved before the in-flight projection published');
  assert.equal(fs.existsSync(projectionLock), false, 'drain resolved while the profile projection lock was still held');
  await inFlight;
});

async function preparedProjection(t, { cnLayout = false } = {}) {
  const fixture = await skillBoundaryProfile(t);
  const { root, appData, commitOwner } = fixture;
  let profile = fixture.profile;
  if (cnLayout) {
    profile = path.join(appData, 'Cindy');
    fs.mkdirSync(profile, { recursive: true });
    const { configureUserDataDir } = await import('../../desktop/src/main/userDataPath.ts');
    configureUserDataDir(profile);
  }
  const { createHostSharedGlobalSkills } = await import('./agent/shared-global-skills.ts');
  const { configureHostOwner } = await import('./agent/claude-auth.mjs');
  const { sharedProfileFingerprint } = await import('./agent/retirement-coordinator.ts');
  const { builtInSkillDescriptors } = await import('../../desktop/src/main/maker-host/built-in-skills.ts');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  await commitOwner('owner-a');
  const bundle = path.join(srcDir, '../../desktop/resources/system-skills');
  const skills = createHostSharedGlobalSkills({ isProfileHeld: () => false, bundledSystemSkillsRoot: () => bundle });
  assert.equal(typeof await sharedProfileFingerprint(profile), 'string', 'a profile without a projection fingerprints');
  await skills.ensureSharedGlobalSkills();
  const descriptors = builtInSkillDescriptors(profile, appData);
  assert.ok(descriptors.length > 0);
  for (const descriptor of descriptors) {
    assert.ok(fs.lstatSync(descriptor.nativeClaudePath).isSymbolicLink());
    assert.equal(fs.readlinkSync(descriptor.nativeClaudePath), descriptor.absolutePath);
  }
  const skillsDir = path.join(profile, 'managed-agent-skills', 'cindy', 'skills');
  return { ...fixture, profile, bundle, descriptors, skillsDir, sharedProfileFingerprint };
}

const handoverUnverified = { code: 'HANDOVER_UNVERIFIED' };
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

test('25b: a prepared built-in Skill projection fingerprints stably, and each committed link is accepted on its own', async (t) => {
  const { root, profile, descriptors, skillsDir, sharedProfileFingerprint } = await preparedProjection(t);
  const prepared = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), prepared);
  const held = fs.mkdtempSync(path.join(root, 'held-'));
  const pairs = descriptors.map(({ nativeClaudePath }) => {
    assert.equal(path.dirname(nativeClaudePath), skillsDir);
    return [nativeClaudePath, path.join(held, path.basename(nativeClaudePath))];
  });
  for (const [from, to] of pairs) fs.renameSync(from, to);
  const bare = await sharedProfileFingerprint(profile);
  assert.notEqual(bare, prepared);
  for (const [from, to] of pairs) {
    fs.renameSync(to, from);
    const single = await sharedProfileFingerprint(profile);
    assert.notEqual(single, bare, `${path.basename(from)} must enter the fingerprint`);
    fs.renameSync(from, to);
  }
  for (const [from, to] of pairs) fs.renameSync(to, from);
  assert.equal(await sharedProfileFingerprint(profile), prepared);
});

test('25b: the Cindy profile layout that holds the shared bundle accepts its committed active pointer', async (t) => {
  const { profile, appData, sharedProfileFingerprint } = await preparedProjection(t, { cnLayout: true });
  const active = path.join(appData, 'Cindy', 'shared-system-skills', '.active');
  assert.ok(fs.lstatSync(active).isSymbolicLink());
  const prepared = await sharedProfileFingerprint(profile);
  assert.equal(await sharedProfileFingerprint(profile), prepared);
  const stray = path.join(appData, 'Cindy', 'shared-system-skills', '.active.next-stray');
  fs.symlinkSync(fs.readlinkSync(active), stray, directoryLinkType);
  await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified);
});

async function symlinkedAppDataProjection(t, profileSegments) {
  const { root, appData, commitOwner } = await skillBoundaryProfile(t);
  const alias = path.join(root, 'app-data-link');
  fs.symlinkSync(appData, alias, directoryLinkType);
  const profile = path.join(alias, ...profileSegments);
  fs.mkdirSync(profile, { recursive: true });
  const { configureUserDataDir, configureAppDataDir } = await import('../../desktop/src/main/userDataPath.ts');
  configureUserDataDir(profile);
  configureAppDataDir(alias);
  const { createHostSharedGlobalSkills } = await import('./agent/shared-global-skills.ts');
  const { configureHostOwner } = await import('./agent/claude-auth.mjs');
  const { sharedProfileFingerprint } = await import('./agent/retirement-coordinator.ts');
  configureHostOwner({ userDataDir: profile, ownerId: 'owner-a' });
  await commitOwner('owner-a');
  const bundle = path.join(srcDir, '../../desktop/resources/system-skills');
  const skills = createHostSharedGlobalSkills({ isProfileHeld: () => false, bundledSystemSkillsRoot: () => bundle });
  await skills.ensureSharedGlobalSkills();
  const links = path.join(profile, 'managed-agent-skills', 'cindy', 'skills');
  assert.ok(fs.readdirSync(links).length > 0);
  const canonical = fs.realpathSync(profile);
  const prepared = await sharedProfileFingerprint(canonical);
  assert.equal(await sharedProfileFingerprint(canonical), prepared);
}

test('25b: a Host profile prepared under a symlinked app data directory accepts its committed links', async (t) => {
  await symlinkedAppDataProjection(t, ['CindyHost', 'cn']);
});

test('25b: a managed profile holding the shared bundle under a symlinked app data directory accepts its active pointer and links', async (t) => {
  await symlinkedAppDataProjection(t, ['Cindy']);
});

test('25b: a normal shared bundle version update keeps the projection fingerprint and its links verifiable', async (t) => {
  const { profile, appData, home, bundle, sharedProfileFingerprint } = await preparedProjection(t);
  const { prepareBuiltInSkills, readBuiltInSkillsBundleVersion } = await import('../../desktop/src/main/maker-host/built-in-skills.ts');
  const manifestPath = path.join(appData, 'Cindy', 'shared-system-skills', '.cindy-system-skills.json');
  const before = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const prepared = await sharedProfileFingerprint(profile);
  const update = await prepareBuiltInSkills({
    bundledRoot: bundle, userDataDir: profile, appDataDir: appData, homeDir: home,
    bundleVersion: await readBuiltInSkillsBundleVersion(bundle) + 1,
    replaceDirectoryEntryAtomically: process.platform === 'win32' ? async (replacement, destination) => {
      assert.equal(destination, path.join(path.dirname(manifestPath), '.active'));
      const previousTarget = await fs.promises.readlink(destination);
      await fs.promises.unlink(destination);
      try {
        await fs.promises.rename(replacement, destination);
      } catch (error) {
        await fs.promises.symlink(previousTarget, destination, 'junction');
        throw error;
      }
    } : undefined,
  });
  assert.equal(update.projectionSafe, true);
  assert.equal(update.changed, true, update.warnings.join('\n'));
  const after = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(after.bundleVersion, before.bundleVersion + 1);
  assert.notEqual(after.activeBundle, before.activeBundle);
  assert.equal(path.basename(fs.realpathSync(path.join(path.dirname(manifestPath), '.active'))), after.activeBundle);
  assert.equal(await sharedProfileFingerprint(profile), prepared);
});

test('25b: unknown, retargeted, redirected, broken or replaced Skill links still refuse the handover', async (t) => {
  const { root, appData, profile, descriptors, skillsDir, sharedProfileFingerprint } = await preparedProjection(t);
  const { readManagedSkillLinks } = await import('./agent/managedSkillLinksCore.ts');
  const [first] = descriptors;
  const committedTarget = fs.readlinkSync(first.nativeClaudePath);
  const realTarget = fs.realpathSync(first.nativeClaudePath);
  const prepared = await sharedProfileFingerprint(profile);
  const refused = async (label, mutate, restore) => {
    mutate();
    try { await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, label); }
    finally { restore(); }
    assert.equal(await sharedProfileFingerprint(profile), prepared, `${label} restored`);
  };
  const unknown = path.join(skillsDir, 'not-a-built-in');
  await refused('unknown link', () => fs.symlinkSync(committedTarget, unknown, directoryLinkType), () => fs.unlinkSync(unknown));
  let replacement = 0;
  const relink = (target) => {
    fs.renameSync(first.nativeClaudePath, path.join(root, `previous-link-${++replacement}`));
    fs.symlinkSync(target, first.nativeClaudePath, directoryLinkType);
  };
  const original = fs.lstatSync(first.nativeClaudePath, { bigint: true });
  const restoreLink = () => relink(committedTarget);
  const decoy = fs.mkdtempSync(path.join(root, 'decoy-'));
  fs.writeFileSync(path.join(decoy, 'SKILL.md'), 'decoy');
  await assert.rejects((async () => { relink(decoy); await sharedProfileFingerprint(profile); })(), handoverUnverified, 'retargeted link');
  restoreLink();
  await assert.rejects((async () => { relink(realTarget); await sharedProfileFingerprint(profile); })(), handoverUnverified, 'same destination, different target');
  restoreLink();
  const relinked = await sharedProfileFingerprint(profile);
  assert.notEqual(relinked, prepared, 'a recreated link is a different profile entry');
  assert.notEqual(fs.lstatSync(first.nativeClaudePath, { bigint: true }).ino, original.ino);

  const parked = `${skillsDir}.parked`;
  fs.renameSync(skillsDir, parked);
  fs.symlinkSync(parked, skillsDir, directoryLinkType);
  await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, 'redirected skills directory');
  fs.unlinkSync(skillsDir);
  fs.renameSync(parked, skillsDir);

  const bundleDir = fs.realpathSync(path.join(appData, 'Cindy', 'shared-system-skills', '.active'));
  fs.renameSync(bundleDir, `${bundleDir}.gone`);
  await assert.rejects(sharedProfileFingerprint(profile), handoverUnverified, 'broken link');
  fs.renameSync(`${bundleDir}.gone`, bundleDir);
  assert.equal(await sharedProfileFingerprint(profile), relinked);

  const links = await readManagedSkillLinks(profile, appData);
  const stale = fs.lstatSync(first.nativeClaudePath, { bigint: true });
  assert.equal(await links.verify(first.nativeClaudePath, stale), committedTarget);
  restoreLink();
  await assert.rejects(links.verify(first.nativeClaudePath, stale), handoverUnverified, 'link replaced during the scan');
  for (const untrusted of ['', path.relative(process.cwd(), appData)]) {
    const unconfigured = await readManagedSkillLinks(profile, untrusted);
    assert.equal(await unconfigured.verify(first.nativeClaudePath, fs.lstatSync(first.nativeClaudePath, { bigint: true })), null);
  }
});
