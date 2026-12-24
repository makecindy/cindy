import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { app } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getAppPath: vi.fn(),
    getPath: vi.fn(),
  },
}));

vi.mock('node:child_process', () => ({
  spawn: h.spawn,
  execFile: h.execFile,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));

type FakeNativeProcess = Omit<
  ChildProcessByStdio<Writable, Readable, Readable>,
  'stdin' | 'stdout' | 'stderr'
> & {
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  emit(event: 'exit', code: number | null, signal: NodeJS.Signals | null): boolean;
  emit(event: 'error', error: Error): boolean;
};

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers();
  Object.defineProperty(process, 'resourcesPath', {
    value: '/Applications/XDMaker.app/Contents/Resources',
    configurable: true,
  });
  h.spawn.mockReset();
  h.execFile.mockReset();
});

afterEach(() => {
  Object.defineProperty(app, 'isPackaged', { value: true, configurable: true });
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('MacComputerPermissionGuideNativeHost', () => {
  it('attaches one card to System Settings and guides inside its list without blocking the drop', () => {
    const source = fs.readFileSync(
      new URL(
        '../../../../native/computer-permission-guide/macos-computer-permission-guide-helper.swift',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).toContain('guideCardFrame(size: size, settingsFrame: settingsFrame, visibleFrame: screen?.visibleFrame)');
    expect(source).toContain('case zhTW = "zh-TW"');
    expect(source).toContain('readyTitle: "Computer Use 已準備就緒"');
    expect(source).toContain('setAccessibilityLabel("CuaDriver")');
    expect(source).not.toContain('setAccessibilityLabel("Computer Use")');
    expect(source).toContain('overlayPanel.ignoresMouseEvents = true');
    expect(source).toContain('override func hitTest(_ point: NSPoint) -> NSView? { nil }');
    expect(source).toContain('extra: remoteName.map { [$0] } ?? ["CuaDriver"]');
    expect(source).not.toContain('SwitchGuideController');
    const overlay = source.slice(
      source.indexOf('private func placeOverlay('),
      source.indexOf('private func resolveModalSheetState'),
    );
    expect(overlay).toContain('hidden: Bool');
    expect(overlay).toContain('if isDragging, let snapshot');
    expect(overlay).toContain('let switchTarget');
    expect(source).toContain('hidden: hasModalSheet || complete');
  });

  it('detects auth modals from AX modal relationships instead of window count', () => {
    const source = fs.readFileSync(
      new URL(
        '../../../../native/computer-permission-guide/macos-computer-permission-guide-helper.swift',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).toContain('kAXChildrenAttribute');
    expect(source).toContain('kAXSheetRole');
    expect(source).toContain('kAXModalAttribute');
    expect(source).toContain('AXIsProcessTrusted()');
    expect(source).toContain('systemSettingsAttachedSheetCandidates');
    expect(source).toContain('didEstablishFallbackWindowBaseline');
    expect(source).toContain('lastDropAt != nil || cardController.hasBeenDragged');
    expect(source).toContain('intersectionArea >= area * 0.9');
    expect(source).toContain('didEncounterUnavailableAttribute = true');
    expect(source).toContain('return didEncounterUnavailableAttribute ? nil : false');
    expect(source).not.toContain('attribute: kAXChildrenAttribute as CFString\n        ) ?? []');
    expect(source).not.toContain('layerZeroCount');

    const resolver = source.slice(
      source.indexOf('private func resolveModalSheetState'),
      source.indexOf('private func coordinateScale'),
    );
    expect(resolver).toContain(
      'fallbackModalWindowIDs = info.attachedSheetCandidateWindowIDs',
    );
    expect(resolver).toContain(
      'if !hadTrackedFallbackModal && fallbackModalWindowIDs.isEmpty',
    );
    expect(resolver.indexOf('if authSheetVisible')).toBeLessThan(
      resolver.indexOf('if !didEstablishFallbackWindowBaseline'),
    );
  });

  it('uses app locale copy and appearance-aware colors in the native helper', () => {
    const source = fs.readFileSync(
      new URL(
        '../../../../native/computer-permission-guide/macos-computer-permission-guide-helper.swift',
        import.meta.url,
      ),
      'utf8',
    );

    expect(source).toContain('case ja');
    expect(source).toContain('case ko');
    expect(source).toContain('GuideLocale(rawValue: CommandLine.arguments[2])');
    expect(source).not.toContain('usesChineseCopy');
    expect(source).toContain('effectiveAppearance.bestMatch(from: [.darkAqua, .aqua])');
    expect(source).toContain('NSColor.separatorColor.cgColor');
    expect(source).toContain('viewDidChangeEffectiveAppearance()');
    expect(source).not.toContain('layer?.backgroundColor = NSColor.white.cgColor');
  });

  it('quotes bundle paths passed from find to both macOS signing flows', () => {
    const source = fs.readFileSync(
      new URL('../../../../scripts/ci/lib.mjs', import.meta.url),
      'utf8',
    );

    expect(source).toContain('${signBase} "{}" \\\\;');
    expect(source).toContain('"${helperEntitlementsPath}" "{}" \\\\;');
    expect(source).not.toContain('${signBase} {} \\\\;');
    expect(source).not.toContain('"${helperEntitlementsPath}" {} \\\\;');
  });

  it.each([
    ['27.2.9', false],
    ['27.3', true],
    ['27.10.0', true],
    ['28.0', true],
  ])('chooses the remote desktop permission guide for macOS %s', async (version, modern) => {
    vi.stubGlobal('process', {
      ...process, resourcesPath: process.resourcesPath, platform: 'darwin', getSystemVersion: () => version,
    });
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const { MacComputerPermissionGuideNativeHost } = await import(
      '../MacComputerPermissionGuideNativeHost.js'
    );
    const remoteDesktopName = 'Cindy Remote Desktop';
    const host = new MacComputerPermissionGuideNativeHost({ ...createOptions(), remoteDesktopName });
    const bundle = '/state/CindyRemoteDaemon.app';
    const shown = host.show(bundle, emptyState(), 'en');
    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn.mock.calls[0][1]).toEqual([
      bundle, 'en', remoteDesktopName, ...(modern ? ['--protection-override'] : []),
    ]);
    child.stdout.write('{"type":"ready"}\n');
    await expect(shown).resolves.toBe(true);
    host.dismiss();
  });

  it('starts the packaged helper and sends permission state after ready', async () => {
    const child = createFakeChild();
    const writes: string[] = [];
    child.stdin.on('data', (chunk) => writes.push(chunk.toString()));
    h.spawn.mockReturnValue(child);
    const { MacComputerPermissionGuideNativeHost } = await import(
      '../MacComputerPermissionGuideNativeHost.js'
    );
    const host = new MacComputerPermissionGuideNativeHost(createOptions());
    const showPromise = host.show('/tmp/Computer Use.app', {
      accessibilityGranted: false,
      screenRecordingGranted: false,
      draggedAccessibility: true,
      draggedScreenRecording: false,
    }, 'ja');

    await vi.advanceTimersByTimeAsync(0);
    expect(h.spawn).toHaveBeenCalledWith(
      path.join(
        '/Applications/XDMaker.app/Contents/Resources',
        'tools',
        'computer-permission-guide',
        'xdt-macos-computer-permission-guide-helper',
      ),
      ['/tmp/Computer Use.app', 'ja'],
      { stdio: ['pipe', 'pipe', 'pipe'] },
    );
    child.stdout.write('{"type":"ready"}\n');
    await expect(showPromise).resolves.toBe(true);
    expect(writes).toContain(`${JSON.stringify({
      type: 'update',
      accessibilityGranted: false,
      screenRecordingGranted: false,
      draggedAccessibility: true,
      draggedScreenRecording: false,
    })}\n`);
  });

  it('forwards native drag lifecycle and close events', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const options = createOptions();
    const { MacComputerPermissionGuideNativeHost } = await import(
      '../MacComputerPermissionGuideNativeHost.js'
    );
    const host = new MacComputerPermissionGuideNativeHost(options);
    const showPromise = host.show('/tmp/Computer Use.app', emptyState());
    await vi.advanceTimersByTimeAsync(0);
    child.stdout.write('{"type":"ready"}\n');
    await showPromise;

    child.stdout.write('{"type":"drag-began","permission":"accessibility"}\n');
    child.stdout.write('{"type":"drag-ended","permission":"accessibility","operation":1}\n');
    child.stdout.write('{"type":"attached","systemX":10,"systemY":20,"systemWidth":900,"systemHeight":600}\n');
    child.stdout.write('{"type":"close-requested"}\n');

    expect(options.onDragBegan).toHaveBeenCalledWith('accessibility');
    expect(options.onDragEnded).toHaveBeenCalledWith('accessibility', 1);
    expect(options.onAttached).toHaveBeenCalledOnce();
    expect(options.onCloseRequested).toHaveBeenCalledOnce();
  });

  it('fails closed when the helper never becomes ready', async () => {
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const { MacComputerPermissionGuideNativeHost } = await import(
      '../MacComputerPermissionGuideNativeHost.js'
    );
    const host = new MacComputerPermissionGuideNativeHost(createOptions());
    const showPromise = host.show('/tmp/Computer Use.app', emptyState());

    await vi.advanceTimersByTimeAsync(3_000);

    await expect(showPromise).resolves.toBe(false);
    expect(child.kill).toHaveBeenCalledOnce();
  });

  it('joins concurrent dev helper preparation and retries after a failed build', async () => {
    Object.defineProperty(app, 'isPackaged', { value: false, configurable: true });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(app.getAppPath).mockReturnValue('/tmp/cindy-app');
    vi.mocked(app.getPath).mockReturnValue('/tmp/cindy-user-data');
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => String(target).endsWith('.swift'));
    vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('swift-source'));
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'chmodSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

    let finishBuild:
      | ((error: Error | null, stdout?: string, stderr?: string) => void)
      | null = null;
    h.execFile.mockImplementation((_command, _args, _options, callback) => {
      finishBuild = callback as (error: Error | null, stdout?: string, stderr?: string) => void;
      return new EventEmitter();
    });
    const child = createFakeChild();
    h.spawn.mockReturnValue(child);
    const { MacComputerPermissionGuideNativeHost, prewarmMacComputerPermissionGuideHelper } =
      await import('../MacComputerPermissionGuideNativeHost.js');

    prewarmMacComputerPermissionGuideHelper();
    const showPromise = new MacComputerPermissionGuideNativeHost(createOptions()).show(
      '/tmp/Computer Use.app',
      emptyState(),
    );
    expect(h.execFile).toHaveBeenCalledOnce();
    const buildCallback = finishBuild as unknown as ((
      error: Error | null,
      stdout?: string,
      stderr?: string,
    ) => void);
    buildCallback(new Error('swiftc failed'), '', '');
    await expect(showPromise).resolves.toBe(false);

    prewarmMacComputerPermissionGuideHelper();
    expect(h.execFile).toHaveBeenCalledTimes(2);
  });

  it('does not spawn a helper after dismissal while binary preparation is pending', async () => {
    Object.defineProperty(app, 'isPackaged', { value: false, configurable: true });
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    vi.mocked(app.getAppPath).mockReturnValue('/tmp/cindy-app');
    vi.mocked(app.getPath).mockReturnValue('/tmp/cindy-user-data');
    vi.spyOn(fs, 'existsSync').mockImplementation((target) => String(target).endsWith('.swift'));
    vi.spyOn(fs, 'readFileSync').mockReturnValue(Buffer.from('swift-source'));
    vi.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'chmodSync').mockImplementation(() => undefined);
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => undefined);

    let finishBuild:
      | ((error: Error | null, stdout?: string, stderr?: string) => void)
      | null = null;
    h.execFile.mockImplementation((_command, _args, _options, callback) => {
      finishBuild = callback as (error: Error | null, stdout?: string, stderr?: string) => void;
      return new EventEmitter();
    });
    const { MacComputerPermissionGuideNativeHost } = await import(
      '../MacComputerPermissionGuideNativeHost.js'
    );
    const host = new MacComputerPermissionGuideNativeHost(createOptions());
    const showPromise = host.show('/tmp/Computer Use.app', emptyState());
    await Promise.resolve();
    expect(h.execFile).toHaveBeenCalledOnce();

    host.dismiss();
    const buildCallback = finishBuild as unknown as ((
      error: Error | null,
      stdout?: string,
      stderr?: string,
    ) => void);
    buildCallback(null, '', '');

    await expect(showPromise).resolves.toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

function emptyState() {
  return {
    accessibilityGranted: false,
    screenRecordingGranted: false,
    draggedAccessibility: false,
    draggedScreenRecording: false,
  };
}

function createOptions() {
  return {
    onCloseRequested: vi.fn(),
    onCompleted: vi.fn(),
    onAttached: vi.fn(),
    onDragBegan: vi.fn(),
    onDragEnded: vi.fn(),
  };
}

function createFakeChild(): FakeNativeProcess {
  const emitter = new EventEmitter() as FakeNativeProcess;
  Object.assign(emitter, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    kill: vi.fn(() => {
      Object.assign(emitter, { killed: true });
      return true;
    }),
  });
  return emitter;
}
