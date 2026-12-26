import type { WebContents } from 'electron';
import { expect, it, vi } from 'vitest';
import { autoCreationDialog } from '../autoCreation.desktop.js';
import { autoCreationStore, defaults } from '../autoCreationSettingsCore.js';

const state = vi.hoisted(() => ({ owner: 'one', confirm: vi.fn() }));
vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: () => ({}) } }));
vi.mock('../../mainConfirmation.js', () => ({ confirmInWindow: state.confirm }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.owner, isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: vi.fn(),
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../localDb/client/current.js', () => ({ tryGetDbClient: () => null }));
vi.mock('../logger-adapter.js', () => ({ desktopMakerLogger: { child: () => ({ warn: vi.fn() }) } }));
vi.mock('../../mcp-integrations/mcp-providers.js', () => ({
  getDesktopSendToSessionCreateBreaker: () => ({ recentCallers: () => [], snapshot: () => ({ caller: null, host: [] }) }),
}));

it('rejects invalid limits before confirmation and only applies a confirmed change to the same owner', async () => {
  const submit = (input: Record<string, unknown>) => autoCreationDialog({} as WebContents, input);
  let settings: ReturnType<typeof autoCreationStore.read> = defaults;
  vi.spyOn(autoCreationStore, 'read').mockImplementation(() => settings);
  const write = vi.spyOn(autoCreationStore, 'writePatchAtomic').mockImplementation(async (patch, options) => {
    options?.assertWritable?.();
    settings = { ...settings, ...patch };
  });
  for (const input of [{ hostDaily: null }, { daily: 0 }, { hostDaily: -1 }, { daily: 1.5 }, { daily: null, hostDaily: 200 }]) {
    await expect(submit(input)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  }
  expect(state.confirm).not.toHaveBeenCalled();
  state.confirm.mockResolvedValueOnce(false);
  expect(await submit({ hostDaily: 200 })).toMatchObject({ daily: 80, hostDaily: 160 });
  expect(write).not.toHaveBeenCalled();
  state.confirm.mockResolvedValue(true);
  expect(await submit({ daily: null })).toMatchObject({ daily: null, hostDaily: 160 });
  expect(await submit({ hostDaily: 200 })).toMatchObject({ daily: null, hostDaily: 200 });
  state.confirm.mockImplementationOnce(() => { state.owner = 'two'; return true; });
  await expect(submit({ daily: 100 })).rejects.toMatchObject({ code: 'INTERNAL' });
  expect(settings).toEqual({ daily: null, hostDaily: 200 });
});
