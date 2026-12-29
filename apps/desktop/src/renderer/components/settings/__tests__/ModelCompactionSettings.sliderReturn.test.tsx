// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { resolvedLanguage: 'en' } }),
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: 1 }),
  isDataOwnerGenerationCurrent: () => true,
}));

import { ModelCompactionSettings } from '../ModelCompactionSettings';

const TRACK_WIDTH = 450;
const xFor = (pct: number) => ((pct - 50) / 45) * TRACK_WIDTH;
const captured = new Set<number>();

beforeEach(() => {
  captured.clear();
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.setPointerCapture = (id) => { captured.add(id); };
  Element.prototype.releasePointerCapture = (id) => { captured.delete(id); };
  Element.prototype.hasPointerCapture = (id) => captured.has(id);
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, TRACK_WIDTH, 20));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const pointer = (pct: number) => ({ pointerId: 1, button: 0, isPrimary: true, clientX: xFor(pct) });

async function drag(...pcts: number[]) {
  const thumb = screen.getByRole('slider');
  await act(async () => { fireEvent.pointerDown(thumb, pointer(pcts[0]!)); });
  for (const pct of pcts.slice(1)) {
    await act(async () => { fireEvent.pointerMove(thumb, pointer(pct)); });
  }
  await act(async () => { fireEvent.pointerUp(thumb, pointer(pcts.at(-1)!)); });
}

function show(policy: { pct: number; isCustomized: boolean }) {
  const onChange = vi.fn(async (_pct: number | null) => {});
  render(<ModelCompactionSettings policy={policy} includesCodex={false} disabled={false} onChange={onChange} />);
  return onChange;
}

describe('ModelCompactionSettings with the real slider', () => {
  it('saves the start value when a drag from the engine default returns to it', async () => {
    const onChange = show({ pct: 90, isCustomized: false });
    await drag(90, 80, 90);
    expect(onChange.mock.calls).toEqual([[90]]);
  });

  it('saves the default when both moves and release occur before React renders again', async () => {
    const onChange = show({ pct: 90, isCustomized: false });
    const thumb = screen.getByRole('slider');
    await act(async () => { fireEvent.pointerDown(thumb, pointer(90)); });
    await act(async () => {
      fireEvent.pointerMove(thumb, pointer(80));
      fireEvent.pointerMove(thumb, pointer(90));
      fireEvent.pointerUp(thumb, pointer(90));
    });
    expect(onChange.mock.calls).toEqual([[90]]);
  });

  it('saves the default once when a second drag starts from an in-flight preview', async () => {
    vi.useFakeTimers();
    const onChange = show({ pct: 90, isCustomized: false });
    let finishFirstSave!: () => void;
    const firstSave = new Promise<void>((resolve) => { finishFirstSave = resolve; });
    onChange.mockReturnValueOnce(firstSave);

    await drag(90, 80);
    await act(async () => { vi.advanceTimersByTime(300); });
    await drag(80, 90);
    await act(async () => { vi.advanceTimersByTime(300); });
    await act(async () => { finishFirstSave(); });

    expect(onChange.mock.calls).toEqual([[80], [90]]);
  });

  it('saves once when a drag from the engine default ends elsewhere', async () => {
    const onChange = show({ pct: 90, isCustomized: false });
    await drag(90, 80);
    expect(onChange.mock.calls).toEqual([[80]]);
  });

  it('keeps following the engine when the thumb is only pressed', async () => {
    const onChange = show({ pct: 90, isCustomized: false });
    await drag(90);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('settings.providers.models.advanced.compaction.nativeValue')).toBeTruthy();
  });

  it('keeps following the engine when a return to the default is canceled', async () => {
    const onChange = show({ pct: 90, isCustomized: false });
    const thumb = screen.getByRole('slider');
    await act(async () => { fireEvent.pointerDown(thumb, pointer(90)); });
    await act(async () => {
      fireEvent.pointerMove(thumb, pointer(80));
      fireEvent.pointerMove(thumb, pointer(90));
      fireEvent.pointerCancel(thumb, pointer(90));
      fireEvent.pointerUp(thumb, pointer(90));
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByText('settings.providers.models.advanced.compaction.nativeValue')).toBeTruthy();
  });

  it('does not rewrite a custom ratio when a drag returns to it', async () => {
    const onChange = show({ pct: 80, isCustomized: true });
    await drag(80, 70, 80);
    expect(onChange).not.toHaveBeenCalled();
  });
});
