// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { McpServersSection } from '../McpServersSection';
import { toast } from '@/lib/toast';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { CustomMcpConfig, CustomMcpOAuthState } from '@/../shared/customMcp';

type OAuthServerEntry = CustomMcpConfig & { oauthState?: CustomMcpOAuthState };

const api = vi.hoisted(() => ({
  list: vi.fn(),
  authorize: vi.fn(),
  disconnect: vi.fn(),
}));

vi.mock('@/lib/customMcpServers', () => ({
  listCustomMcpServers: api.list,
  authorizeCustomMcpServer: api.authorize,
  disconnectCustomMcpServer: api.disconnect,
  deleteCustomMcpServer: vi.fn(),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../McpServerDialog', () => ({ McpServerDialog: () => null }));
vi.mock('../McpDuplicateNotice', () => ({ McpDuplicateNotice: () => null }));

const server = (
  id: string,
  name: string,
  oauthState?: OAuthServerEntry['oauthState'],
): OAuthServerEntry => ({
  id,
  name,
  transport: 'http',
  url: `https://${id}.example.test/mcp`,
  headers: {},
  ...(oauthState ? { oauthState } : {}),
});

const servers: OAuthServerEntry[] = [
  server('oauth_a', 'OAuth A', 'available'),
  server('oauth_b', 'OAuth B', 'connected'),
  server('oauth_d', 'OAuth D', 'needs_relogin'),
  server('static_c', 'Static C'),
];

let ownerCounter = 0;

beforeEach(() => {
  vi.clearAllMocks();
  __testing.reset();
  setDataOwnerGeneration(`oauth-owner-${ownerCounter++}`, 1);
  api.list.mockResolvedValue(servers);
  api.authorize.mockResolvedValue(true);
  api.disconnect.mockResolvedValue(undefined);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { maker: { onMcpChanged: () => () => {} } },
  });
});
afterEach(cleanup);

it('updates the connected server in place when a background call requires login again', async () => {
  let changed!: () => void;
  window.electronAPI.maker.onMcpChanged = callback => { changed = callback; return () => {}; };
  api.list.mockResolvedValueOnce([server('assets', 'Assets', 'connected')])
    .mockResolvedValueOnce([server('assets', 'Assets', 'needs_relogin')]);
  render(<McpServersSection />);
  await screen.findByText('settings.mcp.oauthConnected');
  act(() => changed());
  await screen.findByText('settings.mcp.oauthNeedsRelogin');
  expect(screen.queryByText('settings.mcp.oauthConnected')).toBeNull();
  expect(api.list).toHaveBeenCalledTimes(2);
});

it('shows OAuth status and actions only for servers without static authorization', async () => {
  render(<McpServersSection />);
  await screen.findByText('OAuth A');
  await screen.findByText('settings.mcp.oauthNotAuthorized');

  expect(screen.getAllByText('settings.mcp.oauthNotAuthorized')).toHaveLength(1);
  expect(screen.getAllByText('settings.mcp.oauthConnected')).toHaveLength(1);
  expect(screen.getAllByText('settings.mcp.oauthNeedsRelogin')).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'settings.mcp.oauthAuthorize' })).toHaveLength(1);
  expect(screen.getAllByRole('button', { name: 'settings.mcp.oauthRelogin' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'settings.mcp.oauthDisconnect' })).toHaveLength(2);
});

