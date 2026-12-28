// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabKindHostContext } from '../../../types';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: { title?: string }) =>
      opts?.title != null ? `${key}:${opts.title}` : key,
  }),
}));

vi.mock('@/components/ui/confirm-dialog', () => ({
  ConfirmDialog: () => null,
}));

vi.mock('@/components/ui/spinner', () => ({
  Spinner: () => <span data-testid="spinner" />,
}));

vi.mock('@/components/ui/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

import { ResourceUsageBody } from '../ResourceUsageBody';
import { readTrend, recordSample, sessionRows, type Trends } from '../sessionUsage';

const subscribe = vi.fn(async () => undefined);
const unsubscribe = vi.fn(async () => undefined);
const offSample = vi.fn();
let sampleListener: ((sample: import('../../../../../../shared/processMonitor').ProcessMonitorSample) => void) | null = null;
const onSample = vi.fn((listener: typeof sampleListener) => {
  sampleListener = listener;
  return offSample;
});

function makeContext({
  remoteHostId = null,
  deviceLinkDeviceId,
}: {
  remoteHostId?: string | null;
  deviceLinkDeviceId: string | null | undefined;
}): TabKindHostContext {
  return {
    tabId: 'resource-usage-tab',
    sessionId: 'session-1',
    workdir: remoteHostId || deviceLinkDeviceId ? '/remote/project' : 'C:\\project',
    remoteHostId,
    deviceLinkDeviceId,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(),
    setCloseInterceptor: vi.fn(() => vi.fn()),
  };
}

beforeEach(() => {
  subscribe.mockClear();
  unsubscribe.mockClear();
  offSample.mockClear();
  onSample.mockClear();
  sampleListener = null;
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      processMonitor: {
        onSample,
        subscribe,
        unsubscribe,
        openSession: vi.fn(async () => undefined),
        terminate: vi.fn(async () => undefined),
      },
    },
  });
});

afterEach(() => cleanup());

