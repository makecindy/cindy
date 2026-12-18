// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrevMessageJumpChipHost } from '../PrevMessageJumpChip';

const ROW_COUNT = 200;
const ROW_HEIGHT = 24;
const SCROLLER_TOP = 100;
const THRESHOLD_FUDGE = 8;

function ascendingBottoms(belowThresholdCount: number): number[] {
  return Array.from({ length: ROW_COUNT }, (_, index) =>
    index <= belowThresholdCount ? 20 + index * 4 : SCROLLER_TOP + 200 + index * 4);
}

function rect(bottom: number, height: number): DOMRect {
  return { top: bottom - height, bottom, height, width: 800, left: 0, right: 800, x: 0, y: bottom - height, toJSON() {} } as DOMRect;
}

function stubRects(bottoms: number[]) {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    if (this.hasAttribute('data-scroller')) return rect(SCROLLER_TOP + 600, 600);
    const id = this.getAttribute('data-user-msg-id');
    if (id != null) {
      const index = Number.parseInt(id.slice(1), 10);
      if (!Number.isNaN(index)) return rect(bottoms[index], ROW_HEIGHT);
    }
    return rect(0, 0);
  });
}

function Fixture({ enabled, onJump, missingId, multilineId }: { enabled: boolean; onJump: (clientId: string) => void; missingId?: string; multilineId?: string }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const portalRef = useRef<HTMLDivElement>(null);
  const [portal, setPortal] = useState<HTMLDivElement | null>(null);
  useEffect(() => { setPortal(portalRef.current); }, []);
  const ids = Array.from({ length: ROW_COUNT }, (_, index) => `u${index}`);
  const previewById = new Map(ids.map((id, index) =>
    [id, id === multilineId ? 'first line\n\n  second line with pasted code' : `preview-${index}`]));
  return (
    <div>
      <div ref={scrollRef} data-scroller="">
        {ids.filter(id => id !== missingId).map(id => <div key={id} data-user-msg-id={id} />)}
      </div>
      <div ref={portalRef} data-chip-slot="" />
      <PrevMessageJumpChipHost
        scrollRef={scrollRef}
        portalTarget={portal}
        userMessageIds={ids}
        previewById={previewById}
        enabled={enabled}
        onJump={onJump}
      />
    </div>
  );
}

async function settle() {
  await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
}

const chipButton = () => document.querySelector<HTMLElement>('[data-chip-slot] button');
const scroller = () => document.querySelector<HTMLElement>('[data-scroller]')!;

describe('PrevMessageJumpChipHost', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {} unobserve() {} disconnect() {}
    });
    vi.stubGlobal('CSS', { escape: (value: string) => value.replace(/[^a-zA-Z0-9_-]/g, '\\$&') });
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      Promise.resolve().then(() => callback(16));
      return 1;
    });
    vi.stubGlobal('cancelAnimationFrame', () => {});
  });

  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('shows the latest user message above the viewport within log-probe rect reads', async () => {
    const stub = stubRects(ascendingBottoms(21));
    render(<Fixture enabled onJump={vi.fn()} />);
    await settle();
    expect(chipButton()?.getAttribute('title')).toBe('preview-21');

    stub.mockClear();
    await act(async () => {
      scroller().dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(chipButton()?.getAttribute('title')).toBe('preview-21');
    expect(stub.mock.calls.length).toBeLessThanOrEqual(10);
  });

  it('keeps the chip hidden and skips rect reads while disabled', async () => {
    const stub = stubRects(ascendingBottoms(21));
    render(<Fixture enabled={false} onJump={vi.fn()} />);
    await settle();
    expect(chipButton()).toBeNull();
    const readsWhileDisabled = stub.mock.calls.length;
    await act(async () => {
      scroller().dispatchEvent(new Event('scroll'));
      await new Promise(resolve => requestAnimationFrame(resolve));
    });
    expect(stub.mock.calls.length).toBe(readsWhileDisabled);
    expect(chipButton()).toBeNull();
  });

  it('jumps to the displayed message and hides the chip after the jump', async () => {
    stubRects(ascendingBottoms(21));
    const onJump = vi.fn();
    render(<Fixture enabled onJump={onJump} />);
    await settle();
    const chip = chipButton();
    expect(chip).not.toBeNull();
    fireEvent.click(chip!);
    expect(onJump).toHaveBeenCalledWith('u21');
    await settle();
    expect(chipButton()).toBeNull();
  });

  it('prefers a later candidate when an intermediate user row has no node', async () => {
    stubRects(Array.from({ length: ROW_COUNT }, (_, index) =>
      index <= 150 ? 20 + index * 0.2 : SCROLLER_TOP + 200 + index * 4));
    render(<Fixture enabled missingId="u100" onJump={vi.fn()} />);
    await settle();
    expect(chipButton()?.getAttribute('title')).toBe('preview-150');
  });

  it('skips an absent below-viewport node and lands on the nearest above-viewport candidate', async () => {
    stubRects(Array.from({ length: ROW_COUNT }, (_, index) =>
      index === 0 ? 20 : SCROLLER_TOP + 200 + index * 4));
    render(<Fixture enabled missingId="u99" onJump={vi.fn()} />);
    await settle();
    expect(chipButton()?.getAttribute('title')).toBe('preview-0');
  });

  it('normalizes a multiline prompt preview to its first non-empty line', async () => {
    stubRects(ascendingBottoms(21));
    render(<Fixture enabled multilineId="u21" onJump={vi.fn()} />);
    await settle();
    expect(chipButton()?.getAttribute('title')).toBe('first line');
    expect(chipButton()?.getAttribute('aria-label')).not.toContain('second line');
  });
});
