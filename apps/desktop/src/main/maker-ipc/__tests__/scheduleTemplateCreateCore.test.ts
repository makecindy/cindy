import { createInboundDispatch } from '../../device-link/dispatch';
import * as broadcastTap from '../../device-link/broadcast-tap';
import { mkdtemp, mkdir, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { BUILTIN_TEMPLATES } from '@cindy/maker-scheduler';
import { createFromScheduleTemplate } from '../scheduleOperationsCore';
import { captureTemplateDocument, captureTemplatePeer, currentTemplateWrite, parseScheduleTemplate, prepareTemplate, templateSender } from '../scheduleTemplateCreateCore';

const resources = { projects: async (): Promise<string[]> => [], session: async (id: string) => id === 'bound' };
const trusted = { check: templateSender(false, undefined, () => true), deliver() {} };
const builtin = { templateId: 'pr-gatekeeper' };

it('rejects external hooks and invalid template inputs before scheduler admission', async () => {
  const scheduler = vi.fn();
  const run = (raw: unknown) => createFromScheduleTemplate(raw, trusted, resources, scheduler);
  for (const template of BUILTIN_TEMPLATES) {
    const paramValues = Object.fromEntries((template.parameters ?? []).map(p => [p.key, 'fixture']));
    const valid = { templateId: template.id, paramValues };
    expect((await prepareTemplate(valid, trusted, resources)).input.kind).toBe('cron');
    for (const hook of [{ command: 'fixture-command' }, { path: 'fixture' }, { args: ['fixture'] }])
      await expect(run({ ...valid, overrides: { preRunHook: hook } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  }
  for (const raw of [[], { templateId: 'foreign' }, { ...builtin, unknown: 1 }, { ...builtin, overrides: { source: 'project' } },
    { ...builtin, overrides: { scriptConfig: { language: 'js' } } }, { ...builtin, paramValues: { extra: 'x' } },
    { templateId: 'domain-radar', paramValues: { topic: 'a'.repeat(1025) } }, { ...builtin, overrides: { prompt: '界'.repeat(12000) } },
    JSON.parse('{"templateId":"pr-gatekeeper","overrides":{"__proto__":null}}')])
    await expect(run(raw)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  await expect(run({ ...builtin, overrides: { targetSessionId: 'other-account' } })).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(scheduler).not.toHaveBeenCalled();
});

it('accepts unset optional fields that structured clone keeps as undefined', async () => {
  const raw = { ...builtin, paramValues: undefined, overrides: { model: undefined, notify: undefined, preRunHook: undefined } };
  const result = await prepareTemplate(structuredClone(raw), trusted, resources);
  expect(result.input).toMatchObject({ kind: 'cron', notify: { desktop: true, feishu: false } });
  expect(result.input.preRunHook).toBeUndefined();
  for (const invalidRaw of [undefined, { ...builtin, overrides: { unknown: undefined } }, { ...builtin, overrides: { preRunHook: undefined, scriptConfig: { language: 'js' } } }])
    await expect(prepareTemplate(structuredClone(invalidRaw), trusted, resources)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
});

it('keeps parameters in the prompt and pins the selected physical project', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'schedule-project-'));
  const project = path.join(home, 'project');
  try {
    await mkdir(project);
    for (const [templateId, key] of [['domain-radar', 'topic'], ['competitor-watch', 'competitors']] as const) {
      const result = await prepareTemplate({ templateId, paramValues: { [key]: 'fixture topic' }, overrides: {
        intervalMs: null, targetSessionId: 'bound', model: 'fixture-model', fastMode: 'ultrafast', workingDir: project,
      } }, trusted, { ...resources, projects: async () => [project] });
      expect(result.input.prompt).toContain('fixture topic');
      expect(result.input).toMatchObject({ model: 'fixture-model', fastMode: 'ultrafast', targetSessionId: 'bound', intervalMs: undefined });
      expect(result.input.preRunHook).toBeUndefined();
      await rename(project, project + '-old');
      await mkdir(project);
      expect(result.check).toThrow();
      await rm(project, { recursive: true });
      await rename(project + '-old', project);
    }
  } finally { await rm(home, { recursive: true, force: true }); }
});

it('limits write admission to the original document or connection and the duration of its create call', async () => {
  const later = Promise.withResolvers<void>();
  let inherited: Promise<unknown> | undefined;
  const create = vi.fn(async () => {
    expect(currentTemplateWrite()).toBeTypeOf('function');
    inherited = later.promise.then(() => currentTemplateWrite());
    return 'committed';
  });
  const invoke = (check: () => void) => createFromScheduleTemplate(builtin, { check, deliver: check }, resources,
    fn => fn({ scheduler: { create }, storage: {} } as never));
  await expect(invoke(templateSender(false, undefined, () => false))).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(() => templateSender(true, 'phone', () => true)).toThrow();
  const peer = captureTemplatePeer('phone', () => true, () => true, () => 'link');
  await expect(peer.run(() => templateSender(true, 'other', () => true))).rejects.toThrow();
  await peer.run(() => invoke(templateSender(true, 'phone', () => false)));
  const { delayed } = await peer.run(() => ({
    delayed: later.promise.then(() => templateSender(true, 'phone', () => false)),
  }));
  later.resolve();
  await expect(delayed).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await expect(inherited).resolves.toBeUndefined();
  expect(create).toHaveBeenCalledTimes(1);
});

const windowFixture = vi.hoisted(() => ({ isDestroyed: () => false }));
vi.mock('electron', () => ({
  app: { getAppPath: () => process.cwd(), getPath: () => process.env.HOME, getVersion: () => 'test' },
  BrowserWindow: { fromWebContents: () => windowFixture },
  powerSaveBlocker: { start: () => 0, stop() {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
it('revokes a main document across same-origin reload and excludes child frames', async () => {
  const { isTrustedAppRendererEventForLocation } = await import('../../security/trustedAppRenderer');
  const { markAppContentWindow } = await import('../../windowFocusClassifier');
  markAppContentWindow(windowFixture as never);
  const frame = { parent: null, url: 'http://localhost:5173/app' };
  const sender = Object.assign(new EventEmitter(), { mainFrame: frame, isDestroyed: () => false });
  const admit = (f: unknown) => captureTemplateDocument(sender, () => isTrustedAppRendererEventForLocation(
    { sender, senderFrame: f } as never, { devServerUrl: 'http://localhost:5173', packagedRendererFile: '' }));
  const original = admit(frame);
  expect(original()).toBe(true);
  expect(admit({ ...frame, parent: frame })()).toBe(false);
  sender.emit('did-start-navigation', { isSameDocument: false, isMainFrame: true });
  sender.emit('did-navigate');
  expect(original()).toBe(false);
  expect(admit(frame)()).toBe(true);
});

it('keeps a pending device call on the admitted link when the same controller reconnects', async () => {
  const { getDeviceLinkInvokeContext } = await import('../../device-link/invoke-context');
  const { setCurrentDbClient, clearCurrentDbClient } = await import('../../localDb/client/current');
  const { commitVolatileAppSession } = await import('../../appSessionState');
  const { configureUserDataDir } = await import('../../userDataPath');
  const home = await mkdtemp(path.join(os.tmpdir(), 'template-link-'));
  let generation = 1, writes = 0;
  let detach = () => {};
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const channel = 'maker:schedule:create-from-template';
  try {
    configureUserDataDir(home);
    commitVolatileAppSession('cloud', 'account');
    setCurrentDbClient({} as never, 'account');
    const handle = async () => {
      const check = templateSender(true, getDeviceLinkInvokeContext()?.controllerDeviceId, () => false);
      entered.resolve();
      await resume.promise;
      check();
      writes++;
      return 'created';
    };
    const dispatch = createInboundDispatch({
      readDeviceLinkSettings: () => ({ remoteControlEnabled: true, revokedControllers: [] }),
      captureMemberAccess: () => () => {}, noteControllerAccessAllowed() {}, noteControllerAccessDenied() {},
      syncRemoteControlAccessGeneration: () => 1, broadcastTap, setBroadcastTapListener: broadcastTap.setBroadcastTapListener,
      dispatchLocalInvoke: handle, hasRemoteBotSessionLookup: () => false, assertRemoteBotInvocationAllowed: async () => {},
      projectRemoteSessionResult: async (_channel: string, result: unknown) => result,
    } as never);
    detach = () => dispatch.attachDaemonInboundBridge(null);
    dispatch.attachDaemonInboundBridge({ isOnline: () => true, getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => generation, sendPush() {} });
    const accept = () => dispatch.noteDaemonInboundLinkAccepted({ connectionEpoch: 1, linkGeneration: generation,
      srcDeviceId: 'phone', controllerName: 'phone', capabilities: [] });
    accept();
    const request = dispatch.dispatchDaemonBusinessInvoke('phone', channel, [builtin]);
    await Promise.race([entered.promise, request.then(() => { throw Error('handler skipped'); })]);
    dispatch.noteDaemonInboundLinkClosed('phone', 1, generation++);
    accept();
    resume.resolve();
    await expect(request).rejects.toThrow();
    expect(writes).toBe(0);
    await expect(dispatch.dispatchDaemonBusinessInvoke('phone', channel, [builtin])).resolves.toBe('created');
    expect(writes).toBe(1);
  } finally {
    resume.resolve();
    detach();
    clearCurrentDbClient();
    await rm(home, { recursive: true, force: true });
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['Asia/Seoul', 'America/New_York'])(
  'resolves built-in template timezone to host runtime timezone %s unless overridden',
  (hostTimezone) => {
    vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockReturnValue({
      locale: 'en-US',
      calendar: 'gregory',
      numberingSystem: 'latn',
      timeZone: hostTimezone,
    });
    expect(parseScheduleTemplate({ templateId: 'pr-gatekeeper' }).timezone).toBe(hostTimezone);
    expect(
      parseScheduleTemplate({
        templateId: 'pr-gatekeeper',
        overrides: { timezone: 'Europe/Berlin' },
      }).timezone,
    ).toBe('Europe/Berlin');
  },
);
