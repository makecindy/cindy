import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DEFAULT_MENUBAR_SETTINGS, type MenubarHelperMessage } from '../../../shared/menubarQuota.js';
import type { AgentIslandSessionSnapshot } from '../../../shared/agentIsland.js';
import { buildMenubarActivities } from '../activity.js';
import { emptyMenubarInputs } from '../collect.js';
import { buildMenubarView } from '../snapshot.js';
import { MacMenubarNativeHost } from '../MacMenubarNativeHost.js';
import { MENUBAR_HARNESS_LOGOS } from '../logos.js';
import { buildMenubarUiStrings } from '../strings.js';

const mocks = vi.hoisted(() => ({
  spawn: vi.fn(), execFile: vi.fn(),
  app: { isPackaged: true, getPath: vi.fn(), getAppPath: () => '/fixture/app' },
}));
vi.mock('electron', () => ({ app: mocks.app }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn, execFile: mocks.execFile }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn(), info: vi.fn() }) }));

const resourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
beforeEach(() => {
  vi.useFakeTimers();
  mocks.spawn.mockReset();
  mocks.execFile.mockReset();
  mocks.app.isPackaged = true;
  Object.defineProperty(process, 'resourcesPath', { value: '/fixture/Resources', configurable: true });
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (resourcesPath) Object.defineProperty(process, 'resourcesPath', resourcesPath);
  else Reflect.deleteProperty(process, 'resourcesPath');
});

it.each(['exit', 'process-error', 'stdin-error'])('closes the panel lease on %s without bypassing restart backoff', async reason => {
  const children: ReturnType<typeof childProcess>[] = [];
  mocks.spawn.mockImplementation(() => {
    const child = childProcess();
    children.push(child);
    return child;
  });
  const view = buildMenubarView({ ...emptyMenubarInputs(Date.now(), 'Fixture'),
    nowMs: Date.now(), locale: 'en', moneySymbol: '$', settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS, uiStrings: buildMenubarUiStrings([], key => key, 'en'), t: key => key,
  });
  const onMessage = vi.fn((message: MenubarHelperMessage) => {
    if (message.type === 'panel' && !message.open) host.publish(view);
  });
  const host = new MacMenubarNativeHost({ onMessage });
  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  const first = children[0];
  first.stdout.write('{"type":"ready"}\n{"type":"panel","open":true}\n');
  expect(onMessage).toHaveBeenLastCalledWith({ type: 'panel', open: true });
  if (reason === 'exit') first.emit('exit', 1, null);
  else if (reason === 'process-error') first.emit('error', new Error('lost'));
  else first.stdin.emit('error', new Error('broken pipe'));
  expect(onMessage).toHaveBeenLastCalledWith({ type: 'panel', open: false });
  expect(host.running).toBe(false);
  await vi.advanceTimersByTimeAsync(999);
  expect(mocks.spawn).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  const second = children[1];
  second.stdout.write('{"type":"ready"}\n');
  expect(host.running).toBe(true);
  const commands = second.stdin.read().toString().trim().split('\n').map((line: string) => JSON.parse(line));
  expect(commands.map((command: { type: string }) => command.type)).toEqual(['update']);
  second.stdout.write('{"type":"panel","open":true}\n');
  const count = onMessage.mock.calls.length;
  first.emit('exit', 1, null);
  expect(onMessage).toHaveBeenCalledTimes(count);
  host.stop();
  second.emit('exit', 0, null);
  expect(onMessage).toHaveBeenCalledTimes(count);
});

