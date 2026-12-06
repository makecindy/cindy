// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TabKindHostContext } from '../../../types';

vi.mock('react-i18next', () => ({
  // 插值参数拼进返回值,让断言能区分「带了 title」与「裸 key」两种调用。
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
    // 只有带归属的行出现标题槽位（第 12 行无 sessionLabel）。
    expect(
      screen.getAllByText(/^rightSidebar\.resourceUsage\.sessionDetail:/),
    ).toHaveLength(1);
  });

  // 测试价值
  // - 生产入口与可观察结果：ResourceUsageBody 对 kind='agent-acp' 渲染插件引擎展示名(label,缺省
  //   回退 ACP)并归入 Agent Processes 分区,展示任务标题与进程树规模。
  // - Bug／规则依据：活动监视器新增 agent-acp 展示项,避免 ACP 引擎回退成未知/裸 utility 名。
  // - 现有覆盖缺口：此前仅测试 agent-pi。
  // - 最小失败输入：带 label 的 agent-acp 与 label=null 的 agent-acp 条目。
  // - tier：unit(jsdom 组件单测)。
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

  // 测试价值
  // - 生产入口与可观察结果：ResourceUsageBody 对 kind='agent-script' 渲染自动化名(label,
  //   缺省回退 Script)并与其他 agent 进程同区展示。
  // - Bug／规则依据：常驻脚本执行体登记为产品进程后,面板必须能识别该 kind,不能显示为未知。
  // - 现有覆盖缺口：此前仅测试 agent-pi 与 agent-acp。
  // - 最小失败输入：带 label 的 agent-script 与 label=null 的 agent-script 条目。
  // - tier：unit(jsdom 组件单测)。
  it('renders agent-script entries with schedule label or Script fallback', () => {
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
            pid: 41,
            kind: 'agent-script',
            label: '每日巡检',
            cpuPercent: 2,
            memoryKb: 64 * 1024,
            processCount: 1,
            terminable: false,
            processInstanceId: 'script-1',
          },
          {
            pid: 42,
            kind: 'agent-script',
            label: null,
            cpuPercent: 0,
            memoryKb: 32 * 1024,
            processCount: 1,
            terminable: false,
          },
        ],
      });
    });
    expect(screen.getByText('每日巡检')).toBeTruthy();
    expect(screen.getByText('Script')).toBeTruthy();
  });
});
