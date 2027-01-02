/** @vitest-environment jsdom */
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { candidates, PluginCallDetails, PluginCardCallDetails } from '../PluginCallDetails';
import { localCallInput } from '../../../../shared/pluginCallMessage';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const input = localCallInput('mcp__cindy__ghost_call', { ghost_id: 'art', tool: 'draw' })!;
const row = {
  sessionId: 'task',
  ghostId: 'art',
  logicalGhostId: 'art',
  pluginName: 'Art',
  toolName: 'draw',
  createdAt: 0,
  acceptedAt: null,
  dispatchedAt: null,
  status: 'waiting_delivery',
  toolUseId: null,
};

it('reads all pages before allowing a stop and selects the exact tool event', async () => {
  const stopDelivery = vi.fn(async () => ({ status: 'dispatching' }));
  const callRecords = vi.fn(async ({ offset }: { offset: number }) =>
    offset === 0
      ? {
          records: [
            { ...row, callId: 'unbound' },
            { ...row, callId: 'other', toolUseId: 'neighbor' },
          ],
          next: 2,
        }
      : { records: [{ ...row, callId: 'exact', toolUseId: 'selected' }], next: null },
  );
  vi.stubGlobal('electronAPI', { ghosts: { callRecords, stopDelivery } });
  render(<PluginCallDetails sessionId="task" toolUseId="selected" input={input} />);
  const button = await screen.findByRole('button', { name: 'pluginCalls.stop' });
  expect(screen.queryByText(/unbound|other/)).toBeNull();
  fireEvent.click(button);
  expect(stopDelivery).toHaveBeenCalledWith({ sessionId: 'task', callId: 'exact' });
  await screen.findByText('pluginCalls.started');
  await waitFor(() => expect(callRecords.mock.calls.length).toBeGreaterThanOrEqual(4));
});

it('keeps adjacent calls separate without a tool event id and excludes remote routes', async () => {
  expect(localCallInput('mcp:cindy:ghost_call', { device: 'peer' })).toBeNull();
  expect(localCallInput('cindy_mcp_call_tool', { server: 'other', tool: 'ghost_call' })).toBeNull();
  const stopDelivery = vi.fn(async () => ({ status: 'delivery_stopped' }));
  vi.stubGlobal('electronAPI', {
    ghosts: {
      stopDelivery,
      callRecords: async () => ({
        records: [
          { ...row, callId: 'first' },
          { ...row, callId: 'second', status: stopDelivery.mock.calls.length ? 'delivery_stopped' : row.status },
        ],
        next: null,
      }),
    },
  });
  render(<PluginCallDetails sessionId="task" input={input} />);
  const buttons = await screen.findAllByRole('button', { name: 'pluginCalls.stop' });
  expect(buttons).toHaveLength(2);
  fireEvent.click(buttons[1]);
  await screen.findByText('pluginCalls.delivery_stopped');
  expect(screen.getAllByRole('button', {name: 'pluginCalls.stop'})).toHaveLength(1);
  expect(stopDelivery).toHaveBeenCalledExactlyOnceWith({ sessionId: 'task', callId: 'second' });
});

it('keeps the original call accessible in an expanded plugin card', async () => {
  const callRecords = vi.fn(async () => ({ records: [{ ...row, callId: 'card-id' }], next: null }));
  vi.stubGlobal('electronAPI', { ghosts: { callRecords } });
  render(<PluginCardCallDetails sessionId='task' input={input} />);
  expect(callRecords).not.toHaveBeenCalled();
  const summary = screen.getByText(/chat.ghostCall.verb/);
  fireEvent.click(summary);
  await screen.findByRole('button', { name: 'pluginCalls.stop' });
  expect(screen.getByText(/card-id/)).toBeTruthy();
  fireEvent.click(summary);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'pluginCalls.stop' })).toBeNull());
});

