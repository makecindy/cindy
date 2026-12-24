// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { McpServersSection } from '../McpServersSection';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { CustomMcpConfig } from '@/../shared/customMcp';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('../McpServerDialog', () => ({ McpServerDialog: () => null }));
vi.mock('../McpDuplicateNotice', () => ({ McpDuplicateNotice: () => null }));

const server = (id: string): CustomMcpConfig => ({ id, name: id } as unknown as CustomMcpConfig);

beforeEach(() => { __testing.reset(); });
afterEach(cleanup);

it('replaces the previous owner list without remounting when the data owner changes', async () => {
  const listCustomMcpServers = vi.fn()
    .mockResolvedValueOnce({ servers: [server('owner-a-server')] })
    .mockResolvedValueOnce({ servers: [server('owner-b-server')] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
    listCustomMcpServers, onMcpChanged: () => () => {},
  } } });
  setDataOwnerGeneration('owner-a', 1);
  render(<McpServersSection />);
  await screen.findByText('owner-a-server');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.queryByText('owner-a-server')).toBeNull());
  await screen.findByText('owner-b-server');
  expect(listCustomMcpServers).toHaveBeenCalledTimes(2);
});

it('does not keep the previous owner list when the new owner fetch fails', async () => {
  const listCustomMcpServers = vi.fn()
    .mockResolvedValueOnce({ servers: [server('owner-a-server')] })
    .mockRejectedValueOnce(new Error('offline'));
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
    listCustomMcpServers, onMcpChanged: () => () => {},
  } } });
  setDataOwnerGeneration('owner-a', 1);
  render(<McpServersSection />);
  await screen.findByText('owner-a-server');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(listCustomMcpServers).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('owner-a-server')).toBeNull();
});

it.each(['oauth', 'unauthorized', 'server', 'network'])('shows the %s hint until recovery', async (category) => {
  let changed!: () => void;
  const listCustomMcpServers = vi.fn()
    .mockResolvedValueOnce({ servers: [{ ...server('external'), initializeIssue: { category, detail: 'SECRET' } }] })
    .mockResolvedValueOnce({ servers: [server('external')] });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: {
    listCustomMcpServers, onMcpChanged: (callback: () => void) => { changed = callback; return () => {}; },
  } } });
  setDataOwnerGeneration('settings', 1);
  render(<McpServersSection />);
  await screen.findByText('external');
  expect(screen.getByText('settings.mcp.initialize.' + category)).toBeTruthy();
  expect(document.body.textContent).not.toContain('SECRET');
  act(() => changed());
  await waitFor(() => expect(screen.queryByText('settings.mcp.initialize.' + category)).toBeNull());
});
