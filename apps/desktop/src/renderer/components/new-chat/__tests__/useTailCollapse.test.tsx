// @vitest-environment jsdom
import { useCallback, useRef } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  buildTriggerTailResetKey,
  useTailCollapse,
  type TriggerTailResetKeyInput,
} from '../ModelSelector';

let scrollWidth = 80;
let clientWidth = 120;
let scrollWidthReads = 0;
let latestCollapsed = false;

function baseResetKeyInput(
  overrides: Partial<TriggerTailResetKeyInput> = {},
): TriggerTailResetKeyInput {
  return {
    dense: false,
    compactToolbar: false,
    ultraCompactToolbar: false,
    engineIconOnly: false,
    showSourceWarning: false,
    showingPlaceholder: false,
    isBudget: false,
    language: 'en',
    displayedEngineMarkVendor: 'cc',
    modelId: 'model-a',
    modelLabelContent: 'Short',
    effort: 'high',
    triggerFastOn: false,
    fallbackBadge: undefined,
    triggerEngineProviderId: undefined,
    triggerEngineName: undefined,
    triggerEngineModelId: undefined,
    triggerEngineModelLabel: null,
    triggerEngineEffort: null,
    triggerEngineEffortLabel: null,
    triggerEnginePending: false,
    activePluginModelName: undefined,
    shownModelGroupRowName: undefined,
    agentName: undefined,
    managedCustomCompactModelName: undefined,
    shownModelGroupEffortLabel: undefined,
    ...overrides,
  };
}

function Probe({
  enabled = true,
  resetKey,
  unrelatedTick = 0,
}: {
  enabled?: boolean;
  resetKey: string;
  unrelatedTick?: number;
}) {
  const composerRef = useRef<HTMLDivElement | null>(null);
  const labelRef = useRef<HTMLSpanElement | null>(null);
  const attachLabel = useCallback((el: HTMLSpanElement | null) => {
    labelRef.current = el;
    if (!el) return;
    Object.defineProperty(el, 'scrollWidth', {
      configurable: true,
      get: () => {
        scrollWidthReads += 1;
        return scrollWidth;
      },
    });
    Object.defineProperty(el, 'clientWidth', {
      configurable: true,
      get: () => clientWidth,
    });
  }, []);
  latestCollapsed = useTailCollapse(enabled, composerRef, labelRef, resetKey);
  return (
    <div ref={composerRef} data-tick={unrelatedTick}>
      <span ref={attachLabel} />
    </div>
  );
}