it('upgrades an identity-less dev cache and keeps subsequent builds isolated by profile', async () => {
  mocks.app.isPackaged = false;
  const source = Buffer.from('fixture Swift source');
  const files = new Map<string, string>();
  const binaryFor = (profile: string) => path.join(profile, 'menubar', 'xdt-macos-menubar-helper');
  const firstProfile = '/fixture/profile-one';
  const oldHash = createHash('sha256').update(source).digest('hex');
  files.set(`${binaryFor(firstProfile)}.sha256`, oldHash);
  mocks.app.getPath.mockReturnValue(firstProfile);
  vi.spyOn(fs, 'existsSync').mockReturnValue(true);
  vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'chmodSync').mockImplementation(() => undefined);
  vi.spyOn(fs, 'statSync').mockReturnValue({ mtimeMs: 1, size: 1 } as fs.Stats);
  vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor) => {
    const name = String(file);
    if (name.endsWith('.swift')) return source;
    if (path.basename(name) === 'Info.plist') return '<plist><dict><key>CFBundleIdentifier</key><string>$(PRODUCT_BUNDLE_IDENTIFIER)</string></dict></plist>';
    return files.get(name) ?? '';
  }) as typeof fs.readFileSync);
  vi.spyOn(fs, 'writeFileSync').mockImplementation((file, data) => { files.set(String(file), String(data)); });
  const identities: string[] = [];
  mocks.execFile.mockImplementation((_file, args: string[], _options, done: (error: null) => void) => {
    const section = args.indexOf('__info_plist');
    expect(section).toBeGreaterThan(0);
    const plist = files.get(args[section + 2])!;
    identities.push(plist.match(/<string>([^<]+)<\/string>/)![1]);
    queueMicrotask(() => done(null));
    return new EventEmitter();
  });
  const prepare = async () => {
    new MacMenubarNativeHost({ onMessage: vi.fn() }).prepare();
    await vi.advanceTimersByTimeAsync(0);
  };
  await prepare();
  expect(identities).toHaveLength(1);
  expect(files.get(`${binaryFor(firstProfile)}.sha256`)).not.toBe(oldHash);
  await prepare();
  expect(identities).toHaveLength(1);
  mocks.app.getPath.mockReturnValue('/fixture/profile-two');
  await prepare();
  expect(identities).toHaveLength(2);
  expect(identities[0]).not.toBe(identities[1]);
  expect(identities.every(id => /^[a-zA-Z0-9.-]+$/.test(id))).toBe(true);
});

it('keeps emoji intact at the 240-char preview boundary and writes well-formed JSON lines to the helper', async () => {
  const child = childProcess();
  mocks.spawn.mockReturnValue(child);
  const boundaryPreview = `${'a'.repeat(239)}🚀 tail`;
  const sessions: AgentIslandSessionSnapshot[] = [
    {
      sessionId: 's-emoji',
      title: 'Emoji boundary task',
      projectName: 'cindy',
      detail: boundaryPreview,
      compactDetail: boundaryPreview,
      phase: 'running',
      workingPhase: 'replying',
      agentKind: 'codex',
      permissionAction: null,
      attention: false,
      activityLines: [],
      messagePreview: { id: 'm1', kind: 'assistant', text: boundaryPreview },
      startedAt: 1_000,
      lastActivityAt: 2_000,
    },
    {
      sessionId: 's-lone',
      title: `Raw lone \ud83d surrogate`,
      projectName: 'cindy',
      detail: `detail \ude00 text`,
      compactDetail: '',
      phase: 'completed',
      agentKind: 'claude-code',
      permissionAction: null,
      attention: true,
      activityLines: [],
      messagePreview: null,
      startedAt: 1_000,
      lastActivityAt: 3_000,
    },
  ];
  const activities = buildMenubarActivities(sessions, false, (key) => key);
  const view = {
    ...buildMenubarView({
      ...emptyMenubarInputs(Date.now(), 'Fixture'),
      nowMs: Date.now(),
      locale: 'en',
      moneySymbol: '$',
      settings: DEFAULT_MENUBAR_SETTINGS,
      harnessLogos: MENUBAR_HARNESS_LOGOS,
      uiStrings: buildMenubarUiStrings([], (key) => key, 'en'),
      t: (key) => key,
    }),
    activities,
  };
  const host = new MacMenubarNativeHost({ onMessage: vi.fn() });
  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  child.stdout.write('{"type":"ready"}\n');
  const rawLine = child.stdin.read().toString('utf8').trim();
  const loneSurrogateEscape = /\\ud[89ab][0-9a-f]{2}(?!\\ud[c-f][0-9a-f]{2})|(?<!\\ud[89ab][0-9a-f]{2})\\ud[c-f][0-9a-f]{2}/i;
  expect(rawLine).not.toMatch(loneSurrogateEscape);
  const parsed = JSON.parse(rawLine) as { type: string; view: { activities: Array<{ sessionId: string; title: string; preview: string }> } };
  expect(parsed.type).toBe('update');
  expectAllStringsWellFormed(parsed);
  expect(parsed.view.activities[0]?.preview).toBe(`${'a'.repeat(239)}🚀`);
  expect(parsed.view.activities[1]?.title).toBe('Raw lone \ufffd surrogate');
  expect(parsed.view.activities[1]?.preview).toBe('detail \ufffd text');
  host.stop();
});