it.each(['event', null])('matches a physical id only to its own namespace (event=%s)', toolUseId => {
  const makeRow = (ns: string) => ({
    ...row, toolUseId, callId: ns, ghostId: `_ns__${ns}__helper`, logicalGhostId: `_ns__${ns}__helper`,
    errorCode: null, executionId: null, updatedAt: 0, cancelledAt: null, settledAt: null,
  });
  const match = makeRow('acme');
  const input = localCallInput('mcp__cindy__ghost_call', { ghost_id: '_ns/acme/helper', tool: 'draw' })!;
  const props = { sessionId: 'task', toolUseId, input };
  expect(candidates([makeRow('other'), match], props)).toEqual([match]);
  expect(candidates([match], { ...props, input: { ...input, namespace: 'other' } })).toEqual([]);
});

it.each(['mcp:cindy:call_tool', 'mcp__cindy__call_tool'])('preserves normalized %s identity and device', wrapper => {
  const read = (device: string) => {
    const args = { ghost_id: 'art', namespace: 'acme', tool: 'draw', device,
      args: { ghost_id: 'other', tool: 'run', device: 'local' } };
    const content = { toolName: wrapper, mcpToolName: wrapper, input: { name: 'ghost_call', args } };
    const event = parseMessageToolUse({ role: 'tool_use', content });
    expect(event.toolName).toBe('mcp:cindy:ghost_call');
    return localCallInput(event.toolName, event.input, event.mcpToolName);
  };
  expect(read('peer')).toBeNull();
  const local = read('local');
  expect(local).toEqual({ ghost_id: 'art', namespace: 'acme', tool: 'draw' });
  const receipt = { ...row, callId: 'original', logicalGhostId: '_ns__acme__art',
    errorCode: null, executionId: null, updatedAt: 0, cancelledAt: null, settledAt: null };
  const other = { ...receipt, callId: 'unrelated', logicalGhostId: '_ns__other__art' };
  expect(candidates([other, receipt], { sessionId: 'task', input: local! })).toEqual([receipt]);
  expect(localCallInput(wrapper, { name: 'ghost_call', args: local })).toEqual(local);
  expect(localCallInput(wrapper, { args: local })).toBeNull();
  const missing = localCallInput('mcp:cindy:ghost_call', {})!;
  expect(candidates([other, receipt], { sessionId: 'task', input: missing })).toEqual([]);
  expect(localCallInput('cindy_mcp_call_tool', { server: 'cindy', tool: 'ghost_call', args: local })).toEqual(local);
  expect(localCallInput('mcp:cindy:ghost_info', { ghost_id: 'art' }, wrapper)).toBeNull();
});

it('does not match attachment grants to a neighboring delivery', () => {
  const grant = { ghost_id: 'art', tool: 'draw', grant_only: true, attachments: ['image'] };
  expect(localCallInput('mcp:cindy:ghost_call', grant)).toBeNull();
  expect(localCallInput('mcp:cindy:call_tool', { name: 'ghost_call', args: grant })).toBeNull();
  expect(localCallInput('cindy_mcp_call_tool', { server: 'cindy', tool: 'ghost_call', args: grant })).toBeNull();
  expect(localCallInput('ghost_call', { ...grant, grant_only: false, args: { grant_only: true } })).toEqual(input);
});

it('stops paging and rejects stale responses while the host window is hidden', async () => {
  const first = Promise.withResolvers<{ records: never[]; next: number }>();
  const callRecords = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ records: [], next: null });
  vi.stubGlobal('electronAPI', { ghosts: { callRecords } });
  vi.useFakeTimers();
  try {
    expect(document.hidden).toBe(false);
    const view = render(<PluginCallDetails sessionId="task" input={input} />);
    expect(callRecords).toHaveBeenCalledTimes(1);
    await act(async () => { document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true'); });
    await act(async () => {
      first.resolve({ records: [], next: 100 });
      window.dispatchEvent(new Event('focus'));
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(callRecords).toHaveBeenCalledTimes(1);
    await act(async () => { document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR); });
    expect(callRecords).toHaveBeenCalledTimes(2);
    expect(callRecords).toHaveBeenLastCalledWith({ sessionId: 'task', offset: 0 });
    view.unmount();
    await vi.advanceTimersByTimeAsync(30000);
    expect(callRecords).toHaveBeenCalledTimes(2);
  } finally {
    document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
    vi.useRealTimers();
  }
});