beforeEach(() => {
  scrollWidth = 80;
  clientWidth = 120;
  scrollWidthReads = 0;
  latestCollapsed = false;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useTailCollapse', () => {
  it('skips scrollWidth layout reads on unrelated re-renders when resetKey is unchanged', () => {
    const key = buildTriggerTailResetKey(baseResetKeyInput());
    const view = render(<Probe resetKey={key} unrelatedTick={0} />);
    expect(latestCollapsed).toBe(false);
    expect(scrollWidthReads).toBe(1);
    view.rerender(<Probe resetKey={key} unrelatedTick={1} />);
    view.rerender(<Probe resetKey={key} unrelatedTick={2} />);
    expect(scrollWidthReads).toBe(1);
  });

  it('re-measures when async model display label or locale changes without composer resize', () => {
    const initialKey = buildTriggerTailResetKey(baseResetKeyInput({ modelLabelContent: 'model-a' }));
    const view = render(<Probe resetKey={initialKey} />);
    expect(latestCollapsed).toBe(false);
    expect(scrollWidthReads).toBe(1);

    scrollWidth = 180;
    const expandedKey = buildTriggerTailResetKey(
      baseResetKeyInput({ modelLabelContent: 'Very Long Async Model Display Name' }),
    );
    expect(expandedKey).not.toBe(initialKey);
    view.rerender(<Probe resetKey={expandedKey} />);
    expect(latestCollapsed).toBe(true);
    expect(scrollWidthReads).toBe(2);

    scrollWidth = 70;
    const localizedShortKey = buildTriggerTailResetKey(
      baseResetKeyInput({ language: 'zh-CN', modelLabelContent: '短名' }),
    );
    expect(localizedShortKey).not.toBe(expandedKey);
    view.rerender(<Probe resetKey={localizedShortKey} />);
    expect(latestCollapsed).toBe(false);
    expect(scrollWidthReads).toBe(3);
  });

  it('invalidates resetKey when triggerEngineModelLabel or triggerEngineEffortLabel changes', () => {
    const base = buildTriggerTailResetKey(
      baseResetKeyInput({
        triggerEngineModelId: 'eng-1',
        triggerEngineModelLabel: 'eng-1',
        triggerEngineEffort: 'high',
        triggerEngineEffortLabel: 'High',
      }),
    );
    const asyncLabel = buildTriggerTailResetKey(
      baseResetKeyInput({
        triggerEngineModelId: 'eng-1',
        triggerEngineModelLabel: 'Hosted Long Engine Model Name',
        triggerEngineEffort: 'high',
        triggerEngineEffortLabel: 'High',
      }),
    );
    const localizedEffort = buildTriggerTailResetKey(
      baseResetKeyInput({
        language: 'zh-CN',
        triggerEngineModelId: 'eng-1',
        triggerEngineModelLabel: 'Hosted Long Engine Model Name',
        triggerEngineEffort: 'high',
        triggerEngineEffortLabel: '高强度',
      }),
    );
    expect(asyncLabel).not.toBe(base);
    expect(localizedEffort).not.toBe(asyncLabel);
  });

  it('re-measures when selectionPreparation or trigger status indicators change without composer resize', () => {
    const pendingKey = buildTriggerTailResetKey(
      baseResetKeyInput({ selectionPreparation: 'pending' }),
    );
    const noneKey = buildTriggerTailResetKey(baseResetKeyInput());
    expect(pendingKey).toBe(noneKey);

    const view = render(<Probe resetKey={pendingKey} />);
    expect(latestCollapsed).toBe(false);
    expect(scrollWidthReads).toBe(1);

    scrollWidth = 170;
    const preparingKey = buildTriggerTailResetKey(
      baseResetKeyInput({ selectionPreparation: 'preparing' }),
    );
    expect(preparingKey).not.toBe(pendingKey);
    view.rerender(<Probe resetKey={preparingKey} />);
    expect(latestCollapsed).toBe(true);
    expect(scrollWidthReads).toBe(2);

    scrollWidth = 175;
    const failedKey = buildTriggerTailResetKey(
      baseResetKeyInput({ selectionPreparation: 'failed' }),
    );
    expect(failedKey).not.toBe(preparingKey);
    view.rerender(<Probe resetKey={failedKey} />);
    expect(latestCollapsed).toBe(true);
    expect(scrollWidthReads).toBe(3);

    scrollWidth = 80;
    view.rerender(<Probe resetKey={noneKey} />);
    expect(latestCollapsed).toBe(false);
    expect(scrollWidthReads).toBe(4);

    const warningKey = buildTriggerTailResetKey(
      baseResetKeyInput({ draftModelWarning: true }),
    );
    const loadingKey = buildTriggerTailResetKey(
      baseResetKeyInput({ triggerRemoteModelLoading: true }),
    );
    expect(warningKey).not.toBe(noneKey);
    expect(loadingKey).not.toBe(noneKey);
  });

  it('collapses when a sibling toolbar control shrinks the label without composer resize and does not oscillate', () => {
    const observed = new Set<Element>();
    const unobserved: Element[] = [];
    let notifyResize: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observed.add(target);
          notifyResize = () => this.callback([], this as unknown as ResizeObserver);
        }
        unobserve(target: Element) {
          observed.delete(target);
          unobserved.push(target);
        }
        disconnect() {
          observed.clear();
          notifyResize = undefined;
        }
      },
    );

    const key = buildTriggerTailResetKey(baseResetKeyInput());
    const view = render(<Probe resetKey={key} />);
    const composer = view.container.firstElementChild as HTMLElement;
    const label = composer.firstElementChild as HTMLElement;
    Object.defineProperty(composer, 'clientWidth', { configurable: true, value: 480 });
    expect(observed.has(composer)).toBe(true);
    expect(observed.has(label)).toBe(true);
    expect(latestCollapsed).toBe(false);

    clientWidth = 60;
    act(() => notifyResize?.());
    expect(latestCollapsed).toBe(true);

    clientWidth = 120;
    act(() => notifyResize?.());
    expect(latestCollapsed).toBe(true);
  });

  it('rebinds label ResizeObserver when the label element swaps across resetKey branches', () => {
    const observed = new Set<Element>();
    const unobserved: Element[] = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe(target: Element) {
          observed.add(target);
        }
        unobserve(target: Element) {
          observed.delete(target);
          unobserved.push(target);
        }
        disconnect() {
          observed.clear();
        }
      },
    );

    function SwappingProbe({ branch, resetKey }: { branch: 'a' | 'b'; resetKey: string }) {
      const composerRef = useRef<HTMLDivElement | null>(null);
      const labelRef = useRef<HTMLSpanElement | null>(null);
      latestCollapsed = useTailCollapse(true, composerRef, labelRef, resetKey);
      return (
        <div ref={composerRef}>
          {branch === 'a' ? <span key="a" ref={labelRef} /> : <span key="b" ref={labelRef} />}
        </div>
      );
    }

    const keyA = buildTriggerTailResetKey(baseResetKeyInput({ modelId: 'a' }));
    const keyB = buildTriggerTailResetKey(baseResetKeyInput({ modelId: 'b' }));
    const view = render(<SwappingProbe branch="a" resetKey={keyA} />);
    const labelA = view.container.querySelector('span')!;
    expect(observed.has(labelA)).toBe(true);

    view.rerender(<SwappingProbe branch="b" resetKey={keyB} />);
    const labelB = view.container.querySelector('span')!;
    expect(labelB).not.toBe(labelA);
    expect(unobserved).toContain(labelA);
    expect(observed.has(labelB)).toBe(true);
  });

  it('rebinds label ResizeObserver when a wrapper remounts the label without changing resetKey', () => {
    const observed = new Set<Element>();
    const unobserved: Element[] = [];
    let notifyLabelResize: (() => void) | undefined;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(private callback: ResizeObserverCallback) {}
        observe(target: Element) {
          observed.add(target);
          if (target.tagName === 'SPAN') {
            notifyLabelResize = () => this.callback([], this as unknown as ResizeObserver);
          }
        }
        unobserve(target: Element) {
          observed.delete(target);
          unobserved.push(target);
        }
        disconnect() {
          observed.clear();
          notifyLabelResize = undefined;
        }
      },
    );

    function WrapperToggleProbe({ wrapped, resetKey }: { wrapped: boolean; resetKey: string }) {
      const composerRef = useRef<HTMLDivElement | null>(null);
      const labelRef = useRef<HTMLSpanElement | null>(null);
      const attachLabel = useCallback((el: HTMLSpanElement | null) => {
        labelRef.current = el;
        if (!el) return;
        Object.defineProperty(el, 'scrollWidth', {
          configurable: true,
          get: () => {
            scrollWidthReads += 1;
            return scrollWidth;
          },
        });
        Object.defineProperty(el, 'clientWidth', {
          configurable: true,
          get: () => clientWidth,
        });
      }, []);
      latestCollapsed = useTailCollapse(true, composerRef, labelRef, resetKey);
      const trigger = <span ref={attachLabel} />;
      return (
        <div ref={composerRef}>
          {wrapped ? <div data-tip>{trigger}</div> : trigger}
        </div>
      );
    }

    const key = buildTriggerTailResetKey(baseResetKeyInput());
    const view = render(<WrapperToggleProbe wrapped={false} resetKey={key} />);
    const composer = view.container.firstElementChild as HTMLElement;
    Object.defineProperty(composer, 'clientWidth', { configurable: true, value: 480 });
    const firstLabel = view.container.querySelector('span')!;
    expect(observed.has(firstLabel)).toBe(true);
    expect(scrollWidthReads).toBe(1);

    view.rerender(<WrapperToggleProbe wrapped={true} resetKey={key} />);
    const secondLabel = view.container.querySelector('span')!;
    expect(secondLabel).not.toBe(firstLabel);
    expect(unobserved).toContain(firstLabel);
    expect(observed.has(secondLabel)).toBe(true);
    expect(latestCollapsed).toBe(false);

    clientWidth = 60;
    act(() => notifyLabelResize?.());
    expect(latestCollapsed).toBe(true);
  });
});
