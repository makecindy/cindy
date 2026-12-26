// @vitest-environment jsdom

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDefaultVoiceInputSettings } from '../../../../shared/voiceInputData';
import type { WaylandGlobalShortcutsStatus } from '../../../../shared/waylandGlobalShortcuts';

const mocks = vi.hoisted(() => ({ toastError: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/i18n', () => ({ SUPPORTED_LOCALES: ['en'] }));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ mode: 'remote' }) }));
vi.mock('@/components/ui/tooltip', () => ({ Tip: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn(), debug: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: mocks.toastError, info: vi.fn() } }));
vi.mock('../VoiceConversationGlobalSettingsCard', () => ({ VoiceConversationGlobalSettingsCard: () => null }));
vi.mock('../VoiceSpeakerFilterCard', () => ({ VoiceSpeakerFilterCard: () => null }));
vi.mock('../VoiceOfflineAsrCard', () => ({ VoiceOfflineAsrCard: () => null }));
vi.mock('@/hooks/useVoiceInputModelSelection', () => ({
  useVoiceInputModelSelection: () => ({ ready: false, selection: null, asrProfiles: [] }),
}));
vi.mock('../../../../main/logger.js', () => ({
  createLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

import { WaylandGlobalShortcutsService } from '../../../../main/linux-wayland-shortcuts/WaylandGlobalShortcutsService';
import { useVoiceInputModelSelection } from '@/hooks/useVoiceInputModelSelection';
import { VoiceInputSection } from '../VoiceInputSection';

const CONFIGURE = 'settings.shortcuts.waylandPortalConfigure';
const SAVE_FAILED = 'settings.shortcuts.errors.saveFailed';

function createFakeHelper() {
  const written: string[] = [];
  const stdin = new PassThrough();
  stdin.on('data', (chunk: Buffer) => written.push(chunk.toString('utf8')));
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill: vi.fn(() => true),
  });
  return {
    child: child as unknown as ChildProcessWithoutNullStreams,
    requests: () =>
      written
        .join('')
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line) as { id: number; op: string }),
    send: (message: object) => stdout.write(`${JSON.stringify(message)}\n`),
    exit: (code: number) => {
      child.exitCode = code;
      child.emit('exit', code, null);
    },
  };
}

type FakeHelper = ReturnType<typeof createFakeHelper>;

let service: WaylandGlobalShortcutsService;
let helpers: FakeHelper[];
const changeListeners = new Set<(payload: unknown) => void>();

function broadcast(status: WaylandGlobalShortcutsStatus): void {
  changeListeners.forEach((listener) => listener({ overrides: {}, waylandGlobalShortcuts: status }));
}

async function flush(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

function VoiceInputWrapper() {
  return <VoiceInputSection modelSelection={useVoiceInputModelSelection()} />;
}

async function openSettingsWithReadyHelper(): Promise<FakeHelper> {
  const ready = service.start();
  helpers[0]!.send({ type: 'ready', available: true, version: 2, shortcuts: [] });
  await expect(ready).resolves.toBe(true);
  await act(async () => {
    render(<MemoryRouter><VoiceInputWrapper /></MemoryRouter>);
  });
  await act(async () => broadcast(service.getStatus()));
  return helpers[0]!;
}

async function clickConfigure(): Promise<void> {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: CONFIGURE }));
  });
  await flush();
}

describe('Wayland shortcut settings when the helper exits during binding', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
    mocks.toastError.mockClear();
    helpers = [];
    service = new WaylandGlobalShortcutsService({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0', XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' },
      resolveHelperScriptPath: () => '/fake/portal.py',
      resolveAppId: () => 'cindy',
      resolveStateFilePath: () => null,
      spawnProcess: () => {
        const helper = createFakeHelper();
        helpers.push(helper);
        return helper.child;
      },
    });
    service.subscribeStatus(broadcast);

    const settings = getDefaultVoiceInputSettings('linux', undefined, { linuxX11Supported: false });
    const permissions = {
      microphone: { ok: true, status: 'granted' },
      inputMonitoring: { ok: true, status: 'not-required' },
      accessibility: { ok: true, status: 'not-required' },
    };
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        platform: 'linux',
        appShortcuts: {
          getState: () => ({ overrides: {}, platform: 'linux', waylandGlobalShortcuts: service.getStatus() }),
          onChanged: (listener: (payload: unknown) => void) => {
            changeListeners.add(listener);
            return () => changeListeners.delete(listener);
          },
          configureWaylandGlobalShortcuts: () =>
            service.configureShortcuts([
              { id: 'voice-input', description: 'Voice', preferredTrigger: 'CTRL+ALT+space' },
            ]),
          setRecording: vi.fn(),
        },
        voiceInput: {
          supportsGlobalShortcut: false,
          getDataSnapshot: () => ({ settings }),
          updateSettings: vi.fn(async () => settings),
          setGlobalShortcut: vi.fn(async () => ({ ok: true })),
          onDataChanged: () => () => {},
          getHistory: () => [],
          getSystemPermissionsCached: () => permissions,
          getSystemPermissions: async () => permissions,
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
    service.stop();
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('reports a save failure when the helper exits before answering the bind request', async () => {
    const helper = await openSettingsWithReadyHelper();
    await clickConfigure();
    expect(helper.requests()).toMatchObject([{ op: 'bind' }]);

    await act(async () => helper.exit(1));
    await flush();
    expect(screen.getByText('settings.voiceInput.shortcut.waylandPortalUnavailable')).toBeTruthy();

    await flush(1_500);
    expect(helpers).toHaveLength(2);
    await act(async () => {
      helpers[1]!.send({ type: 'ready', available: true, version: 2, shortcuts: [] });
    });
    await flush();
    expect(screen.getByRole('button', { name: CONFIGURE })).toBeTruthy();

    expect(mocks.toastError.mock.calls).toEqual([[SAVE_FAILED]]);
  });

  it('stays silent when the user cancels the system dialog', async () => {
    const helper = await openSettingsWithReadyHelper();
    await clickConfigure();
    helper.send({ id: helper.requests()[0]!.id, ok: false, cancelled: true });
    await flush();

    expect(screen.getByRole('button', { name: CONFIGURE })).toBeTruthy();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });

  it('stays silent when a second configure request replaces the first', async () => {
    const helper = await openSettingsWithReadyHelper();
    const first = service.configureShortcuts([{ id: 'voice-input', description: 'Voice' }]);
    await flush();
    await clickConfigure();
    await expect(first).resolves.toMatchObject({ ok: false, cancelled: true });

    helper.send({
      id: helper.requests()[1]!.id,
      ok: true,
      shortcuts: [{ id: 'voice-input', description: 'Voice', triggerDescription: 'Ctrl+Alt+Space' }],
    });
    await flush();

    expect(screen.getByText('Ctrl + Alt + Space')).toBeTruthy();
    expect(mocks.toastError).not.toHaveBeenCalled();
  });
});