describe('ResourceUsageBody local-only gate', () => {
  it('shows a local-only unavailable state without subscribing to local samples', () => {
    render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ remoteHostId: 'ssh-host-1', deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );

    expect(screen.getByText('rightSidebar.resourceUsage.remoteUnavailableTitle')).toBeTruthy();
    expect(
      screen.getByText('rightSidebar.resourceUsage.remoteUnavailableDescription'),
    ).toBeTruthy();
    expect(onSample).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('opens the clicked title independently of selection, sorting and group expansion', () => {
    render(<ResourceUsageBody state={{}} ctx={makeContext({ deviceLinkDeviceId: null })} />);
    const entry = {
      pid: 41, kind: 'agent-codex' as const, label: null, processCount: 2, terminable: true,
      sessionId: 'a', sessionLabel: 'Compile', busy: false, registeredAtMs: 1000,
      processInstanceId: 'first', memoryKb: 256 * 1024, cpuPercent: 5,
    };
    const entries = [
      entry,
      { ...entry, pid: 42, sessionId: 'b', sessionLabel: 'Review', busy: true,
        processInstanceId: 'second', memoryKb: 1024, cpuPercent: 80 },
    ];
    act(() => sampleListener?.({ capturedAtMs: 62000, entries }));
    expect(screen.getAllByRole('row')[1].textContent).toContain('Review');
    fireEvent.click(screen.getByText('rightSidebar.resourceUsage.columns.memory'));
    expect(screen.getAllByRole('row')[1].textContent).toContain('Compile');
    expect(screen.getByText(/rightSidebar.resourceUsage.idle/)).toBeTruthy();
    const open = window.electronAPI.processMonitor.openSession;
    fireEvent.click(screen.getByText('256 MB'));
    expect(open).not.toHaveBeenCalled();
    act(() => sampleListener?.({ capturedAtMs: 64000, entries }));
    expect(screen.getByText('rightSidebar.resourceUsage.trend')).toBeTruthy();
    const title = screen.getByRole('button', { name: 'Review' });
    expect(fireEvent.keyDown(title, { key: 'Enter' })).toBe(true);
    fireEvent.click(title);
    expect(open).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledWith({ pid: 42, processInstanceId: 'second' });
    expect(screen.getByText('256 MB').closest('[role=row]')?.getAttribute('aria-selected')).toBe('true');
    act(() => sampleListener?.({ capturedAtMs: 66000, entries: [
      entry, { ...entry, pid: 43, processInstanceId: 'third' },
    ] }));
    expect(screen.getByText('512 MB')).toBeTruthy();
    expect(screen.getByText('512 MB').closest('[role=row]')?.getAttribute('aria-selected')).toBe('true');
    fireEvent.click(screen.getByText('Compile'));
    expect(open).toHaveBeenLastCalledWith({ pid: 41, processInstanceId: 'first' });
    expect(screen.queryByText('256 MB')).toBeNull();
    fireEvent.click(screen.getByText('512 MB'));
    expect(screen.queryByText('256 MB')).toBeNull();
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    expect(screen.getAllByText('256 MB')).toHaveLength(2);
    expect(open).toHaveBeenCalledTimes(2);
    act(() => sampleListener?.({ capturedAtMs: 67000, entries: [entry] }));
    expect(screen.getByText('256 MB').closest('[role=row]')?.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/↑ 512 MB/)).toBeTruthy();
    act(() => sampleListener?.({ capturedAtMs: 68000, entries: [
      { ...entry, processInstanceId: undefined },
      { ...entry, agentRole: 'shared', pid: 42, sessionId: undefined, sessionLabel: undefined },
    ] }));
    expect(screen.queryByRole('button', { name: 'Compile' })).toBeNull();
    fireEvent.click(screen.getByText('Compile'));
    fireEvent.click(screen.getByText('Codex'));
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('keeps selection on the surviving process row without retargeting an exited child', () => {
    render(<ResourceUsageBody state={{}} ctx={makeContext({ deviceLinkDeviceId: null })} />);
    const first = {
      pid: 41, kind: 'agent-codex' as const, label: null, processCount: 1, terminable: true,
      sessionId: 'a', sessionLabel: 'Compile', processInstanceId: 'first', memoryKb: 1024, cpuPercent: 5,
    };
    const second = { ...first, pid: 42, processInstanceId: 'second', memoryKb: 4096, cpuPercent: 80 };
    act(() => sampleListener?.({ capturedAtMs: 1000, entries: [first, second] }));
    fireEvent.click(screen.getByRole('button', { expanded: false }));
    fireEvent.click(screen.getByText('1 MB'));
    act(() => sampleListener?.({ capturedAtMs: 3000, entries: [first] }));
    expect(screen.getByText('1 MB').closest('[role=row]')?.getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText(/↑ 5 MB/)).toBeTruthy();
    act(() => sampleListener?.({ capturedAtMs: 5000, entries: [second] }));
    expect(screen.queryByText('rightSidebar.resourceUsage.trend')).toBeNull();
    expect(screen.getByText('rightSidebar.resourceUsage.terminate').closest('button')?.disabled).toBe(true);
  });

  it('shares a single history, splits grouped values and expires old and exited processes', () => {
    const entry = {
      pid: 1, kind: 'agent-codex' as const, label: null, processCount: 1, terminable: true,
      sessionId: 'a', processInstanceId: 'one', memoryKb: 100, cpuPercent: 1,
    };
    let trends: Trends = new Map();
    for (let i = 0; i <= 200; i++) {
      trends = recordSample(trends, i * 2000, sessionRows([{ ...entry, cpuPercent: i }]));
    }
    expect(trends.get('one')).toBe(trends.get('session:a'));
    const series = readTrend(trends.get('one')!);
    expect(series).toHaveLength(151);
    expect(series[0].cpuPercent).toBe(50);
    expect(series.at(-1)?.cpuPercent).toBe(200);
    const rows = sessionRows([entry, { ...entry, pid: 2, processInstanceId: 'two' }]);
    expect(entry.memoryKb).toBe(100);
    trends = recordSample(trends, 402000, rows);
    expect(readTrend(trends.get('session:a')!).at(-1)?.memoryKb).toBe(200);
    expect(readTrend(trends.get('one')!).at(-1)?.memoryKb).toBe(100);
    expect(readTrend(trends.get('two')!)).toHaveLength(1);
    trends = recordSample(trends, 402000, rows);
    expect(readTrend(trends.get('two')!)).toHaveLength(1);
    trends = recordSample(trends, 404000, sessionRows([entry]));
    expect(readTrend(trends.get('session:a')!).slice(-2).map(point => point.memoryKb)).toEqual([200, 100]);
    expect(readTrend(trends.get('one')!).slice(-2).map(point => point.memoryKb)).toEqual([100, 100]);
    expect(trends.has('two')).toBe(false);
    trends = recordSample(trends, 710000, sessionRows([entry]));
    expect(readTrend(trends.get('one')!)).toHaveLength(1);
    expect(trends.has('two')).toBe(false);
  });

  it('reports readiness only after the first local sample is committed', () => {
    const onFirstSample = vi.fn();
    render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
        onFirstSample={onFirstSample}
      />,
    );

    expect(onFirstSample).not.toHaveBeenCalled();
    act(() => {
      sampleListener?.({ capturedAtMs: 1, entries: [] });
    });
    expect(onFirstSample).toHaveBeenCalledOnce();

    act(() => {
      sampleListener?.({ capturedAtMs: 2, entries: [] });
    });
    expect(onFirstSample).toHaveBeenCalledOnce();
  });

  it('releases the local subscription when the tab switches to an SSH task', () => {
    const view = render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );

    expect(onSample).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledOnce();

    view.rerender(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ remoteHostId: 'ssh-host-1', deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );

    expect(offSample).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([
    ['a device-link session', 'device-1' as string | undefined],
    ['an unresolved device-link owner', undefined],
  ])('fails closed for %s without subscribing to local samples', (_label, deviceLinkDeviceId) => {
    render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId })}
        active
        shellVisible
      />,
    );

    expect(screen.getByText('rightSidebar.resourceUsage.remoteUnavailableTitle')).toBeTruthy();
    expect(onSample).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('releases the local subscription when the tab switches to a device-link task', () => {
    const view = render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );

    expect(onSample).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledOnce();

    view.rerender(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: 'device-1' })}
        active
        shellVisible
      />,
    );

    expect(offSample).toHaveBeenCalledOnce();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it('subscribes after an unresolved device-link owner is confirmed local', () => {
    const view = render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: undefined })}
        active
        shellVisible
      />,
    );

    expect(onSample).not.toHaveBeenCalled();
    expect(subscribe).not.toHaveBeenCalled();

    view.rerender(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );

    expect(onSample).toHaveBeenCalledOnce();
    expect(subscribe).toHaveBeenCalledOnce();
  });

  it('agent 行显示归属任务标题,并与进程树规模并列;无归属行不带标题', () => {
    render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );
    act(() => {
      sampleListener?.({
        capturedAtMs: 1,
        entries: [
          {
            pid: 11,
            kind: 'agent-pi',
            label: null,
            cpuPercent: 1,
            memoryKb: 2,
            processCount: 2,
            terminable: true,
            sessionLabel: '修复登录页',
          },
          {
            pid: 12,
            kind: 'agent-pi',
            label: null,
            cpuPercent: 1,
            memoryKb: 2,
            processCount: 1,
            terminable: false,
          },
        ],
      });
    });
    expect(
      screen.getByText(
        'rightSidebar.resourceUsage.sessionDetail:修复登录页 · rightSidebar.resourceUsage.processCount',
      ),
    ).toBeTruthy();
    expect(
      screen.getAllByText(/^rightSidebar\.resourceUsage\.sessionDetail:/),
    ).toHaveLength(1);
  });

  it('renders agent-acp entries with plugin engine label or ACP fallback', () => {
    render(
      <ResourceUsageBody
        state={{}}
        ctx={makeContext({ deviceLinkDeviceId: null })}
        active
        shellVisible
      />,
    );
    act(() => {
      sampleListener?.({
        capturedAtMs: 1,
        entries: [
          {
            pid: 31,
            kind: 'agent-acp',
            label: 'Antigravity',
            cpuPercent: 85,
            memoryKb: 512 * 1024,
            processCount: 3,
            terminable: true,
            processInstanceId: 'acp-1',
            sessionLabel: '优化进程降档',
          },
          {
            pid: 32,
            kind: 'agent-acp',
            label: null,
            cpuPercent: 1,
            memoryKb: 100 * 1024,
            processCount: 1,
            terminable: false,
          },
        ],
      });
    });
    expect(screen.getByText('Antigravity')).toBeTruthy();
    expect(screen.getByText('ACP')).toBeTruthy();
    expect(
      screen.getByText(
        'rightSidebar.resourceUsage.sessionDetail:优化进程降档 · rightSidebar.resourceUsage.processCount',
      ),
    ).toBeTruthy();
  });
});
