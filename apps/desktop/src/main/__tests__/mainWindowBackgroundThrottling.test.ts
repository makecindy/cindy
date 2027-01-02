import { EventEmitter } from 'node:events';
import { stripTypeScriptTypes } from 'node:module';
import {
  broadcastWindowHiddenState,
  installWindowHiddenBroadcast,
  resetSystemDisplayInactiveForTests,
} from '../windowHiddenBroadcast';
import { setAwayCoverActive } from '../remote-desktop/privacyScreenPresence';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { runInNewContext } from 'node:vm';
import { MCP_APP_RETENTION_V2_ARGUMENT } from '../../shared/mcpAppRetentionFlag';
import {
  hasAnySessionInTurn,
  isTerminalTurnErrorEvent,
  SessionTurnActivityTracker,
  TURN_IDLE_THROTTLE_RESTORE_GRACE_MS,
} from '../maker-ipc/sessionTurnActivityTracker';
import type { AgentEvent } from '@cindy/maker-core';

const sourcePath = resolve(__dirname, '..', 'bootstrap-electron.ts');
const source = readFileSync(sourcePath, 'utf8').replace(/\r\n?/g, '\n');

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function toPosix(p: string): string {
  return p.split(sep).join('/');
}

describe('主 BrowserWindow 后台节流', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  function mainWindowWebPreferencesSource(): string {
    const match = source.match(
      /const mainWindow = new BrowserWindow\(\{[\s\S]*?webPreferences:\s*\{([\s\S]*?)\n\s*\},\n\s*\}\);/,
    );
    if (!match) throw new Error('mainWindow webPreferences block not found');
    return match[1];
  }

  it('主 renderer 窗口创建时默认允许后台节流', () => {
    const webPreferencesSource = mainWindowWebPreferencesSource();
    expect(webPreferencesSource).toMatch(/backgroundThrottling:\s*true/);
    expect(webPreferencesSource).not.toMatch(/backgroundThrottling:\s*false/);
  });

  it.each([false, true])('passes retention v2 to the main window preload when enabled (%s)', mcpAppRetentionV2Enabled => {
    const preferences = runInNewContext('({' + mainWindowWebPreferencesSource() + '})', {
      __dirname,
      path: { join },
      process: { platform: 'linux', env: {} },
      winBackdropConfig: {},
      createWindowBackdropMaterialArgument: () => '--backdrop=none',
      createVoiceGlobalShortcutSupportedArgument: () => '--voice-shortcut=false',
      supportsGlobalVoiceShortcut: () => false,
      gpuFallback: false,
      cloudWindowArguments: () => [],
      hostClientMode: false,
      persistedTheme: undefined,
      serviceSetupAvailable: false,
      hostSwitchOffered: false,
      mcpAppRetentionV2Enabled,
      MCP_APP_RETENTION_V2_ARGUMENT,
      networkFileKeyArguments: () => ['--network-key'],
      LOCKED_SECURE_WEB_PREFERENCES: {},
    }) as { preload: string; additionalArguments: string[] };
    expect(preferences.preload).toBe(join(__dirname, 'preload.js'));
    expect(preferences.additionalArguments).toContain('--network-key');
    expect(preferences.additionalArguments.filter(arg => arg === MCP_APP_RETENTION_V2_ARGUMENT))
      .toEqual(mcpAppRetentionV2Enabled ? [MCP_APP_RETENTION_V2_ARGUMENT] : []);
  });

  it('active turn 期间通过 webContents 运行态切换后台节流', () => {
    expect(source).toContain('function setMainWindowBackgroundThrottlingForActiveTurn(hasRunningTurn: boolean): void');
    expect(source).toContain('const nextAllowed = !mainWindowHasRunningTurn && !mainWindowHasVoiceCall && !mainWindowHasWakeListener && !mainWindowHasLiveProjection;');
    expect(source).toMatch(/setBackgroundThrottling\(\s*mainWindowBackgroundThrottlingAllowed,?\s*\)/);
    expect(source).not.toContain('isRemoteDesktopVideoActive');
    expect(source).toMatch(/registerRemoteDesktopIpc\(\s*isGlobalVoiceInputOverlaySender,\s*\{/);
    expect(source).toContain('onAnySessionTurnKeepaliveChange: (isRunning) => {');
    expect(source).toContain('setMainWindowBackgroundThrottlingForActiveTurn(isRunning);');
    expect(source).toContain('notifyUpdateAutoRelaunchBusyStateChanged();');
  });

  it.each(['turn', 'voice', 'wake'] as const)('restores a hidden main window after the last %s keepalive', (last) => {
    let allowed = true;
    const setBackgroundThrottling = vi.fn((value: boolean) => { allowed = value; });
    const mainWindowRef = {
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, getBackgroundThrottling: () => allowed, setBackgroundThrottling },
    };
    const restoreHiddenWindowVisibility = vi.fn(() => { expect(allowed).toBe(true); });
    const start = source.indexOf('function applyMainWindowBackgroundThrottling');
    const end = source.indexOf('function focusMainWindow', start);
    const wakeListener = source.match(/getWakeWordService\(\)\.onListeningChanged\(([\s\S]*?\n  \})\);/);
    if (!wakeListener) throw new Error('wake listener not found');
    const policy = runInNewContext(stripTypeScriptTypes(source.slice(start, end)) + `
      ({ apply: applyMainWindowBackgroundThrottling,
         turn: setMainWindowBackgroundThrottlingForActiveTurn,
         voice: setMainWindowBackgroundThrottlingForVoiceCall,
         wake: ${wakeListener[1]} })
    `, {
      mainWindowRef,
      mainWindowBackgroundThrottlingAllowed: true,
      mainWindowHasRunningTurn: false,
      mainWindowHasVoiceCall: false,
      mainWindowHasWakeListener: false,
      mainWindowHasLiveProjection: false,
      restoreHiddenWindowVisibility,
    }) as { apply(): void; turn(active: boolean): void; voice(active: boolean): void; wake(active: boolean): void };

    policy.apply();
    policy.turn(true);
    policy.voice(true);
    if (last === 'wake') {
      policy.wake(true);
      policy.voice(false);
      policy.turn(false);
    } else {
      policy[last === 'turn' ? 'voice' : 'turn'](false);
    }
    expect(allowed).toBe(false);
    expect(restoreHiddenWindowVisibility).not.toHaveBeenCalled();

    policy[last](false);
    policy[last](false);
    policy.apply();
    expect(setBackgroundThrottling.mock.calls).toEqual([[true], [false], [true], [true]]);
    expect(restoreHiddenWindowVisibility).toHaveBeenCalledExactlyOnceWith(mainWindowRef);
  });

  it('逻辑 turn 在 terminal broadcast 后立即 idle，但后台节流 keepalive 保留 grace', () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const tracker = new SessionTurnActivityTracker();
    tracker.setTurnKeepaliveChangeListener((isRunning) => changes.push(isRunning));

    tracker.setSessionInTurn('session-a', true);
    tracker.scheduleIdleAfterTerminalBroadcast('session-a');

    expect(tracker.anySessionInTurn()).toBe(false);
    expect(changes).toEqual([false, true]);
    vi.advanceTimersByTime(TURN_IDLE_THROTTLE_RESTORE_GRACE_MS - 1);
    expect(tracker.anySessionInTurn()).toBe(false);
    expect(changes).toEqual([false, true]);

    vi.advanceTimersByTime(1);

    expect(tracker.anySessionInTurn()).toBe(false);
    expect(changes).toEqual([false, true, false]);
  });

  it('多 session 聚合、新 turn 和 close 都会正确处理 idle timer', () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const tracker = new SessionTurnActivityTracker();
    tracker.setTurnKeepaliveChangeListener((isRunning) => changes.push(isRunning));

    tracker.setSessionInTurn('session-a', true);
    tracker.setSessionInTurn('session-b', true);
    tracker.scheduleIdleAfterTerminalBroadcast('session-a');
    expect(tracker.isSessionInTurn('session-a')).toBe(false);
    expect(tracker.anySessionInTurn()).toBe(true);
    vi.advanceTimersByTime(TURN_IDLE_THROTTLE_RESTORE_GRACE_MS);

    expect(tracker.isSessionInTurn('session-a')).toBe(false);
    expect(tracker.anySessionInTurn()).toBe(true);
    expect(changes).toEqual([false, true]);

    tracker.scheduleIdleAfterTerminalBroadcast('session-b');
    expect(tracker.anySessionInTurn()).toBe(false);
    vi.advanceTimersByTime(TURN_IDLE_THROTTLE_RESTORE_GRACE_MS / 2);
    tracker.setSessionInTurn('session-b', true);
    vi.advanceTimersByTime(TURN_IDLE_THROTTLE_RESTORE_GRACE_MS);

    expect(tracker.anySessionInTurn()).toBe(true);

    tracker.scheduleIdleAfterTerminalBroadcast('session-b');
    tracker.deleteSession('session-b');
    vi.advanceTimersByTime(TURN_IDLE_THROTTLE_RESTORE_GRACE_MS);

    expect(tracker.anySessionInTurn()).toBe(false);
    expect(changes).toEqual([false, true, false]);
  });

  it('tracker 尚未收到 status 时会把 maker active session reservation 视为 busy', () => {
    const tracker = new SessionTurnActivityTracker();

    expect(tracker.anySessionInTurn()).toBe(false);
    expect(hasAnySessionInTurn(tracker, [{ isTurnRunning: () => true }])).toBe(true);
  });

  it('error event 只有 terminal 语义会释放 active turn', () => {
    const terminalError = {
      type: 'error',
      data: { message: 'event loop crashed', isTerminal: true },
    } satisfies AgentEvent;
    const retryableError = {
      type: 'error',
      data: { message: '401 retry-loop', isTerminal: false, willRetry: true },
    } satisfies AgentEvent;
    const legacyError = {
      type: 'error',
      data: { message: 'legacy producer without metadata' },
    } satisfies AgentEvent;

    expect(isTerminalTurnErrorEvent(terminalError)).toBe(true);
    expect(isTerminalTurnErrorEvent(retryableError)).toBe(false);
    expect(isTerminalTurnErrorEvent(legacyError)).toBe(true);
  });
});

