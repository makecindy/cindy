import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { desktopPorts } from '../scripts/fixtures/desktop-ports.mjs';
import { createHostAttachments } from './attachments.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createHostHistoryReader, readHostHistoryView, readHostWorkDetails } from './agent/history.ts';
import { createEventHub } from './events.mjs';
import { createHostMessageStore } from './message-store.ts';
import { hostRuntimeLayout } from './runtime-layout.mjs';
import { createHostServer } from './server.mjs';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { OwnerSessionStorage } from '../../desktop/src/main/localDb/sessionStorageAdapter.ts';
import { createUserSession } from '../../desktop/src/main/localDb/ipc/createUserSession.ts';
import { commitProvisionalSession } from '../../desktop/src/main/localDb/sessionDraftLifecycle.ts';
import { setSessionOpeningModelAdmission } from '../../desktop/src/main/localDb/sessionOpening.ts';
import { openOwnerDatabase } from '../../desktop/src/main/localDb/startupCore.ts';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { buildMakerUserMessage } from '../../desktop/src/shared/agentInputQueue.ts';
import { BROWSER_ATTACHMENT_IMAGE_PATH, BROWSER_ATTACHMENT_UPLOAD_PATH, isBrowserAttachmentRef } from '../../desktop/src/shared/browserAttachment.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=', 'base64');
const note = Buffer.from('本机浏览器直传验证\n');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');

