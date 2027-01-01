// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ComposerPalettePanel } from '@/session/ComposerPalettePanel';
import { AT_RESOURCE_QUERY_DEBOUNCE_MS, buildComposerPaletteCacheKey, readAtResourceScanCache, readSlashCommandCache, resetComposerPaletteCache } from '@/session/composerPaletteCache';
import { loadSlashPalette, startSlashPaletteLoad } from '@/session/loadSlashPalette';
import { useAtResourcePalette } from '@/session/useAtResourcePalette';
import { filterAtResources } from '@/session/composerPalette';
import type { MobileAtResourceScanResult, MobileMakerTransport } from '@/device-link/mobileMakerTransport';

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const view = (tag: string) => ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
    createElement(tag, { onClick: onPress }, children);
  return { View: view('div'), ScrollView: view('div'), Text: view('span'), Pressable: view('button'),
    ActivityIndicator: () => null, StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 } };
});
vi.mock('@/components/AppText', async () => ({ Text: (await import('react-native')).Text }));
vi.mock('react-i18next', async (original) => ({
  ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (colors: typeof tokens.lightColors) => unknown) => make(tokens.lightColors) };
});

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  resetComposerPaletteCache();
  vi.useRealTimers();
});

const denied = { success: false, items: [], truncated: false, error: 'Register this project directory to scan resources' };
const listed = { success: true, items: [{ type: 'file' as const, name: 'file.md', relPath: 'file.md' }] };

function atPalette() {
  vi.useFakeTimers();
  const maker = { scanAtResources: vi.fn<MobileMakerTransport['scanAtResources']>() };
  const openLink = vi.fn(async (_deviceId: string) => {});
  const select = vi.fn();
  function Palette({ workingDir, query, controlsAvailable }: { workingDir: string; query?: string; controlsAvailable: boolean }) {
    const palette = useAtResourcePalette({ deviceId: 'device', agentKind: 'pi', workingDir, query, maker, openLink, controlsAvailable });
    return <ComposerPalettePanel testID="at" emptyText="empty" onRetry={palette.retry} loading={palette.loading} failure={palette.failure}>
      {filterAtResources(palette.items, query ?? '').map(item =>
        <button key={item.relPath} onClick={() => select(item.relPath)}>{item.name}</button>)}
    </ComposerPalettePanel>;
  }
  const flush = () => act(async () => { await vi.advanceTimersByTimeAsync(AT_RESOURCE_QUERY_DEBOUNCE_MS); });
  const show = async (workingDir: string, query?: string, controlsAvailable = true) => {
    await act(async () => root.render(<Palette workingDir={workingDir} query={query} controlsAvailable={controlsAvailable} />));
    await flush();
  };
  return { scan: maker.scanAtResources, show, flush, select, openLink };
}

it('replaces a pending scan on reconnect and ignores its late failure', async () => {
  const { scan, show } = atPalette();
  const pending = Promise.withResolvers<MobileAtResourceScanResult>();
  const retry = Promise.withResolvers<MobileAtResourceScanResult>();
  scan.mockReturnValueOnce(pending.promise).mockReturnValueOnce(retry.promise);
  await show('/project', '', false);
  expect(scan).toHaveBeenCalledTimes(1);
  await show('/project', '', true);
  await act(async () => pending.resolve({ success: false, error: 'offline' }));
  expect(host.textContent).not.toContain('session.recovery.listFailed');
  await act(async () => retry.resolve(listed));
  expect(scan).toHaveBeenCalledTimes(2);
  expect(host.textContent).toBe('file.md');
});

it('does not retry an unregistered directory on reconnect', async () => {
  const { scan, show } = atPalette();
  scan.mockResolvedValueOnce(denied);
  await show('/project', '', false);
  await show('/project', '', true);
  expect(scan).toHaveBeenCalledTimes(1);
  expect(host.textContent).toBe('session.recovery.projectFolderRequired');
});

it('explains repeated directory refusals without retry and recovers when the folder becomes available', async () => {
  const { scan, show } = atPalette();
  scan.mockResolvedValueOnce(denied).mockResolvedValueOnce(denied).mockResolvedValueOnce(listed);
  for (const query of ['', 'file']) {
    await show('/task', query);
    expect(host.textContent).toBe('session.recovery.projectFolderRequired');
    expect(host.querySelector('button')).toBeNull();
  }
  expect(scan).toHaveBeenCalledTimes(2);
  await show('/task');
  await show('/task', '');
  expect(host.textContent).toBe('file.md');
  await show('/task', 'missing');
  expect(host.textContent).toBe('empty');
  expect(scan).toHaveBeenCalledTimes(3);
});

it('keeps retry for an unknown failure and reconnects through a transient disconnect', async () => {
  const { scan, show, openLink, flush } = atPalette();
  scan.mockResolvedValueOnce({ success: false, error: denied.error + ': private' }).mockResolvedValueOnce(listed);
  await show('/project', '');
  expect(host.textContent).toBe('session.recovery.listFailedsession.screen.retry');
  openLink.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'NOT_CONNECTED' }));
  await act(async () => host.querySelector('button')!.click());
  await flush();
  expect(openLink).toHaveBeenCalledTimes(3);
  expect(host.textContent).toBe('file.md');
});

it('keeps selectable first-page items when the narrower scan is refused', async () => {
  const { scan, show, select } = atPalette();
  scan.mockResolvedValueOnce({ ...listed, truncated: true }).mockResolvedValueOnce(denied);
  await show('/project', 'file');
  expect(scan).toHaveBeenLastCalledWith('pi', { workingDir: '/project', cap: 2000, query: 'file' });
  expect(host.textContent).toBe('session.recovery.projectFolderRequiredfile.md');
  expect(host.querySelectorAll('button')).toHaveLength(1);
  host.querySelector('button')!.click();
  expect(select).toHaveBeenCalledWith('file.md');
});