describe('窗口可见性广播（装饰动画闸门的兜底信号）', () => {
  const broadcastSource = readFileSync(
    resolve(__dirname, '..', 'windowHiddenBroadcast.ts'),
    'utf8',
  ).replace(/\r\n?/g, '\n');

  it('按 BrowserWindow 显隐事件广播，判据同时覆盖 hide 与最小化', () => {
    expect(broadcastSource).toContain(
      'const hidden = !win.isVisible() || win.isMinimized();',
    );
    expect(broadcastSource).toContain('win.webContents.send(WINDOW_HIDDEN_CHANGE_CHANNEL, hidden);');
    for (const event of ['hide', 'show', 'minimize', 'restore']) {
      expect(broadcastSource).toContain(`win.on('${event}', emit);`);
    }
  });

  it('仅离开遮罩单独触发隐藏时补充窗口实际可见的标记', () => {
    const send = vi.fn();
    const isMinimized = vi.fn(() => false);
    const win = {
      isDestroyed: () => false, isVisible: () => true, isMinimized,
      webContents: { isDestroyed: () => false, send },
    } as unknown as Parameters<typeof broadcastWindowHiddenState>[0];
    const owner = {};
    try {
      broadcastWindowHiddenState(win);
      setAwayCoverActive(owner, true);
      broadcastWindowHiddenState(win);
      isMinimized.mockReturnValue(true);
      broadcastWindowHiddenState(win);
    } finally {
      setAwayCoverActive(owner, false);
    }
    expect(send.mock.calls).toEqual([
      ['window-hidden-change', false],
      ['window-hidden-change', true, false],
      ['window-hidden-change', true],
    ]);
  });

  it('锁屏或系统休眠时冻结动画，解锁和唤醒后恢复并在关窗时清理监听', () => {
    const winEmitter = new EventEmitter();
    const wcEmitter = new EventEmitter();
    const powerMonitor = new EventEmitter();
    const send = vi.fn();
    const win = Object.assign(winEmitter, {
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      webContents: Object.assign(wcEmitter, {
        isDestroyed: () => false,
        send,
      }),
    }) as unknown as Parameters<typeof installWindowHiddenBroadcast>[0];

    try {
      installWindowHiddenBroadcast(win, { powerMonitorSource: powerMonitor });

      powerMonitor.emit('lock-screen');
      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
      powerMonitor.emit('unlock-screen');

      expect(send.mock.calls).toEqual([
        ['window-hidden-change', true, false],
        ['window-hidden-change', true, false],
        ['window-hidden-change', true, false],
        ['window-hidden-change', false],
      ]);

      send.mockClear();
      winEmitter.emit('closed');
      powerMonitor.emit('lock-screen');
      expect(send).not.toHaveBeenCalled();
      expect(powerMonitor.listenerCount('lock-screen')).toBe(0);
      expect(powerMonitor.listenerCount('unlock-screen')).toBe(0);
      expect(powerMonitor.listenerCount('suspend')).toBe(0);
      expect(powerMonitor.listenerCount('resume')).toBe(0);

      const secondEmitter = new EventEmitter();
      const secondSend = vi.fn();
      const secondWin = Object.assign(secondEmitter, {
        isDestroyed: () => false,
        isVisible: () => true,
        isMinimized: () => false,
        webContents: Object.assign(new EventEmitter(), {
          isDestroyed: () => false,
          send: secondSend,
        }),
      }) as unknown as Parameters<typeof installWindowHiddenBroadcast>[0];
      installWindowHiddenBroadcast(secondWin, { powerMonitorSource: powerMonitor });
      powerMonitor.emit('lock-screen');
      secondEmitter.emit('closed');
      secondSend.mockClear();
      broadcastWindowHiddenState(secondWin);
      expect(secondSend.mock.calls).toEqual([['window-hidden-change', false]]);
    } finally {
      resetSystemDisplayInactiveForTests();
    }
  });

  it('页面加载完成后补发基线，避免 Renderer 惰性订阅错过隐藏态', () => {
    expect(broadcastSource).toContain("win.webContents.on('did-finish-load', emit);");
  });

  const BROADCAST_EXEMPT = new Map<string, string>([
    [
      'live-projection-window.ts',
      '直播投影由主窗口同步，沙箱内不运行脚本，无法接收可见性广播。被遮挡时仍需持续绘制供直播软件采集，关闭后销毁',
    ],
    [
      'region-screenshot/pageWindow.ts',
      '截图与贴图使用独立轻量入口，无常驻装饰动画；隐藏预热需要及时绘制首帧',
    ],
    [
      'remote-desktop/captureWindow.ts',
      '独立捕获页不加载聊天 Renderer 或装饰动画；只在媒体连接期间存在，停止时销毁',
    ],
    [
      'computer-permission-guide/window.ts',
      '权限引导窗与 backdrop 视图无常驻装饰动画',
    ],
    [
      'doc-tools/offscreenHtmlWindow.ts',
      '离屏截图和 PDF 窗从不显示、不加载 Cindy Renderer，装饰动画闸门不适用',
    ],
  ]);

  it('关闭了 backgroundThrottling 的窗口要么装广播，要么显式登记豁免', () => {
    const mainDir = resolve(__dirname, '..');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name === '__tests__') continue;
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (entry.name.endsWith('.ts')) out.push(full);
      }
      return out;
    };

    const countMatches = (text: string, re: RegExp): number => [...text.matchAll(re)].length;

    const offenders: string[] = [];
    for (const file of walk(mainDir)) {
      const content = stripComments(readFileSync(file, 'utf8'));
      const unthrottled = countMatches(content, /backgroundThrottling:\s*false/g);
      if (unthrottled === 0) continue;
      const rel = toPosix(relative(mainDir, file));
      if (BROADCAST_EXEMPT.has(rel)) continue;
      const installed = countMatches(content, /installWindowHiddenBroadcast\(\s*\w/g);
      if (installed < unthrottled) {
        offenders.push(`${rel}（关闭节流 ${unthrottled} 处，装了广播 ${installed} 处）`);
      }
    }

    expect(
      offenders,
      '以下文件里关闭 backgroundThrottling 的窗口数多于装了 installWindowHiddenBroadcast 的数量，' +
        '也没在 BROADCAST_EXEMPT 里登记豁免。若这些窗口的视图有常驻装饰动画，闸门会静默失效：\n' +
        offenders.join('\n'),
    ).toEqual([]);
  });

  it('主窗、语音浮窗与词典 toast 都装了广播', () => {
    expect(source).toContain('installWindowHiddenBroadcast(mainWindow);');

    const overlaySource = stripComments(
      readFileSync(resolve(__dirname, '..', 'voice-input', 'global.ts'), 'utf8').replace(/\r\n?/g, '\n'),
    );
    expect([...overlaySource.matchAll(/backgroundThrottling:\s*false/g)]).toHaveLength(2);
    expect([...overlaySource.matchAll(/installWindowHiddenBroadcast\(window\);/g)]).toHaveLength(2);
  });

  it('豁免清单里的文件确实存在且确实关闭了节流（防止豁免过期后静默失效）', () => {
    const mainDir = resolve(__dirname, '..');
    for (const [rel, reason] of BROADCAST_EXEMPT) {
      const content = stripComments(readFileSync(resolve(mainDir, rel), 'utf8'));
      expect(content, `${rel} 已不再关闭 backgroundThrottling，${reason} 这条豁免应删除`).toMatch(
        /backgroundThrottling:\s*false/,
      );
    }
  });
});