it('isolates per-child stdout buffers when a replaced helper emits partial and complete lines', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  mocks.spawn.mockImplementation(() => {
    const child = childProcess();
    children.push(child);
    return child;
  });
  const view = buildMenubarView({
    ...emptyMenubarInputs(Date.now(), 'Fixture'),
    nowMs: Date.now(),
    locale: 'en',
    moneySymbol: '$',
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings([], (key) => key, 'en'),
    t: (key) => key,
  });
  const onMessage = vi.fn();
  const host = new MacMenubarNativeHost({ onMessage });

  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  const first = children[0]!;
  first.stdout.write('{"type":"ready"');

  host.suspend();
  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  const second = children[1]!;

  second.stdout.write('{"type":');
  first.stdout.write('}\n{"type":"open-app"}\n');
  second.stdout.write('"ready"}\n{"type":"open-ses');
  first.stdout.write('{"type":"refresh"}\n');
  second.stdout.write('sion","sessionId":"s-42"}\n');

  expect(host.running).toBe(true);
  expect(onMessage.mock.calls).toEqual([[{ type: 'open-session', sessionId: 's-42' }]]);
  host.stop();
});

it('stops processing remaining lines in a chunk when onMessage re-entrantly replaces the child', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  mocks.spawn.mockImplementation(() => {
    const child = childProcess();
    children.push(child);
    return child;
  });
  const view = buildMenubarView({
    ...emptyMenubarInputs(Date.now(), 'Fixture'),
    nowMs: Date.now(),
    locale: 'en',
    moneySymbol: '$',
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings([], (key) => key, 'en'),
    t: (key) => key,
  });
  const received: MenubarHelperMessage[] = [];
  const host = new MacMenubarNativeHost({
    onMessage(message) {
      received.push(message);
      if (message.type === 'open-app') {
        host.suspend();
        host.publish(view);
      }
    },
  });

  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  const first = children[0]!;
  first.stdout.write('{"type":"ready"}\n');
  first.stdout.write('{"type":"open-app"}\n{"type":"refresh"}\n');
  await vi.advanceTimersByTimeAsync(0);

  expect(children).toHaveLength(2);
  expect(received).toEqual([{ type: 'open-app' }]);
  const second = children[1]!;
  second.stdout.write('{"type":"ready"}\n{"type":"open-session","sessionId":"s-next"}\n');
  expect(host.running).toBe(true);
  expect(received).toEqual([
    { type: 'open-app' },
    { type: 'open-session', sessionId: 's-next' },
  ]);
  host.stop();
});

it('ignores late ready and action lines after start timeout or stop', async () => {
  const children: ReturnType<typeof childProcess>[] = [];
  mocks.spawn.mockImplementation(() => {
    const child = childProcess();
    children.push(child);
    return child;
  });
  const view = buildMenubarView({
    ...emptyMenubarInputs(Date.now(), 'Fixture'),
    nowMs: Date.now(),
    locale: 'en',
    moneySymbol: '$',
    settings: DEFAULT_MENUBAR_SETTINGS,
    harnessLogos: MENUBAR_HARNESS_LOGOS,
    uiStrings: buildMenubarUiStrings([], (key) => key, 'en'),
    t: (key) => key,
  });
  const onMessage = vi.fn();
  const host = new MacMenubarNativeHost({ onMessage });

  host.publish(view);
  await vi.advanceTimersByTimeAsync(0);
  const first = children[0]!;
  await vi.advanceTimersByTimeAsync(2_500);
  expect(host.running).toBe(false);

  first.stdout.write('{"type":"ready"}\n{"type":"open-app"}\n');
  expect(host.running).toBe(false);
  expect(first.stdin.read()).toBeNull();
  expect(onMessage).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_000);
  expect(children).toHaveLength(2);
  const second = children[1]!;
  host.stop();
  second.stdin.read();
  second.stdout.write('{"type":"ready"}\n{"type":"open-app"}\n');
  expect(host.running).toBe(false);
  expect(second.stdin.read()).toBeNull();
  expect(onMessage).not.toHaveBeenCalled();
});

function expectAllStringsWellFormed(value: unknown): void {
  if (typeof value === 'string') {
    expect(value.isWellFormed()).toBe(true);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) expectAllStringsWellFormed(item);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      expect(key.isWellFormed()).toBe(true);
      expectAllStringsWellFormed(nested);
    }
  }
}

function childProcess() {
  const child = new EventEmitter() as ChildProcessByStdio<Writable, Readable, Readable> & {
    killed: boolean;
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = vi.fn(() => { child.killed = true; return true; });
  return child;
}
