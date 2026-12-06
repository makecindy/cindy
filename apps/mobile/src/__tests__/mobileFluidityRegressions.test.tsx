// @vitest-environment jsdom
/**
 * 测试价值
 * - 生产入口与可观察结果：
 *   1. `DeviceLinkActionsContext` / `useDeviceLinkActions()`：高频 presence / status 更新不触发纯操作消费者重渲染；
 *   2. `toMobileAskQuestionContextMessages()`：流式刷新期间已不变的历史消息（含 tool_result JSON）复用同一 WeakMap 描述符对象；
 *   3. `HighlightedCodeText`：父组件重渲染但代码属性不变时不重渲染可选中文字；
 *   4. `mobileDrawerSpring`：抽屉物理弹簧保持临界阻尼、零过冲（符合 DESIGN.md §14.4）。
 * - Bug／规则依据：移动端流畅度专项（消除 32ms 流式与 11 设备在线态抖动导致的重渲染风暴；DESIGN.md §14.4）。
 * - 现有覆盖缺口：相邻单测仅验证功能结果，不检验流式与多设备抖动下的引用稳定性与重渲染隔离。
 * - 最小失败输入：更新 `DeviceLinkContext` 的 `presenceVersion`、追加流式尾消息重跑 `toMobileAskQuestionContextMessages`、父组件无变更重渲染 `HighlightedCodeText`。
 * - tier：unit（jsdom，纯进程内，零真实等待，实测 <1s）。
 */
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteMessage } from '@/session/types';

vi.mock('react-native', () => ({
  View: ({ children }: { children?: React.ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
  Pressable: ({ children }: { children?: React.ReactNode }) => createElement('button', null, children),
  StyleSheet: { create: <T,>(styles: T) => styles },
  Platform: { OS: 'ios', select: (map: Record<string, unknown>) => map.ios },
}));

vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: React.ReactNode }) => createElement('span', null, children),
  TextInput: () => null,
}));

const selectableTextSpy = vi.fn(({ children }: { children?: React.ReactNode }) => createElement('pre', null, children));
vi.mock('@/session/MarkdownSelectableText', () => ({
  MarkdownSelectableText: (props: { children?: React.ReactNode }) => selectableTextSpy(props),
}));

vi.mock('lucide-react-native', () => ({ ArrowUpRight: () => null, Check: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ colors: tokens.lightColors }),
    useThemedStyles: (make: (c: Record<string, string>) => unknown) => make(tokens.lightColors as unknown as Record<string, string>),
  };
});
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => {
    throw new Error('useDeviceLink fallback should not run when DeviceLinkActionsContext is mounted');
  },
}));

import { DeviceLinkActionsContext, type DeviceLinkActionsValue } from '@/device-link/deviceLinkActions';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import { toMobileAskQuestionContextMessages } from '@/session/AskUserHistoryCard';
import { HighlightedCodeText } from '@/session/HighlightedCodeText';
import { mobileDrawerSpring } from '@/theme/tokens';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  selectableTextSpy.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe('mobile fluidity regressions', () => {
  it('keeps useDeviceLinkActions consumers idle when outer provider state churns', async () => {
    let consumerRenders = 0;
    const stableActions = { invoke: vi.fn() } as unknown as DeviceLinkActionsValue;

    function ActionConsumer() {
      consumerRenders += 1;
      const { invoke } = useDeviceLinkActions();
      return createElement('span', { 'data-has-invoke': String(typeof invoke === 'function') });
    }

    const stableChild = createElement(ActionConsumer);
    let bumpPresence!: () => void;

    function Harness() {
      const [presenceVersion, setPresenceVersion] = useState(0);
      bumpPresence = () => setPresenceVersion((v) => v + 1);
      return createElement(
        'div',
        { 'data-presence': String(presenceVersion) },
        createElement(DeviceLinkActionsContext.Provider, { value: stableActions }, stableChild),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(consumerRenders).toBe(1);

    await act(async () => {
      bumpPresence();
      bumpPresence();
      bumpPresence();
    });
    expect(consumerRenders).toBe(1);
  });

  it('reuses cached ask-question context descriptors for unchanged history rows during streaming', () => {
    const toolResultMsg: RemoteMessage = {
      id: 'm1',
      clientId: 'c1',
      sessionId: 's1',
      role: 'tool_result',
      toolUseId: 'tu-1',
      agentMeta: null,
      content: JSON.stringify({ xdt_media_produced: ['cindy-media://blobs/abc'] }),
      createdAt: '2026-12-04T00:00:00.000Z',
    };
    const first = toMobileAskQuestionContextMessages([toolResultMsg]);
    const streamingMsg: RemoteMessage = {
      id: 'm2',
      clientId: 'c2',
      sessionId: 's1',
      role: 'assistant',
      toolUseId: null,
      agentMeta: null,
      content: 'Streaming chunk...',
      createdAt: '2026-12-04T00:00:01.000Z',
    };
    const second = toMobileAskQuestionContextMessages([toolResultMsg, streamingMsg]);
    expect(second[0]).toBe(first[0]);
    expect(second[0]?.hasImage).toBe(true);
  });

  it('skips re-rendering unchanged code blocks when their parent re-renders', async () => {
    const Span = ({ children }: { children?: React.ReactNode }) => createElement('span', null, children);
    const styles = {
      markdownCodeText: {},
      syntaxKeyword: {},
      syntaxString: {},
      syntaxComment: {},
      syntaxNumber: {},
      syntaxFunction: {},
      syntaxProperty: {},
    };
    let bumpParent!: () => void;

    function Harness() {
      const [tick, setTick] = useState(0);
      bumpParent = () => setTick((v) => v + 1);
      return createElement(
        'div',
        { 'data-tick': String(tick) },
        createElement(HighlightedCodeText, {
          SpanComponent: Span as never,
          allowIosUITextView: false,
          language: 'ts',
          selectable: true,
          styles,
          text: 'const x = 1;',
        }),
      );
    }

    await act(async () => root.render(createElement(Harness)));
    expect(container.querySelector('pre')?.textContent).toBe('const x = 1;');
    expect(selectableTextSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      bumpParent();
      bumpParent();
    });
    expect(container.firstElementChild?.getAttribute('data-tick')).toBe('2');
    expect(selectableTextSpy).toHaveBeenCalledTimes(1);
  });

  it('keeps mobileDrawerSpring critically damped with overshootClamping enabled', () => {
    expect(mobileDrawerSpring.overshootClamping).toBe(true);
    const criticalDamping = 2 * Math.sqrt(mobileDrawerSpring.stiffness * mobileDrawerSpring.mass);
    expect(mobileDrawerSpring.damping).toBeGreaterThanOrEqual(criticalDamping);
  });
});