it('authorizes, signs in again and disconnects then refreshes the list', async () => {
  const user = userEvent.setup();
  render(<McpServersSection />);
  await screen.findByText('OAuth A');
  await screen.findByText('settings.mcp.oauthNeedsRelogin');
  expect(api.list).toHaveBeenCalledTimes(1);

  await user.click(screen.getByRole('button', { name: 'settings.mcp.oauthAuthorize' }));
  await waitFor(() => expect(api.authorize).toHaveBeenCalledWith({
    id: 'oauth_a',
    url: 'https://oauth_a.example.test/mcp',
    transport: 'http',
  }));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

  const reloginButtons = screen.getAllByRole('button', { name: 'settings.mcp.oauthRelogin' });
  await user.click(reloginButtons[1]!);
  await waitFor(() => expect(api.authorize).toHaveBeenLastCalledWith({
    id: 'oauth_d',
    url: 'https://oauth_d.example.test/mcp',
    transport: 'http',
  }));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(3));

  const disconnectButtons = screen.getAllByRole('button', { name: 'settings.mcp.oauthDisconnect' });
  await user.click(disconnectButtons[0]!);
  await waitFor(() => expect(api.disconnect).toHaveBeenCalledWith('oauth_b'));
  expect(toast.success).toHaveBeenCalledWith('settings.mcp.oauthDisconnected');
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(4));
});

it.each([
  ['tools_unavailable', 'settings.mcp.oauthToolsFailed'],
  ['MCP_TOOL_SCHEMA_INVALID', 'settings.builtinTools.loadFailed'],
])('refreshes a reconnected grant and reports %s without another login', async (result, key) => {
  const user = userEvent.setup();
  api.list.mockResolvedValueOnce([{ ...servers[0], oauthState: 'needs_relogin' }])
    .mockResolvedValue([{ ...servers[0], oauthState: 'connected' }]);
  api.authorize.mockResolvedValueOnce(result);
  render(<McpServersSection />);
  await user.click(await screen.findByRole('button', { name: 'settings.mcp.oauthRelogin' }));
  await screen.findByText('settings.mcp.oauthConnected');
  expect(api.authorize).toHaveBeenCalledOnce();
  expect(toast.error).toHaveBeenCalledExactlyOnceWith(key);
});

it('blocks duplicate OAuth actions while busy and reports failures', async () => {
  const user = userEvent.setup();
  let resolveAuthorize!: (value: boolean) => void;
  api.authorize.mockReturnValueOnce(new Promise<boolean>((resolve) => { resolveAuthorize = resolve; }));
  render(<McpServersSection />);
  await screen.findByText('OAuth A');
  await screen.findByText('settings.mcp.oauthNotAuthorized');

  const authorizeButton = screen.getByRole('button', { name: 'settings.mcp.oauthAuthorize' });
  await user.click(authorizeButton);
  expect(api.authorize).toHaveBeenCalledTimes(1);
  expect(authorizeButton.hasAttribute('disabled')).toBe(true);
  await user.click(authorizeButton);
  expect(api.authorize).toHaveBeenCalledTimes(1);

  resolveAuthorize(false);
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.mcp.oauthActionFailed'));
  await waitFor(() => expect(api.list).toHaveBeenCalledTimes(2));

  api.disconnect.mockRejectedValueOnce(new Error('storage failed'));
  const disconnectButtons = screen.getAllByRole('button', { name: 'settings.mcp.oauthDisconnect' });
  await user.click(disconnectButtons[0]!);
  await waitFor(() => expect(api.disconnect).toHaveBeenCalledWith('oauth_b'));
  await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2));
  expect(toast.error).toHaveBeenLastCalledWith('settings.mcp.oauthActionFailed');
});

it('renders unreadable-header servers alongside healthy servers with a status warning and edit/delete controls', async () => {
  api.list.mockResolvedValueOnce([
    server('healthy_a', 'Healthy A', 'connected'),
    { ...server('broken_b', 'Broken B'), headersUnreadable: true },
  ]);
  render(<McpServersSection />);
  await screen.findByText('Healthy A');
  expect(screen.getByText('Broken B')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toBe('settings.mcp.headersUnreadable');
  expect(screen.getAllByRole('button', { name: 'settings.mcp.editAria' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'settings.mcp.deleteAria' })).toHaveLength(2);
  expect(screen.getAllByRole('button', { name: 'settings.mcp.oauthRelogin' })).toHaveLength(1);
});