test('browser pickers upload selected bytes and a reloaded task decodes its own history image', async t => {
  const webDir = process.env.CINDY_HOST_WEB_DIR ?? fileURLToPath(new URL('../../desktop/.vite/renderer/main_window', import.meta.url));
  await fs.access(path.join(webDir, 'index.html'));
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-picker-'));
  const profile = path.join(root, 'profile');
  const ownerId = 'browser-picker-fixture';
  const ownerFlag = process.env.XDT_OFFICIAL_SHARED_PROFILE;
  delete process.env.XDT_OFFICIAL_SHARED_PROFILE;
  t.after(async () => {
    if (ownerFlag !== undefined) process.env.XDT_OFFICIAL_SHARED_PROFILE = ownerFlag;
    await fs.rm(root, { recursive: true, force: true });
  });
  await fs.mkdir(profile, { mode: 0o700 });
  configureHostOwner({ userDataDir: profile, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const opened = await openOwnerDatabase({ userDataDir: profile, ownerId, isPackaged: false, drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH || layout.sqliteVecPath });
  const db = createDbClientForHandle({ ...opened, dispose: async () => opened.db.close() });
  setCurrentDbClient(db, ownerId);
  const sessions = new OwnerSessionStorage({ db: () => db });
  const providerId = 'openai';
  const modelId = 'gpt-6.2-sol';
  setSessionOpeningModelAdmission(async body => {
    assert.equal(body.model, modelId);
    assert.ok(!body.providerId || body.providerId === providerId);
    return { ...body, providerId };
  });
  const createTask = id => sessions.create({ id, title: 'Browser attachment fixture', agentKind: 'codex', workDir: root, model: modelId, providerId });
  const existing = randomUUID();
  await createTask(existing);
  const events = createEventHub();
  const store = createHostMessageStore({ getOwner: getCurrentDbClientSnapshot, publish: events.publish });
  const attachments = createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent() {}, getTempDir: () => root });
  const sent = [];
  const projection = id => ({ sessionId: id, pendingQueue: [], steeringQueueClientIds: [], queueInteractionLocks: [],
    queueEditLocks: [], queueAbortPending: false, queueExpanded: false, queuePaused: false, turnInProgress: false,
    cancelledInputs: [], recovery: null, error: null });
  const input = { projection, async enqueue(id, item) {
    const result = await attachments.materialize(id, item, () => {});
    const message = await attachments.prepareUserMessage(id, buildMakerUserMessage(result.item));
    const digests = [];
    for (const block of message.content) {
      if (block.type === 'file' || block.type === 'image') digests.push(hash(await fs.readFile(block.path)));
    }
    await store(id, { role: 'user', clientId: item.clientId, content: result.item.persistedContent });
    result.cleanupAfterAcceptance?.();
    sent.push({ id, digests });
    return projection(id);
  } };
  const model = { id: modelId, name: 'Fixture', contextWindow: 200000, efforts: ['high'], defaultEffort: 'high' };
  const provider = { ...BUNDLED_CATALOG.providers.find(row => row.id === providerId), name: 'Fixture', agents: ['codex'],
    connected: true, models: { codex: [model] }, routing: { codex: { upstream: 'http://127.0.0.1', authStrategy: 'oauth-passthrough' } } };
  const capabilities = { availableModels: [{ ...model, displayName: model.name, providerId }],
    effortLevels: [{ id: 'high', label: 'High' }], permissionModes: [{ id: 'ask', displayName: 'Ask' }],
    switchModel: { supported: true }, effort: { supported: true }, multimodal: { image: { supported: true }, file: { supported: true } } };
  const deps = desktopPorts({ profile, ownerId, db: () => db, graph: () => ({ agents: provider.agents,
    capabilitiesByAgent: { codex: capabilities, 'claude-code': capabilities } }),
    config: () => ({ publicViews: () => [provider] }), modelAccess: () => ({ sync: { getStatus: () => ({}) } }), input });
  const token = randomUUID();
  const history = createHostHistoryReader({ running: () => false, live: () => [] });
  const server = createHostServer({ ...deps, token, events, webDir, shimPath: fileURLToPath(new URL('../../web/shim.js', import.meta.url)),
    providers: () => ({ dataOwnerId: ownerId, ownerGeneration: 1, providers: [provider], providerOrder: [providerId] }),
    agentStatus: () => ({ binaryReady: true, binaryPath: null, authReady: true }),
    createSession: body => createUserSession({ ...body, agentKind: body.agentKind === 'claude-code' ? 'cc' : body.agentKind },
      { userDataDir: profile, senderId: 0, notifyPluginSessionCreated() {} }),
    commitProvisionalSession: async id => ({ committed: await commitProvisionalSession(id, {
      emitSessionCreated() {}, emitSessionListChangedLocally() {}, notifyPluginSessionCreated() {},
    }) }),
    historyView: (id, before, opts) => readHostHistoryView(history, id, before, opts),
    workDetails: (id, ref, after) => readHostWorkDetails(history, id, ref, after),
    isOwnerReady: () => true, getSessionAgentSwitchIntent: () => null, listRunningSessions: () => [],
    agentCommands: () => ({ success: true, commands: [] }), agentSkills: () => ({ success: true, skills: [] }),
    bootValues: () => ({ ...deps.profile(), auth: { user: deps.getAuthState().user, ownerId, ownerGeneration: 1, realm: 'cn' },
      platform: process.platform, locale: 'en', harness: { codex: true, 'claude-code': true }, appVersion: '0.1.155' }),
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  let browser;
  try {
    browser = await chromium.launch({ executablePath: process.env.CINDY_TEST_CHROMIUM, headless: true,
      args: ['--use-mock-keychain', '--disable-background-networking'] });
    const context = await browser.newContext({ locale: 'en', serviceWorkers: 'block' });
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      return url.origin === origin || ['blob:', 'data:'].includes(url.protocol) ? route.continue() : route.abort();
    });
    const page = await context.newPage();
    const artifactDir = process.env.CINDY_TEST_ARTIFACT_DIR;
    if (artifactDir) await fs.mkdir(artifactDir, { recursive: true });
    const capture = name => artifactDir && page.screenshot({ path: path.join(artifactDir, name + '.png'), animations: 'disabled' });
    const pageErrors = new Set();
    page.on('pageerror', error => pageErrors.add(error.message));
    page.on('console', message => { if (['warning', 'error'].includes(message.type())) pageErrors.add(message.text().slice(0, 300)); });
    const historyReads = [];
    const calls = [];
    page.on('response', async response => {
      const url = new URL(response.url());
      if (url.origin === origin && url.pathname.startsWith('/api/')) {
        const message = response.ok() ? '' : (await response.json().catch(() => ({}))).message;
        calls.push([url.pathname, response.status(), message]);
      }
      if (url.origin === origin && ['/api/messages/history-view', '/api/sessions/get', BROWSER_ATTACHMENT_IMAGE_PATH].includes(url.pathname)) {
        const body = url.pathname === BROWSER_ATTACHMENT_IMAGE_PATH ? undefined : await response.json().catch(() => undefined);
        historyReads.push([url.pathname, response.status(), body?.id ?? body?.items?.map(item => item.type) ?? body?.error]);
      }
    });
    page.setDefaultTimeout(12000);
    const ignored = page.getByRole('button', { name: /^(Got it|我知道了)$/i });
    await page.addLocatorHandler(ignored, () => ignored.click());
    const pair = await fetch(origin + '/web/pair', { method: 'POST', headers: { authorization: 'Bearer ' + token } });
    assert.equal(pair.status, 200);
    await page.goto(origin + '/connect#pair=' + (await pair.json()).code);
    await page.waitForURL(origin + '/');
    for (const route of ['new', existing]) {
      await page.goto(origin + '/#/cc-agent/' + route);
      const editor = page.locator('[contenteditable="true"]').last();
      await editor.fill('Read these attachments').catch(async error => {
        t.diagnostic(JSON.stringify({ screen: (await page.locator('body').innerText()).slice(-1400), errors: [...pageErrors].slice(-8) }));
        throw error;
      });
      const uploads = [];
      const collect = response => { if (response.url() === origin + BROWSER_ATTACHMENT_UPLOAD_PATH) uploads.push(response); };
      page.on('response', collect);
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: /Composer actions|操作菜单/i }).click();
      await page.getByText(/Add files, images, or videos|添加文件、图片或视频/i).click();
      await (await chooser).setFiles([{ name: 'note.txt', mimeType: 'text/plain', buffer: note },
        { name: 'picture.png', mimeType: 'image/png', buffer: png }]);
      await page.locator('img[alt="picture.png"][src^="blob:"]').waitFor();
      assert.equal(await page.locator('img[alt="picture.png"][src^="blob:"]').evaluate(image => image.decode().then(() => image.naturalWidth)), 1);
      page.off('response', collect);
      assert.equal(uploads.length, 2);
      await capture(route === 'new' ? 'new-task-picker' : 'existing-task-picker');
      const refs = [];
      for (const upload of uploads) {
        assert.equal(upload.status(), 200);
        assert.equal(upload.request().headers()['x-cindy-attachment-session'], route === 'new' ? undefined : existing);
        const { ref } = await upload.json();
        assert.ok(isBrowserAttachmentRef(ref));
        refs.push(ref);
      }
      const beforeSend = calls.length;
      const [enqueue] = await Promise.all([
        page.waitForResponse(response => response.url() === origin + '/api/input/enqueue', { timeout: 12000 }),
        page.getByRole('button', { name: /发送消息|Send message/i }).click(),
      ]).catch(async error => {
        t.diagnostic(JSON.stringify({ screen: (await page.locator('body').innerText()).slice(-1100), errors: [...pageErrors].slice(-15),
          calls: calls.slice(beforeSend), button: await page.getByRole('button', { name: /发送消息|Send message/i }).getAttribute('disabled') }));
        throw error;
      });
      assert.equal(enqueue.status(), 200, await enqueue.text());
      const { sessionId: id, item } = enqueue.request().postDataJSON();
      assert.deepEqual(item.files.map(file => file.path), refs);
      assert.equal(id === existing, route !== 'new');
      assert.deepEqual(sent.at(-1), { id, digests: [hash(note), hash(png)] });
      await page.goto(origin + '/#/cc-agent/' + id);
      await page.reload({ waitUntil: 'domcontentloaded' });
      const image = page.locator('img[data-gallery-src][alt="picture.png"]').first();
      await image.waitFor().catch(async error => {
        const details = page.getByText(/^(错误详情|Error details)$/i).first();
        if (await details.isVisible()) await details.click();
        t.diagnostic(JSON.stringify({ location: await page.evaluate(() => location.hash), errors: [...pageErrors].slice(-15), historyReads,
          images: await page.locator('img').evaluateAll(images => images.map(image => [image.alt, image.getAttribute('src')?.slice(0,130)]).slice(-12)),
          screen: (await page.locator('body').innerText()).slice(-2900) }));
        throw error;
      });
      const history = await image.evaluate(async el => { await el.decode(); return { src: el.currentSrc, width: el.naturalWidth, height: el.naturalHeight }; });
      const src = new URL(history.src);
      assert.equal(src.origin, origin);
      assert.equal(src.pathname, BROWSER_ATTACHMENT_IMAGE_PATH);
      assert.equal(src.searchParams.get('sessionId'), id);
      assert.equal(src.searchParams.get('hash'), hash(png));
      assert.deepEqual([history.width, history.height], [1, 1]);
      await capture(route === 'new' ? 'new-task-history' : 'existing-task-history');
      t.diagnostic(JSON.stringify({ task: route === 'new' ? 'new' : 'existing', uploadStatus: uploads.map(reply => reply.status()),
        enqueueStatus: enqueue.status(), noteBytes: note.length, noteSha256: hash(note), pngBytes: png.length,
        pngSha256: hash(png), historyDimensions: [history.width, history.height] }));
    }
  } finally {
    await browser?.close();
    await server.stopAccepting();
    clearCurrentDbClient();
    await db.dispose();
  }
});