it('ignores a late narrower scan and cancelled scans across folders', async () => {
  const { scan, show } = atPalette();
  const followup = Promise.withResolvers<MobileAtResourceScanResult>();
  const initial = Promise.withResolvers<MobileAtResourceScanResult>();
  scan.mockResolvedValueOnce({ ...listed, truncated: true }).mockReturnValueOnce(followup.promise)
    .mockReturnValueOnce(initial.promise).mockResolvedValueOnce({ success: true, items: [] });
  await show('/first', 'file');
  await show('/second', '');
  expect(host.textContent).toBe('session.common.paletteLoading');
  await show('/third', '');
  await act(async () => {
    followup.resolve(denied);
    initial.resolve(listed);
  });
  expect(host.textContent).toBe('empty');
  expect(readAtResourceScanCache(buildComposerPaletteCacheKey('device', 'pi', '/second'))).toBeNull();
});

it('keeps working commands usable when other sources fail and removes the notice on recovery', async () => {
  const retry = vi.fn();
  const select = vi.fn();
  const show = async (failed: boolean) => {
    const { items, incomplete } = await loadSlashPalette({
      commands: async () => ({ success: true, commands: [{ kind: 'agent-builtin', name: 'help', description: 'Help' }] }),
      skills: async () => failed ? { success: false, error: 'internal error' }
        : { success: true, skills: [{ kind: 'agent-skill', name: 'review', source: 'skill' }] },
      desktop: async () => {
        if (failed) throw new Error('private diagnostic');
        return { success: true, commands: [] };
      },
    });
    await act(async () => root.render(<ComposerPalettePanel failure={incomplete ? 'retryable' : null} loading={false} onRetry={retry} testID="slash" emptyText="empty">
      {items.map(item => <button key={item.name} onClick={() => select(item.name)}>{item.name}</button>)}
    </ComposerPalettePanel>));
  };
  await show(true);
  expect(host.textContent).toContain('session.recovery.partial');
  expect(host.textContent).not.toMatch(/empty|private diagnostic|internal error/);
  const [retryButton, command] = host.querySelectorAll('button');
  command.click();
  expect(select).toHaveBeenCalledWith('help');
  retryButton.click();
  expect(retry).toHaveBeenCalledTimes(1);
  await show(false);
  expect(Array.from(host.querySelectorAll('button'), button => button.textContent)).toEqual(['review', 'help']);
  expect(host.textContent).not.toContain('session.recovery.partial');
});

it('distinguishes a failed lookup from a successful empty result and hides retry while loading', async () => {
  const show = (loading: boolean, failed: boolean) => act(async () => root.render(
    <ComposerPalettePanel testID="at" emptyText="empty" onRetry={vi.fn()} loading={loading} failure={failed ? 'retryable' : null}>{[]}</ComposerPalettePanel>,
  ));
  await show(false, true);
  expect(host.textContent).toContain('session.recovery.listFailed');
  expect(host.textContent).not.toContain('empty');
  await show(true, true);
  expect(host.querySelector('button')).toBeNull();
  await show(false, false);
  expect(host.textContent).toBe('empty');
});

it('updates successful sources while keeping only the failed source from the same list', async () => {
  const result = await loadSlashPalette({
    previous: [
      { kind: 'agent-builtin', name: 'old', description: 'old' },
      { kind: 'agent-skill', name: 'review', source: 'skill' },
      { kind: 'desktop', name: 'unsupported', description: 'ignored' },
    ],
    commands: async () => ({ success: true, commands: [{ kind: 'agent-builtin', name: 'new', description: 'new' }] }),
    skills: async () => ({ success: false }),
  });
  expect(result.incomplete).toBe(true);
  expect(result.items.map(item => item.name)).toEqual(['review', 'new']);
});

it('does not mix workspaces or write a late reply to the cache after dismissal', async () => {
  const partial = { current: { key: 'other-project', items: [{ kind: 'agent-builtin' as const, name: 'private', description: 'other' }] } };
  const setItems = vi.fn();
  const setLoading = vi.fn();
  const setFailed = vi.fn();
  const commands = vi.fn(async () => ({ success: true, commands: [] }));
  const cancel = startSlashPaletteLoad({
    key: 'current-project', partial, connect: async () => {}, sources: { commands }, setItems, setLoading, setFailed,
  });
  expect(setItems).toHaveBeenCalledExactlyOnceWith([]);
  expect(partial.current).toBeNull();
  cancel?.();
  await new Promise(resolve => setTimeout(resolve, 0));
  expect(commands).not.toHaveBeenCalled();
  expect(setItems).toHaveBeenCalledTimes(1);
  expect(readSlashCommandCache('current-project')).toBeNull();
});

it('keeps the @ palette retry handler referentially stable across rerenders', async () => {
  const maker = { scanAtResources: vi.fn<MobileMakerTransport['scanAtResources']>().mockResolvedValue(listed) };
  const openLink = vi.fn(async (_deviceId: string) => {});
  const retries: Array<() => void> = [];
  function Probe({ query }: { query?: string }) {
    const palette = useAtResourcePalette({ deviceId: 'device', agentKind: 'pi', workingDir: '/project', query, maker, openLink });
    retries.push(palette.retry);
    return null;
  }
  await act(async () => root.render(<Probe query="" />));
  await act(async () => root.render(<Probe query="file" />));
  expect(retries.length).toBeGreaterThanOrEqual(2);
  expect(retries[0]).toBe(retries[retries.length - 1]);
});
