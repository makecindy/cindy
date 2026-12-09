import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handle: vi.fn(), trusted: vi.fn(), enabled: vi.fn(), windows: vi.fn(), tabs: vi.fn(),
}));
vi.mock('electron', () => ({ ipcMain: { handle: mocks.handle } }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../maker-host/index.js', () => ({ getPluginRegistry: () => ({ isEnabled: mocks.enabled }) }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.trusted }));
vi.mock('../../mcp-integrations/computer.desktop.js', () => ({ listComputerWindowsForAtMention: mocks.windows }));
vi.mock('../../rsb-browser-bridge/index.js', () => ({ getRsbBrowserBridge: () => ({ listBySession: mocks.tabs }) }));
import { registerAtContextListIpc } from '../atContextListIpc.js';

describe('window-owned @ context', () => {
  it('reads only tabs visible on the trusted sender route and rejects replies crossing an owner change', async () => {
    let generation = 1;
    registerAtContextListIpc(() => ({ dataOwnerId: 'fixture', ownerGeneration: generation }));
    const [[channel, list]] = mocks.handle.mock.calls;
    expect(channel).toBe('maker:at-context:list');
    const event = { sender: { getURL: () => 'cindy://app/#/cc-agent/task' } };
    mocks.tabs.mockReturnValue([]);
    await list(event, { sessionId: 'other' });
    expect(mocks.tabs).not.toHaveBeenCalled();
    await list(event, { sessionId: 'task' });
    expect(mocks.tabs).toHaveBeenCalledExactlyOnceWith('task');
    mocks.enabled.mockReturnValue(true);
    mocks.windows.mockImplementation(async () => { generation++; return { windows: [] }; });
    await expect(list(event, { sessionId: 'task', query: 'window' })).rejects.toThrow(/Account changed/);
    expect(mocks.enabled).toHaveBeenCalledWith('computer');
    mocks.trusted.mockImplementationOnce(() => { throw new Error('untrusted sender'); });
    await expect(list(event, { query: 'window' })).rejects.toThrow(/untrusted/);
    expect(mocks.windows).toHaveBeenCalledTimes(1);
  });
});
